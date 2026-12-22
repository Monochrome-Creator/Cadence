import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const root = process.cwd();
const id = "task-synthetic-editor";
const old = "2026-12-14T13:00:00.123456+00:00";
const key = "cdta_" + "J".repeat(43);
const task = {
  id,
  user_id: "synthetic-owner",
  title: "Demo invoice review",
  status: "Not Started",
  priority: "Medium",
  deadline: "2026-12-20",
  category: "Demo",
  recurrence: "none",
  updated_at: old,
  subtasks: [{ id: "subtask-private", title: "Synthetic private subtask", subtask_order: 0 }],
};
let writes = 0;
let taskReads = 0;
const mock = createServer(async (req, res) => {
  const path = new URL(req.url, "http://127.0.0.1");
  res.setHeader("Content-Type", "application/json");
  const respond = (status, value) => {
    res.statusCode = status;
    res.end(JSON.stringify(value));
  };
  if (path.pathname === "/rest/v1/rpc/api_rate_limit_hit")
    return respond(200, { hits: 1, reset_in: 10 });
  if (path.pathname !== "/rest/v1/tasks") return respond(404, { message: "Unexpected mock path" });
  if (path.searchParams.get("user_id") !== "eq.synthetic-owner")
    return respond(400, { message: "Invalid owner" });
  if (req.method === "HEAD") {
    assert.equal(path.searchParams.get("is_today"), "eq.true");
    res.setHeader("Content-Range", "*/5");
    return respond(200, null);
  }
  if (req.method === "GET") {
    taskReads++;
    return respond(200, [task]);
  }
  if (req.method !== "PATCH" || path.searchParams.get("id") !== "eq." + id) {
    return respond(400, { message: "Unexpected mock write" });
  }
  if (path.searchParams.get("updated_at") !== "eq." + task.updated_at) return respond(200, []);
  let body = "";
  for await (const chunk of req) body += chunk;
  Object.assign(task, JSON.parse(body));
  writes++;
  return respond(200, [task]);
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");

const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const appPort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const app = spawn(
  "node",
  ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(appPort)],
  {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:" + mock.address().port,
      SUPABASE_SERVICE_ROLE_KEY: "synthetic-role-only",
      CADENCE_API_USER_ID: "synthetic-owner",
      CADENCE_API_KEYS: "fixture-legacy",
      CADENCE_TASK_EDITOR_GRANTS: JSON.stringify([
        { digest: createHash("sha256").update(key).digest("hex"), expiresAt: Date.now() + 60000 },
      ]),
    },
  },
);
let logs = "";
app.stdout.on("data", (data) => (logs += data));
app.stderr.on("data", (data) => (logs += data));
const base = "http://127.0.0.1:" + appPort;
async function call(path, method = "GET", body, headers = {}, credential = key) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...headers,
      ...(credential ? { "x-api-key": credential } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(4000),
  });
  return { status: response.status, data: await response.json() };
}

try {
  let ready = false;
  for (let retry = 0; retry < 40 && !ready; retry++) {
    try {
      await call("/api/tasks", "GET", undefined, {}, null);
      ready = true;
    } catch {
      await delay(200);
    }
  }
  assert(ready, "Next.js did not start");
  const connection = await call("/api/tasks", "GET", undefined, { "x-cadence-task-editor-check": "1" });
  assert.deepEqual(connection, { status: 200, data: { connected: true, access: "task-edit" } });
  assert.equal(taskReads, 0);
  const denied = await call("/api/tasks/" + id, "DELETE", { expected_updated_at: old });
  assert.equal(denied.status, 403);
  assert.equal((await call("/api/tasks", "POST", { title: "Denied" })).status, 403);
  assert.equal(
    (await call("/api/tasks/" + id, "PATCH", { expected_updated_at: old, is_today: true })).status,
    400,
  );
  assert.equal(taskReads, 0);
  const list = await call("/api/tasks?limit=3");
  assert.equal(list.status, 200);
  assert(!JSON.stringify(list.data).includes("private subtask"));
  const update = await call("/api/tasks/" + id, "PATCH", {
    expected_updated_at: old,
    title: "Reworded demo task",
    priority: "High",
  });
  assert.equal(update.status, 200);
  assert.equal(update.data.task.title, "Reworded demo task");
  const stale = await call("/api/tasks/" + id, "PATCH", { expected_updated_at: old, status: "Stuck" });
  assert.deepEqual(stale, {
    status: 409,
    data: {
      error: {
        code: "conflict",
        message: "Changed since expected_updated_at; nothing was written",
        details: {},
      },
    },
  });
  assert.equal(writes, 1);
  const legacy = await call("/api/tasks/" + id, "GET", undefined, {}, "fixture-legacy");
  assert.equal(legacy.data.task.subtasks[0].id, "subtask-private");
  task.status = "Done";
  task.is_today = true;
  const reopen = await call("/api/tasks/" + id, "PATCH", {
    expected_updated_at: task.updated_at,
    status: "Working on it",
  });
  assert.equal(reopen.status, 200);
  assert.equal(task.status, "Working on it");
  assert.equal(task.is_today, false);
  const blocked = await call(
    "/api/tasks/" + id,
    "PATCH",
    { expected_updated_at: task.updated_at, is_today: true },
    {},
    "fixture-legacy",
  );
  assert.equal(blocked.status, 400);
  assert.equal(writes, 2);
  assert.equal(task.is_today, false);
  console.log("PASS full Today reopen and promotion policy");
  console.log(
    "PASS Next.js synthetic HTTP: scoped auth, record-free connection, field limits, owner scope, real PATCH, stale conflict and legacy response",
  );
} catch (error) {
  console.error(logs.slice(-2500));
  throw error;
} finally {
  const exited = app.exitCode === null ? once(app, "exit") : Promise.resolve();
  if (app.exitCode === null) app.kill("SIGTERM");
  await exited;
  await new Promise((resolve) => mock.close(resolve));
}
