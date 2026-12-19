import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installSpotlight } from "../src/agent.mjs";
import { resolveConfig } from "../src/config.mjs";
import { createDaemon, hotReport } from "../src/daemon.mjs";
import { codeFolders, createSpotlight, excludeList, helperScript } from "../src/spotlight.mjs";
import { createFormatter } from "../src/tui/format.mjs";

const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "virama-spot-")));
const dirs = (home, ...paths) => paths.map((p) => (mkdirSync(join(home, p), { recursive: true }), join(home, p)));

/** A home with code folders of each kind, and look-alikes that must not be listed. */
function fixture() {
	const home = scratch();
	const tmp = scratch();
	dirs(home, "code/app/.git", "code/app/.claude/worktrees", "code/notes", "work/deep/lib/.git", "work/deep/lib/.claude/worktrees", ".claude/worktrees", ".npm", ".cache");
	// A worktree root: every folder in it is a checkout (a linked worktree's .git is a file).
	dirs(home, "wt/app/one", "wt/app/two/.git", "Desktop/repo/.git", "Desktop/photos", "dotfiles/.git");
	writeFileSync(join(home, "wt/app/one/.git"), "gitdir: /elsewhere\n");
	dirs(home, "code/no-git/.claude/worktrees", "code/node_modules/pkg/.git", "code/node_modules/pkg/.claude/worktrees", "wt.noindex/r/.git", "wt.noindex/r/.claude/worktrees");
	const want = [".cache", ".claude", ".npm", "code/app", "Desktop/repo", "dotfiles", "work/deep", "wt/app"].map((p) => join(home, p));
	return { home, tmp, want: [...want, tmp].sort() };
}

test("by default: each folder of only git checkouts, else each checkout, then ~/.claude, ~/.npm, ~/.cache and the temp folder", async () => {
	const { home, tmp, want } = fixture();
	// A folder macOS will not list (privacy protection, permissions) is passed over.
	chmodSync(dirs(home, "locked")[0], 0);
	assert.deepEqual(await excludeList(resolveConfig({}, { home }), { tmp }), want);
	// A new checkout beside other folders is listed on the next check.
	dirs(home, "Desktop/new-repo/.git");
	assert.ok((await excludeList(resolveConfig({}, { home }), { tmp })).includes(join(home, "Desktop/new-repo")));
	// A home folder that holds only checkouts lists each one, never itself.
	const bare = scratch();
	dirs(bare, "repo/.git");
	assert.deepEqual(await codeFolders(bare), [join(bare, "repo")]);
});

test("spotlightExclude replaces the default list; a folder is listed once it appears", async () => {
	const home = scratch();
	const cfg = resolveConfig({ spotlightExclude: ["~/builds", "~/later", "~/a-file"] }, { home });
	dirs(home, "builds");
	writeFileSync(join(home, "a-file"), "");
	assert.deepEqual(await excludeList(cfg), [join(home, "builds")]);
	dirs(home, "later");
	assert.deepEqual(await excludeList(cfg), [join(home, "builds"), join(home, "later")]);
	for (const bad of ["~", ["relative"], [""], [1]]) assert.throws(() => resolveConfig({ spotlightExclude: bad }), /spotlightExclude must be null or a list/);
});

function setup(extra = {}, { code = 0, output = "", starts = true } = {}) {
	const { home, tmp } = fixture();
	const cfg = resolveConfig(extra, { home });
	const helper = join(scratch(), "helper");
	writeFileSync(helper, "");
	const state = { code, output, runs: [], lines: [] };
	const sys = {
		run(argv, { outFile, onExit }) {
			state.runs.push(argv);
			if (!starts) return false;
			writeFileSync(outFile, state.output);
			onExit(state.code);
			return true;
		},
	};
	return { home, tmp, cfg, helper, state, sys, s: createSpotlight(cfg, { sys, log: (l) => state.lines.push(l), helper, tmp }) };
}

test("the folders go to the helper through sudo -n, and the log line names the folders added", async () => {
	const { s, state, helper, cfg, tmp } = setup({}, { output: "/x/one\n/x/two\n" });
	const both = [s.check(), s.check()];
	await Promise.all(both);
	assert.equal(state.runs.length, 1, "one at a time");
	assert.deepEqual(state.runs[0], ["sudo", "-n", helper, ...(await excludeList(cfg, { tmp }))]);
	assert.deepEqual(state.lines, [{ action: "spotlight-exclude", result: "added", folders: ["/x/one", "/x/two"] }]);
	state.output = "";
	await s.check();
	assert.equal(state.lines.length, 1, "nothing new, nothing logged");
});

test("without the rule: logged once, nothing read or run", async () => {
	const lines = [];
	const sys = { run: () => assert.fail("nothing runs") };
	const s = createSpotlight(resolveConfig({}, { home: scratch() }), { sys, log: (l) => lines.push(l), helper: "/nonexistent/helper" });
	await s.check();
	await s.check();
	assert.deepEqual(lines.map((l) => l.result), ["no root rule: run virama install-agent --spotlight-exclusions"]);
});

test("a failure is logged once, with what the helper said", async () => {
	const { s, state } = setup({}, { code: 1, output: "sudo: a password is required\n" });
	await s.check();
	await s.check();
	assert.deepEqual(state.lines, [{ action: "spotlight-exclude", result: "failed: 1", error: "sudo: a password is required" }]);
	const off = setup({}, { starts: false });
	await off.s.check();
	assert.equal(off.state.lines[0].result, "failed: not started");
	const lines = [];
	const broken = setup();
	await createSpotlight(broken.cfg, { sys: { run: () => { throw new Error("boom"); } }, log: (l) => lines.push(l), helper: broken.helper, tmp: broken.tmp }).check();
	assert.equal(lines[0].result, "failed: boom");
});

test("a dry run runs nothing; an empty list turns it off", async () => {
	const dry = setup({ dryRun: true });
	await dry.s.check();
	assert.deepEqual([dry.state.runs, dry.state.lines[0].result], [[], "dry-run"]);
	const off = setup({ spotlightExclude: [] });
	await off.s.check();
	assert.deepEqual([off.state.runs, off.state.lines], [[], []]);
	const none = setup({ spotlightExclude: ["~/not-there"] });
	await none.s.check();
	assert.deepEqual([none.state.runs, none.state.lines], [[], []]);
});

test("the daemon checks at its first reading, then once an hour", async () => {
	const { cfg, helper, state, sys, tmp } = setup();
	let t = 0;
	const d = createDaemon(cfg, { log: () => {}, sys: { run: (argv, o) => (argv[0] === "sudo" ? sys.run(argv, o) : true) }, spotlightHelper: helper, tmp, now: () => t, mono: () => t, readProcesses: () => [], readCpu: () => 10, readPressure: () => ({ level: 1, ok: true }), readSwap: () => null, readMemory: () => null, readTop: async () => null, openFiles: async () => new Map(), getuid: () => 501 });
	const settle = async (n) => {
		for (let i = 0; i < 200 && state.runs.length < n; i++) await new Promise((done) => setTimeout(done, 10));
		return state.runs.length;
	};
	d.check();
	assert.equal(await settle(1), 1);
	t += 3599_000;
	d.check();
	t += 1000;
	d.check();
	assert.equal(await settle(2), 2);
});

test("the hot report and watch name the indexer's CPU", () => {
	const SUPPORT = "/System/Library/Frameworks/CoreServices.framework/Frameworks/Metadata.framework/Versions/A/Support";
	const procs = [
		{ pid: 2, ppid: 1, cpu: 180.4, rssKb: 1, command: `${SUPPORT}/mds_stores` },
		{ pid: 3, ppid: 1, cpu: 50, rssKb: 1, command: `${SUPPORT}/mds` },
		{ pid: 4, ppid: 1, cpu: 9, rssKb: 1, command: `${SUPPORT}/mdworker_shared` },
	];
	assert.equal(hotReport(procs, resolveConfig({}, { home: scratch() })).indexerCpu, 230);
	const at = "2026-12-01T12:00:00.000Z";
	const f = createFormatter();
	const texts = (l) => f({ at, ...l }).map((r) => r.text);
	assert.deepEqual(texts({ action: "hot-report", indexerCpu: 230 }), ["Spotlight indexer uses 230% CPU"]);
	assert.deepEqual(texts({ action: "spotlight-exclude", result: "added", folders: [join("/Users", "me", ".npm"), "/private/tmp/x"] }), ["Spotlight now skips ~/.npm, /private/tmp/x"]);
	assert.deepEqual(texts({ action: "spotlight-exclude", result: "failed: 3", error: "cannot read it" }), ["Spotlight exclusions failed: 3 · cannot read it"]);
	assert.deepEqual(texts({ action: "spotlight-exclude", result: "failed: 3", error: "" }), ["Spotlight exclusions failed: 3"]);
	assert.deepEqual(texts({ action: "spotlight-exclude", result: "no root rule" }), []);
	assert.deepEqual(texts({ action: "spotlight-rule", result: "installed" }), ["Spotlight rule installed: code folders stay out of Spotlight"]);
});

test("installing asks once, through the macOS admin prompt, and puts the helper in place before the rule", () => {
	const runs = [];
	installSpotlight({ user: "someone", home: scratch(), dir: scratch(), run: (argv) => runs.push(argv) });
	assert.equal(runs.length, 1, "one prompt");
	const [cmd, flag, script] = runs[0];
	assert.deepEqual([cmd, flag], ["osascript", "-e"]);
	assert.match(script, /^do shell script ".+" with prompt "Virama asks for your password once, to keep code folders out of Spotlight\." with administrator privileges$/);
	assert.deepEqual([...script.matchAll(/(?:^do shell script "|&& )'([^']+)'/g)].map((m) => m[1]), ["/bin/mkdir", "/usr/bin/install", "/usr/sbin/visudo", "/usr/bin/install"]);
	assert.throws(() => installSpotlight({ user: "a b", home: scratch(), dir: scratch(), run: () => assert.fail("nothing runs") }), /not a user name/);
});

// The helper itself, run for real on a scratch plist as the current user: only plutil and stat of macOS can do that.
test("the helper adds only the user's own real folders, once, and never removes an exclusion", { skip: process.platform !== "darwin" }, () => {
	const home = scratch();
	const [mine, spaced, kept] = dirs(home, "mine", `it's "spaced" folder`, "kept");
	symlinkSync(mine, join(home, "link"));
	writeFileSync(join(home, "file"), "");
	const plist = join(home, "VolumeConfiguration.plist");
	writeFileSync(plist, JSON.stringify({ Exclusions: ["/added/by/hand", `${kept}/`] }));
	execFileSync("plutil", ["-convert", "binary1", plist]);
	const restarted = join(home, "restarted");
	const helper = join(home, "helper");
	writeFileSync(helper, helperScript({ user: userInfo().username, home, plist, restart: `/usr/bin/touch '${restarted}'` }));
	chmodSync(helper, 0o755);
	const exclusions = () => JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" })).Exclusions;
	const refused = [home, "/usr", "/", "mine", join(home, "link"), `${mine}/../mine`, `${mine}/`, join(home, "file"), join(home, "gone"), `${mine}\n/usr`];
	const r = spawnSync(helper, [...refused, mine, spaced, kept], { encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout, `${mine}\n${spaced}\n`);
	assert.deepEqual(exclusions(), ["/added/by/hand", `${kept}/`, mine, spaced]);
	assert.ok(existsSync(restarted), "mds restarts after an addition");
	assert.match(readFileSync(plist, "latin1"), /^bplist00/, "the file stays binary");

	execFileSync("/bin/rm", [restarted]);
	assert.equal(spawnSync(helper, [mine, spaced], { encoding: "utf8" }).stdout, "");
	assert.ok(!existsSync(restarted), "nothing added, no restart");
	assert.equal(exclusions().length, 4);

	writeFileSync(plist, JSON.stringify({ Other: 1 }));
	execFileSync("plutil", ["-convert", "binary1", plist]);
	assert.equal(spawnSync(helper, [mine], { encoding: "utf8" }).status, 0);
	assert.deepEqual(exclusions(), [mine], "a Mac with no list yet gets one");

	execFileSync("/bin/rm", [plist]);
	const broken = spawnSync(helper, [mine], { encoding: "utf8" });
	assert.equal(broken.status, 3);
	assert.match(broken.stderr, /cannot read/);
});
