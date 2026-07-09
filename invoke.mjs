import {
  CloudFormationClient,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

const MODE = process.argv[2] ?? 'slot';
const RUN_ID = `run${Date.now().toString(36)}`;
if (!['slot', 'capture'].includes(MODE)) {
  console.error(`Usage: node invoke.mjs [slot|capture]`);
  process.exit(2);
}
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
console.log(`dispatching ${INVOCATION_COUNT} simultaneous invocations (mode: ${MODE})`);
const results = await Promise.all(
  Array.from({ length: INVOCATION_COUNT }, (_, idx) =>
    invokeOnce({ invocationId: `inv-${idx}`, idx, role: 'test', mode: MODE, runId: RUN_ID })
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
// union across observations is authoritative.
const annotationsPerSubsegment = new Map();
for (const result of results) {
  for (const subsegment of result.subsegments) {
    const annotations =
      annotationsPerSubsegment.get(subsegment.subsegmentId) ?? new Set();
    for (const { key } of subsegment.invocationAnnotations) {
      annotations.add(key);
    }
    annotationsPerSubsegment.set(subsegment.subsegmentId, annotations);
  }
}

// The invariant: every invocation's annotation on exactly one subsegment
// (its own), at most one annotation per subsegment, none lost
const violations = [];
const seen = new Set();
for (const [subsegmentId, annotations] of annotationsPerSubsegment) {
  if (annotations.size > 1) {
    violations.push(
      `subsegment ${subsegmentId.slice(0, 8)} carries ${annotations.size} different invocations' annotations: ${[...annotations].join(', ')}`
    );
  }
  for (const key of annotations) {
    if (seen.has(key)) {
      violations.push(`annotation ${key} appears on more than one subsegment`);
    }
    seen.add(key);
  }
}
const missing = Array.from({ length: INVOCATION_COUNT }, (_, i) => `${RUN_ID}_${i}`)
  .filter((key) => !seen.has(key));
if (missing.length > 0) {
  violations.push(`annotations lost entirely (never landed on any subsegment): ${missing.join(', ')}`);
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
