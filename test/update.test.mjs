// virama update, the notice and the automatic update. Every test uses stand-ins for the registry, npm and
// launchctl: nothing here reaches the network or loads a launchd job.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentPath, jobNode, MIN_NODE, plist, readAgent } from "../src/agent.mjs";
import { resolveConfig } from "../src/config.mjs";
import { createDaemon } from "../src/daemon.mjs";
import { DAY_MS, execRun, isAlive, isNewer, loadNotifier, maybeAutoUpdate, noticeText, npmCommand, RECORD, readUpdateJson, showNotice, takeLock, update, writeUpdateJson } from "../src/update.mjs";

const SAVED_NODE = "/opt/node22/bin/node";
const quiet = { log: () => {}, err: () => {} };

/** A Mac set up by the developer script: the app folder, the saved job file, the settings. */
function world({ settings = {}, version = "1.0.0", config = true } = {}) {
	const home = mkdtempSync(join(tmpdir(), "virama-update-"));
	const app = join(home, ".virama", "app");
	mkdirSync(join(app, "bin"), { recursive: true });
	writeFileSync(join(app, "package.json"), JSON.stringify({ name: "virama", version }));
	writeFileSync(join(app, "bin", "virama.mjs"), "// the old copy\n");
	const configPath = join(home, ".virama", "config.json");
	writeFileSync(configPath, JSON.stringify(settings));
	const jobPath = agentPath(home);
	mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
	const saved = plist({ node: SAVED_NODE, script: join(app, "bin", "virama.mjs"), config: config ? configPath : undefined, logPath: join(home, ".virama", "virama.log") });
	writeFileSync(jobPath, saved);
	const cfg = resolveConfig(settings, { home });
	return { home, app, jobPath, saved, cfg, configPath };
}

/**
 * Stand-ins for npm and launchctl. `latest` is what the registry names; the install writes a new copy into the
 * staging folder; a restart writes live.json unless `live` is false. `t` is the clock; `sleep` moves it.
 */
function fakes(w, { latest = "1.1.0", installed = latest, liveVersion = installed, trashPanda = null, trashPandaHave = trashPanda, live = true, failInstall = false, failLaunchctl = false, view = null } = {}) {
	const calls = [];
	const clock = { t: Date.parse("2026-12-03T10:00:00Z") };
	const exec = async (cmd, args) => {
		calls.push([cmd, ...args]);
		if (args.includes("view")) return view ?? { code: 0, stdout: `${latest}\n`, stderr: "" };
		if (args.includes("install")) {
			if (failInstall) return { code: 1, stdout: "", stderr: "npm ERR! no space\n" };
			const fresh = join(args[args.indexOf("--prefix") + 1], "lib", "node_modules", "virama");
			mkdirSync(join(fresh, "bin"), { recursive: true });
			writeFileSync(join(fresh, "package.json"), JSON.stringify({ name: "virama", version: installed, dependencies: trashPanda ? { "@oficiallyakshay/trash-panda": trashPanda } : {} }));
			writeFileSync(join(fresh, "bin", "virama.mjs"), "// the new copy\n");
			if (trashPandaHave) {
				mkdirSync(join(fresh, "node_modules", "@oficiallyakshay", "trash-panda"), { recursive: true });
				writeFileSync(join(fresh, "node_modules", "@oficiallyakshay", "trash-panda", "package.json"), JSON.stringify({ name: "@oficiallyakshay/trash-panda", version: trashPandaHave }));
			}
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "launchctl") {
			if (failLaunchctl) return { code: 5, stdout: "", stderr: "Input/output error\n" };
			if (live && (args[0] === "kickstart" || args[0] === "bootstrap")) writeFileSync(w.cfg.livePath, JSON.stringify({ at: new Date(clock.t + 1000).toISOString(), version: liveVersion }));
			return { code: 0, stdout: "", stderr: "" };
		}
		throw new Error(`unexpected ${cmd}`);
	};
	const resumed = [];
	return {
		calls,
		clock,
		resumed,
		launchctl: () => calls.filter((c) => c[0] === "launchctl").map((c) => c[1]),
		opts: {
			cfg: w.cfg,
			home: w.home,
			exec,
			uid: 501,
			runNode: () => "22.11.0\n",
			alive: () => false,
			resumeAll: () => resumed.push(JSON.parse(readFileSync(join(w.app, "package.json"), "utf8")).version),
			now: () => clock.t,
			sleep: async (ms) => {
				clock.t += ms;
			},
			...quiet,
		},
	};
}

const appVersion = (w) => JSON.parse(readFileSync(join(w.app, "package.json"), "utf8")).version;

function fakeNotifier(found) {
	const made = [];
	const factory = async (opts) => {
		const n = { opts, shown: null, update: found, notify: (o) => (n.shown = o) };
		made.push(n);
		return n;
	};
	return { made, factory };
}

test("no notice without a terminal, in --json or with the notifier off", async () => {
	const w = world();
	const base = { root: w.app, updatePath: w.cfg.updatePath };
	const off = fakeNotifier({ current: "1.0.0", latest: "1.1.0" });
	const cases = [
		{ argv: ["status"], env: {}, isTTY: false },
		{ argv: ["status", "--json"], env: {}, isTTY: true },
		{ argv: ["status"], env: { NO_UPDATE_NOTIFIER: "1" }, isTTY: true },
		{ argv: ["status"], env: { CI: "true" }, isTTY: true },
		{ argv: ["run"], env: {}, isTTY: true },
		{ argv: ["watch"], env: {}, isTTY: true },
		{ argv: ["update"], env: {}, isTTY: true },
	];
	for (const c of cases) assert.equal(await showNotice({ ...base, ...c, notifierImpl: off.factory }), null, JSON.stringify(c));
	assert.equal(off.made.length, 0, "a silent case never loads the notifier");

	// A terminal: one notice naming both versions and the command.
	const on = fakeNotifier({ current: "1.0.0", latest: "1.1.0" });
	const text = await showNotice({ ...base, argv: ["status"], env: {}, isTTY: true, notifierImpl: on.factory });
	assert.match(text, /1\.0\.0 → 1\.1\.0/);
	assert.match(text, /virama update/);
	assert.equal(on.made[0].shown.message, text);
	assert.equal(on.made[0].shown.defer, false, "shown now, last after the command");
	assert.equal(readUpdateJson(w.cfg.updatePath).latest, "1.1.0");

	// A global npm install: the notice names the npm command and the restart, never virama update.
	const npmNotice = noticeText({ current: "1.0.0", latest: "1.1.0", record: { ...RECORD }, npm: true });
	assert.match(npmNotice, /npm install --global virama@latest/);
	assert.match(npmNotice, /launchctl kickstart -k gui\/\$\(id -u\)\/dev\.virama/);
	assert.doesNotMatch(npmNotice, /virama update/);
	const npmRoot = join(w.home, "g", "lib", "node_modules", "virama");
	mkdirSync(npmRoot, { recursive: true });
	writeFileSync(join(npmRoot, "package.json"), JSON.stringify({ name: "virama", version: "1.0.0" }));
	const viaNpm = fakeNotifier({ current: "1.0.0", latest: "1.1.0" });
	assert.match(await showNotice({ ...base, root: npmRoot, argv: ["status"], env: {}, isTTY: true, notifierImpl: viaNpm.factory }), /npm install --global virama@latest/);

	// A failed check prints nothing.
	const broken = async () => {
		throw new Error("no network");
	};
	assert.equal(await showNotice({ ...base, argv: ["status"], env: {}, isTTY: true, notifierImpl: broken }), null);
	// A failed update shows in the next notice.
	writeUpdateJson(w.cfg.updatePath, { lastResult: "failed", lastTo: "1.1.0", lastError: "no space" });
	const again = fakeNotifier({ current: "1.0.0", latest: "1.1.0" });
	assert.match(await showNotice({ ...base, argv: ["status"], env: {}, isTTY: true, notifierImpl: again.factory }), /update to 1\.1\.0 failed: no space/);
});

test("one background check a day", async () => {
	const w = world();
	const n = fakeNotifier(undefined);
	assert.equal(await showNotice({ root: w.app, updatePath: w.cfg.updatePath, argv: ["status"], env: {}, isTTY: true, notifierImpl: n.factory }), null);
	assert.equal(n.made.length, 1);
	assert.equal(n.made[0].opts.updateCheckInterval, DAY_MS);
	assert.deepEqual(n.made[0].opts.pkg, { name: "virama", version: "1.0.0" });
	assert.equal(n.made[0].shown, null, "no result yet: nothing shown, and nothing waited for");
	// The same version, or an older one, is no news.
	const same = fakeNotifier({ current: "1.0.0", latest: "1.0.0" });
	assert.equal(await showNotice({ root: w.app, updatePath: w.cfg.updatePath, argv: ["status"], env: {}, isTTY: true, notifierImpl: same.factory }), null);
});

test("the real notifier draws a bordered notice naming both versions and virama update", async () => {
	const w = world();
	const printed = [];
	const before = { error: console.error, env: process.env.NO_UPDATE_NOTIFIER, tty: process.stdout.isTTY };
	try {
		// The real package, with its check switched off and one found result put in by hand: no network call.
		// The suite runs under `npm test`, where the package hides its notice unless told not to.
		const seeded = async (o) => Object.assign(await loadNotifier({ ...o, shouldNotifyInNpmScript: true }), { update: { current: "1.0.0", latest: "1.1.0" } });
		process.stdout.isTTY = true;
		delete process.env.NO_UPDATE_NOTIFIER;
		console.error = (text) => printed.push(text);
		await showNotice({ root: w.app, updatePath: w.cfg.updatePath, argv: ["status"], env: {}, isTTY: true, notifierImpl: seeded });
	} finally {
		console.error = before.error;
		process.stdout.isTTY = before.tty;
		if (before.env !== undefined) process.env.NO_UPDATE_NOTIFIER = before.env;
	}
	const out = printed.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
	assert.match(out, /[╭┌]/, "bordered");
	assert.match(out, /1\.0\.0 → 1\.1\.0/);
	assert.match(out, /Run virama update to install it\./);
	if (process.env.VIRAMA_NOTICE_OUT) writeFileSync(process.env.VIRAMA_NOTICE_OUT, printed.join("\n"));
});

test("a failed update puts the old copy and its job file back", async () => {
	// A new Node in the settings changes the job file; the new version never writes live.json.
	const w = world({ settings: { nodePath: "/opt/node24/bin/node" } });
	const f = fakes(w, { live: false });
	assert.equal(await update(f.opts), 1);
	assert.equal(appVersion(w), "1.0.0", "the old copy is back in place");
	assert.equal(readFileSync(join(w.app, "bin", "virama.mjs"), "utf8"), "// the old copy\n");
	assert.equal(existsSync(`${w.app}.old`), false);
	assert.equal(readFileSync(w.jobPath, "utf8"), w.saved, "the old job file is back");
	assert.deepEqual(f.launchctl(), ["bootout", "bootstrap", "bootout", "bootstrap"], "the old job is loaded again");
	const rec = readUpdateJson(w.cfg.updatePath);
	assert.equal(rec.lastResult, "failed");
	assert.match(rec.lastError, /no live\.json within 30 seconds/);
	assert.deepEqual([rec.lastFrom, rec.lastTo], ["1.0.0", "1.1.0"]);
	assert.deepEqual(f.resumed, ["1.0.0"], "no run is left paused");

	// The new copy is gone between the two renames: the old one, already moved aside, goes back to its place.
	const gone = world();
	const lost = fakes(gone);
	const vanish = () => {
		const install = lost.calls.find((c) => c.includes("install"));
		rmSync(join(install[install.indexOf("--prefix") + 1], "lib", "node_modules", "virama"), { recursive: true });
	};
	assert.equal(await update({ ...lost.opts, resumeAll: vanish }), 1);
	assert.equal(existsSync(join(gone.app, "package.json")), true, "a copy is at the path the job runs");
	assert.equal(appVersion(gone), "1.0.0");
	assert.equal(existsSync(`${gone.app}.old`), false);
	assert.equal(readFileSync(gone.jobPath, "utf8"), gone.saved);
	assert.match(readUpdateJson(gone.cfg.updatePath).lastError, /ENOENT/);

	// The old daemon writes one more fresh live.json before it stops: its version is not the new one, so the update fails.
	const stale = world();
	const old = fakes(stale, { liveVersion: "1.0.0" });
	assert.equal(await update(old.opts), 1);
	assert.equal(appVersion(stale), "1.0.0", "the old copy is back in place");
	assert.equal(readFileSync(stale.jobPath, "utf8"), stale.saved);
	assert.equal(readUpdateJson(stale.cfg.updatePath).lastResult, "failed");
	assert.match(readUpdateJson(stale.cfg.updatePath).lastError, /1\.1\.0 wrote no live\.json within 30 seconds/);

	// A reload that fails, and fails again on the way back, is reported with both causes.
	const w2 = world();
	const g = fakes(w2, { failLaunchctl: true });
	const errs = [];
	assert.equal(await update({ ...g.opts, err: (m) => errs.push(m) }), 1);
	assert.equal(appVersion(w2), "1.0.0");
	assert.match(errs[0], /launchctl kickstart: Input\/output error; putting the old copy back: launchctl kickstart/);

	// A failed install changes nothing.
	const w3 = world();
	const h = fakes(w3, { failInstall: true });
	assert.equal(await update(h.opts), 1);
	assert.equal(appVersion(w3), "1.0.0");
	assert.deepEqual(h.launchctl(), []);
	assert.match(readUpdateJson(w3.cfg.updatePath).lastError, /install: npm ERR! no space/);

	// A new copy that names another version is refused before the swap.
	const w4 = world();
	const k = fakes(w4, { installed: "1.0.9" });
	assert.equal(await update(k.opts), 1);
	assert.equal(appVersion(w4), "1.0.0");
	assert.match(readUpdateJson(w4.cfg.updatePath).lastError, /says it is 1\.0\.9/);
});

test("an update never saves process.execPath", async () => {
	const w = world();
	const f = fakes(w);
	assert.equal(await update(f.opts), 0);
	assert.equal(appVersion(w), "1.1.0");
	assert.equal(readFileSync(join(`${w.app}.old`, "package.json"), "utf8").includes("1.0.0"), true, "the old copy is kept as .old");
	const job = readFileSync(w.jobPath, "utf8");
	assert.ok(!job.includes(process.execPath), "the caller's Node is never saved");
	assert.equal(readAgent(w.jobPath).node, SAVED_NODE);
	// plist has no default Node, and the job's Node comes from the setting or the saved job, checked by running it.
	assert.throws(() => plist({ script: "/x/bin/virama.mjs", logPath: "/x/v.log" }), /needs the Node/);
	assert.throws(() => jobNode({ nodePath: null, saved: null, run: () => "22.0.0" }), /set nodePath/);
	assert.throws(() => jobNode({ nodePath: "node", saved: null, run: () => "22.0.0" }), /full path/);
	assert.throws(() => jobNode({ nodePath: "/old/node", saved: null, run: () => "18.19.0" }), /Node 18\.19\.0; Virama needs Node 22/);
	assert.throws(() => jobNode({ nodePath: "/old/node", saved: null, run: () => "20.18.0" }), /Node 20\.18\.0; Virama needs Node 22/);
	assert.throws(
		() =>
			jobNode({
				nodePath: "/gone/node",
				saved: null,
				run: () => {
					throw new Error("ENOENT");
				},
			}),
		/does not run: ENOENT/,
	);
	assert.equal(jobNode({ nodePath: null, saved: { node: SAVED_NODE }, run: () => "22.0.0" }), SAVED_NODE);
	assert.equal(jobNode({ nodePath: process.execPath, saved: null }), process.execPath, "the real check runs the Node it names");
	// A bad Node stops the update before anything changes.
	const w2 = world({ settings: { nodePath: "/old/node" } });
	const g = fakes(w2);
	assert.equal(await update({ ...g.opts, runNode: () => "18.0.0" }), 1);
	assert.equal(g.calls.length, 0);
});

test("a changed job file is reloaded", async () => {
	const w = world({ settings: { nodePath: "/opt/node24/bin/node" } });
	const f = fakes(w);
	assert.equal(await update(f.opts), 0);
	assert.deepEqual(f.launchctl(), ["bootout", "bootstrap"]);
	assert.equal(readAgent(w.jobPath).node, "/opt/node24/bin/node");
	assert.equal(readAgent(w.jobPath).config, w.configPath, "the job keeps its settings file");
	// An unchanged job file needs only a restart.
	const w2 = world({ config: false });
	const g = fakes(w2);
	assert.equal(await update(g.opts), 0);
	assert.deepEqual(g.launchctl(), ["kickstart"]);
	assert.equal(readFileSync(w2.jobPath, "utf8"), w2.saved);
});

test("paused runs resume before the swap", async () => {
	const w = world();
	const f = fakes(w);
	assert.equal(await update(f.opts), 0);
	assert.deepEqual(f.resumed, ["1.0.0"], "resumed once, while the old copy was still in place");
	// Without a stand-in, the resume-all path runs on the pause record (empty here).
	const w2 = world();
	const g = fakes(w2);
	const { resumeAll, ...opts } = g.opts;
	assert.equal(await update(opts), 0);
	assert.equal(appVersion(w2), "1.1.0");
});

test("a held cleanup lock delays the swap", async () => {
	const w = world();
	const f = fakes(w, { trashPanda: "2.0.0" });
	mkdirSync(join(w.cfg.trashPandaDir, "lock"), { recursive: true });
	writeFileSync(join(w.cfg.trashPandaDir, "lock", "owner.json"), JSON.stringify({ pid: 4242 }));
	let checks = 0;
	const waits = [];
	const alive = (pid) => pid === 4242 && ++checks <= 3;
	assert.equal(await update({ ...f.opts, alive, log: (m) => waits.push(m) }), 0);
	assert.equal(waits.filter((m) => /waiting for it/.test(m)).length, 3, "the swap waited while the cleanup ran");
	assert.equal(appVersion(w), "1.1.0");

	// The automatic update never waits: with the lock held it installs nothing and counts no try.
	const w2 = world();
	const g = fakes(w2, { trashPanda: "2.0.0" });
	mkdirSync(join(w2.cfg.trashPandaDir, "lock"), { recursive: true });
	writeFileSync(join(w2.cfg.trashPandaDir, "lock", "owner.json"), JSON.stringify({ pid: 4242 }));
	writeUpdateJson(w2.cfg.updatePath, { autoAt: new Date().toISOString() });
	assert.equal(await update({ ...g.opts, auto: true, alive: (pid) => pid === 4242 }), 3);
	assert.equal(g.calls.length, 0);
	assert.equal(readUpdateJson(w2.cfg.updatePath).autoAt, null, "no try counted");
	// A cleanup that starts after the install: the automatic update stops before the swap.
	let held = false;
	const h = fakes(w2, { trashPanda: "2.0.0" });
	const resumeAll = () => {
		held = true;
	};
	assert.equal(await update({ ...h.opts, auto: true, resumeAll, alive: (pid) => pid === 4242 && held }), 3);
	assert.equal(appVersion(w2), "1.0.0");

	// The new copy must hold the exact trash-panda its manifest names.
	const w3 = world();
	const k = fakes(w3, { trashPanda: "2.0.0", trashPandaHave: "1.9.0" });
	assert.equal(await update(k.opts), 1);
	assert.match(readUpdateJson(w3.cfg.updatePath).lastError, /trash-panda 1\.9\.0, not 2\.0\.0/);
	const w4 = world();
	const m = fakes(w4, { trashPanda: "2.0.0", trashPandaHave: null });
	assert.equal(await update(m.opts), 1);
	assert.match(readUpdateJson(w4.cfg.updatePath).lastError, /trash-panda none, not 2\.0\.0/);
	assert.equal(appVersion(w4), "1.0.0");
});

test("autoUpdate off does nothing, and on runs at most once a day", () => {
	const spawned = [];
	const spawnImpl = (cmd, args, opts) => {
		spawned.push({ cmd, args, opts });
		return { unref() {} };
	};
	const off = world();
	let t = Date.parse("2026-12-03T10:00:00Z");
	assert.equal(maybeAutoUpdate({ cfg: off.cfg, now: () => t, spawnImpl }), false);
	assert.equal(existsSync(off.cfg.updatePath), false, "off writes nothing");
	const on = world({ settings: { autoUpdate: true } });
	assert.equal(maybeAutoUpdate({ cfg: on.cfg, now: () => t, spawnImpl, nodePath: SAVED_NODE, script: "/app/bin/virama.mjs", args: ["--config", "/c.json"] }), true);
	assert.deepEqual(spawned[0].args, ["/app/bin/virama.mjs", "update", "--auto", "--config", "/c.json"]);
	assert.equal(spawned[0].cmd, SAVED_NODE);
	assert.equal(spawned[0].opts.detached, true, "its own process, which outlives the job's restart");
	t += DAY_MS - 1;
	assert.equal(maybeAutoUpdate({ cfg: on.cfg, now: () => t, spawnImpl }), false, "a failed or finished try still counts for a day");
	t += 1;
	assert.equal(maybeAutoUpdate({ cfg: on.cfg, now: () => t, spawnImpl }), true);
	assert.equal(spawned.length, 2);
	// A dry run never updates.
	const dry = world({ settings: { autoUpdate: true, dryRun: true } });
	assert.equal(maybeAutoUpdate({ cfg: dry.cfg, now: () => t, spawnImpl }), false);
	// The update never turns it on: the settings file is not written.
	assert.equal(readFileSync(off.configPath, "utf8"), "{}");

	// The always-on job asks once a minute, never while hot, and only with the setting on.
	for (const [settings, cpu, want] of [
		[{ autoUpdate: true }, 20, 2],
		[{ autoUpdate: true, holdSec: 10 }, 99, 0],
		[{ autoUpdate: false }, 20, 0],
	]) {
		const w = world({ settings: { intervalSec: 10, ...settings } });
		let asked = 0;
		let now = 0;
		const d = createDaemon(w.cfg, { log: () => {}, readProcesses: () => [], readCpu: () => cpu, readPressure: () => ({ level: 1, ok: true }), readSwap: () => 40, readTop: async () => null, openFiles: async () => new Map(), sys: { signal: () => true, run: () => true }, now: () => now, mono: () => now, autoUpdate: () => asked++ });
		for (let i = 0; i < 3; i++) d.check();
		now += 60_000;
		d.check();
		assert.equal(asked, want, JSON.stringify(settings));
	}
});

test("two updates never run at once", async () => {
	const w = world();
	const f = fakes(w);
	const lock = join(w.home, ".virama", "update.lock");
	assert.equal(takeLock(lock, { pid: 777, alive: () => true }), true);
	const errs = [];
	assert.equal(await update({ ...f.opts, alive: (pid) => pid === 777, err: (m) => errs.push(m) }), 3);
	assert.match(errs[0], /already running/);
	assert.equal(f.calls.length, 0);
	assert.equal(maybeAutoUpdate({ cfg: resolveConfig({ autoUpdate: true }, { home: w.home }), alive: (pid) => pid === 777, spawnImpl: () => assert.fail("no second update") }), false);
	// A dead holder's lock is stale: the next update takes it, and lets it go when done.
	assert.equal(await update(f.opts), 0);
	assert.equal(existsSync(lock), false);
	assert.equal(isAlive(process.pid), true);
	assert.equal(isAlive(1), true, "a process of another user counts as alive");
});

test("update.json holds every key", async () => {
	const w = world();
	const f = fakes(w);
	assert.equal(await update(f.opts), 0);
	const saved = JSON.parse(readFileSync(w.cfg.updatePath, "utf8"));
	for (const k of ["checkedAt", "current", "latest", "lastResult", "lastAt", "lastFrom", "lastTo", "lastError"]) assert.ok(Object.hasOwn(saved, k), k);
	assert.deepEqual(Object.keys(saved).sort(), Object.keys(RECORD).sort());
	assert.equal(saved.lastResult, "ok");
	assert.deepEqual([saved.current, saved.latest, saved.lastFrom, saved.lastTo], ["1.0.0", "1.1.0", "1.0.0", "1.1.0"]);
	// A broken file reads as the empty record.
	writeFileSync(w.cfg.updatePath, "{");
	assert.deepEqual(readUpdateJson(w.cfg.updatePath), { ...RECORD });
});

test("the newest version, no package yet, or no answer from the registry changes nothing", async () => {
	const w = world();
	const same = fakes(w, { latest: "1.0.0" });
	const said = [];
	assert.equal(await update({ ...same.opts, log: (m) => said.push(m) }), 0);
	assert.match(said[0], /1\.0\.0 is the newest version/);
	// Not on npm yet: "already newest", never a failed update.
	const none = fakes(w, { view: { code: 1, stdout: "", stderr: "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/virama\n" } });
	assert.equal(await update(none.opts), 0);
	assert.equal(readUpdateJson(w.cfg.updatePath).lastResult, "none");
	const down = fakes(w, { view: { code: 1, stdout: "", stderr: "npm error code ETIMEDOUT\n" } });
	const errs = [];
	assert.equal(await update({ ...down.opts, err: (m) => errs.push(m) }), 1);
	assert.match(errs[0], /Could not read the newest version: npm error code ETIMEDOUT/);
	assert.equal(appVersion(w), "1.0.0");
	assert.equal(isNewer("1.10.0", "1.9.9"), true);
	assert.equal(isNewer("1.0.0-beta", "1.0.0"), false);
});

test("an update stops when there is no job, or the job runs a checkout it cannot rebuild", async () => {
	const w = world();
	const f = fakes(w);
	writeFileSync(w.jobPath, "");
	const errs = [];
	assert.equal(await update({ ...f.opts, err: (m) => errs.push(m) }), 1);
	assert.match(errs[0], /run virama install-agent first/);
	const w2 = world();
	mkdirSync(join(w2.app, ".git"));
	const g = fakes(w2);
	const errs2 = [];
	assert.equal(await update({ ...g.opts, err: (m) => errs2.push(m) }), 1);
	assert.match(errs2[0], /does not manage/);
	assert.equal(g.calls.length, 0);
	// A global npm install: the refusal names the npm command that updates it and the command that restarts the job.
	const w3 = world();
	const npmApp = join(w3.home, "lib", "node_modules", "virama");
	mkdirSync(join(w3.home, "lib", "node_modules"), { recursive: true });
	renameSync(w3.app, npmApp);
	writeFileSync(w3.jobPath, plist({ node: SAVED_NODE, script: join(npmApp, "bin", "virama.mjs"), config: w3.configPath, logPath: join(w3.home, "virama.log") }));
	const n = fakes(w3);
	const errs3 = [];
	assert.equal(await update({ ...n.opts, err: (m) => errs3.push(m) }), 1);
	assert.match(errs3[0], /npm install --global virama@latest/);
	assert.match(errs3[0], /launchctl kickstart -k gui\/\$\(id -u\)\/dev\.virama/);
	assert.equal(n.calls.length, 0);
	assert.equal(readAgent(join(w.home, "none.plist")), null);
});

test("npm and the program runner", async () => {
	assert.deepEqual(npmCommand("/nowhere/bin/node"), ["npm"]);
	assert.deepEqual(await execRun(process.execPath, ["-e", "process.stdout.write('hi'); process.exit(3)"]), { code: 3, stdout: "hi", stderr: "" });
	assert.equal((await execRun("/nowhere/no-such-program", [])).code, 1);
});

test("the job's Node check, the package and the README state one minimum Node", () => {
	const root = new URL("../", import.meta.url);
	const engines = JSON.parse(readFileSync(new URL("package.json", root), "utf8")).engines.node;
	assert.equal(engines, `>=${MIN_NODE}`, "package.json engines matches MIN_NODE");
	assert.equal(MIN_NODE, 22);
	const readme = readFileSync(new URL("README.md", root), "utf8");
	const said = [...readme.matchAll(/Node,? (\d+) or later/g)].map((m) => Number(m[1]));
	assert.ok(said.length > 0, "the README states the minimum Node");
	assert.deepEqual([...new Set(said)], [MIN_NODE], "every README minimum is MIN_NODE");
});
