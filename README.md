# aws-xray-sdk-node: shared CLS context misattributes segment writes under Lambda Managed Instances concurrency

Minimal, deployable reproduction of a cross-invocation data-attribution bug in
`aws-xray-sdk-core`'s Lambda-mode context management, triggered when multiple
invocations are multiplexed into the same execution environment (Lambda
Managed Instances with `perExecutionEnvironmentMaxConcurrency > 1`).

Uses only `aws-xray-sdk-core` — no wrappers, no third-party instrumentation.

## The bug

In Lambda mode the SDK creates **one** CLS context for the whole process at
init (`namespace.enter(namespace.createContext())` in `lib/env/aws_lambda.js`)
and never creates another. `setSegment()` therefore writes the active segment
into a single process-wide slot shared by all concurrent invocations.

Anything using the SDK's documented segment-management pattern for code that
cannot wrap the whole invocation in a callback —

```js
const facade = AWSXRay.getSegment();
const subsegment = facade.addNewSubsegment('## handler');
AWSXRay.setSegment(subsegment);
// ... invocation work: annotations, metadata, downstream calls ...
subsegment.close();
AWSXRay.setSegment(facade);
```

— breaks as soon as two invocations overlap in one environment: invocation B's
`setSegment()` overwrites the slot while invocation A is still in flight, so
A's subsequent `getSegment()`-based writes (annotations, metadata, errors,
downstream-call subsegments) land on **B's** subsegment. Under multi-tenant
traffic this attaches one request's data to another request's trace.

`captureAsyncFunc()` is not affected *when it can wrap the entire unit of
work*: it runs its callback inside `namespace.run()`, giving it a nested CLS
context. This repro includes that as a passing control — the isolation
mechanism exists in the SDK; it just isn't applied per-invocation in Lambda
mode, and integrations structured around lifecycle hooks (e.g. middleware
with separate before/after phases) cannot apply it themselves.

## Repro design

- **Deterministic overlap, not timing luck**: the capacity provider's fleet is
  capped at the service minimum (12 vCPU, single AZ) and 30 invocations are
  dispatched simultaneously, forcing the scheduler to multiplex the overflow
  into busy environments. Each invocation then blocks inside the handler until
  a second invocation is observed in flight in the same environment (via a
  module-scoped barrier), or times out reporting it stayed alone. Annotations
  are written only after the overlap — inside the window where a peer has
  already overwritten the shared slot.
- **Ground truth below the code under test**: the handler patches
  `addNewSubsegment` on the SDK prototypes at init to keep a live reference to
  every handler subsegment created in its environment, and returns each
  subsegment's annotation contents in the response payload. Attribution is
  asserted from these objects directly — the context-resolution machinery
  whose correctness is in question plays no part in the measurement, and
  nothing depends on trace delivery to X-Ray.
- **One variable**: `slot` mode (shared-slot pattern above) and `capture` mode
  (`captureAsyncFunc`) run the identical barrier, annotation, and assertion
  path — only the segment-management primitive differs.

## Running it

Requires: Node.js >= 22, AWS credentials, a region with Lambda Managed
Instances support, CDK bootstrapped.

```sh
npm install
npm run deploy     # VPC + capacity provider + function (~6 minutes)
npm run repro      # slot mode — FAILS: cross-attribution + silent loss
npm run repro:gap  # slot mode with an event-loop yield before close — FAILS: pure cross-attribution
npm run control    # capture mode — PASSES: captureAsyncFunc isolates correctly
npm run destroy
```

## Expected output

`npm run repro` (the bug — both symptoms):

```
initialization type: lambda-managed-instances
24 execution environments, 12/30 invocations observed a concurrent peer

FAIL: annotations misattributed across concurrent invocations
  - cross-attribution: annotation written by inv-0 landed on the subsegment opened by inv-26 (b7b07179)
  - cross-attribution: annotation written by inv-10 landed on the subsegment opened by inv-15 (f96d0c55)
  - cross-attribution: annotation written by inv-12 landed on the subsegment opened by inv-19 (9d41d37d)
  ...
  - loss: annotations from inv-15, inv-19, inv-26, ... never landed on any subsegment
```

The two symptoms are the same root cause caught at different moments in the
interleaving. When invocation A resumes while B's subsegment still occupies
the shared slot, A's annotation lands on **B's** subsegment
(*cross-attribution*). When A resumes after B has already closed and restored
the facade, A's `getSegment()` resolves to the facade — whose mutating
methods are no-op stubs in Lambda mode — and the annotation is silently
dropped (*loss*). Note the pairing in the output above: the invocations whose
own annotations were lost (inv-15, inv-19, inv-26, ...) are exactly the ones
whose subsegments received someone else's annotation — B's subsegment got A's
data, and B's own write then hit the facade.

`npm run repro:gap` (same bug, teardown deferred by one event-loop turn, as
any integration whose close runs in a later lifecycle phase — middleware
after-hooks, `finally` blocks behind an `await` — behaves):

```
FAIL: annotations misattributed across concurrent invocations
  - cross-attribution: annotation written by inv-0 landed on the subsegment opened by inv-27 (230f3d9b)
  - cross-attribution: annotation written by inv-1 landed on the subsegment opened by inv-19 (e0953dbe)
  ...
```

With the gap, overlapped pairs annotate before either closes, so the symptom
is pure cross-attribution — one invocation's data written into another
invocation's trace, with no warning and no loss to make it noticeable.

`npm run control` (the SDK's own isolation primitive, applied per invocation):

```
PASS: all 30 invocations' annotations landed on exactly the subsegment their own invocation opened
```

## Suggested direction

The Lambda runtime now exposes invocation-scoped storage
(`globalThis.awslambda.InvokeStore`, backed by `AsyncLocalStorage` under
`AWS_LAMBDA_MAX_CONCURRENCY`) that wraps the entire invocation before any user
code runs. Storing the active segment there in Lambda mode — instead of in the
single process-wide CLS context — would isolate invocations for exactly the
integrations that cannot use `captureAsyncFunc`, without any API change.
Downstream, this mechanism has been validated on real LMI deployments (see
aws-powertools/powertools-lambda-typescript#5446, which applies it at the
wrapper layer as a stopgap — but SDK-internal consumers such as the AWS client
patchers resolve their parents through `contextUtils.resolveSegment()` and can
only be fixed inside the SDK).
