import { test } from "node:test";
import assert from "node:assert/strict";
import * as prompts from "./prompts.ts";
import * as details from "./details.ts";
import * as sync from "./sync.ts";
import * as timer from "./timer.ts";

// The reference model represents outstanding requests as independent bits.
// Checking the initial state and closure for every bitset and event covers any trace.
test("every prompt transition presents exactly the highest-priority requester", () => {
  const order = [
    "syncReview",
    "todaySwap",
    "missedPlan",
    "overdueReview",
    "deadlineReminder",
    "updateNotice",
    "installPrompt",
  ] as const;
  assert.deepEqual(prompts.PROMPT_ORDER, order);
  function model(mask: number): prompts.PromptQueue {
    const [id, ...waiting] = order.filter((_, i) => mask & (1 << i));
    return id ? { status: "showing", id, waiting } : { status: "idle" };
  }
  assert.deepEqual(prompts.initial, model(0));
  for (let mask = 0; mask < 1 << order.length; mask++) {
    for (const [index, id] of order.entries()) {
      const bit = 1 << index;
      for (const type of ["request", "release"] as const) {
        const next = prompts.transition(model(mask), { type, id });
        const expected = model(type === "request" ? mask | bit : mask & ~bit);
        assert.deepEqual(next, expected);
        assert.equal(
          order.filter((p) => prompts.isShowing(next, p)).length,
          expected.status === "idle" ? 0 : 1,
        );
      }
    }
  }
});

test("every panel transition preserves first use and idempotent open/close", () => {
  assert.equal(details.initial.status, "unopened");
  for (const status of ["unopened", "open", "closed"] as const) {
    const opened = details.transition({ status }, { type: "open" });
    assert.equal(opened.status, "open");
    assert.equal(details.transition(opened, { type: "open" }), opened);
    const closed = details.transition({ status }, { type: "close" });
    assert.equal(closed.status, status === "unopened" ? "unopened" : "closed");
    assert.equal(details.transition(closed, { type: "close" }), closed);
  }
});

test("all reachable sync states preserve review, pull and sign-out precedence", () => {
  const pending = { cloudTasks: [], localTasks: [], unsyncedIds: ["edit"], deletedIds: ["gone"] };
  const failures = ["auth", "data", "network", "unavailable"].map(
    (reason) => ({ ok: false, reason, message: "fixture" }) as sync.SyncFailure,
  );
  const events: sync.SyncEvent[] = [
    { type: "disabled" },
    { type: "signedOut" },
    { type: "reviewNeeded", pending },
    { type: "reviewChanged", pending },
    { type: "saveStarted" },
    { type: "reviewResolved" },
  ];
  for (const outcome of failures) events.push({ type: "saveFailed", pending, outcome });
  for (const by of ["sync", "background"] as const) {
    events.push({ type: "started", by });
    for (const outcome of [...failures, { ok: true } as const])
      events.push({ type: "settled", by, outcome });
  }
  // Data payloads never participate in a transition guard. The state key
  // keeps the discriminant, connection owner and review lock.
  const key = (state: sync.SyncState) => {
    if (state.status === "connecting") return state.by;
    if (state.status === "needsReview" && state.saving) return "saving";
    return state.status;
  };
  const seen = new Set<string>();
  const queue = [sync.initial(false), sync.initial(true)];
  for (const state of queue) {
    if (seen.has(key(state))) continue;
    seen.add(key(state));
    for (const event of events) {
      const next = sync.transition(state, event);
      queue.push(next);
      if (state.status === "disabled") assert.equal(next, state);
      if (event.type === "disabled") assert.equal(next.status, "disabled");
      if (
        state.status === "needsReview" &&
        !["disabled", "signedOut", "reviewResolved"].includes(event.type)
      ) {
        assert.equal(next.status, "needsReview");
        assert.equal(sync.pendingReviewOf(next), pending);
        if (event.type === "settled" || event.type === "started") assert.equal(next, state);
      }
      if (event.type !== "settled") continue;
      if (
        state.status === "signedOut" ||
        state.status === "disabled" ||
        state.status === "needsReview" ||
        sync.isSyncRunning(state) !== (event.by === "sync")
      ) {
        assert.equal(next, state);
      } else if (event.outcome.ok) {
        assert.equal(next.status, "synced");
      } else {
        const offline = ["network", "unavailable"].includes(event.outcome.reason);
        assert.equal(next.status, offline ? "offline" : "error");
      }
    }
  }
  assert.equal(seen.size, 10);
});

test("timer time is independent of observer count, pause length and late wake-up", () => {
  for (const mode of timer.TIMER_MODES) {
    const idle = timer.transition(timer.initial, { type: "switch", mode });
    const duration = timer.TIMER_DURATIONS[mode] * 1000;
    for (const offset of [0, 1, 999, 1000, 1001, duration - 1, duration, duration + 1, 86400000]) {
      const start = 1_800_000_000_000;
      const running = timer.transition(idle, { type: "start", now: start });
      const now = start + offset;
      for (let i = 0; i < 10; i++) {
        assert.equal(
          timer.secondsLeft(running, now),
          Math.max(0, Math.ceil((duration - offset) / 1000)),
        );
      }
      const paused = timer.transition(running, { type: "pause", now });
      if (offset >= duration) {
        assert.equal(paused, running);
        for (const nextMode of timer.TIMER_MODES) {
          const event = { type: "complete", now, nextMode } as const;
          const completed = timer.transition(running, event);
          assert.equal(completed.status, "idle");
          assert.equal(completed.mode, nextMode);
          assert.equal(timer.transition(completed, event), completed);
        }
      } else {
        for (const delay of [0, 999, 86400000]) {
          const resumed = timer.transition(paused, { type: "start", now: now + delay });
          assert.equal(timer.remainingMs(resumed, now + delay), duration - offset);
        }
      }
    }
  }
});
