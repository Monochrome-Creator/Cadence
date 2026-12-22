import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import vm from "node:vm";
import { deadlineIso, formatDeadline } from "../src/lib/deadline.ts";
import { completeTask, isDueToReopen } from "../src/lib/task-lifecycle.ts";
import { isTaskEditorRoute } from "../src/lib/task-editor-grants.ts";
import { GET as reset } from "../src/app/reset/route.ts";

// Only synthetic sessions and responses are available to the tested routes.
const doubles = {
  "next/server": "export const NextResponse = Response;",
  "@/utils/supabase/server":
    "export const createClient = () => ({ auth: { exchangeCodeForSession: async () => ({}) } });",
  "@supabase/supabase-js": "export const createClient = () => { throw Error('Unexpected DB call') };",
  "web-push": "export default {};",
};
registerHooks({
  resolve(specifier, context, resolve) {
    if (Object.hasOwn(doubles, specifier)) {
      return {
        url: "data:text/javascript," + encodeURIComponent(doubles[specifier]),
        shortCircuit: true,
      };
    }
    return resolve(specifier, context);
  },
});

test("calendar day extraction preserves legacy dates and rejects impossible days", () => {
  for (const year of [1900, 1999, 2000, 2024, 2025, 2100]) {
    for (let month = 1; month <= 12; month++) {
      const last = new Date(year, month, 0).getDate();
      for (const day of [1, last, last + 1]) {
        const date = [year, month, day].map((value) => String(value).padStart(2, "0")).join("-");
        for (const raw of [date, "Due " + date, date + "T23:59:00-07:00"]) {
          assert.equal(deadlineIso(raw), day <= last ? date : "");
          assert.equal(!!formatDeadline(raw), day <= last);
        }
      }
    }
  }
  for (const missing of ["", "none", "TBC"]) assert.equal(formatDeadline(missing), "");
});

test("Done survives the calendar period and reopens exactly across its boundary", () => {
  for (let year = 2019; year <= 2032; year++) {
    for (let month = 0; month < 12; month++) {
      for (const day of [1, 7, 13, 22, new Date(year, month + 1, 0).getDate()]) {
        const now = new Date(year, month, day, 23, 59);
        const next = new Date(year, month, day + 1);
        const changes = {
          none: false,
          daily: true,
          weekly: next.getDay() === 1,
          monthly: next.getDate() === 1,
          quarterly: next.getDate() === 1 && next.getMonth() % 3 === 0,
        };
        for (const [recurrence, changesTomorrow] of Object.entries(changes)) {
          const done = completeTask({ status: "Working on it", recurrence }, now);
          assert.equal(isDueToReopen(done, now), false);
          assert.equal(isDueToReopen(done, next), changesTomorrow);
        }
      }
    }
  }
});

test("worker activation clears old caches without intercepting any navigation", async () => {
  const script = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  for (const count of [0, 1, 7, 50]) {
    const handlers = new Map();
    const old = new Set(Array.from({ length: count }, (_, i) => "stale-" + i));
    const self = {
      addEventListener: (name, handler) => handlers.set(name, handler),
      skipWaiting() {},
      clients: {
        claim() {
          assert.equal(old.size, 0);
        },
      },
    };
    const caches = { keys: async () => [...old], delete: async (name) => old.delete(name) };
    vm.runInNewContext(script, { self, caches });
    assert.deepEqual([...handlers.keys()].sort(), ["activate", "install", "notificationclick", "push"]);
    let completion;
    handlers.get("activate")({
      waitUntil: (promise) => {
        completion = promise;
      },
    });
    await completion;
    assert.equal(old.size, 0);
  }
  assert.match(reset().headers.get("cache-control"), /no-store/);
  assert.equal(reset().headers.get("clear-site-data"), '"cache", "cookies", "storage"');
});

test("PWA icons and launch URL follow the build path", async () => {
  for (const base of ["", "/Cadence"]) {
    process.env.GITHUB_PAGES = String(Boolean(base));
    // The manifest module evaluates the path once during the build.
    const { default: manifest } = await import("../src/app/manifest.ts?pages=" + Boolean(base));
    const output = manifest();
    assert.equal(output.scope, base + "/");
    assert.equal(output.start_url, output.scope);
    assert(output.icons.every((icon) => icon.src.startsWith(output.scope)));
  }
});

test("each sign-in destination stays on the application origin", async () => {
  const { GET } = await import("../src/app/auth/callback/route.ts");
  for (const origin of ["https://app.example", "http://localhost:3005"]) {
    for (const path of [
      "/board",
      "/calendar?date=2026-10-11",
      "/inbox#new",
      "https://other.example",
      "//other.example",
      "@other.example",
      "/\\other.example",
      "",
    ]) {
      const url = new URL("/auth/callback", origin);
      url.searchParams.set("code", "fixture");
      url.searchParams.set("next", path);
      const response = await GET({ url: url.href });
      const target = new URL(response.headers.get("location"));
      assert.equal(target.origin, origin);
      if (path.startsWith("/board") || path.startsWith("/calendar") || path.startsWith("/inbox")) {
        assert.equal(target.href, origin + path);
      }
    }
  }
});

test("weekly reminders reject absent configuration or mismatched callers before any I/O", async () => {
  const { GET } = await import("../src/app/api/push/send-weekly/route.ts");
  for (const secret of [undefined, "", "  ", "fixture"]) {
    if (secret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = secret;
    for (const authorization of ["", "Bearer undefined", "Bearer wrong"]) {
      const req = new Request("https://app.example/api/push/send-weekly", {
        headers: { authorization },
      });
      assert.equal((await GET(req)).status, secret?.trim() ? 401 : 503);
    }
  }
});

test("editor route access stays within the three allowed method/path pairs", () => {
  for (const method of ["GET", "POST", "PUT", "DELETE", "PATCH"]) {
    for (const verb of ["GET", "POST", "PUT", "DELETE", "PATCH"]) {
      for (const path of [
        "tasks",
        "tasks/:id",
        "tasks/:id/complete",
        "tasks/:id/subtasks",
        "goals",
        "daily-plan",
        "categories",
      ]) {
        const route = verb + " /api/" + path;
        const allowed =
          method === verb &&
          ((path === "tasks/:id" && ["GET", "PATCH"].includes(method)) ||
            (path === "tasks" && method === "GET"));
        assert.equal(isTaskEditorRoute(method, route), allowed);
      }
    }
  }
});
