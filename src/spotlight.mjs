// Spotlight indexes every change in the folders where agent sessions build and test, which costs CPU. Virama adds
// those folders to Spotlight's exclusions through one root-owned helper (`virama install-agent --spotlight-exclusions`).
// The helper only adds: it never removes an exclusion.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const HELPER_PATH = "/Library/PrivilegedHelperTools/virama-spotlight-exclude";
export const PLIST = "/System/Volumes/Data/.Spotlight-V100/VolumeConfiguration.plist";
export const EVERY_MS = 3600_000;
const DEPTH = 6; // how far below the home folder a checkout is looked for
// Never walked: no repositories there, or the folder is excluded whole.
const SKIP = new Set(["node_modules", "Library", "Pictures", "Music", "Movies", ".Trash", ".git", ".claude", ".npm", ".cache"]);

const quote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

/**
 * The root helper. Its arguments come from a process without root, so it adds only a folder given by its real
 * path, owned by `user`, and never the home folder itself. It prints each folder it added.
 */
export function helperScript({ user, home, plist = PLIST, restart = "/usr/bin/killall mds" }) {
	return `#!/bin/sh
# Installed by virama install-agent --spotlight-exclusions. Adds folders to Spotlight's exclusions; removes none.
PATH=/usr/bin:/bin
plist=${quote(plist)}
user=${quote(user)}
home=${quote(home)}
/usr/bin/plutil -lint -s "$plist" || { echo "cannot read $plist" >&2; exit 3; }
have=
i=0
while one=$(/usr/bin/plutil -extract "Exclusions.$i" raw -o - "$plist" 2>/dev/null); do
	have="$have
\${one%/}"
	i=$((i + 1))
done
added=
for p in "$@"; do
	case $p in
		*"
"*) continue ;;
		/*) ;;
		*) continue ;;
	esac
	[ "$p" != "$home" ] || continue
	[ "$(cd -P -- "$p" 2>/dev/null && pwd -P)" = "$p" ] || continue
	[ "$(/usr/bin/stat -f %Su "$p")" = "$user" ] || continue
	printf '%s\\n' "$have" | /usr/bin/grep -qxF -- "$p" && continue
	/usr/bin/plutil -extract Exclusions raw -o - "$plist" >/dev/null 2>&1 || /usr/bin/plutil -insert Exclusions -array "$plist" || exit 3
	/usr/bin/plutil -insert Exclusions -string "$p" -append "$plist" || exit 3
	printf '%s\\n' "$p"
	added=1
done
[ -z "$added" ] || ${restart} >/dev/null 2>&1
exit 0
`;
}

/**
 * The code folders under the home folder: a folder whose subfolders are all git checkouts (a worktree root, a
 * folder of repositories) whole, else each checkout in it. Never the home folder itself.
 */
export async function codeFolders(home) {
	const found = [];
	let level = [home];
	for (let depth = 0; depth <= DEPTH && level.length; depth++) {
		const next = [];
		for (const dir of level) {
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			const subs = entries.filter((e) => e.isDirectory()).map((e) => ({ e, path: join(dir, e.name) }));
			// A .git folder, or the .git file of a linked worktree.
			const checkouts = subs.filter((s) => existsSync(join(s.path, ".git"))).map((s) => s.path);
			if (checkouts.length && checkouts.length === subs.length && dir !== home) found.push(dir);
			else found.push(...checkouts);
			// A checkout is excluded whole; a .noindex folder is skipped by Spotlight already.
			for (const { e, path } of subs) if (!checkouts.includes(path) && !SKIP.has(e.name) && !e.name.endsWith(".noindex")) next.push(path);
		}
		level = next;
	}
	return found;
}

/** The folders to exclude that exist now, by real path, without any that sits inside another. */
export async function excludeList(cfg, { tmp = tmpdir() } = {}) {
	const home = cfg.homeDir;
	const wanted = cfg.spotlightExclude
		? cfg.spotlightExclude.map((p) => (p.startsWith("~/") ? join(home, p.slice(2)) : p))
		: [...(await codeFolders(home)), join(home, ".claude"), join(home, ".npm"), join(home, ".cache"), tmp];
	const real = new Set();
	for (const p of wanted) {
		try {
			const r = await realpath(p);
			if ((await stat(r)).isDirectory()) real.add(r);
		} catch {} // not there yet: it is added when it appears
	}
	return [...real].filter((p) => ![...real].some((o) => o !== p && p.startsWith(`${o}/`))).sort();
}

/** check() once an hour: hands the folders to the helper, which adds the missing ones. */
export function createSpotlight(cfg, { sys, log, helper = HELPER_PATH, tmp }) {
	const out = join(dirname(cfg.logPath), "spotlight.txt");
	let failed = null; // a failure is logged once, not every hour
	let running = null;

	const fail = (result, extra = {}) => {
		if (result !== failed) log({ action: "spotlight-exclude", result, ...extra });
		failed = result;
	};

	async function exclude() {
		const folders = await excludeList(cfg, { tmp });
		if (folders.length === 0) return;
		if (cfg.dryRun) return log({ action: "spotlight-exclude", result: "dry-run", folders });
		mkdirSync(dirname(out), { recursive: true });
		const code = await new Promise((done) => {
			if (!sys.run(["sudo", "-n", helper, ...folders], { timeoutMs: 60_000, outFile: out, onExit: done })) done("not started");
		});
		let lines = [];
		try {
			lines = readFileSync(out, "utf8").split("\n").filter(Boolean);
		} catch {}
		if (code !== 0) return fail(`failed: ${code}`, { error: (lines[0] ?? "").slice(0, 200) });
		failed = null;
		if (lines.length) log({ action: "spotlight-exclude", result: "added", folders: lines });
	}

	return {
		check() {
			if (cfg.spotlightExclude?.length === 0) return Promise.resolve(); // turned off
			// Without the rule nothing is read and nothing runs.
			if (!existsSync(helper)) return Promise.resolve(fail("no root rule: run virama install-agent --spotlight-exclusions"));
			// Beside the checks and one at a time: walking the home folder never delays a reading.
			running ??= exclude()
				.catch((e) => fail(`failed: ${String(e?.message ?? e).slice(0, 200)}`))
				.finally(() => {
					running = null;
				});
			return running;
		},
	};
}
