import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import AWSXRay from 'aws-xray-sdk-core';

const { Segment, Subsegment } = AWSXRay;

// Module scope: identifies the execution environment across invocations
const executionEnvId = randomUUID();

// Ground truth for annotation attribution, independent of the context
// machinery under test: record every handler subsegment created in this
// environment, in creation order, by patching the SDK prototypes and keeping
// live references. `annotations` is not part of the SDK's public type but is
// where addAnnotation() writes.
const trackedSubsegments = [];
for (const proto of [Segment.prototype, Subsegment.prototype]) {
  const original = proto.addNewSubsegment;
  proto.addNewSubsegment = function (name) {
    const subsegment = original.call(this, name);
    if (name.startsWith('## ')) {
      trackedSubsegments.push({
        subsegmentId: randomUUID(),
        ref: subsegment,
        openedBy: null,
        runId: null,
      });
    }
    return subsegment;
  };
}

// Ownership ground truth: each invocation claims the subsegment it opened,
// by object identity, immediately after creating it — before any context
// resolution is involved. This lets the invoke script assert not just "one
// annotation per subsegment" but "each annotation is on the subsegment its
// own invocation opened".
const claimSubsegment = (subsegment, event) => {
  const tracked = trackedSubsegments.find((t) => t.ref === subsegment);
  if (tracked) {
    tracked.openedBy = event.invocationId;
    tracked.runId = event.runId;
  }
};

// The SDK reports missing/facade-segment problems via its logger and
// console; capture warnings so lost annotations are diagnosable from the
// response payload
const capturedWarnings = [];
const originalWarn = console.warn.bind(console);
console.warn = (...args) => {
  capturedWarnings.push(args.map(String).join(' '));
  originalWarn(...args);
};

// Invocations multiplexed into the same execution environment share this
// module-scoped state, which lets us prove a genuine overlap: every
// invocation blocks until a second invocation is in flight in the same
// environment (or times out reporting that it stayed alone)
let inFlight = 0;
let barrier = Promise.withResolvers();

const awaitPeer = async () => {
  inFlight++;
  if (inFlight >= 2) {
    barrier.resolve();
  }
  const sawPeer = await Promise.race([
    barrier.promise.then(() => true),
    setTimeout(15_000, false),
  ]);
  inFlight--;
  if (inFlight === 0) {
    barrier = Promise.withResolvers();
  }
  return sawPeer;
};

/**
 * mode: 'slot'
 *
 * The SDK's documented segment-management pattern for anything that cannot
 * wrap the whole invocation in a callback (middleware-style integrations):
 * open a subsegment, make it active with setSegment(), restore the parent
 * when done. In Lambda mode the SDK holds the active segment in a single
 * process-wide CLS context created once at init, so setSegment() writes to
 * a slot shared by every concurrent invocation in the environment.
 */
const runSlotMode = async (event) => {
  const facade = AWSXRay.getSegment();
  const subsegment = facade.addNewSubsegment(`## handler`);
  // Ownership ground truth: this invocation opened THIS subsegment, recorded
  // outside the context machinery under test
  claimSubsegment(subsegment, event);
  AWSXRay.setSegment(subsegment);

  const sawPeer = event.role === 'test' ? await awaitPeer() : false;

  // Annotate via the SDK's context resolution, exactly as instrumented code
  // does. By now an overlapping invocation's setSegment() has overwritten
  // the shared slot, so this resolves to WHICHEVER subsegment was set last,
  // not necessarily our own.
  if (event.role === 'test') {
    const active = AWSXRay.getSegment();
    active.addAnnotation(`${event.runId}_${event.idx}`, event.invocationId);
  }

  // gapped variant: yield the event loop between annotate and close, as any
  // integration whose teardown runs in a later lifecycle phase (middleware
  // after-hooks, finally blocks behind an await) does. This keeps our
  // subsegment in the slot long enough for an overlapping invocation to
  // annotate it, surfacing the cross-attribution symptom rather than the
  // silent-drop one.
  if (event.gap) {
    await setTimeout(0);
  }

  subsegment.close();
  AWSXRay.setSegment(facade);

  return sawPeer;
};

/**
 * mode: 'capture'
 *
 * The SDK's own callback-scoped primitive: captureAsyncFunc() runs the
 * callback inside namespace.run(), giving it a nested CLS context. Because
 * every async resource the callback creates is created while that context
 * is active, the whole chain resolves to the right subsegment. This is the
 * control demonstrating the isolation mechanism the SDK already has — it
 * just cannot be applied by integrations that don't control the full
 * invocation callback.
 */
const runCaptureMode = (event) =>
  new Promise((resolve, reject) => {
    AWSXRay.captureAsyncFunc('## handler', async (subsegment) => {
      try {
        claimSubsegment(subsegment, event);
        const sawPeer = event.role === 'test' ? await awaitPeer() : false;
        if (event.role === 'test') {
          const active = AWSXRay.getSegment();
          active.addAnnotation(`${event.runId}_${event.idx}`, event.invocationId);
        }
        subsegment.close();
        resolve(sawPeer);
      } catch (error) {
        subsegment.close(error);
        reject(error);
      }
    });
  });

export const handler = async (event) => {
  const sawPeer =
    event.mode === 'capture'
      ? await runCaptureMode(event)
      : await runSlotMode(event);

  return {
    invocationId: event.invocationId,
    executionEnvId,
    sawPeer,
    initializationType: process.env.AWS_LAMBDA_INITIALIZATION_TYPE ?? 'unset',
    maxConcurrency: process.env.AWS_LAMBDA_MAX_CONCURRENCY ?? 'unset',
    warnings: capturedWarnings.slice(),
    // Snapshot of every handler subsegment created in this environment so
    // far and the invocation annotations it carries; the invoke script
    // unions the snapshots into an attribution map
    subsegments: trackedSubsegments
      .filter((t) => t.runId === event.runId)
      .map(({ subsegmentId, ref, openedBy }) => ({
        subsegmentId,
        openedBy,
        invocationAnnotations: Object.entries(ref.annotations ?? {})
          .filter(([key]) => key.startsWith(event.runId))
          .map(([key, value]) => ({ key, value: String(value) })),
        isClosed: ref.isClosed(),
      })),
  };
};
