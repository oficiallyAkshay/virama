import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.mjs";
import { hotReport } from "../src/daemon.mjs";
import { codeFolders, excludeList, findApp } from "../src/spotlight.mjs";
import { createFormatter } from "../src/tui/format.mjs";

const bin = new URL("../bin/virama.mjs", import.meta.url).pathname;
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "virama-spot-")));
const dirs = (home, ...paths) => paths.map((p) => (mkdirSync(join(home, p), { recursive: true }), join(home, p)));

/** A home with code folders of each kind, and look-alikes that must not be listed. */
function fixture() {
	const home = scratch();
	dirs(home, "code/app/.git", "code/app/.claude/worktrees", "code/notes", "work/deep/lib/.git", "work/deep/lib/.claude/worktrees", ".claude/worktrees", ".npm", ".cache");
	// A worktree root: every folder in it is a checkout (a linked worktree's .git is a file).
	dirs(home, "wt/app/one", "wt/app/two/.git", "Desktop/repo/.git", "Desktop/photos", "dotfiles/.git");
	writeFileSync(join(home, "wt/app/one/.git"), "gitdir: /elsewhere\n");
	dirs(home, "code/no-git/.claude/worktrees", "code/node_modules/pkg/.git", "code/node_modules/pkg/.claude/worktrees", "wt.noindex/r/.git", "wt.noindex/r/.claude/worktrees");
	const want = [".cache", ".claude", ".npm", "code/app", "Desktop/repo", "dotfiles", "work/deep", "wt/app"].map((p) => join(home, p));
	return { home, want: want.sort() };
}

test("by default: each folder of only git checkouts, else each checkout, then ~/.claude, ~/.npm and ~/.cache, all under the home folder", async () => {
	const { home, want } = fixture();
	// A folder macOS will not list (privacy protection, permissions) is passed over.
	chmodSync(dirs(home, "locked")[0], 0);
	const list = await excludeList(resolveConfig({}, { home }));
	assert.deepEqual(list, want);
	// The helper takes only folders under the home folder: no temp folder, no system folder.
	assert.ok(list.every((p) => p.startsWith(`${home}/`)));
	// A new checkout beside other folders is listed on the next check.
	dirs(home, "Desktop/new-repo/.git");
	assert.ok((await excludeList(resolveConfig({}, { home }))).includes(join(home, "Desktop/new-repo")));
	// A home folder that holds only checkouts lists each one, never itself.
	const bare = scratch();
	dirs(bare, "repo/.git");
	assert.deepEqual(await codeFolders(bare), [join(bare, "repo")]);
});

test("a folder inside a .noindex folder needs no exclusion: Spotlight skips it with no admin rights", async () => {
	const home = scratch();
	dirs(home, "builds.noindex/app", "builds", "x.noindex");
	const cfg = resolveConfig({ spotlightExclude: ["~/builds.noindex/app", "~/x.noindex", "~/builds"] }, { home });
	assert.deepEqual(await excludeList(cfg), [join(home, "builds")]);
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

test("virama spotlight-folders prints the list as JSON, for the Mac app", () => {
	const { home, want } = fixture();
	const r = spawnSync(process.execPath, [bin, "spotlight-folders"], { encoding: "utf8", env: { ...process.env, HOME: home }, timeout: 20_000 });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout), want);
});

test("virama spotlight-off asks the Mac app to remove its helper and exclusions", () => {
	const home = scratch();
	const app = join(home, "Applications/Virama.app");
	assert.equal(findApp({ home, exists: () => false }), null);
	assert.equal(findApp({ home, exists: (p) => p === "/Applications/Virama.app/Contents/MacOS/Virama" }), "/Applications/Virama.app");
	assert.equal(findApp({ home, exists: () => true }), app, "the person's own Applications folder first");
	// A stand-in app in the scratch home's Applications folder, found first, records how it is called. The real app is never run.
	const [macos] = dirs(home, "Applications/Virama.app/Contents/MacOS");
	writeFileSync(join(macos, "Virama"), `#!/bin/sh\necho "$@" > "${home}/called"\nexit 4\n`, { mode: 0o755 });
	const r = spawnSync(process.execPath, [bin, "spotlight-off"], { encoding: "utf8", env: { ...process.env, HOME: home }, timeout: 20_000 });
	assert.equal(readFileSync(join(home, "called"), "utf8"), "--spotlight-off\n");
	assert.equal(r.status, 4, "the app's exit status is the command's");
});

test("the hot report and watch name the indexer's CPU", () => {
	const SUPPORT = "/System/Library/Frameworks/CoreServices.framework/Frameworks/Metadata.framework/Versions/A/Support";
	const procs = [
		{ pid: 2, ppid: 1, cpu: 180.4, rssKb: 1, command: `${SUPPORT}/mds_stores` },
		{ pid: 3, ppid: 1, cpu: 50, rssKb: 1, command: `${SUPPORT}/mds` },
		{ pid: 4, ppid: 1, cpu: 9, rssKb: 1, command: `${SUPPORT}/mdworker_shared` },
	];
	assert.equal(hotReport(procs, resolveConfig({}, { home: scratch() })).indexerCpu, 230);
	const f = createFormatter();
	assert.deepEqual(f({ at: "2026-12-01T12:00:00.000Z", action: "hot-report", indexerCpu: 230 }).map((r) => r.text), ["Spotlight indexer uses 230% CPU"]);
});
