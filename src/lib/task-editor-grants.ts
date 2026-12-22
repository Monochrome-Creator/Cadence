import { createHash, timingSafeEqual } from "node:crypto";

export const TASK_EDITOR_FIELDS = ["title", "status", "priority", "deadline"] as const;
export const TASK_EDITOR_CHECK_HEADER = "x-cadence-task-editor-check";

const EDITOR_TOKEN = /^cdta_[A-Za-z0-9_-]{43}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const ROUTES = new Set(["GET /api/tasks", "GET /api/tasks/:id", "PATCH /api/tasks/:id"]);

export function isTaskEditorRoute(method: string, route: string) {
  return ROUTES.has(route) && route.startsWith(method + " ");
}

export function matchTaskEditorGrant(
  presented: string | null,
  configured: string | undefined,
  now = Date.now(),
): string | null {
  if (!presented || !EDITOR_TOKEN.test(presented) || !configured || configured.length > 4096) return null;
  let grants: unknown;
  try {
    grants = JSON.parse(configured);
  } catch {
    return null;
  }
  if (!Array.isArray(grants) || grants.length > 16) return null;

  const digest = createHash("sha256").update(presented).digest();
  let matched = false;
  for (const grant of grants) {
    if (typeof grant?.digest !== "string" || !DIGEST.test(grant.digest) ||
        !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now) continue;
    matched = timingSafeEqual(digest, Buffer.from(grant.digest, "hex")) || matched;
  }
  return matched ? digest.toString("hex").slice(0, 8) : null;
}
