// Run from a clean, local production build with Playwright available.
// This uses synthetic demo data and only accepts a loopback origin.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { chromium, webkit } = createRequire(import.meta.url)("playwright");
const output = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-entry-"));
console.log("Evidence", output);
const url = "http://127.0.0.1:3465";
const baseline = process.argv.includes("--baseline");
const isWebkit = process.argv.includes("--webkit");
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errors = [];
async function scenario(browser, route, size, width = 390) {
  const context = await browser.newContext({
    viewport: { width, height: 844 },
    hasTouch: width < 700,
    isMobile: width < 700,
    timezoneId: "Asia/Singapore",
    serviceWorkers: "block",
  });
  try {
    await context.route("**/*", (route) =>
      route
        .request()
        .url()
        .startsWith(url + "/")
        ? route.continue()
        : route.abort(),
    );
    await context.addInitScript(
      ({ size, route }) => {
        const tasks = Array.from({ length: size }, (_, i) => ({
          id: "task-" + i,
          title: "Review sample " + i,
          priority: "Medium",
          order: i,
          subcategory: "",
          category: i % 2 ? "General" : "Projects",
          deadline: "2031-02-20",
          recurrence: "none",
          pomodorosLogged: 0,
          status: route === "inbox" ? "Inbox" : "Not Started",
          subtasks: [{ id: "step-" + i, title: "Review", level: "L1", status: "todo" }],
        }));
        localStorage.setItem("cadence-demo-mode", "1");
        if (!localStorage.getItem("cadence-demo"))
          localStorage.setItem(
            "cadence-demo",
            JSON.stringify({
              version: 1,
              state: { tasks, categories: ["General", "Projects"] },
            }),
          );
        window.writes = 0;
        const save = Storage.prototype.setItem;
        Storage.prototype.setItem = function (k, v) {
          if (k === "cadence-demo") window.writes++;
          return save.call(this, k, v);
        };
        window.samples = [];
        window.readTasks = () => JSON.parse(localStorage.getItem("cadence-demo")).state.tasks;
        document.addEventListener(
          "input",
          () => {
            const start = performance.now();
            const sample = {};
            window.samples.push(sample);
            requestAnimationFrame(() => {
              sample.frame = performance.now() - start;
            });
            window.addEventListener(
              "input",
              () => {
                sample.handler = performance.now() - start;
              },
              { once: true },
            );
          },
          true,
        );
      },
      { size, route },
    );
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(url + "/" + route);
    await page.getByText("Exit demo").waitFor();
    const board = route === "board";
    if (board) await page.getByRole("button", { name: "Add Task", exact: true }).first().click();
    const field = board
      ? page.getByPlaceholder(/^Add to General/)
      : page.getByPlaceholder("What's on your mind?");
    await field.click();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);
    if (!isWebkit && width < 700) {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    }
    await field.pressSequentially("Hi ");
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      window.samples = [];
      window.writes = 0;
    });
    const title = "Pack boxes for Friday 24";
    for (const c of title) {
      await page.keyboard.type(c);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
    }
    assert.equal(await field.inputValue(), "Hi " + title);
    const metrics = await page.evaluate(() => ({
      samples: window.samples,
      writes: window.writes,
      total: readTasks().length,
    }));
    assert.equal(metrics.samples.length, title.length);
    assert.equal(metrics.writes, 0);
    assert.equal(metrics.total, size);
    const stats = { route, size, width, writes: metrics.writes, n: metrics.samples.length };
    for (const key of ["handler", "frame"]) {
      const ms = metrics.samples.map((s) => s[key]).sort((a, b) => a - b);
      assert(ms.every(Number.isFinite));
      stats[key] = [0.5, 0.95].map((p) => Number(ms[Math.ceil(p * ms.length) - 1].toFixed(2)));
    }
    console.log(stats);
    results.push({ ...stats, samples: metrics.samples });
    if (size === 100 && width === 390) {
      await field.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: path.join(output, route + ".png") });
    }
    await field.press("Enter");
    await page.waitForFunction((size) => readTasks().length === size + 1, size);
    const added = await page.evaluate(() => readTasks().at(-1));
    assert.equal(added.title, "Hi " + title);
    assert.equal(added.status, board ? "Not Started" : "Inbox");
    assert.equal(added.category, "General");
    assert.equal(await field.inputValue(), "");
    if (!baseline) {
      assert(stats.frame[1] < 100, "Slow input to animation frame, p95 " + stats.frame[1] + " ms");
      await journeys({ page, field, board, size, width, added });
    }
    await page.waitForLoadState("networkidle");
  } finally {
    await context.close();
  }
}
async function main() {
  const active = await fetch(url)
    .then(() => true)
    .catch(() => false);
  assert(!active, "Choose a free local port before starting the test");
  const server = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "3465"],
    { stdio: "inherit", env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } },
  );
  let browser;
  try {
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw Error("Server exited");
      if (
        await fetch(url + "/manifest.webmanifest")
          .then((r) => r.ok)
          .catch(() => false)
      )
        break;
      await sleep(100);
    }
    browser = isWebkit
      ? await webkit.launch({ executablePath: process.env.CADENCE_WEBKIT })
      : await chromium.launch();
    console.log(browser.version());
    for (const route of ["board", "inbox"]) {
      for (const size of isWebkit ? [8] : [8, 100, 200]) await scenario(browser, route, size);
      await scenario(browser, route, 8, 1280);
    }
    assert.deepEqual(errors, []);
    console.log("PASS", results.length, "cases");
  } finally {
    server.kill("SIGTERM");
    await browser?.close();
    fs.writeFileSync(path.join(output, "timings.json"), JSON.stringify({ results, errors }, null, 2));
  }
}

async function journeys({ page, field, board, size, width, added }) {
  assert(
    !/maximum-scale=1([, ]|$)/.test(await page.locator("meta[name=viewport]").getAttribute("content")),
  );
  if (size !== 8) return;
  const tasks = () => page.evaluate(() => readTasks());
  const entry = field.locator("..");
  const add = entry.getByRole("button", { name: "Add", exact: true });
  if (board) await page.getByRole("button", { name: "Skip for now" }).click();
  await field.fill("   ");
  assert(await add.isDisabled());
  await field.press("Enter");
  assert.equal((await tasks()).length, size + 1);
  await field.fill("  交付 📦   ");
  await field.dispatchEvent("compositionstart");
  await field.press("Enter");
  assert.equal((await tasks()).length, size + 1);
  await field.dispatchEvent("compositionend");
  if (board) {
    const composer = field.locator("../../..");
    await composer.getByLabel("Pick a deadline").fill("2031-02-18");
    await composer.getByLabel("Set life pillar").click();
    await page.getByRole("option", { name: /Health/ }).click();
  }
  await add.click();
  const rows = await tasks();
  assert.equal(rows.length, size + 2);
  assert.equal(rows.at(-1).title, "交付 📦");
  assert.equal(rows.at(-1).deadline, board ? "2031-02-18" : "");
  if (board) {
    assert.equal(rows.at(-1).lifePillar, "Health");
    assert.equal(await field.locator("../../..").getByLabel("Pick a deadline").inputValue(), "");
    await field.fill("Unsaved");
    await field.press("Escape");
    assert.equal(await field.count(), 0);
    await page.getByRole("button", { name: "Add Task", exact: true }).last().click();
    const projects = page.getByPlaceholder("Add to Projects");
    assert.equal(await projects.inputValue(), "");
    await projects.fill("  Switch category  ");
    await projects.locator("../../..").getByLabel("Pick a deadline").fill("2031-01-01");
    await projects.press("Enter");
    assert.equal((await tasks()).at(-1).category, "Projects");
    assert.equal((await tasks()).at(-1).lifePillar, undefined);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await page.getByPlaceholder("New L1 micro-task…").count(), 0);
    const expand = page.getByLabel("Expand micro-tasks").first();
    await expand.click();
    const micro = page.getByPlaceholder("New L1 micro-task…");
    await micro.fill("  Check details  ");
    await page.getByLabel("Collapse micro-tasks").first().click();
    assert(await micro.evaluate((el) => !!el.closest("[inert]")));
    await expand.click();
    assert.equal(await micro.inputValue(), "  Check details  ");
    await micro.press("Enter");
    assert.equal(
      (await tasks()).flatMap((t) => t.subtasks).filter((s) => s.title === "Check details").length,
      1,
    );
    for (const raw of ["", "0", "37", "100"]) {
      const percent = page.locator('input[aria-label="Completion percent"]').first();
      await percent.focus();
      await percent.fill(raw);
      await percent.blur();
      assert.equal(await percent.inputValue(), raw || "0");
    }
    await page.getByLabel("Zoom out").click();
    assert.equal(await page.evaluate(() => Number(localStorage.getItem("cadence:boardZoom"))), 0.9);
  } else {
    const row = page.getByLabel("Inbox task title").first();
    const original = await row.inputValue();
    await row.fill("Cancel this");
    await row.press("Escape");
    assert.equal(await row.inputValue(), original);
    assert.equal((await tasks())[0].title, original);
    await row.fill("  Triage  ");
    await row.press("Enter");
    assert.equal(await row.inputValue(), "Triage");
    await page.getByLabel("File under a board category").first().click();
    await page.getByRole("option", { name: "Projects" }).click();
    const changed = (await tasks())[0];
    assert.equal(changed.category, "Projects");
    assert.equal(changed.status, "Not Started");
    await field.focus();
    await page.keyboard.press("Control+k");
    const quick = page.getByPlaceholder("Add to inbox…");
    await quick.fill("Keep this draft");
    await quick.press("Escape");
    await page.keyboard.press("Control+k");
    assert.equal(await quick.inputValue(), "Keep this draft");
    await quick.press("Enter");
    assert.equal((await tasks()).at(-1).title, "Keep this draft");
    assert.equal((await tasks()).at(-1).status, "Inbox");
  }
  await page.reload();
  await page.getByText("Exit demo").waitFor();
  assert.equal((await tasks()).filter((t) => t.id === added.id).length, 1);
  assert.equal(await page.evaluate(() => localStorage.getItem("cadence-store")), null);
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-timer-clock]").length), 1);
  if (width === 390) {
    for (const w of [320, 360, 430, 768]) {
      await page.setViewportSize({ width: w, height: 710 });
      await page.evaluate(() => document.documentElement.classList.toggle("dark"));
      if (board) {
        await page.getByRole("button", { name: "Add Task", exact: true }).first().click();
      }
      const rect = await field.boundingBox();
      assert(rect.width > 95 && rect.x >= 0 && rect.x + rect.width <= w, JSON.stringify({ w, rect }));
      assert.equal(
        await field.evaluate(
          (el) => parseFloat(getComputedStyle(el).fontSize) >= 16 || innerWidth >= 768,
        ),
        true,
      );
      if (board) await field.press("Escape");
    }
  }
  if (board && width === 1280) {
    for (const layout of ["Collapse", "Jump", "Columns", "Stacked"]) {
      await page.getByRole("button", { name: layout + " layout" }).click();
      await page.getByRole("button", { name: "Add Task", exact: true }).first().click();
      await field.fill("Keep a draft in " + layout);
      if (layout === "Collapse") {
        await page.getByLabel("Collapse General section").click();
        assert(await field.isHidden());
        await page.getByLabel("Expand General section").click();
        assert.equal(await field.inputValue(), "Keep a draft in " + layout);
      }
      await field.press("Escape");
      await page.getByLabel("Expand micro-tasks").first().click();
      assert(await page.getByPlaceholder("New L1 micro-task…").first().isVisible());
      if (layout === "Columns") {
        await page.getByLabel("Close micro-tasks").click();
      } else {
        await page.getByLabel("Collapse micro-tasks").first().click();
      }
    }
  }
  if (!board && width === 390) {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const path of ["/", "/calendar", "/goals", "/recurring", "/timer", "/login"]) {
      await page.waitForLoadState("networkidle");
      const response = await page.goto(url + path);
      assert.equal(response.status(), 200);
      await page.getByText("Exit demo").waitFor();
      assert.equal(await page.locator("[data-timer-clock]").count(), 1);
      assert.equal(await page.locator("[data-prompt]:visible").count(), 0);
      if (path === "/timer") {
        await page.getByRole("heading", { name: "Memento Mori", exact: true }).waitFor();
        await page.evaluate(() => {
          const data = JSON.parse(localStorage.getItem("cadence-demo"));
          data.state.mementoBirthDate = "2000-01-01";
          data.state.mementoLifeExpectancy = 75;
          localStorage.setItem("cadence-demo", JSON.stringify(data));
        });
        await page.waitForLoadState("networkidle");
        await page.reload();
        await page
          .getByText(/years lived/)
          .first()
          .waitFor();
      }
      if (path === "/login") {
        await page.keyboard.press("Control+k");
        assert(await page.getByPlaceholder("Add to inbox…").isHidden());
      }
    }
  }
}

await main();
