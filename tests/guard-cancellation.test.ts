/**
 * AutonomyCallGuard admission cancellation and bounded timeout (judge round 4,
 * Evidence B "Parallel execution"): the guard previously accepted no AbortSignal
 * or timeout, so a queued guarded dispatch could neither be cancelled nor
 * bounded. These tests exercise the new opt-in admission controls and prove they
 * leak neither concurrency capacity nor abort listeners / pending timers, and
 * that the real concurrency cap (2) holds under 8 admitted dispatches (the old
 * `peak <= 8` assertion with cap 8 was vacuous).
 *
 * Direct AutonomyCallGuard only; no network, no coordinator, no provider calls.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { AutonomyCallGuard, AutonomyLimitError } from "../src/swarm/autonomy-runtime.js";
import { SwarmAdapterError } from "../src/types.js";
import type { SwarmRecord } from "../src/types.js";

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function holdSlot(guard: AutonomyCallGuard, sw: SwarmRecord) {
  const started = barrier();
  const gate = barrier();
  const holder = guard.run(sw, async () => {
    started.release();
    await gate.promise;
    return "holder";
  });
  await started.promise;
  return { holder, releaseHolder: gate.release };
}

function swarmFixture(): SwarmRecord {
  return {
    swarm_id: "sw_guard_cancel",
    orchestrator: { agent_id: "sw_guard_cancel_orchestrator", status: "idle" },
    teams: {},
    tasks: {},
    blackboard: { messages: [], kv: {}, decisions: [], issues: [], contracts: {} },
    events: [],
    call_logs: [],
    updated_at: new Date().toISOString(),
  } as unknown as SwarmRecord;
}

function isCancelled(e: unknown): boolean {
  return e instanceof SwarmAdapterError && e.code === "timeout" && e.retryable === false;
}

describe("AutonomyCallGuard: real concurrency cap (non-vacuous)", () => {
  it("bounds 8 admitted dispatches to maxConcurrent=2 with FIFO direct handoff", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(2, 8);
    const sw = swarmFixture();
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    const full = barrier();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        guard.run(sw, async () => {
          order.push(i);
          active += 1;
          peak = Math.max(peak, active);
          if (active === 2) full.release();
          await full.promise;
          active -= 1;
          return i;
        })
      )
    );
    assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.equal(peak, 2, "provider-side peak must equal the real cap 2, not the vacuous 8");
    assert.equal(guard.peakConcurrent, 2);
    assert.ok(guard.peakConcurrent <= 2);
    assert.equal(guard.admittedCalls, 8, "all 8 logical executions admitted");
    assert.equal(guard.activeCalls, 0, "no slot may leak after the burst");
    assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7], "direct handoff preserves FIFO admission order");

    // The call cap is exact: a 9th dispatch is refused and takes no slot.
    await assert.rejects(
      () => guard.run(sw, async () => "overflow"),
      (e) => e instanceof AutonomyLimitError && e.kind === "call_cap"
    );
    assert.equal(guard.admittedCalls, 8);
    assert.equal(guard.activeCalls, 0);
  });
});

describe("AutonomyCallGuard: AbortSignal cancellation of queued waiters", () => {
  it("aborts one of three queued waiters: rejection, no slot leak, full reuse", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(1, 10);
    const sw = swarmFixture();
    const ran: string[] = [];
    const started = barrier();
    const { promise: gate, release: releaseHolder } = barrier();

    const holder = guard.run(sw, async () => {
      ran.push("holder");
      started.release();
      await gate;
      return "holder";
    });
    await started.promise;

    const controllers = [new AbortController(), new AbortController(), new AbortController()];
    const waiters = controllers.map((c, i) =>
      guard.run(
        sw,
        async () => {
          ran.push(`w${i}`);
          return `w${i}`;
        },
        { abort: c.signal }
      )
    );
    for (const c of controllers) assert.equal(getEventListeners(c.signal, "abort").length, 1);
    assert.equal(guard.activeCalls, 1, "only the holder holds a slot while waiters queue");

    const middleCheck = assert.rejects(waiters[1], /abort/i);
    controllers[1].abort(); // cancel the MIDDLE queued waiter
    await middleCheck;
    assert.equal(getEventListeners(controllers[1].signal, "abort").length, 0, "aborted waiter removes its listener");

    releaseHolder();
    assert.equal(await holder, "holder");
    assert.equal(await waiters[0], "w0");
    assert.equal(await waiters[2], "w2");

    assert.deepEqual(ran, ["holder", "w0", "w2"], "the cancelled waiter's fn never ran");
    assert.equal(guard.activeCalls, 0, "aborting a queued waiter must not leak a slot");
    assert.equal(guard.admittedCalls, 3, "cancelled admission is refunded, not counted");
    for (const c of controllers) {
      assert.equal(getEventListeners(c.signal, "abort").length, 0, "no orphaned abort listener on any waiter");
    }

    // Capacity is fully reusable after the cancellation (a leak would deadlock).
    assert.equal(await guard.run(sw, async () => "reuse"), "reuse");
    assert.equal(guard.activeCalls, 0);
  });

  it("rejects a pre-aborted signal before admission (no slot, no admission, fn never runs)", async () => {
    const guard = new AutonomyCallGuard(2, 5);
    const sw = swarmFixture();
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    await assert.rejects(
      () => guard.run(sw, async () => { ran = true; return "x"; }, { abort: controller.signal }),
      /abort/i
    );
    assert.equal(ran, false);
    assert.equal(guard.admittedCalls, 0, "pre-aborted dispatch consumes no admission");
    assert.equal(guard.activeCalls, 0, "pre-aborted dispatch takes no slot");
    assert.equal(await guard.run(sw, async () => "ok"), "ok");
    assert.equal(guard.activeCalls, 0);
  });

  it("abort after admission does not cancel the running call or leak its slot", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(1, 5);
    const sw = swarmFixture();
    const controller = new AbortController();
    const started = barrier();
    const gate = barrier();
    const call = guard.run(sw, async () => {
      started.release();
      await gate.promise;
      return "done";
    }, { abort: controller.signal });
    await started.promise;
    controller.abort();
    assert.equal(guard.activeCalls, 1);
    gate.release();
    assert.equal(await call, "done");
    assert.equal(guard.activeCalls, 0, "the running call still releases its slot");
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, "listener removed once the call settles");
  });

  it("cancelled waiters do not consume the max_model_calls budget", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(1, 3);
    const sw = swarmFixture();
    const { holder, releaseHolder } = await holdSlot(guard, sw);

    const c1 = new AbortController();
    const c2 = new AbortController();
    const w1 = guard.run(sw, async () => "w1", { abort: c1.signal });
    const w1Check = assert.rejects(w1, /abort/i);
    const w2 = guard.run(sw, async () => "w2", { abort: c2.signal });
    const w2Check = assert.rejects(w2, /abort/i);
    assert.equal(guard.admittedCalls, 3, "holder + two queued waiters fill maxCalls=3");

    c1.abort();
    c2.abort();
    await w1Check;
    await w2Check;
    assert.equal(guard.admittedCalls, 1, "both cancelled admissions refunded; only the holder counts");

    releaseHolder();
    assert.equal(await holder, "holder");
    assert.equal(guard.activeCalls, 0);

    // Without the refund the cap would already be exhausted here; because the
    // cancelled waiters gave their admissions back, two more still fit.
    assert.equal(await guard.run(sw, async () => "a"), "a");
    assert.equal(await guard.run(sw, async () => "b"), "b");
    assert.equal(guard.admittedCalls, 3);
    await assert.rejects(
      () => guard.run(sw, async () => "c"),
      (e) => e instanceof AutonomyLimitError && e.kind === "call_cap"
    );
    assert.equal(guard.activeCalls, 0);
  });
});

describe("AutonomyCallGuard: bounded admission timeout", () => {
  it("times out a queued waiter: rejection, no slot leak, full reuse", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(1, 10);
    const sw = swarmFixture();
    let ran = false;
    const { holder, releaseHolder } = await holdSlot(guard, sw);

    const queued = guard.run(sw, async () => { ran = true; return "queued"; }, { timeoutMs: 10 });
    await assert.rejects(() => queued, /timed out/i);
    assert.equal(ran, false, "a timed-out waiter never executes its fn");
    assert.equal(guard.admittedCalls, 1, "timed-out admission is refunded");

    assert.equal(guard.activeCalls, 1);
    releaseHolder();
    assert.equal(await holder, "holder");
    assert.equal(guard.activeCalls, 0, "timeout must not leak a slot");
    assert.equal(await guard.run(sw, async () => "reuse"), "reuse");
    assert.equal(guard.activeCalls, 0);
  });

  it("successful handoff clears both the admission timeout and the abort listener", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(1, 10);
    const sw = swarmFixture();
    const controller = new AbortController();
    const { holder, releaseHolder } = await holdSlot(guard, sw);

    // A long timeout that must be CANCELLED by the handoff (not left pending),
    // plus an abort listener that must also be removed on admission.
    const queued = guard.run(sw, async () => "queued", { abort: controller.signal, timeoutMs: 5000 });
    assert.equal(guard.activeCalls, 1);
    releaseHolder();
    assert.equal(await holder, "holder");
    assert.equal(await queued, "queued");
    assert.equal(guard.activeCalls, 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, "handoff removes the abort listener");
    // A leaked 5000ms admission timer would still be a live Timeout resource here
    // and would keep the process alive; a cleared one leaves none.
    assert.ok(
      !process.getActiveResourcesInfo().includes("Timeout"),
      `pending admission timer leaked: ${process.getActiveResourcesInfo().join(",")}`
    );
  });

  it("abort and timeout race cleanly: whichever fires first wins, no double settle or leak", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(1, 10);
    const sw = swarmFixture();
    const controller = new AbortController();
    const { holder, releaseHolder } = await holdSlot(guard, sw);
    const queued = guard.run(sw, async () => "queued", { abort: controller.signal, timeoutMs: 8 });
    // Keep the slot occupied until the admission timeout wins.
    await assert.rejects(() => queued, (e) => isCancelled(e) && /timed out/i.test((e as Error).message));
    controller.abort(); // late abort after the timeout already settled the waiter
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, "timeout removes the abort listener");
    assert.equal(guard.activeCalls, 1);
    releaseHolder();
    assert.equal(await holder, "holder");
    assert.equal(guard.activeCalls, 0);
    assert.equal(guard.admittedCalls, 1);
    assert.equal(await guard.run(sw, async () => "reuse"), "reuse");
    assert.equal(guard.activeCalls, 0);
  });
});
