import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { remote } from "./cloud-fixture.mjs";
import { dailyFocus, pendingChanges, readerLabel } from "../src/lib/daily-focus.ts";

// Exercise the actual Zustand store in two clients. Redirect only cloud I/O.
// No session, credential, filesystem storage or Supabase connection is used.
registerHooks({
  resolve(specifier, context, resolve) {
    if (specifier === "./cloud-sync" || specifier.startsWith("@/lib/")) {
      const path = specifier === "./cloud-sync" ? "./cloud-fixture.mjs" : "../src/" + specifier.slice(2) + ".ts";
      return { url: new URL(path, import.meta.url).href, shortCircuit: true };
    }
    return resolve(specifier, context);
  },
});
Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: () => null, setItem() {}, removeItem() {} }, configurable: true,
});

const today = "2026-12-12";
const task = { id: "a", title: "Chosen task", status: "Not Started", priority: "High", isToday: true,
  deadline: today, recurrence: "none", order: 1, category: "General", subtasks: [], pomodorosLogged: 0 };

test("only user-picked work is counted, with date order and explicit focus respected", () => {
  const tasks = [
    { ...task, id: "later", deadline: "2026-12-15", isEvening: true },
    { ...task, id: "backlog", isToday: false, deadline: "2025-12-15" },
    { ...task, id: "inbox", status: "Inbox" },
    { ...task, id: "finished", status: "Done" },
    { ...task, id: "unknown", deadline: "2026-02-31" },
    task,
  ];
  const plan = dailyFocus(tasks, null, today);
  assert.deepEqual([plan.count, plan.done, plan.daytime, plan.evening], [4, 1, 2, 1]);
  assert.equal(plan.next.id, "a");
  assert.equal(plan.dueText, "Due today");
  assert.equal(dailyFocus(tasks, "later", today).next.id, "later");
  assert.equal(dailyFocus(tasks, "finished", today).next.id, "a");
  assert.equal(dailyFocus([], null, today).next, null);
  assert.match(dailyFocus([task], null, "2026-12-13").dueText, /Overdue/);
});

test("pause, complete offline, reconnect twice and check a second client without duplicate credit", async () => {
  const { useProdStore: first } = await import("../src/store/use-prod-store.ts?first");
  const { useProdStore: second } = await import("../src/store/use-prod-store.ts?second");
  remote.tasks = [task];
  const prior = { sessions: 2, tasksDone: 4, points: 7 };
  first.setState({ tasks: [task], history: { "2001-01-01": prior } });
  const read = first.getState;
  read().setActiveTask(task.id);
  read().startTimer();
  read().pauseTimer();
  const paused = read().timer;
  assert.equal(paused.status, "paused");
  read().completeTask(task.id);
  read().completeTask(task.id);
  await read().forceSync();
  assert.equal(read().sync.status, "offline");
  assert.equal(read().lastSyncAt, null);
  assert.equal(pendingChanges(read().unsyncedTaskIds, [], []), 1);
  remote.online = true;
  await read().forceSync();
  assert.equal(read().sync.status, "needsReview");
  await read().applyPendingSync();
  await read().forceSync();
  await second.getState().forceSync();
  assert.equal(read().sync.status, "synced");
  assert.ok(read().lastSyncAt > 0);
  assert.equal(read().unsyncedTaskIds.length, 0);
  assert.equal(remote.writes, 1);
  assert.equal(dailyFocus(second.getState().tasks, null, today).done, 1);
  assert.deepEqual(read().history["2001-01-01"], prior);
  assert.equal(Object.values(read().history).reduce((sum, day) => sum + day.tasksDone, 0), 5);
  assert.deepEqual(read().timer, paused);
  read().clearLocalData();
  assert.equal(read().lastSyncAt, null);
  assert.equal(read().timer.status, "idle");
  assert.deepEqual(read().tasks, []);
  assert.deepEqual(read().history, {});
  read().syncEvent({ type: "settled", by: "background", outcome: { ok: true } });
  assert.equal(read().lastSyncAt, null);
});

test("a server without Astra read tracking is distinct from denied access or a failed request", () => {
  const now = Date.now();
  const oldServer = "Read times aren't set up yet";
  assert.equal(readerLabel({ active: true }, now), oldServer);
  for (const code of ["PGRST202", "42883", "42703"]) {
    assert.equal(readerLabel(null, now, code), oldServer);
  }
  for (const code of ["42501", "PGRST301", "", "unexpected"]) {
    assert.equal(readerLabel({ active: true, last_read_at: null }, now, code), "Unavailable");
  }
  assert.equal(readerLabel({ active: false }, now), "Access off");
  assert.equal(readerLabel({ active: true, last_read_at: "invalid" }, now), "Unavailable");
});

test("an Astra read is distinct from sync and unavailable or revoked access", () => {
  const now = Date.parse("2026-12-12T08:00:00Z");
  const read = { active: true, last_read_at: new Date(now).toISOString() };
  assert.equal(readerLabel(null, now), "Unavailable");
  assert.equal(readerLabel({ ...read, active: false }, now), "Access off");
  assert.equal(readerLabel({ ...read, last_read_at: null }, now), "No recorded read");
  assert.match(readerLabel(read, now + 86_400_000), /Refresh briefing/);
  assert.doesNotMatch(readerLabel(read, now), /Refresh briefing/);
});

test("a delayed old-account pull cannot replace a new workspace after sign-out", async () => {
  const { useProdStore: store } = await import("../src/store/use-prod-store.ts?switch");
  const read = store.getState;
  const firstRead = Promise.withResolvers();
  const release = Promise.withResolvers();
  remote.tasks = [task];
  remote.online = true;
  remote.hold = () => { firstRead.resolve(); return release.promise; };
  const oldPull = read().forceSync();
  await firstRead.promise;
  read().clearLocalData();
  remote.hold = null;
  remote.tasks = [{ ...task, id: "other", title: "Other workspace" }];
  await read().forceSync();
  const fresh = read().lastSyncAt;
  release.resolve();
  await oldPull;
  assert.deepEqual(read().tasks.map(row => row.id), ["other"]);
  assert.equal(read().lastSyncAt, fresh);
});
