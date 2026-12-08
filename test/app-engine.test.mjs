// What the Mac app needs from the engine: live.json names the command and the settings file, `virama config`
// reads and writes settings with a live reload, run names read as folder · command, and anonymous counts.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Actors } from "../src/actors.mjs";
import { configWatcher, parseValue, resolveConfig, setSetting } from "../src/config.mjs";
import { createDaemon, hotReport } from "../src/daemon.mjs";
import { clean, dailyFacts, EVENTS, maybeSendDaily, metricsStatus, send, setMetrics } from "../src/metrics.mjs";
import { commandName, runName } from "../src/names.mjs";

const BIN = fileURLToPath(new URL("../bin/virama.mjs", import.meta.url));
const scratch = () => mkdtempSync(join(tmpdir(), "virama-app-"));
const noExe = () => false;

test("a command is named by its program and its safe words only", () => {
	const name = (c) => commandName(c, noExe);
	assert.equal(name("npm test"), "npm test");
	assert.equal(name("npm run build --token=abc"), "npm run build");
	assert.equal(name("node --test worker"), "node --test worker");
	assert.equal(name("/usr/local/bin/node --max-old-space-size=4096 /x/y/run.mjs --key s3cret"), "node run.mjs");
	assert.equal(name("node /p/node_modules/.bin/vitest run"), "vitest run");
	assert.equal(name("python3 -m pytest tests/"), "python3 -m pytest");
	assert.equal(name("claude plugin test plugins/a"), "claude plugin test");
	assert.equal(name("node --token s3cret app.js"), "node", "an unknown flag may take a value: nothing after it is shown");
	assert.equal(name("curl https://user:pw@host/x"), "curl");
});

test("a run reads as folder · command, from the first process that is not a shell", () => {
	const run = {
		rootPid: 10,
		command: "/bin/zsh -c source /x/snap.sh && eval 'npm test'",
		procs: [
			{ pid: 10, command: "/bin/zsh -c source /x/snap.sh && eval 'npm test'" },
			{ pid: 11, command: "npm test" },
		],
	};
	const cwd = new Map([[11, "/home/me/code/atlas"]]);
	assert.equal(runName(run, { cwdOf: () => cwd, home: "/home/me" }), "atlas · npm test");
	assert.equal(runName(run, { cwdOf: () => new Map([[11, "/home/me"]]), home: "/home/me" }), "npm test", "the home folder names nothing");
	assert.equal(runName(run, { home: "/home/me" }), "npm test", "no folder reader: the command alone");
	assert.equal(runName({ command: "/bin/zsh /x/build.sh" }, {}), "zsh build.sh");
});

test("a paused run is recorded as folder · command", () => {
	const dir = scratch();
	const cfg = resolveConfig({ bulk: ["npm test"] }, { home: dir });
	const procs = [{ pid: 500, ppid: 1, stat: "S", cpu: 50, rssKb: 2048, started: 1, startKey: "Mon Nov 30 10:00:00 2026", command: "npm test" }];
	const sys = { signal: () => true, lower: () => {}, cwdOf: () => new Map([[500, "/code/orbit"]]) };
	const actors = new Actors({ cfg, sys, readProcesses: () => procs, log: () => {} });
	actors.pauseNewest("cpu");
	assert.equal(actors.paused()[0].label, "orbit · npm test");
	rmSync(dir, { recursive: true, force: true });
});

test("a setting is read from text: on and off for a switch, JSON, else the words", () => {
	assert.equal(parseValue("metrics", "on"), true);
	assert.equal(parseValue("autoUpdate", "off"), false);
	assert.equal(parseValue("highMark", "85"), 85);
	assert.deepEqual(parseValue("quitApps", '["Mail"]'), ["Mail"]);
	assert.equal(parseValue("nodePath", "/usr/bin/node"), "/usr/bin/node");
});

test("a setting is written only when the whole file stays good", () => {
	const dir = scratch();
	const path = join(dir, "sub", "config.json");
	setSetting(path, "highMark", 85);
	setSetting(path, "autoUpdate", true);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { highMark: 85, autoUpdate: true });
	assert.throws(() => setSetting(path, "highMark", 10), /highMark must be between/);
	assert.throws(() => setSetting(path, "nope", 1), /unknown setting nope/);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).highMark, 85);
	writeFileSync(path, "{broken");
	assert.throws(() => setSetting(path, "highMark", 80), /cannot read config/);
	assert.equal(readFileSync(path, "utf8"), "{broken", "a file that cannot be read is never replaced");
	rmSync(dir, { recursive: true, force: true });
});

test("virama config reads and writes through the command", () => {
	const dir = scratch();
	const path = join(dir, "config.json");
	const run = (...a) => execFileSync(process.execPath, [BIN, "config", ...a, "--config", path], { encoding: "utf8", env: { ...process.env, HOME: dir, NO_UPDATE_NOTIFIER: "1" }, stdio: ["ignore", "pipe", "pipe"] }).trim();
	assert.equal(run("highMark", "85"), "85");
	assert.equal(run("highMark"), "85");
	assert.equal(run("runTrashPanda"), "false");
	assert.equal(JSON.parse(run()).highMark, 85);
	assert.match(run("metrics"), /^Metrics are off/);
	run("metrics", "on");
	assert.match(run("metrics"), /^Metrics are on/);
	assert.throws(() => run("highMark", "5"), (e) => e.status === 2 && /highMark must be between/.test(e.stderr));
	assert.throws(() => run("nope"), (e) => e.status === 2 && /unknown setting nope/.test(e.stderr));
	rmSync(dir, { recursive: true, force: true });
});

test("the watcher answers only when the settings file changed, and keeps overrides", () => {
	const dir = scratch();
	const path = join(dir, "config.json");
	writeFileSync(path, JSON.stringify({ highMark: 90 }));
	const watch = configWatcher(path, { dryRun: true }, { home: dir });
	assert.equal(watch(), null);
	writeFileSync(path, JSON.stringify({ highMark: 80 }));
	utimesSync(path, new Date(), new Date(Date.now() + 5000));
	const next = watch();
	assert.equal(next.cfg.highMark, 80);
	assert.equal(next.cfg.dryRun, true);
	assert.equal(watch(), null);
	writeFileSync(path, "{broken");
	assert.match(watch().error, /cannot read config/);
	assert.equal(watch(), null, "one error per change");
	rmSync(path);
	assert.equal(watch(), null);
	rmSync(dir, { recursive: true, force: true });
});

function daemonWith(dir, changes, extra = {}) {
	const cfg = resolveConfig({}, { home: dir });
	const log = [];
	const resumed = [];
	const actors = { paused: () => [], capCheck: () => {}, step: () => {}, resume: (o) => resumed.push(o.why), lowered: new Set(["1@a"]) };
	const queue = [...changes];
	const daemon = createDaemon(cfg, {
		actors,
		log: (l) => log.push(l),
		readCpu: () => 10,
		readPressure: () => ({ ok: true, level: 1 }),
		readSwap: () => null,
		readMemory: () => null,
		readTop: async () => null,
		readProcesses: () => [],
		openFiles: async () => new Map(),
		sys: { run: () => true },
		reloadConfig: () => queue.shift() ?? null,
		command: ["/n/node", "/a/bin/virama.mjs"],
		configPath: join(dir, "config.json"),
		version: "9.9.9",
		...extra,
	});
	const live = () => JSON.parse(readFileSync(cfg.livePath, "utf8"));
	return { cfg, daemon, log, resumed, actors, live };
}

test("live.json names the command, the settings file and the version, and a changed setting applies at the next check", async () => {
	const dir = scratch();
	const next = resolveConfig({ highMark: 80, logPath: "/elsewhere.jsonl" }, { home: dir });
	const d = daemonWith(dir, [null, { cfg: next }, { error: "cannot read config x" }]);
	d.daemon.check();
	assert.deepEqual(d.live().command, ["/n/node", "/a/bin/virama.mjs"]);
	assert.equal(d.live().config, join(dir, "config.json"));
	assert.equal(d.live().version, "9.9.9");
	assert.equal(d.live().highMark, 90);
	d.daemon.check();
	assert.equal(d.live().highMark, 80);
	assert.ok(d.log.some((l) => l.action === "config" && l.result === "reloaded"));
	d.daemon.check();
	assert.equal(d.live().highMark, 80, "a bad file keeps the last good settings");
	assert.ok(d.log.some((l) => l.action === "config" && /cannot read/.test(l.result)));
	await d.daemon.refresh();
	rmSync(dir, { recursive: true, force: true });
});

test("turning watch only on resumes every paused run first, and turning it off needs the one instance", async () => {
	const dir = scratch();
	const dry = resolveConfig({ dryRun: true }, { home: dir });
	const wet = resolveConfig({}, { home: dir });
	let free = false;
	const d = daemonWith(dir, [{ cfg: dry }, { cfg: wet }, { cfg: wet }], { takeLock: () => (free ? () => {} : null) });
	d.daemon.check();
	assert.deepEqual(d.resumed, ["watch only turned on"]);
	assert.equal(d.live().dryRun, true);
	assert.equal(d.actors.lowered.size, 0);
	d.daemon.check();
	assert.equal(d.live().dryRun, true, "another Virama runs: stay in watch only");
	free = true;
	d.daemon.check();
	assert.equal(d.live().dryRun, undefined);
	await d.daemon.refresh();
	rmSync(dir, { recursive: true, force: true });
});

test("anonymous counts carry only listed fields, and the doc lists exactly those", () => {
	const cleaned = clean("daily_report", { runs_held: 3, folder: "atlas", version: "/Users/me", auto_update_on: true });
	assert.deepEqual(cleaned, { runs_held: 3, auto_update_on: true });
	assert.equal(clean("other", {}), null);
	const doc = readFileSync(new URL("../docs/telemetry.md", import.meta.url), "utf8");
	const section = doc.split("### `daily_report`")[1].split("\n### ")[0];
	const listed = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
	assert.deepEqual(listed, Object.keys(EVENTS.daily_report));
});

test("the daily counts come from the log of the last day, with no names", () => {
	const dir = scratch();
	const cfg = resolveConfig({}, { home: dir });
	const now = Date.parse("2026-12-07T12:00:00Z");
	const line = (at, o) => JSON.stringify({ at, ...o });
	execFileSync("mkdir", ["-p", join(dir, ".virama")]);
	writeFileSync(
		cfg.logPath,
		[
			line("2026-12-05T10:00:00Z", { action: "pause-bulk", result: "paused", run: "old · npm test" }),
			line("2026-12-07T10:00:00Z", { action: "verdict", verdict: "hot" }),
			line("2026-12-07T10:01:00Z", { action: "reading", verdict: "hot" }),
			line("2026-12-07T10:01:30Z", { action: "pause-bulk", result: "paused", run: "atlas · npm test" }),
			line("2026-12-07T10:02:00Z", { action: "cap-pause", result: "paused" }),
			line("2026-12-07T10:03:00Z", { action: "reading", verdict: "cool" }),
			"not json",
		].join("\n"),
	);
	const facts = dailyFacts({ cfg, now, version: "0.1.0", execImpl: () => "26.4\n", appDirs: [dir] });
	assert.equal(facts.runs_held, 2);
	assert.equal(facts.hot_spells, 1);
	assert.equal(facts.busy_minutes, 1);
	assert.equal(facts.macos, "26.4");
	assert.equal(facts.app_installed, false);
	assert.ok(!JSON.stringify(clean("daily_report", facts)).includes("atlas"));
	assert.equal(dailyFacts({ cfg, now, version: "0.1.0", execImpl: () => { throw new Error("no"); } }).macos, null);
	rmSync(dir, { recursive: true, force: true });
});

test("nothing is sent while counts are off, one id while on, and off deletes it", async () => {
	const dir = scratch();
	const path = join(dir, "config.json");
	const posts = [];
	const fetchImpl = async (url, o) => (posts.push({ url, body: JSON.parse(o.body) }), { ok: true });
	const args = { dir, configPath: path, fetchImpl, execImpl: () => "26.4", version: "0.1.0" };
	const idFile = join(dir, ".virama", "metrics-id");
	assert.equal(await send({ ...args, home: dir }), false);
	assert.equal(posts.length, 0);
	setMetrics(path, true, { home: dir });
	assert.equal(await send({ ...args, home: dir }), true);
	assert.equal(posts[0].body.batch[0].event, "daily_report");
	assert.equal(posts[0].body.batch[0].properties.product, "virama");
	assert.equal(posts[0].body.batch[0].distinct_id, readFileSync(idFile, "utf8"));
	assert.match(metricsStatus(path, { home: dir }), new RegExp(readFileSync(idFile, "utf8")));
	assert.equal(await send({ ...args, home: dir, fetchImpl: async () => { throw new Error("offline"); } }), false);
	// Turned off while the facts were read: nothing goes and no id stays.
	const off = () => (writeFileSync(path, JSON.stringify({ metrics: false })), "26.4");
	assert.equal(await send({ ...args, home: dir, execImpl: off }), false);
	assert.equal(posts.length, 1);
	assert.equal(existsSync(idFile), false);
	setMetrics(path, true, { home: dir });
	await send({ ...args, home: dir });
	setMetrics(path, false, { home: dir });
	assert.equal(existsSync(idFile), false);
	rmSync(dir, { recursive: true, force: true });
});

test("the daily report starts at most once a day, in its own process", () => {
	const dir = scratch();
	const cfg = resolveConfig({ metrics: true }, { home: dir });
	const spawned = [];
	const spawnImpl = (...a) => (spawned.push(a), { on() {}, unref() {} });
	let t = Date.parse("2026-12-07T12:00:00Z");
	const go = (c = cfg) => maybeSendDaily({ cfg: c, now: () => t, spawnImpl, args: ["--config", "/c.json"] });
	assert.equal(go(resolveConfig({}, { home: dir })), false);
	execFileSync("mkdir", ["-p", join(dir, ".virama")]);
	assert.equal(go(), true);
	assert.equal(go(), false);
	t += 25 * 3600_000;
	assert.equal(go(), true);
	assert.equal(spawned.length, 2);
	assert.deepEqual(spawned[0][1].slice(1), ["_metrics", "--config", "/c.json"]);
	t += 25 * 3600_000;
	assert.equal(maybeSendDaily({ cfg, now: () => t, spawnImpl: () => { throw new Error("no"); } }), false);
	rmSync(dir, { recursive: true, force: true });
});

test("the internal sender reads the setting and sends nothing while counts are off", () => {
	const dir = scratch();
	execFileSync(process.execPath, [BIN, "_metrics"], { env: { ...process.env, HOME: dir, NO_UPDATE_NOTIFIER: "1" } });
	assert.equal(existsSync(join(dir, ".virama", "metrics-id")), false);
	rmSync(dir, { recursive: true, force: true });
});

test("a changed intervalSec restarts the timer, and a live daemon with counts on asks for the daily report", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const dir = scratch();
	const first = resolveConfig({ metrics: true }, { home: dir });
	const slower = resolveConfig({ metrics: true, intervalSec: 2 }, { home: dir });
	const sent = [];
	let checks = 0;
	const d = daemonWith(dir, [{ cfg: first }, { cfg: slower }], {
		takeLock: () => () => {},
		readCpu: () => (checks++, 10),
		metrics: (c) => sent.push(c.metrics),
		exit: () => {},
	});
	const before = ["SIGTERM", "SIGINT", "exit"].map((e) => [e, process.listeners(e)]);
	const job = d.daemon.start();
	t.mock.timers.tick(1000);
	t.mock.timers.tick(1000);
	assert.equal(checks, 2);
	t.mock.timers.tick(1000);
	assert.equal(checks, 2, "now every 2 seconds");
	t.mock.timers.tick(1000);
	assert.equal(checks, 3);
	assert.deepEqual(sent, [true]);
	job.stop();
	for (const [event, kept] of before) for (const l of process.listeners(event)) if (!kept.includes(l)) process.removeListener(event, l);
	await d.daemon.refresh();
	rmSync(dir, { recursive: true, force: true });
});

test("a second live Virama says so and exits", (t) => {
	const dir = scratch();
	const exit = t.mock.method(process, "exit", () => {
		throw new Error("exit");
	});
	const d = daemonWith(dir, [], { takeLock: () => null });
	assert.throws(() => d.daemon.start(), /exit/);
	assert.equal(exit.mock.calls[0].arguments[0], 1);
	assert.match(d.log.at(-1).result, /already running/);
	rmSync(dir, { recursive: true, force: true });
});

test("the hot report marks which programs are bulk work", () => {
	const cfg = resolveConfig({ bulk: ["npm test"] }, { home: "/tmp/x" });
	const p = (pid, command, cpu) => ({ pid, ppid: 1, stat: "S", cpu, rssKb: 10, started: 1, startKey: "k", command });
	const r = hotReport([p(1000, "npm test", 50), p(1001, "claude", 20)], cfg);
	assert.deepEqual(r.topPrograms.map((e) => [e.program, e.bulk ?? false]), [["npm", true], ["claude", false]]);
});

test("a hangup resumes every paused run before Virama ends, as a stop does", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const dir = scratch();
	const exits = [];
	const d = daemonWith(dir, [], { takeLock: () => () => {}, exit: (code) => exits.push(code) });
	const before = ["SIGTERM", "SIGINT", "SIGHUP", "exit"].map((e) => [e, process.listeners(e)]);
	d.daemon.start();
	try {
		process.emit("SIGHUP", "SIGHUP");
		assert.ok(d.resumed.includes("stop: SIGHUP"), JSON.stringify(d.resumed));
		assert.deepEqual(exits, [0]);
	} finally {
		for (const [event, kept] of before) for (const l of process.listeners(event)) if (!kept.includes(l)) process.removeListener(event, l);
		rmSync(dir, { recursive: true, force: true });
	}
});
