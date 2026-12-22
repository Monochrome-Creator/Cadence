import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, afterEach } from "node:test";
import { cloud } from "./task-cloud.mjs";
import * as exit from "../src/lib/machines/sign-out.ts";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./cloud-sync" || specifier.startsWith("@/lib/")) {
      const path =
        specifier === "./cloud-sync" ? "./task-cloud.mjs" : "../src/" + specifier.slice(2) + ".ts";
      return { url: new URL(path, import.meta.url).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const cache = new Map();
const storage = {
  getItem: (k) => cache.get(k) ?? null,
  setItem: (k, v) => cache.set(k, v),
  removeItem: (k) => cache.delete(k),
};
Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
globalThis.window = { localStorage: storage };
const {
  useProdStore: store,
  bindWorkspace,
  pendingTaskChanges,
} = await import("../src/store/use-prod-store.ts");
const read = store.getState;
afterEach(() => {
  bindWorkspace(null);
  cache.clear();
  Object.assign(cloud, { tasks: [], beforeRead: null, online: true });
});
const item = {
  title: "Private draft",
  status: "Not Started",
  priority: "High",
  deadline: "none",
  pomodorosLogged: 0,
};

test("session loss hides the outbox and recovery requires the same owner", async () => {
  bindWorkspace("A");
  read().addTask(item);
  assert(pendingTaskChanges(read()));
  bindWorkspace(null);
  assert.deepEqual(read().tasks, []);
  assert(!pendingTaskChanges(read()));
  bindWorkspace("B");
  await read().hydrate();
  assert.deepEqual(read().tasks, []);
  assert.deepEqual(cloud.tasks, []);
  read().addTask({ ...item, title: "Other draft" });
  bindWorkspace("A");
  assert.deepEqual(
    read().tasks.map((t) => t.title),
    [item.title],
  );
  assert(pendingTaskChanges(read()));
  await read().hydrate();
  assert.equal(read().sync.status, "needsReview");
  await read().applyPendingSync();
  assert.deepEqual(
    cloud.tasks.map((t) => t.title),
    [item.title],
  );
  assert(!pendingTaskChanges(read()));
  bindWorkspace("B");
  assert.equal(read().tasks[0].title, "Other draft");
});

test("any queued edit, deletion, child deletion or unresolved review requires a decision", () => {
  bindWorkspace("A");
  for (const name of ["unsyncedTaskIds", "unsyncedDeletedIds", "unsyncedDeletedSubtaskIds"]) {
    assert(pendingTaskChanges({ ...read(), [name]: ["x"] }));
  }
  assert(pendingTaskChanges({ ...read(), sync: { status: "needsReview" } }));
  const confirm = exit.transition(exit.initial, { type: "request" });
  const syncing = exit.transition(confirm, { type: "accept", pending: true });
  for (const type of ["synced", "failed", "review", "cancel", "accept", "request"]) {
    assert.notEqual(exit.transition(syncing, { type, pending: false }).status, "leaving");
  }
  assert.equal(exit.transition(confirm, { type: "accept", pending: false }).status, "leaving");
});

test("old unscoped data waits for a matching cloud task before migration", async () => {
  const id = "task-00000000-0000-4000-a000-000000000001";
  const row = { ...item, id, recurrence: "none", subtasks: [] };
  const old = JSON.stringify({ version: 1, state: { tasks: [row], unsyncedTaskIds: [id] } });
  cache.set("cadence-store", old);
  bindWorkspace("B");
  cloud.tasks = [{ ...row, id: "another", title: "Other account" }];
  await read().hydrate();
  assert.equal(read().tasks[0].title, "Other account");
  assert.equal(cache.get("cadence-store"), old);
  bindWorkspace("A");
  cloud.tasks = [{ ...row, title: "Before edit" }];
  await read().hydrate();
  assert.equal(read().sync.status, "needsReview");
  assert.equal(read().tasks[0].title, item.title);
  assert(!cache.has("cadence-store"));
  assert(cache.has("cadence-store:A"));
});
