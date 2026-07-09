import {
  CloudFormationClient,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

const ARG = process.argv[2] ?? 'slot';
const RUN_ID = `run${Date.now().toString(36)}`;
if (!['slot', 'slot-gap', 'capture'].includes(ARG)) {
  console.error(`Usage: node invoke.mjs [slot|slot-gap|capture]`);
  process.exit(2);
}
const MODE = ARG === 'capture' ? 'capture' : 'slot';
// slot-gap: yield the event loop between annotate and close, as integrations
// whose teardown runs in a later lifecycle phase do; surfaces the
// cross-attribution symptom instead of the silent-drop one
const GAP = ARG === 'slot-gap';
const INVOCATION_COUNT = 30;

const cfn = new CloudFormationClient({});
const lambda = new LambdaClient({});

const { Stacks } = await cfn.send(
  new DescribeStacksCommand({ StackName: 'XrayLmiSharedContextRepro' })
);
const functionName = Stacks[0].Outputs.find(
  (o) => o.OutputKey === 'FunctionName'
).OutputValue;

const invokeOnce = async (payload) => {
  const response = await lambda.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: 'RequestResponse',
      Payload: JSON.stringify(payload),
    })
  );
  if (response.FunctionError) {
    throw new Error(
      `Invocation ${payload.invocationId} failed: ${Buffer.from(response.Payload).toString()}`
    );
  }
  return JSON.parse(Buffer.from(response.Payload).toString());
};

// The first invocation on a fresh capacity provider may have to wait for an
// EC2 instance to boot; retry until capacity is available
process.stdout.write('warming up');
for (let attempt = 0; ; attempt++) {
  try {
    await invokeOnce({
      invocationId: 'warmup',
      idx: -1,
      role: 'warmup',
      mode: MODE,
      gap: GAP,
      runId: RUN_ID,
    });
    console.log(' ready');
    break;
  } catch (error) {
    if (attempt >= 10) throw error;
    process.stdout.write('.');
    await new Promise((r) => setTimeout(r, Math.min(5_000 * 2 ** attempt, 60_000)));
  }
}

// Every invocation blocks inside the handler until a second invocation lands
// in the same execution environment. Dispatching all of them simultaneously
// saturates the minimum-size fleet, which forces the scheduler to multiplex
// the overflow into busy environments.
console.log(`dispatching ${INVOCATION_COUNT} simultaneous invocations (mode: ${ARG})`);
const results = await Promise.all(
  Array.from({ length: INVOCATION_COUNT }, (_, idx) =>
    invokeOnce({ invocationId: `inv-${idx}`, idx, role: 'test', mode: MODE, gap: GAP, runId: RUN_ID })
  )
);

// Preconditions: the function ran on Lambda Managed Instances and at least
// one pair of invocations genuinely overlapped in the same environment
// (without an overlap the bug cannot manifest and the run is inconclusive)
const initTypes = new Set(results.map((r) => r.initializationType));
const overlapped = results.filter((r) => r.sawPeer).length;
const environments = new Set(results.map((r) => r.executionEnvId));
console.log(`initialization type: ${[...initTypes].join(', ')}`);
console.log(
  `${environments.size} execution environments, ${overlapped}/${INVOCATION_COUNT} invocations observed a concurrent peer`
);
if (!initTypes.has('lambda-managed-instances') || overlapped === 0) {
  console.error('INCONCLUSIVE: no genuine multiplexing occurred');
  process.exit(2);
}

// Union the snapshots per subsegment across all responses: subsegments are
// created at invocation entry but annotated just before return, so no single
// response observes every annotation. Annotation sets only grow, so the
// union across observations is authoritative. Ownership (which invocation
// opened the subsegment) is recorded by the handler at open time, by object
// identity, outside the context machinery under test.
const subsegmentsById = new Map();
for (const result of results) {
  for (const subsegment of result.subsegments) {
    const entry = subsegmentsById.get(subsegment.subsegmentId) ?? {
      openedBy: subsegment.openedBy,
      annotations: new Map(),
    };
    entry.openedBy ??= subsegment.openedBy;
    for (const { key, value } of subsegment.invocationAnnotations) {
      entry.annotations.set(key, value);
    }
    subsegmentsById.set(subsegment.subsegmentId, entry);
  }
}

// The invariant: every annotation must sit on the subsegment opened by the
// invocation that wrote it — and every invocation's annotation must exist
// somewhere. Violations are reported by symptom:
//   cross-attribution — invocation A's annotation on B's subsegment
//   loss             — an annotation that never landed on any subsegment
//                      (resolved to the facade, whose mutators are no-op
//                      stubs in Lambda mode)
const violations = [];
const seen = new Set();
for (const [subsegmentId, { openedBy, annotations }] of subsegmentsById) {
  for (const [key, writer] of annotations) {
    seen.add(key);
    if (writer !== openedBy) {
      violations.push(
        `cross-attribution: annotation written by ${writer} landed on the subsegment opened by ${openedBy} (${subsegmentId.slice(0, 8)})`
      );
    }
  }
}
const missing = Array.from({ length: INVOCATION_COUNT }, (_, i) => `${RUN_ID}_${i}`)
  .filter((key) => !seen.has(key));
if (missing.length > 0) {
  const lostInvocations = missing.map(
    (key) => `inv-${key.slice(RUN_ID.length + 1)}`
  );
  violations.push(
    `loss: annotations from ${lostInvocations.join(', ')} never landed on any subsegment`
  );
  const warnings = [...new Set(results.flatMap((r) => r.warnings))];
  if (warnings.length > 0) {
    violations.push(`function warnings: ${warnings.join(' | ')}`);
  }
}

if (violations.length === 0) {
  console.log(
    `\nPASS: all ${INVOCATION_COUNT} invocations' annotations landed on exactly the subsegment their own invocation opened`
  );
} else {
  console.log(`\nFAIL: annotations misattributed across concurrent invocations`);
  for (const violation of violations) {
    console.log(`  - ${violation}`);
  }
  process.exit(1);
}
