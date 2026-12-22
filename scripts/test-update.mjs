// Run from the first production checkout. Pass a second local production checkout
// built with a different NEXT_PUBLIC_CADENCE_BUILD. Only loopback and demo data.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";

const { chromium, webkit } = createRequire(import.meta.url)("playwright");
const ports = [3470, 3471];
const origin = (i) => "http://127.0.0.1:" + ports[i];
const servers = [];
const engines = process.argv.includes("--webkit") ? [webkit] : [chromium];
assert(process.argv[2] && !process.argv[2].startsWith("--"), "Pass the second checkout directory");
const builds = [];
let browser;
try {
  for (const [i, cwd] of [process.cwd(), process.argv[2]].entries()) {
    const url = origin(i) + "/version.json";
    assert(
      !(await fetch(url).then(
        () => true,
        () => false,
      )),
    );
    const server = spawn(
      process.execPath,
      [
        "node_modules/next/dist/bin/next",
        "start",
        "--hostname",
        "127.0.0.1",
        "--port",
        String(ports[i]),
      ],
      { cwd, stdio: "inherit", env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } },
    );
    servers.push(server);
    for (let retry = 0; retry < 80; retry++) {
      if (server.exitCode !== null) throw Error("Local server failed");
      const response = await fetch(url).catch(() => null);
      if (response?.ok) {
        const { build } = await response.json();
        assert(build);
        builds.push(build);
        break;
      }
      await delay(100);
    }
  }
  assert.equal(new Set(builds).size, 2);
  for (const engine of engines) {
    browser = await engine.launch(
      engine === webkit ? { executablePath: process.env.CADENCE_WEBKIT } : {},
    );
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      serviceWorkers: "block",
      timezoneId: "Asia/Singapore",
    });
    let version = 0,
      checks = 0,
      documents = 0,
      failure = false,
      fake = null;
    const errors = [];
    await context.addInitScript(() => {
      localStorage.setItem("cadence-demo-mode", "1");
      localStorage.setItem("cadence-install-dismissed", "1");
      if (!localStorage.getItem("cadence-demo"))
        localStorage.setItem(
          "cadence-demo",
          JSON.stringify({ version: 1, state: { tasks: [], categories: ["General"] } }),
        );
    });
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin(0) || request.method() !== "GET" || url.pathname.startsWith("/api/"))
        return route.abort();
      if (request.isNavigationRequest()) documents++;
      if (url.pathname === "/version.json") {
        checks++;
        if (failure) return route.abort();
        if (fake) return route.fulfill({ json: { build: fake } });
      }
      if (!version) return route.continue();
      const response = await route.fetch({
        url: origin(version) + url.pathname + url.search,
        maxRedirects: 0,
      });
      return route.fulfill({ response });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on("pageerror", (err) => errors.push(err.message));
    await page.clock.install();
    const button = (name) => page.getByRole("button", { name, exact: true });
    const notice = page.getByRole("complementary", { name: "Cadence update" });
    const address = origin(0) + "/inbox?from=phone#draft";
    await page.goto(address);
    await page.waitForLoadState("networkidle");
    assert(checks > 0);
    assert.equal(await notice.count(), 0);
    const field = page.getByPlaceholder("What's on your mind?");
    await field.fill("Keep this draft");
    const resume = async () => {
      await page.clock.fastForward(15000);
      const response = page.waitForResponse(origin(0) + "/version.json");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await (await response).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    };
    fake = "first-notice";
    await resume();
    await button("Later").click();
    const first = checks;
    await resume();
    await page.waitForLoadState("networkidle");
    assert(checks > first);
    assert.equal(await notice.count(), 0);
    version = 1;
    fake = null;
    await resume();
    await notice.waitFor();
    await page.screenshot({ path: path.join(os.tmpdir(), "cadence-update-" + engine.name() + ".png") });
    await button("Update now").click();
    await notice.getByText(/Finish your task draft/).waitFor();
    assert.equal(await field.inputValue(), "Keep this draft");
    await field.press("Enter");
    failure = true;
    await button("Update now").click();
    await notice.getByText(/Try again when online/).waitFor();
    assert.equal(documents, 1);
    failure = false;
    await button("Update now").click();
    await page.getByText("Cadence updated.", { exact: true }).waitFor();
    await page.waitForLoadState("networkidle");
    assert.equal(page.url(), address);
    assert.equal(documents, 2);
    assert.equal(await notice.count(), 0);
    assert.equal(
      await page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("cadence-demo")).state.tasks.filter(
            (t) => t.title === "Keep this draft",
          ).length,
      ),
      1,
    );
    assert.deepEqual(errors, []);
    console.log(
      "PASS",
      engine.name(),
      "build swap, Later, draft, failed check, retry, same URL, one reload and confirmed build",
    );
    await browser.close();
    browser = null;
  }
} finally {
  await browser?.close();
  for (const server of servers) server.kill("SIGTERM");
}
