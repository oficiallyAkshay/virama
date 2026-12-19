// The virama command with no --log and no settings file: each reader finds the log at <home>/.virama/log.jsonl.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

const bin = new URL("../bin/virama.mjs", import.meta.url).pathname;

function home() {
	const h = mkdtempSync(`${tmpdir()}/virama-cli-`);
	mkdirSync(`${h}/.virama`);
	return h;
}

const run = (h, args, node = [], env = {}) => spawnSync(process.execPath, [...node, bin, ...args], { encoding: "utf8", env: { ...process.env, HOME: h, ...env }, timeout: 20_000 });
const line = (fields) => `${JSON.stringify(fields)}\n`;
// A preload that ends the process with a normal exit (so its coverage is written) right after the named fs call
// whose first argument or text matches: the run ends on an event, never after a set time.
const exitAfter = (call, re) =>
	`--import=data:text/javascript,${encodeURIComponent(`import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
		const real = fs.${call};
		fs.${call} = (...a) => { const r = real(...a); if (${re}.test(String(a[0]) + String(a[1]))) setImmediate(() => process.exit(0)); return r; };
		syncBuiltinESMExports();`)}`;

test("history reads the rotated log first, then the live one", () => {
	const h = home();
	const at = (s) => new Date(Date.now() - s * 1000).toISOString();
	writeFileSync(`${h}/.virama/log.jsonl.1`, line({ at: at(120), action: "verdict", verdict: "hot", cause: "cpu", cpu: 97, pressure: 1 }));
	writeFileSync(`${h}/.virama/log.jsonl`, line({ at: at(60), action: "verdict", verdict: "cool", cpu: 41, pressure: 1 }));
	const r = run(h, ["history"]);
	assert.equal(r.status, 0, r.stderr);
	const hot = r.stdout.indexOf("CPU 97%");
	const cool = r.stdout.indexOf("CPU 41%");
	assert.ok(hot >= 0 && cool > hot, r.stdout);
});

test("history with no log says the window is empty", () => {
	const r = run(home(), ["history"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /no step-ins in this window/);
});

test("report reads the default log", () => {
	const h = home();
	writeFileSync(`${h}/.virama/log.jsonl`, line({ at: new Date().toISOString(), action: "verdict", verdict: "cool", cpu: 12, pressure: 1 }));
	const r = run(h, ["report"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /Step-ins so far: 0/);
});

// install-agent needs the Node the job runs: the nodePath setting (here the test's own Node, by full path).
const withNode = (h) => writeFileSync(`${h}/.virama/config.json`, JSON.stringify({ nodePath: process.execPath }));

test("install-agent names the log and the crash output file", () => {
	const h = home();
	withNode(h);
	const r = run(h, ["install-agent"]);
	assert.equal(r.status, 0, r.stderr);
	assert.ok(r.stdout.includes(`log: ${h}/.virama/log.jsonl (crash output: ${h}/.virama/virama.log)`), r.stdout);
});

test("install-agent with no nodePath and no saved job stops and names the setting", () => {
	const h = home();
	const r = run(h, ["install-agent"]);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /set nodePath/);
});

test("usage lists update; update with no saved job changes nothing", () => {
	const u = run(home(), []);
	assert.equal(u.status, 0);
	assert.match(u.stderr, /\|update>/);
	assert.match(u.stderr, /\n {2}update {6}install the newest version/);
	const r = run(home(), ["update"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /run virama install-agent first/);
});

test("run starts the always-on job with the automatic update wired in", () => {
	const h = home();
	writeFileSync(`${h}/.virama/config.json`, JSON.stringify({ autoUpdate: true }));
	// A dry run acts on nothing and never updates; a preload ends it once its first check logs a verdict.
	const r = run(h, ["run", "--config", `${h}/.virama/config.json`, "--dry-run"], [exitAfter("appendFileSync", /"action":"verdict"/)]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(existsSync(`${h}/.virama/update.json`), false);
});

test("install-agent --fseventsd-restart checks the root rule with visudo, then installs it", () => {
	const h = home();
	withNode(h);
	// A stand-in sudo on the PATH records each call, so no test needs a password or root.
	mkdirSync(`${h}/fakebin`);
	writeFileSync(`${h}/fakebin/sudo`, `#!/bin/sh\necho "$@" >> "${h}/sudo.log"\n`, { mode: 0o755 });
	const r = spawnSync(process.execPath, [bin, "install-agent", "--fseventsd-restart"], { encoding: "utf8", env: { ...process.env, HOME: h, USER: "someone", PATH: `${h}/fakebin:${process.env.PATH}` }, timeout: 20_000 });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /wrote \/etc\/sudoers\.d\/virama-fseventsd/);
	const calls = readFileSync(`${h}/sudo.log`, "utf8").trim().split("\n");
	assert.equal(calls.length, 2);
	assert.match(calls[0], /^\/usr\/sbin\/visudo -cf \S+virama-fseventsd\.sudoers$/);
	assert.match(calls[1], /^\/usr\/bin\/install -m 0440 -o root -g wheel \S+ \/etc\/sudoers\.d\/virama-fseventsd$/);
});

test("install-agent --spotlight-exclusions installs the helper, then a rule that names it alone, and logs it", { skip: process.platform !== "darwin" }, () => {
	const h = home();
	withNode(h);
	mkdirSync(`${h}/fakebin`);
	// The stand-in osascript runs the admin script's shell line with a stand-in sudo in front of each command,
	// which records the call and keeps a copy of each file it is asked to install.
	writeFileSync(`${h}/fakebin/sudo`, `#!/bin/sh\necho "$@" >> "${h}/sudo.log"\n[ "$1" = /usr/bin/install ] && cat "$8" > "${h}/installed-$(basename "$9")"\ntrue\n`, { mode: 0o755 });
	writeFileSync(`${h}/fakebin/osascript`, `#!/bin/sh\necho "$2" > "${h}/admin.txt"\nline=$(printf '%s' "$2" | sed -e 's/^do shell script "//' -e 's/" with prompt .*$//' -e 's/ && / \\&\\& sudo /g')\neval "sudo $line"\n`, { mode: 0o755 });
	const r = spawnSync(process.execPath, [bin, "install-agent", "--spotlight-exclusions"], { encoding: "utf8", env: { ...process.env, HOME: h, USER: "someone", PATH: `${h}/fakebin:${process.env.PATH}` }, timeout: 20_000 });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /wrote \/etc\/sudoers\.d\/virama-spotlight/);
	assert.match(readFileSync(`${h}/admin.txt`, "utf8"), /with administrator privileges/);
	const calls = readFileSync(`${h}/sudo.log`, "utf8").trim().split("\n");
	assert.deepEqual(calls.map((c) => c.split(" ")[0]), ["/bin/mkdir", "/usr/bin/install", "/usr/sbin/visudo", "/usr/bin/install"]);
	assert.match(calls[1], /^\/usr\/bin\/install -m 0755 -o root -g wheel \S+ \/Library\/PrivilegedHelperTools\/virama-spotlight-exclude$/);
	assert.equal(readFileSync(`${h}/installed-virama-spotlight`, "utf8"), "someone ALL=(root) NOPASSWD: /Library/PrivilegedHelperTools/virama-spotlight-exclude\n");
	assert.match(readFileSync(`${h}/installed-virama-spotlight-exclude`, "utf8"), /^#!\/bin\/sh\n/);
	const logged = readFileSync(`${h}/.virama/log.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(logged.map((l) => [l.action, l.result]), [["spotlight-rule", "installed"]]);
});

test("watch shows fseventsd from the live file", () => {
	const h = home();
	writeFileSync(`${h}/.virama/log.jsonl`, "");
	writeFileSync(`${h}/.virama/live.json`, JSON.stringify({ at: new Date().toISOString(), cpu: 10, pressure: 1, verdict: "cool", fseventsd: { mb: 700, limitMb: 500, lastRestartAt: null } }));
	// A busy machine can take seconds to draw the first frame, so the screen ends when the text appears, not after a
	// set time. Ink draws live only for a terminal outside CI.
	const preload = `process.stdout.isTTY = true;
		const write = process.stdout.write.bind(process.stdout);
		process.stdout.write = (s, ...rest) => {
			if (String(s).includes("fseventsd 700 MB / 500 MB")) setImmediate(() => process.exit(0));
			return write(s, ...rest);
		};`;
	const r = run(h, ["watch"], ["--import", `data:text/javascript,${encodeURIComponent(preload)}`], { CI: "false" });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /fseventsd 700 MB \/ 500 MB/);
});

test("watch starts on the default log", () => {
	const h = home();
	writeFileSync(`${h}/.virama/log.jsonl`, "");
	// watch runs until q; a preload ends it once it starts following the default log.
	const r = run(h, ["watch"], [exitAfter("watch", /\/\.virama\/log\.jsonl/)]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stderr, "");
});

test("an unknown flag is refused before the command acts", () => {
	const r = run(home(), ["resume-all", "--dryrun"]);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /virama: Unknown option '--dryrun'/);
	assert.match(r.stderr, /usage: virama/);
});

for (const ask of [["--help"], ["-h"], ["help"]]) {
	test(`${ask[0]} prints the usage to stdout and exits 0`, () => {
		const r = run(home(), ask);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /^usage: virama/);
		assert.doesNotMatch(r.stdout + r.stderr, /Unknown option/);
	});
}

test("--version prints the package.json version and exits 0", () => {
	const r = run(home(), ["--version"]);
	assert.equal(r.status, 0, r.stderr);
	const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(r.stdout.trim(), version);
});

test("status says Virama is not running when the live reading is old, and shows unreadable memory pressure", () => {
	const h = home();
	writeFileSync(`${h}/.virama/verdict`, "hot\n");
	writeFileSync(`${h}/.virama/live.json`, JSON.stringify({ at: new Date(Date.now() - 3600_000).toISOString(), verdict: "hot" }));
	// A stand-in sysctl that prints nothing: memory pressure cannot be read.
	mkdirSync(`${h}/fakebin`);
	writeFileSync(`${h}/fakebin/sysctl`, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	const r = run(h, ["status"], [], { PATH: `${h}/fakebin:${process.env.PATH}` });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /^verdict: unknown, Virama is not running$/m);
	assert.match(r.stdout, /^memory pressure: unreadable$/m);
	writeFileSync(`${h}/.virama/live.json`, JSON.stringify({ at: new Date().toISOString(), verdict: "cool" }));
	assert.match(run(h, ["status"]).stdout, /^verdict: cool$/m);
});

test("config reads its key and value as the words after the command", () => {
	const h = home();
	const r = run(h, ["config", "highMark", "85"]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), "85");
	assert.equal(run(h, ["config", "highMark"]).stdout.trim(), "85");
});

test("a bad --hours, --history or --since value exits 2 with the usage", () => {
	const h = home();
	for (const args of [["history", "--hours", "abc"], ["watch", "--history", "abc"], ["report", "--since", "nonsense"]]) {
		const r = run(h, args);
		assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
		assert.match(r.stderr, /usage: virama/, args.join(" "));
		assert.doesNotMatch(r.stderr, /RangeError/, args.join(" "));
	}
});

test("report and history read --since as a moment: an offset or a written date selects what the same UTC time does", () => {
	const h = home();
	const ep = (hh, cpu) => [
		{ at: `2026-11-26T${hh}:00:00.000Z`, action: "verdict", verdict: "hot", cause: "cpu", cpu, pressure: 1 },
		{ at: `2026-11-26T${hh}:00:10.000Z`, action: "pause-bulk", result: "paused", processes: 2 },
		{ at: `2026-11-26T${hh}:01:00.000Z`, action: "verdict", verdict: "cool", cpu: 30, pressure: 1 },
	];
	writeFileSync(`${h}/.virama/log.jsonl`, [...ep("10", 91), ...ep("16", 92)].map(line).join(""));
	for (const since of ["2026-11-26T12:00:00Z", "2026-11-26T07:00:00-05:00", "Nov 26 2026 12:00:00 GMT"]) {
		const r = run(h, ["report", "--since", since]);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /Step-ins so far: 1\n/, `report --since ${since}: ${r.stdout}`);
		const hist = run(h, ["history", "--since", since]);
		assert.equal(hist.status, 0, hist.stderr);
		assert.ok(hist.stdout.includes("CPU 92%") && !hist.stdout.includes("CPU 91%"), `history --since ${since}: ${hist.stdout}`);
	}
});
