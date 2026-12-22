import assert from "node:assert/strict";
import { test } from "node:test";
import { initial, transition, resultText, type State } from "./version-check.ts";
import * as notice from "./update.ts";

const installed = { version: "0.2.0", build: "dpl_operating" };
const fresh = transition(initial, { type: "received", release: installed, at: 1000 });

test("only a successful build match earns Up to date, and errors remove it", () => {
  const states: State[] = [initial, { status: "checking" }, { status: "failed" }, fresh];
  for (const state of states) {
    for (const type of ["failed", "cancel", "check"] as const) {
      const next = transition(state, { type });
      const status = resultText(next, installed, "current");
      assert.doesNotMatch(status, /Up to date/);
      if (type === "failed") assert.match(status, /Couldn’t check/);
      if (type === "check") assert.match(status, /Checking/);
    }
    for (const build of [installed.build, "dpl_new-build"]) {
      for (const version of [installed.version, "0.3.0", undefined]) {
        const result = transition(state, { type: "received", release: { build, version }, at: 1000 });
        const text = resultText(result, installed, "available");
        assert.equal(text.includes("Up to date"), build === installed.build);
        if (build !== installed.build) {
          assert.match(
            text,
            version === "0.3.0" ? /Version 0.3.0 available/ : /Build w-build available/,
          );
        }
      }
    }
  }
});

test("Later is respected until the user checks again, including a build-only release", () => {
  const event = { type: "checked" as const, current: installed.build, build: "dpl_update" };
  const available = notice.transition(notice.initial, event);
  const later = notice.transition(available, { type: "later" });
  assert.equal(notice.transition(later, event), later);
  assert.deepEqual(notice.transition(later, { ...event, manual: true }), available);
  assert.equal(
    notice.transition(later, { ...event, build: installed.build, manual: true }),
    notice.initial,
  );
});
