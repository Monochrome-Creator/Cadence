import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, test } from "node:test";
import { cloud } from "./task-cloud.mjs";

registerHooks({
  resolve(specifier, context, resolve) {
    if (specifier === "./cloud-sync" || specifier.startsWith("@/lib/")) {
      const path =
        specifier === "./cloud-sync" ? "./task-cloud.mjs" : "../src/" + specifier.slice(2) + ".ts";
      return { url: new URL(path, import.meta.url).href, shortCircuit: true };
    }
    return resolve(specifier, context);
  },
});
let writes = 0;
let persisted = null;
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: () => persisted,
    setItem(key, value) {
      writes++;
      persisted = value;
    },
    removeItem() {
      persisted = null;
    },
  },
  configurable: true,
});

const {
  useProdStore: store,
  resolveDailyPlan,
  suggestFocusCandidates,
  computeTaskProgress,
  computeHistoryStats,
  effectiveTaskProgress,
  clampPercent,
  MAX_TODAY_TASKS,
  countActiveTodayTasks,
  todayKey,
} = await import("../src/store/use-prod-store.ts");
const read = store.getState;
function task(i, fields = {}) {
  return {
    id: String(i),
    title: "Item " + i,
    status: "Not Started",
    order: i,
    subtasks: [],
    priority: "Medium",
    category: "General",
    deadline: "",
    recurrence: "none",
    pomodorosLogged: 0,
    ...fields,
  };
}
afterEach(() => {
  read().clearLocalData();
  store.setState(store.getInitialState());
  cloud.failedDeletes.clear();
  Object.assign(cloud, { online: true, tasks: [], beforeRead: null, beforeWrite: null });
});

test("unknown or repeated Done events never create extra history or phantom edits", () => {
  for (const recurrence of ["none", "daily", "weekly", "monthly", "quarterly"]) {
    store.setState({ tasks: [task(0, { recurrence })], history: {}, unsyncedTaskIds: [] });
    for (const id of ["missing", "0", "0", "missing"]) read().completeTask(id);
    assert.equal(read().history[todayKey()].tasksDone, 1);
    assert.deepEqual(read().unsyncedTaskIds, ["0"]);
    read().refreshRecurringTasks();
    assert.equal(read().tasks[0].status, "Done");
  }
});

test("daily focus is unique, excludes Inbox and tolerates stale snapshots", () => {
  for (let mask = 0; mask < 64; mask++) {
    const rows = Array.from({ length: 3 }, (_, i) =>
      task(i, {
        isToday: !!(mask & (1 << i)),
        status: mask & (8 << i) ? "Inbox" : "Not Started",
      }),
    );
    const plan = { manualTaskIds: ["1", "0", "1", "deleted", "2", "0"] };
    const { main, manual } = resolveDailyPlan(plan, rows);
    const ids = [...main, ...manual].map((row) => row.id);
    assert.deepEqual(
      ids.sort(),
      rows.filter((t) => t.status !== "Inbox").map((t) => t.id),
      "mask " + mask,
    );
    assert(main.every((t) => t.isToday));
  }
});

test("promotions stop at capacity and a completed task frees a slot", () => {
  for (let size = 1; size <= 12; size++) {
    store.setState({ tasks: Array.from({ length: size }, (_, i) => task(i)) });
    for (let i = 0; i < size; i++) {
      assert.equal(read().sendTaskToToday(String(i)), i < MAX_TODAY_TASKS);
      assert.equal(countActiveTodayTasks(read().tasks), Math.min(i + 1, MAX_TODAY_TASKS));
    }
    read().completeTask("0");
    assert(read().sendTaskToToday(String(size - 1)));
    assert(countActiveTodayTasks(read().tasks) <= MAX_TODAY_TASKS);
  }
});

test("a stale or impossible date cannot outrank a real deadline", () => {
  for (const deadline of ["", "none", "2025-02-29", "2001-13-01", "2000-00-01"]) {
    const tasks = [
      task(0, { deadline }),
      task(1, { deadline: "2026-02-12" }),
      task(2, { status: "Inbox" }),
      task(3, { isToday: true }),
      task(4, { status: "Done" }),
    ];
    assert.deepEqual(
      suggestFocusCandidates(tasks, "2026-02-12").map((t) => t.id),
      ["1", "0"],
    );
  }
});

test("old recurrences catch up, preserve no-deadline and clear previous percentages", () => {
  for (const recurrence of ["daily", "weekly", "monthly", "quarterly"]) {
    const deadlines = ["1999-01-01", "none", ""];
    store.setState({
      tasks: deadlines.map((deadline, i) =>
        task(i, {
          deadline,
          recurrence,
          status: "Done",
          progress: 100,
          subtasks: [{ id: "s", title: "Step", level: "L1", status: "done", percent: 100 }],
        }),
      ),
    });
    read().refreshRecurringTasks();
    const rows = read().tasks;
    assert(rows[0].deadline >= todayKey(), recurrence);
    assert.deepEqual(
      rows.slice(1).map((t) => t.deadline),
      deadlines.slice(1),
    );
    for (const row of rows) assert.equal(effectiveTaskProgress(row), 0);
    read().refreshRecurringTasks();
    assert.deepEqual(read().tasks, rows);
  }
});

test("ordinary checklist progress stays bounded and never completes the parent", () => {
  for (const raw of [NaN, Infinity, -Infinity, ...Array.from({ length: 205 }, (_, i) => i - 50.25)]) {
    const expected = Number.isFinite(raw) ? Math.min(100, Math.max(0, Math.round(raw))) : 0;
    assert.equal(clampPercent(raw), expected);
    const subtasks = [{ level: "L1", status: "todo", id: "s", title: "one", percent: raw }];
    store.setState({ tasks: [task(0, { subtasks })] });
    assert.equal(computeTaskProgress(subtasks), expected);
    read().toggleSubtaskComplete("0", "s");
    assert.equal(effectiveTaskProgress(read().tasks[0]), 100);
    assert.equal(read().tasks[0].status, "Not Started");
    read().toggleSubtaskCancelled("0", "s");
    assert.equal(computeTaskProgress(read().tasks[0].subtasks), 100);
  }
});

test("all positive three-way milestone allocations earn exactly the checked shares", () => {
  for (let a = 1; a < 99; a++) {
    for (let b = 1; b < 100 - a; b++) {
      const weights = [a, b, 100 - a - b];
      for (let mask = 0; mask < 8; mask++) {
        const rows = weights.map((weight, i) => ({
          level: "L" + (i + 1),
          title: "Stage — " + weight + "%",
          status: mask & (1 << i) ? "done" : "todo",
        }));
        const expected = (mask & 1 ? a : 0) + (mask & 2 ? b : 0) + (mask & 4 ? 100 - a - b : 0);
        assert.equal(computeTaskProgress(rows), expected);
        assert.equal(computeTaskProgress(rows.reverse()), expected);
      }
    }
  }
});

test("outline deletion removes exactly one subtree from the UI and the outbox agrees", () => {
  for (let code = 0; code < 81; code++) {
    const levels = Array.from({ length: 4 }, (_, i) => (Math.floor(code / 3 ** i) % 3) + 1);
    for (let k = 0; k < 4; k++) {
      const steps = levels.map((l, i) => ({
        id: String(i),
        level: "L" + l,
        title: "Step",
        status: "todo",
      }));
      store.setState({ tasks: [task(0, { subtasks: steps })], unsyncedDeletedSubtaskIds: [] });
      read().deleteSubtask("0", String(k));
      const removed = steps.filter(
        (_, i) => i >= k && levels.slice(k + 1, i + 1).every((l) => l > levels[k]),
      );
      assert.deepEqual(
        read().unsyncedDeletedSubtaskIds,
        removed.map((s) => s.id),
      );
      assert.deepEqual(
        read().tasks[0].subtasks,
        steps.filter((s) => !removed.includes(s)),
      );
    }
  }
});

test("reordering always preserves identities, contiguous order and the selected focus", () => {
  for (let count = 2; count <= 8; count++) {
    const rows = Array.from({ length: count }, (_, i) => task(i));
    for (const from of rows)
      for (const to of rows) {
        store.setState({ tasks: rows, activeTaskId: from.id });
        read().reorderTasks(from.id, to.id);
        const ids = rows.map((t) => t.id);
        ids.splice(to.order, 0, ...ids.splice(from.order, 1));
        assert.deepEqual(
          read().tasks.map((t) => t.id),
          ids,
        );
        assert.deepEqual(
          read().tasks.map((t) => t.order),
          rows.map((t) => t.order),
        );
        assert.equal(read().activeTaskId, from.id);
      }
  }
});

test("timer beats never rewrite persistent task data or double-credit a session", () => {
  for (const activeTaskId of [null, "0"]) {
    store.setState({ tasks: [task(0)], activeTaskId, history: {} });
    read().switchMode("focus");
    read().startTimer();
    const { endsAt } = read().timer;
    writes = 0;
    for (let left = 90000; left > 0; left -= 1000) read().tick(endsAt - left);
    assert.equal(writes, 0);
    for (let late = 0; late < 10000; late += 250) read().tick(endsAt + late);
    assert.equal(read().tasks[0].pomodorosLogged, activeTaskId ? 1 : 0);
    assert.equal(read().history[todayKey()].sessions, 1);
  }
});

test("a previous session cannot replace current tasks when a delayed read completes", async () => {
  for (const size of [1, 3, 10]) {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    cloud.tasks = [task(99)];
    cloud.beforeRead = () => {
      started.resolve();
      return release.promise;
    };
    const old = read().forceSync();
    await started.promise;
    read().clearLocalData();
    cloud.beforeRead = null;
    cloud.tasks = Array.from({ length: size }, (_, i) => task(i));
    await read().forceSync();
    release.resolve();
    await old;
    assert.deepEqual(read().tasks, cloud.tasks);
  }
});

test("a successful flush must not acknowledge a newer local edit", async () => {
  store.setState({ tasks: [task(0)] });
  read().updateTask("0", { title: "First" });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  cloud.beforeWrite = () => {
    started.resolve();
    return release.promise;
  };
  const syncing = read().forceSync();
  await started.promise;
  read().updateTask("0", { title: "Second" });
  release.resolve();
  await syncing;
  assert.equal(read().tasks[0].title, "Second");
  assert.deepEqual(read().unsyncedTaskIds, ["0"]);
});

test("any subset of failed deletes remains reviewable, a retry clears only confirmed edits", async () => {
  for (let mask = 1; mask < 8; mask++) {
    const ids = ["0", "1", "2"];
    cloud.tasks = ids.map((id) => task(Number(id)));
    cloud.failedDeletes = new Set(ids.filter((_, i) => mask & (1 << i)));
    store.setState({ tasks: [], unsyncedDeletedIds: ids });
    await read().forceSync();
    assert.equal(read().sync.status, "needsReview");
    await read().applyPendingSync();
    assert.deepEqual(read().unsyncedDeletedIds, [...cloud.failedDeletes]);
    assert.equal(read().sync.status, "needsReview");
    cloud.failedDeletes.clear();
    await read().applyPendingSync();
    assert.deepEqual(read().unsyncedDeletedIds, []);
    assert.equal(read().sync.status, "synced");
  }
});

test("review retries preserve edits made during the save or its readback", async () => {
  for (const phase of ["beforeWrite", "beforeRead"]) {
    cloud.tasks = [task(0)];
    store.setState({ tasks: [task(0, { title: "Draft" })], unsyncedTaskIds: ["0"] });
    await read().forceSync();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    cloud[phase] = () => {
      started.resolve();
      return release.promise;
    };
    const saving = read().applyPendingSync();
    await started.promise;
    read().updateTask("0", { title: "Newer edit" });
    release.resolve();
    await saving;
    cloud[phase] = null;
    assert.equal(read().tasks[0].title, "Newer edit", phase);
    assert.deepEqual(read().unsyncedTaskIds, ["0"]);
    assert.equal(read().sync.status, "needsReview");
    await read().applyPendingSync();
    assert.equal(cloud.tasks[0].title, "Newer edit");
    assert.equal(read().sync.status, "synced");
  }
});

test("a failed readback after Save keeps a recoverable review", async () => {
  cloud.tasks = [task(0)];
  store.setState({ tasks: [task(0, { title: "Draft" })], unsyncedTaskIds: ["0"] });
  await read().forceSync();
  cloud.beforeWrite = () => {
    cloud.online = false;
  };
  await read().applyPendingSync();
  assert.equal(read().sync.status, "needsReview");
  assert.equal(read().sync.saving, false);
  assert.deepEqual(read().unsyncedTaskIds, ["0"]);
  cloud.beforeWrite = null;
  cloud.online = true;
  await read().applyPendingSync();
  assert.equal(read().sync.status, "synced");
  assert.equal(read().tasks[0].title, "Draft");
});

test("session reset clears queued changes and paused time before a new sign-in", () => {
  for (const paused of [true, false]) {
    store.setState({ tasks: [task(0)] });
    read().setActiveTask("0");
    read().updateTask("0", { title: "Unconfirmed" });
    read().startTimer();
    if (paused) read().pauseTimer();
    read().clearLocalData();
    assert.equal(read().timer.status, "idle");
    assert.equal(read().activeTaskId, null);
    assert.deepEqual(read().tasks, []);
    assert.deepEqual(read().unsyncedTaskIds, []);
    assert.equal(read().sync.status, "signedOut");
  }
});

test("a stale review cannot discard an edit absent from the displayed list", async () => {
  cloud.tasks = [task(0)];
  store.setState({ tasks: [task(0, { title: "Draft" })], unsyncedTaskIds: ["0"] });
  await read().forceSync();
  for (const title of ["Latest", "Edited again"]) {
    read().updateTask("0", { title });
    read().discardPendingSync();
    assert.equal(read().tasks[0].title, title);
    assert.equal(read().sync.pending.localTasks[0].title, title);
    assert.equal(read().sync.saving, false);
  }
  read().discardPendingSync();
  assert.deepEqual(read().tasks, cloud.tasks);
  assert.deepEqual(read().unsyncedTaskIds, []);
});

test("all generated task titles persist once and survive reload, even during timer ticks", async () => {
  for (const title of ["Call", "编写报告", "🚀", "مرحبا", "a".repeat(1024)]) {
    store.setState({ tasks: [], unsyncedTaskIds: [] });
    read().addTask({ title, status: "Inbox", priority: "Medium", deadline: "", pomodorosLogged: 0 });
    const { id } = read().tasks[0];
    read().startTimer();
    read().tick(read().timer.endsAt - 100);
    const saved = JSON.parse(persisted);
    assert.equal(saved.state.tasks.length, 1);
    assert.equal(saved.state.tasks[0].title, title);
    assert.deepEqual(saved.state.unsyncedTaskIds, [id]);
    assert.equal("timer" in saved.state, false);
    await store.persist.rehydrate();
    assert.equal(read().tasks[0].title, title);
    assert.deepEqual(read().unsyncedTaskIds, [id]);
  }
});

test("the last priority and pillar count exactly once per transition to Done", () => {
  for (const [priority, points] of Object.entries({ Low: 1, Medium: 2, High: 3, Critical: 5 })) {
    for (const lifePillar of ["Health", "Career", "Wealth", "Personal_IP", undefined]) {
      store.setState({ tasks: [task(0)], history: {} });
      read().updateTask("0", { priority, lifePillar, status: "Done" });
      read().completeTask("0");
      const day = read().history[todayKey()];
      assert.equal(day.tasksDone, 1);
      assert.equal(day.points, points);
      assert.deepEqual(day.pillars, lifePillar ? { [lifePillar]: 1 } : undefined);
    }
  }
});

test("all seven-day point patterns agree with streaks and preserve the session chart", (t) => {
  const now = new Date(2026, 0, 4, 12);
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  for (let mask = 0; mask < 128; mask++) {
    const active = Array.from({ length: 7 }, (_, i) => !!(mask & (1 << i)));
    const history = Object.fromEntries(
      active.map((hit, i) => {
        const date = new Date(now);
        date.setDate(now.getDate() - 6 + i);
        return [
          todayKey(date),
          { sessions: i, tasksDone: 11, points: hit ? 10 : i % 2 ? 9 : undefined },
        ];
      }),
    );
    const bits = active.map(Number).join("");
    const runs = bits.split("0").map((run) => run.length);
    const stats = computeHistoryStats(history);
    assert.equal(stats.bestStreak, Math.max(...runs));
    assert.equal(stats.streak, runs.at(active[6] ? -1 : -2));
    assert.deepEqual(stats.week, [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(
      stats.days,
      active.map((hit, i) => (i === 6 ? "today" : hit ? "done" : "off")),
    );
  }
});

test("reopening or unfiling with five active choices keeps the five until a valid swap", () => {
  for (const status of ["Done", "Inbox"]) {
    for (let slots = 0; slots <= 5; slots++) {
      const rows = Array.from({ length: slots }, (_, i) => task(i, { isToday: true }));
      store.setState({ tasks: [...rows, task(10, { isToday: true, status })], swapRequests: [] });
      read().updateTask("10", { status: "Working on it" });
      assert.equal(countActiveTodayTasks(read().tasks), Math.min(slots + 1, 5));
      assert.deepEqual(read().swapRequests, slots === 5 ? ["10"] : []);
      if (slots !== 5) continue;
      const unchanged = read().tasks;
      read().resolveTodaySwap("10", "stale");
      assert.equal(unchanged, read().tasks);
      read().resolveTodaySwap("10");
      assert.equal(unchanged, read().tasks);
      assert.equal(read().sendTaskToToday("10"), false);
      read().resolveTodaySwap("10", "3");
      assert.deepEqual(
        read()
          .tasks.filter((t) => t.isToday)
          .map((t) => t.id),
        ["0", "1", "2", "4", "10"],
      );
      assert.deepEqual(read().swapRequests, []);
      assert(read().unsyncedTaskIds.includes("10") && read().unsyncedTaskIds.includes("3"));
      read().resolveTodaySwap("10", "2");
      assert.equal(countActiveTodayTasks(read().tasks), 5);
    }
  }
});
test("batched recurring rollovers, new tasks and stale swap choices respect capacity", () => {
  for (let n = 0; n <= 5; n++) {
    const fixed = Array.from({ length: n }, (_, i) => task(i, { isToday: true }));
    const repeating = Array.from({ length: 7 }, (_, i) =>
      task(20 + i, {
        status: "Done",
        recurrence: "daily",
        isToday: true,
        lastCompletedPeriod: "2000-01-01",
      }),
    );
    store.setState({ tasks: [...repeating, ...fixed], swapRequests: [] });
    read().refreshRecurringTasks();
    read().refreshRecurringTasks();
    assert.equal(countActiveTodayTasks(read().tasks), 5);
    assert.equal(read().swapRequests.length, n + 2);
    assert(fixed.every((t) => read().tasks.includes(t)));
    read().addTask({ ...task(40), isToday: true });
    assert.equal(countActiveTodayTasks(read().tasks), 5);
    const id = read().swapRequests[0];
    const outgoing = read().tasks.find((t) => t.isToday).id;
    read().completeTask(outgoing);
    read().resolveTodaySwap(id, "20");
    assert.equal(countActiveTodayTasks(read().tasks), 5);
    assert.equal(read().tasks.find((t) => t.id === id).isToday, true);
  }
});
