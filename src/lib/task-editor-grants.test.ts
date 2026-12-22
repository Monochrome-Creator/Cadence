import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { isTaskEditorRoute, matchTaskEditorGrant, TASK_EDITOR_FIELDS } from "./task-editor-grants.ts";

const key = "cdta_" + "X".repeat(43);
const digest = createHash("sha256").update(key).digest("hex");
const allowed = JSON.stringify([{digest, expiresAt:200}]);

test("Cadence task editor grants accept only the named unexpired digest", () => {
  assert.equal(matchTaskEditorGrant(key,allowed,100), digest.slice(0,8));
  assert.equal(matchTaskEditorGrant(key,allowed,200), null);
  assert.equal(matchTaskEditorGrant("cdta_" + "Y".repeat(43),allowed,100), null);
  assert.equal(matchTaskEditorGrant(key,"not JSON",100), null);
  assert.equal(matchTaskEditorGrant(key,JSON.stringify([{digest, expiresAt:"200"}]),100), null);
  assert.equal(matchTaskEditorGrant(null,allowed,100), null);
});

test("Cadence task editor grants permit only task reads and the existing PATCH route", () => {
  assert.equal(isTaskEditorRoute("GET","GET /api/tasks"),true);
  assert.equal(isTaskEditorRoute("GET","GET /api/tasks/:id"),true);
  assert.equal(isTaskEditorRoute("PATCH","PATCH /api/tasks/:id"),true);
  for (const [method,route] of [
    ["DELETE","DELETE /api/tasks/:id"], ["POST","POST /api/tasks"], ["POST","POST /api/tasks/:id/complete"],
    ["PATCH","PATCH /api/tasks/:id/subtasks/:subtaskId"], ["PATCH","PATCH /api/goals/:id"],
    ["PATCH","PATCH /api/daily-plan"], ["PUT","PUT /api/categories"], ["DELETE","PATCH /api/tasks/:id"]
  ]) assert.equal(isTaskEditorRoute(method,route),false,route);
  assert.deepEqual([...TASK_EDITOR_FIELDS].sort(),["deadline","priority","status","title"]);
});
