import assert from "node:assert/strict";
import { test } from "node:test";
import { initial, transition, updateBlocker, validBuild, type State } from "./update.ts";

test("a new build prompts once, Later suppresses that build and rollback clears it", () => {
  const event = { type: "checked" as const, build: "dpl_next", current: "dpl_current" };
  const offered = transition(initial, event);
  assert.equal(offered.status, "available");
  const later = transition(offered, { type: "later" });
  assert.equal(later.status, "later");
  assert.equal(transition(later, event), later);
  assert.equal(transition(later, { ...event, build: "dpl_next2" }).status, "available");
  for (const state of [initial, offered, later, transition(offered, { type: "verify" })]) {
    assert.equal(transition(state, { ...event, build: event.current }), initial);
    assert.equal(transition(state, { ...event, build: "" }), state);
  }
  for (const bad of [true, null, {}, false, 42, "", "/login", "evil.com/", "bad build", "x".repeat(129)])
    assert(!validBuild(bad));
});

test("only a deliberate tap while available starts verification", () => {
  const states: State[] = [
    initial,
    { status: "available", build: "2" },
    { status: "verifying", build: "2" },
    { status: "later", build: "2" },
  ];
  for (const state of states) {
    const next = transition(state, { type: "verify" });
    if (state.status === "available") assert.equal(next.status, "verifying");
    else assert.equal(next, state);
    if (state.status === "verifying") {
      assert.equal(transition(state, { type: "interrupted" }).status, "available");
    }
    const failure = transition(state, { type: "blocked", message: "No connection" });
    if (state.status === "verifying") assert.equal(failure.status, "available");
    if (state.status === "later" || state.status === "current") assert.equal(failure, state);
  }
});

test("every combination of draft, pending edits, sync, dialog and live or paused timer prevents reload", () => {
  for (const timer of ["idle", "running", "paused"] as const) {
    for (let mask = 0; mask < 16; mask++) {
      const issue = updateBlocker({
        timer,
        pending: !!(mask & 1),
        syncing: !!(mask & 2),
        dialog: !!(mask & 4),
        draft: mask & 8 ? "task" : undefined,
      });
      assert.equal(Boolean(issue), mask !== 0 || timer !== "idle");
    }
  }
});
