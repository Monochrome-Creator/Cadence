import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, beforeEach } from "node:test";

// Exercise the real row translation, error classification and retry logic.
// The only client module the adapter can load contains an in-memory fixture.
const client =
  "data:text/javascript," +
  encodeURIComponent(
    "export const isSupabaseConfigured = true, stub = {}, getSupabaseClient = () => stub;",
  );
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "@/utils/supabase/client"
      ? { url: client, shortCircuit: true }
      : next(specifier, context);
  },
});
const { stub } = await import(client);
const { pushTasks, pullTasks, setCurrentUser, withTimeout, ensureUserRow } = await import(
  "../src/store/cloud-sync.ts"
);
const user = { id: "fixture", email: "test@example.invalid" };
beforeEach((t) => {
  setCurrentUser(user.id, user.email);
  stub.auth = {};
  stub.from = () => {
    throw Error("Unexpected table access");
  };
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
});
function item(i) {
  return {
    id: "t" + i,
    title: "Reminder " + i,
    priority: "High",
    status: "Done",
    deadline: i % 2 ? "none" : "2030-01-02",
    category: "General",
    subcategory: "",
    recurrence: "daily",
    pomodorosLogged: i,
    order: i,
    lastCompletedPeriod: "2026-02-14",
    ...(i & 1 ? { goalId: "goal-" + i, lifePillar: "Health" } : {}),
    ...(i & 2 ? { isToday: true } : {}),
    ...(i & 4 ? { isEvening: true, postponeCount: 3 } : {}),
    ...(i & 8 ? { progress: 0 } : {}),
    subtasks: [0, 37, 100].map((percent, j) => ({
      id: i + "-" + j,
      title: "Step " + j,
      status: j === 2 ? "done" : "todo",
      level: "L" + (j + 1),
      percent,
      ...(j ? { deadline: "2030-01-01" } : {}),
    })),
  };
}

test("tasks, goal links, flags, zero values and nested order survive a row round trip", async () => {
  const tables = {};
  stub.from = (table) => ({
    upsert(rows) {
      tables[table] = structuredClone(rows);
      return { error: null };
    },
    select() {
      return {
        order(key) {
          return { data: tables[table].toReversed().sort((a, b) => a[key] - b[key]) };
        },
      };
    },
  });
  const items = Array.from({ length: 16 }, (_, i) => item(i));
  assert.deepEqual(await pushTasks(items), { ok: true });
  assert(tables.tasks.every((row) => row.user_id === user.id));
  assert.deepEqual(await pullTasks(), items);
  for (const field of [
    "subcategory",
    "last_completed_period",
    "progress",
    "goal_id",
    "life_pillar",
    "is_today",
    "is_evening",
    "postpone_count",
  ])
    for (const row of tables.tasks) delete row[field];
  const legacy = await pullTasks();
  assert.equal(legacy.length, items.length);
  assert(
    legacy.every(
      (t) => t.subcategory === "" && t.subtasks.length === 3 && t.progress === undefined && !t.isToday,
    ),
  );
});

test("only explicit tombstones reach the subtask delete clause", async () => {
  for (let mask = 0; mask < 16; mask++) {
    const ids = ["a", "b", "c", "d"].filter((_, i) => mask & (1 << i));
    const calls = [];
    stub.from = (table) => ({
      upsert: () => ({ error: null }),
      delete: () => ({
        in(key, values) {
          calls.push([table, key, values]);
          return { error: null };
        },
      }),
    });
    assert.deepEqual(await pushTasks([item(0)], ids), { ok: true });
    assert.deepEqual(calls, ids.length ? [["subtasks", "id", ids]] : []);
  }
});

test("each failed phase stays visible and only auth retries, once per phase", async () => {
  const failures = [
    ["auth", { status: 401 }],
    ["auth", { code: "42501" }],
    ["auth", { code: "PGRST301" }],
    ["auth", { message: "JWT expired" }],
    ["network", new TypeError("Failed to fetch")],
    ["network", new Error("push timed out")],
    ["data", { code: "23503" }],
    ["data", { code: "PGRST205" }],
  ];
  for (const phase of ["tasks", "subtasks", "prune"]) {
    for (const [reason, error] of failures) {
      for (const heal of [false, true]) {
        let tries = 0,
          refreshes = 0;
        stub.auth.refreshSession = async () => {
          refreshes++;
          return { data: { session: { user } } };
        };
        function reply(op) {
          if (op !== phase || (++tries > 1 && heal)) return { error: null };
          return { error };
        }
        stub.from = (table) => ({
          upsert: () => reply(table),
          delete: () => ({ in: () => reply("prune") }),
        });
        const result = await pushTasks([item(0)], ["old"]);
        assert.equal(result.ok, reason === "auth" && heal);
        if (!result.ok) assert.equal(result.reason, reason);
        assert.equal(refreshes, Number(reason === "auth"));
        assert.equal(tries, 1 + refreshes);
      }
    }
  }
});

test("a cached user needs no auth round trip and a failed user insert cannot confirm sync", async () => {
  for (const error of [null, { code: "PGRST205" }, { code: "23503" }, new Error("insert timed out")]) {
    const calls = [];
    stub.from = (table) => ({
      upsert(row) {
        calls.push([table, row]);
        if (error instanceof Error) throw error;
        return { error };
      },
    });
    assert.equal(await ensureUserRow(), !error);
    assert.deepEqual(calls, [["users", user]]);
  }
});

test("a clock timeout settles once even if a stalled operation finishes much later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const ms of [1, 1000, 28000]) {
    const job = Promise.withResolvers();
    const observed = [];
    const result = withTimeout(job.promise, "fixture", ms).then(
      (v) => observed.push(v),
      (err) => observed.push(err.message),
    );
    t.mock.timers.tick(ms - 1);
    await Promise.resolve();
    assert.deepEqual(observed, []);
    t.mock.timers.tick(1);
    await result;
    job.resolve("late");
    await Promise.resolve();
    assert.deepEqual(observed, ["fixture timed out"]);
    assert.equal(await withTimeout(Promise.resolve("early"), "fixture", ms), "early");
  }
});
