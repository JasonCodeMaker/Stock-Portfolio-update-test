// Isolated Windows test of Stock Portfolio application updates.
// Runs on a disposable GitHub Actions Windows machine with a sample ledger. It installs the released
// version, upgrades it in place to a test "transition" build, lets that build update itself from this
// repository's Releases, and checks that the ledger survives every step.
//
// node e2e.cjs main     --desktop <dir> --old <installer> --transition <installer> --a <version> --b <version> --out <dir>
// node e2e.cjs offline  --desktop <dir> --b <version> --out <dir>
// node e2e.cjs tampered --desktop <dir> --b <version> --c <version> --out <dir>
const { spawnSync, execFileSync } = require("node:child_process");
const crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path");
const assert = require("node:assert/strict");
const { parseArgs } = require("node:util");

const { values: opt, positionals: [phase] } = parseArgs({
  options: Object.fromEntries(["desktop", "old", "transition", "a", "b", "c", "out"].map((k) => [k, { type: "string" }])),
  allowPositionals: true,
});
for (const key of ["desktop", "old", "transition", "out"]) if (opt[key]) opt[key] = path.resolve(opt[key]);
for (const key of ["old", "transition"]) if (opt[key] !== undefined) assert.ok(fs.existsSync(opt[key]), `${key} installer not found: ${opt[key]}`);
const { _electron: electron } = require(path.join(opt.desktop, "node_modules", "playwright-core"));
fs.mkdirSync(opt.out, { recursive: true });
const results = [];
const record = (name, detail) => {
  results.push({ name, detail });
  console.log(`PASS  ${name}${detail ? "  — " + detail : ""}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ps = (script) => execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" }).trim();
const dataDir = path.join(process.env.APPDATA, "Stack Portfolio");
const updateLog = path.join(opt.out, `updater-${phase}.log`);

function entries() {
  const raw = ps("$e = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Stock Portfolio*' } | Select-Object DisplayName, DisplayVersion, InstallLocation, UninstallString; ConvertTo-Json @($e) -Compress");
  return JSON.parse(raw || "[]");
}
function installedExe() {
  const roots = [path.join(process.env.LOCALAPPDATA, "Programs"), process.env.ProgramFiles];
  for (const root of roots)
    for (const dir of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      const exe = path.join(root, dir, "Stock Portfolio.exe");
      if (fs.existsSync(exe)) return exe;
    }
  return null;
}
// Windows reports four parts (1.4.29.0); the app version has three.
const exeVersion = (exe) => ps(`(Get-Item '${exe}').VersionInfo.ProductVersion`).split(".").slice(0, 3).join(".");
const running = () => ps("@(Get-Process 'Stock Portfolio' -ErrorAction SilentlyContinue).Count") !== "0";
async function stopApp() {
  for (let i = 0; i < 20 && running(); i++) {
    spawnSync("taskkill", ["/IM", "Stock Portfolio.exe", "/F", "/T"], { stdio: "ignore" });
    await sleep(500);
  }
}
function install(installer) {
  const started = Date.now();
  const result = spawnSync(installer, ["/S"], { timeout: 600000 });
  assert.equal(result.status, 0, `installer exit ${result.status}`);
  return Math.round((Date.now() - started) / 1000);
}
async function launch(args = []) {
  const env = { ...process.env, STACK_PORTFOLIO_LOCALE: "en", STACK_PORTFOLIO_UPDATE_LOG: updateLog };
  for (const key of ["ELECTRON_RUN_AS_NODE", "STACK_PORTFOLIO_HEADLESS", "STACK_PORTFOLIO_TEST_DIR"]) delete env[key];
  const app = await electron.launch({ executablePath: installedExe(), args, env, timeout: 60000 });
  const page = await app.firstWindow();
  page.setDefaultTimeout(30000);
  return { app, page };
}
// Opens the sample ledger (first launch) or waits for it to reopen (later launches).
async function openLedger(page) {
  const home = await page.evaluate(() => window.portfolio.home());
  if (!home.mode) {
    const skip = page.getByRole("button", { name: /Skip for now|暂时跳过/ });
    if (await skip.count()) await skip.click();
    await page.getByRole("button", { name: /Open Sample Ledger|打开示例账本/ }).click();
  }
  await page.getByRole("heading", { level: 1, name: /^(Overview|总览)$/ }).waitFor();
  return home;
}
// What must survive an upgrade: every recorded activity and the ledger's files.
async function ledger(page) {
  const history = await page.evaluate(() => window.portfolio.history({ limit: 500 }));
  const text = JSON.stringify(history);
  const rows = Array.isArray(history) ? history.length : Array.isArray(history?.rows) ? history.rows.length : -1;
  return { rows, hash: crypto.createHash("sha256").update(text).digest("hex").slice(0, 16),
    files: fs.readdirSync(dataDir).filter((name) => /\.sqlite$|^ledger-key/.test(name)).sort() };
}
const workspace = () => JSON.parse(fs.readFileSync(path.join(dataDir, "workspace.json"), "utf8"));
const state = (page) => page.evaluate(() => window.portfolio.updateState());
async function until(page, done, seconds, label) {
  const seen = [], started = Date.now();
  let last;
  while (Date.now() - started < seconds * 1000) {
    last = await state(page);
    if (seen.at(-1)?.status !== last.status) seen.push({ status: last.status, at: Math.round((Date.now() - started) / 100) / 10 });
    if (done(last)) return { last, seen };
    await sleep(250);
  }
  assert.fail(`${label}: timed out in state ${JSON.stringify(last)}; saw ${JSON.stringify(seen)}`);
}
const logText = () => (fs.existsSync(updateLog) ? fs.readFileSync(updateLog, "utf8") : "");
const hosts = () => [...new Set([...logText().matchAll(/https?:\/\/([^/\s"']+)/g)].map((m) => m[1]))].sort();

const phases = {
  async main() {
    // 1. The released version, with a ledger.
    assert.equal(installedExe(), null, "machine starts without the app");
    record("Install the released version", `${install(opt.old)} s`);
    const exe = installedExe();
    assert.ok(exe, "released version installed");
    const dir = path.dirname(exe), oldVersion = exeVersion(exe);
    let { app, page } = await launch();
    await openLedger(page);
    const before = await ledger(page), prefsBefore = workspace();
    assert.ok(before.rows > 0, "sample ledger has activities");
    assert.equal(typeof (await page.evaluate(() => window.portfolio.updateState)), "undefined", "the released version has no updater");
    await page.screenshot({ path: path.join(opt.out, "1-released.png") });
    await app.close();
    await stopApp();
    record("Released version opens a ledger", `version ${oldVersion}, ${before.rows} activities, files ${before.files.join(", ")}, installed in ${dir}`);

    // 2. Manual in-place transition.
    record("Install the transition build over it", `${install(opt.transition)} s`);
    assert.equal(installedExe(), exe, "same install directory");
    assert.equal(exeVersion(exe), opt.a);
    assert.equal(entries().length, 1, `one Windows app entry: ${JSON.stringify(entries())}`);
    const launched = Date.now();
    ({ app, page } = await launch());
    const home = await openLedger(page);
    assert.equal(home.appVersion, opt.a);
    assert.deepEqual(await ledger(page), before, "ledger unchanged by the transition");
    assert.equal(workspace().mode, prefsBefore.mode, "preferences kept");
    record("Transition keeps the ledger and one app entry", `now ${opt.a}; same ${before.rows} activities and files`);

    // 3. Routine update: discovered and downloaded by itself.
    const found = await until(page, (s) => s.status === "ready" || s.status === "failed", 900, "update discovery");
    assert.equal(found.last.status, "ready", `update not ready: ${JSON.stringify(found)}\n${logText().slice(-3000)}`);
    assert.equal(found.last.version, opt.b);
    const sinceLaunch = Math.round((Date.now() - launched) / 1000);
    record("Update discovered and downloaded in the background", `${opt.a} found ${opt.b}; states ${found.seen.map((s) => `${s.status}@${s.at}s`).join(" → ")}; ready ${sinceLaunch} s after launch`);
    const dialog = page.getByRole("dialog", { name: "A new version is ready to install" });
    await dialog.waitFor();
    const shown = (await dialog.innerText()).replace(/\s+/g, " ");
    assert.ok(shown.includes(`Current version ${opt.a}`) && shown.includes(`New version ${opt.b}`), shown);
    assert.ok(shown.includes("Test release notes line one"), `notes from the release: ${shown}`);
    await page.screenshot({ path: path.join(opt.out, "2-dialog.png") });
    record("Dialog shows both versions and the release notes", shown.slice(0, 160));

    // 4. Deferring keeps the session and the old version.
    await dialog.getByRole("button", { name: "Remind me later" }).click();
    await dialog.waitFor({ state: "detached" });
    await sleep(3000);
    assert.equal((await page.evaluate(() => window.portfolio.home())).appVersion, opt.a);
    assert.deepEqual(await ledger(page), before);
    assert.equal(exeVersion(exe), opt.a, "nothing installed while deferred");
    await page.screenshot({ path: path.join(opt.out, "3-deferred.png") });
    record("Deferring does not restart or install", "app still usable on " + opt.a);

    // 5. Install on request.
    await page.getByRole("navigation").getByRole("button", { name: "View and update" }).click();
    await dialog.waitFor();
    const closed = new Promise((resolve) => app.on("close", resolve));
    const clicked = Date.now();
    await dialog.getByRole("button", { name: "Restart and update" }).click();
    await Promise.race([closed, sleep(120000).then(() => assert.fail("app did not quit for the update"))]);
    const quit = Math.round((Date.now() - clicked) / 1000);
    let relaunched = false;
    for (let i = 0; i < 600; i++) {
      if (fs.existsSync(exe) && exeVersion(exe) === opt.b && running()) { relaunched = true; break; }
      await sleep(1000);
    }
    const total = Math.round((Date.now() - clicked) / 1000);
    assert.ok(relaunched, `not updated and relaunched: version ${fs.existsSync(exe) ? exeVersion(exe) : "missing"}, running ${running()}\n${logText().slice(-3000)}`);
    record("Restart and update installs and reopens the app", `quit after ${quit} s; ${opt.b} running ${total} s after the click`);
    await sleep(8000);
    await stopApp();
    assert.equal(installedExe(), exe, "same install directory after the update");
    assert.equal(entries().length, 1, `one Windows app entry: ${JSON.stringify(entries())}`);
    assert.equal(workspace().appUpdate?.installed ?? null, null, "the relaunched app reported the update once");

    // 6. The updated version opens the same ledger.
    ({ app, page } = await launch());
    const after = await openLedger(page);
    assert.equal(after.appVersion, opt.b);
    assert.deepEqual(await ledger(page), before, "ledger unchanged by the update");
    await page.screenshot({ path: path.join(opt.out, "4-updated.png") });
    const settled = await until(page, (s) => !["idle", "checking"].includes(s.status), 120, "check after update");
    await app.close();
    await stopApp();
    record("Updated version opens the same ledger", `${opt.b}; same ${before.rows} activities and files; next check: ${settled.last.status}`);
    record("Hosts contacted by the updater", hosts().join(", "));
  },

  // A launch with no route to the network must stay usable and report a quiet failure.
  async offline() {
    const { app, page } = await launch(["--proxy-server=http://127.0.0.1:9"]);
    const home = await openLedger(page);
    const found = await until(page, (s) => s.status === "failed" || s.status === "ready" || s.status === "current", 180, "offline check");
    assert.equal(found.last.status, "failed", JSON.stringify(found));
    assert.equal(await page.getByRole("dialog").count(), 0, "no dialog for a failed check");
    assert.ok((await ledger(page)).rows > 0);
    await page.getByRole("navigation").getByRole("button", { name: "Settings", exact: true }).click();
    const row = await page.getByRole("group", { name: "Version and updates" }).innerText();
    assert.ok(row.includes("Couldn't check for updates"), row);
    await page.screenshot({ path: path.join(opt.out, "5-offline.png") });
    await app.close();
    await stopApp();
    assert.equal(home.appVersion, opt.b);
    record("No network: the app stays usable and reports quietly", `states ${found.seen.map((s) => `${s.status}@${s.at}s`).join(" → ")}`);
  },

  // The newest release now carries an installer whose hash does not match its manifest.
  async tampered() {
    const exe = installedExe();
    const { app, page } = await launch();
    await openLedger(page);
    const before = await ledger(page);
    // A release published seconds ago may not be visible yet, so ask again until the app sees it.
    let found, asked = 0;
    const all = [];
    for (;;) {
      found = await until(page, (s) => s.status === "failed" || s.status === "ready" || s.status === "current", 900, "tampered release");
      all.push(...found.seen);
      if (found.last.status !== "current" || ++asked > 30) break;
      await sleep(20000);
      await page.evaluate(() => window.portfolio.updateCheck());
    }
    found.seen = all;
    found.asked = asked;
    assert.equal(found.last.status, "failed", `a package with a wrong hash must not become ready: ${JSON.stringify(found)}`);
    assert.ok(found.seen.some((s) => s.status === "downloading"), `the bad package was offered: ${JSON.stringify(found.seen)}`);
    assert.ok(/sha512 checksum mismatch/i.test(logText()), logText().slice(-2000));
    assert.equal(await page.getByRole("dialog").count(), 0);
    assert.deepEqual(await ledger(page), before);
    await page.screenshot({ path: path.join(opt.out, "6-tampered.png") });
    await app.close();
    await stopApp();
    assert.equal(exeVersion(exe), opt.b, "the bad package was not installed");
    record("Wrong hash: the package is rejected and never offered", `${opt.c} downloaded, rejected; still on ${opt.b}; seen after ${found.asked} extra check(s); states ${found.seen.map((s) => `${s.status}@${s.at}s`).join(" → ")}`);
  },
};

phases[phase]().then(() => {
  fs.writeFileSync(path.join(opt.out, `results-${phase}.json`), JSON.stringify(results, null, 2));
}).catch(async (error) => {
  console.error("FAIL ", error.stack || error);
  fs.writeFileSync(path.join(opt.out, `results-${phase}.json`), JSON.stringify([...results, { name: "FAILED", detail: String(error.stack || error).slice(0, 4000) }], null, 2));
  try { await stopApp(); } catch {}
  process.exit(1);
});
