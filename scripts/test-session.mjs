// Run on a local production build made with NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:3466
// and NEXT_PUBLIC_SUPABASE_ANON_KEY=synthetic-anon. No real auth or database requests.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
const { chromium, webkit } = createRequire(import.meta.url)("playwright");
const origin = "http://127.0.0.1:3467";
const api = "http://127.0.0.1:3466";
const mobile = process.argv.includes("--webkit");
const owner = "00000000-0000-4000-a000-000000000001";
const user = {
  id: owner,
  email: "owner@example.invalid",
  aud: "authenticated",
  role: "authenticated",
  app_metadata: {},
  user_metadata: {},
  created_at: new Date().toISOString(),
};
const tasks = Array.from({ length: 6 }, (_, i) => ({
  id: "task-" + i,
  title: "Plan " + i,
  priority: "Medium",
  status: "Not Started",
  deadline: "2032-06-18",
  category: "General",
  subcategory: "",
  recurrence: "none",
  is_today: i < 5,
  pomodoros_logged: 0,
  task_order: i,
}));
const installedVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
let marker = "current",
  checks = 0;
let rejectSave = false,
  logout = 0,
  rejectExit = true,
  readerChecks = 0;
const errors = [];
const active = await fetch(origin)
  .then(() => true)
  .catch(() => false);
assert(!active);
const server = spawn(
  process.execPath,
  ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "3467"],
  { stdio: "inherit", env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } },
);
let browser, page;
try {
  for (let i = 0; i < 80; i++) {
    if (server.exitCode !== null) throw Error("Server stopped");
    if (
      await fetch(origin + "/manifest.webmanifest")
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await delay(120);
  }
  browser = mobile
    ? await webkit.launch({ executablePath: process.env.CADENCE_WEBKIT })
    : await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: mobile ? 390 : 1280, height: 844 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    timezoneId: "Asia/Singapore",
  });
  await context.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname;
    if (url.origin === origin && path === "/version.json") {
      checks++;
      if (marker === "current") return route.continue();
      if (marker === "fail") return route.abort();
      if (marker === "invalid") return route.fulfill({ json: {} });
      return route.fulfill({ json: { build: "synthetic-next-release", version: "9.8.7" } });
    }
    if (url.origin === origin) return route.continue();
    if (url.origin !== api) return route.abort();
    const reply = (json, status = 200) =>
      route.fulfill({
        status,
        json,
        headers: {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
          "access-control-allow-headers": "*",
        },
      });
    if (req.method() === "OPTIONS") return reply({});
    if (path === "/auth/v1/token")
      return reply({
        user,
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
        expires_in: 3600,
        token_type: "bearer",
      });
    if (path === "/auth/v1/user") return reply(user);
    if (path === "/auth/v1/logout") {
      logout++;
      return rejectExit ? reply({ message: "Simulated refusal" }, 400) : reply({});
    }
    if (path === "/rest/v1/users")
      return reply(req.method() === "GET" ? [{ categories: ["General"] }] : []);
    if (path === "/rest/v1/rpc/astra_reader_status") {
      readerChecks++;
      return reply({ active: true, last_read_at: null });
    }
    if (path === "/rest/v1/subtasks") return reply([]);
    if (path === "/rest/v1/tasks") {
      if (req.method() === "GET") return reply(tasks);
      if (rejectSave) return reply({ message: "Simulated write failure", code: "23503" }, 400);
      for (const row of req.postDataJSON()) {
        assert.equal(row.user_id, owner);
        const i = tasks.findIndex((t) => t.id === row.id);
        if (i === -1) tasks.push(row);
        else tasks[i] = row;
      }
      return reply([]);
    }
    errors.push(path);
    return reply({}, 404);
  });
  page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (err) => errors.push(err.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const menu = async () => {
    await page.getByRole("button", { name: /Open sync menu/ }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
  };
  await page.goto(origin + "/login", { waitUntil: "networkidle" });
  await page.locator("#email").fill(user.email);
  await page.locator("#password").fill("SyntheticPass123!");
  await button("Sign in").click();
  await page.getByRole("region", { name: "Daily plan" }).waitFor();
  await page.getByText("No recorded read", { exact: true }).first().waitFor();
  assert(readerChecks > 0);
  const card = page.getByRole("region", { name: "Daily plan" });
  const version = card.locator("[data-version]");
  const homeCheck = card.getByRole("button", { name: "Check for updates" });
  const latest = version.getByText(/Up to date · Checked/);
  await latest.waitFor();
  assert.equal(await version.getAttribute("data-version"), installedVersion);
  assert.equal(await version.getByText("Cadence v" + installedVersion).count(), 1);
  const before = checks;
  await Promise.all([page.waitForResponse(origin + "/version.json"), homeCheck.click()]);
  await latest.waitFor();
  assert.equal(checks, before + 1);
  for (const error of ["fail", "invalid"]) {
    marker = error;
    await homeCheck.click();
    await version.getByText(/Couldn’t check/).waitFor();
    assert.equal(await latest.count(), 0);
    marker = "current";
    await homeCheck.click();
    await latest.waitFor();
  }
  await page.getByRole("button", { name: /Open sync menu/ }).click();
  const panel = page.getByRole("menu");
  const menuCheck = panel.getByRole("menuitem", { name: "Check for updates" });
  await panel.getByText(/Up to date/).waitFor();
  assert.equal(await panel.locator("[data-version]").getAttribute("data-version"), installedVersion);
  await page.screenshot({
    path: join(tmpdir(), mobile ? "cadence-version-menu-phone.png" : "cadence-version-menu-desktop.png"),
  });
  marker = "new";
  await menuCheck.click();
  await panel.getByText(/Version 9\.8\.7 available/).waitFor();
  await button("Later").click();
  await version.getByText(/Check again to update/).waitFor();
  await homeCheck.click();
  await button("Update now").waitFor();
  await button("Later").click();
  console.log("PASS Home and sync menu, fresh check, failure, invalid marker, recovery and Later");
  await page.waitForLoadState("networkidle");
  await page.goto(origin + "/board");
  await button("Send to Today").first().click();
  const swap = page.getByRole("dialog", { name: "Today is full" });
  await swap.waitFor();
  await button("Keep in Workspace").click();
  await button("Send to Today").first().click();
  await swap.getByRole("button", { name: /Plan 1.*Swap/ }).click();
  await page.waitForFunction(
    () =>
      JSON.parse(localStorage.getItem("cadence-store:00000000-0000-4000-a000-000000000001")).state
        .unsyncedTaskIds.length === 0,
  );
  assert.equal(tasks.filter((t) => t.is_today).length, 5);
  assert(!tasks[1].is_today && tasks[5].is_today);
  console.log("PASS Daily Focus, reader status, cancel and swap");
  await page.waitForLoadState("networkidle");
  await page.goto(origin + "/inbox");
  await page.getByRole("button", { name: /Connection: Synced/ }).waitFor();
  rejectSave = true;
  const input = page.getByPlaceholder("What's on your mind?");
  await input.fill("Do not lose me");
  await input.press("Enter");
  await page.getByRole("button", { name: /Connection: Sync error/ }).waitFor();
  await button("Update now").click();
  await page.getByText("Sync pending task changes first.").waitFor();
  assert.equal(logout, 0);
  await button("Later").click();
  console.log("PASS an update cannot reload over an unconfirmed task save");
  if (mobile) await menu();
  else await button("Sign out").first().click();
  await button("Cancel").click();
  assert.equal(logout, 0);
  await menu();
  await button("Sync now").click();
  await button("Save my changes").click();
  await button("Save my changes").waitFor();
  assert.equal(logout, 0);
  rejectSave = false;
  await button("Save my changes").click();
  await page.getByRole("button", { name: /Connection: Synced/ }).waitFor();
  assert.equal(tasks.filter((t) => t.title === "Do not lose me").length, 1);
  console.log("PASS failed save, cancel, review and retry");
  await menu();
  const dialog = page.getByRole("dialog", { name: "Sign out of Cadence?" });
  await dialog.getByRole("button", { name: "Sign out" }).click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(logout, 1);
  rejectExit = false;
  await dialog.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL(origin + "/login");
  await page.waitForLoadState("networkidle");
  assert.equal(logout, 2);
  assert(!(await page.evaluate(() => JSON.stringify(localStorage).includes("Do not lose me"))));
  assert.deepEqual(errors, []);
  console.log("PASS logout rejection, retry, private cache cleared");
} catch (error) {
  if (page)
    console.log(
      "Synthetic screen",
      page.url().split("?")[0],
      (await page.locator("body").innerText()).slice(0, 550),
      errors,
    );
  throw error;
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
