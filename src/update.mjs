/**
 * The update notice, `virama update`, and the opt-in automatic update.
 *
 * The notice comes from update-notifier: at most one background check a day, never waited for, shown last and
 * only in a terminal. `update` installs the newest version into a new folder beside the app the launchd job
 * runs, checks it, resumes every paused run, waits for a running trash-panda cleanup, moves the app to `.old`,
 * puts the new copy in its place, reloads the job and waits for a live.json that carries the new version. Any
 * failure after the move puts `.old` and its job file back. A global npm install is updated by npm instead.
 *
 * `~/.virama/update.json` holds the last check and the last update. The update never writes the settings, so
 * nothing here turns `autoUpdate` on.
 *
 * Network: the notice check (update-notifier), `npm view` and `npm install` reach the npm registry,
 * registry.npmjs.org (or the registry the person's npm config names).
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Actors } from "./actors.mjs";
import { agentPath, jobNode, plist, readAgent } from "./agent.mjs";
import { makeLogger } from "./daemon.mjs";
import { isAlive, readProcesses } from "./proc.mjs";
import { writeAtomic } from "./record.mjs";

export { isAlive };

export const DAY_MS = 24 * 60 * 60 * 1000;
export const LIVE_WAIT_MS = 30_000;
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
// The always-on job, the live screen and the update itself: no notice after these.
const QUIET = new Set(["run", "watch", "update"]);
const BUSY = new Error("busy");
export const RECORD = Object.freeze({ checkedAt: null, current: null, latest: null, lastResult: "none", lastAt: null, lastFrom: null, lastTo: null, lastError: null, autoAt: null });

const firstLine = (text) => String(text ?? "").trim().split("\n")[0];
const readPackage = (root) => JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** True for a folder npm manages, such as a global npm install. */
export const inNpmFolder = (dir) => dir.split("/").includes("node_modules");
/** The two commands that update a global npm install and restart the launchd job. */
export const npmSteps = (label = "dev.virama") => `npm install --global virama@latest, then launchctl kickstart -k gui/$(id -u)/${label}`;

/** True when version `a` is newer than `b` (major, minor, patch). */
export function isNewer(a, b) {
	const [x, y] = [a, b].map((v) => String(v).split(/[-+]/)[0].split(".").map(Number));
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
	return false;
}

/** Run a program; never throws. `{ code, stdout, stderr }`. */
export function execRun(cmd, args) {
	return new Promise((resolve) => {
		execFile(cmd, args, { env: { ...process.env, NO_UPDATE_NOTIFIER: "1" }, maxBuffer: 64 * 1024 * 1024 }, (e, stdout, stderr) => {
			resolve({ code: e ? (Number.isInteger(e.code) ? e.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
		});
	});
}

/** npm run by the given Node when npm sits beside it, so a job with a bare PATH finds it. */
export function npmCommand(nodePath) {
	const cli = join(dirname(dirname(nodePath)), "lib", "node_modules", "npm", "bin", "npm-cli.js");
	return existsSync(cli) ? [nodePath, cli] : ["npm"];
}

// ── locks ───────────────────────────────────────────────────────────────────

/** The live owner `{ pid }` of the lock folder `<lock>/owner.json`, or null when nobody alive holds it. */
export function lockHolder(lock, { alive = isAlive } = {}) {
	try {
		const owner = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"));
		return Number.isInteger(owner.pid) && owner.pid > 0 && alive(owner.pid) ? owner : null;
	} catch {
		return null;
	}
}

/** Take the lock folder by one rename, or return false when a live process holds it; a dead holder's lock is stale. */
export function takeLock(lock, { pid = process.pid, alive = isAlive } = {}) {
	const tmp = `${lock}.tmp-${pid}-${Math.random().toString(16).slice(2)}`;
	try {
		mkdirSync(tmp, { recursive: true });
		writeFileSync(join(tmp, "owner.json"), JSON.stringify({ pid, startedAt: new Date().toISOString() }));
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				renameSync(tmp, lock);
				return true;
			} catch {
				// the lock folder exists: see who holds it
			}
			if (attempt === 1 || lockHolder(lock, { alive })) return false;
			rmSync(lock, { recursive: true, force: true });
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

// ── update.json ─────────────────────────────────────────────────────────────

/** The saved record, every key present; missing or broken is the empty record. */
export function readUpdateJson(path) {
	const out = { ...RECORD };
	try {
		const saved = JSON.parse(readFileSync(path, "utf8"));
		for (const k of Object.keys(RECORD)) if (Object.hasOwn(saved, k)) out[k] = saved[k];
	} catch {
		// none yet, or not an object: the empty record
	}
	return out;
}

/** Merge `patch` into update.json, written whole by one rename, so a reader never sees half a file. */
export function writeUpdateJson(path, patch) {
	const next = { ...readUpdateJson(path), ...patch };
	writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

// ── the notice ──────────────────────────────────────────────────────────────

/** A notice only in a terminal, after a command a person runs, and not when switched off. */
export function noticeAllowed({ argv, env, isTTY }) {
	return Boolean(isTTY) && !QUIET.has(argv[0]) && !argv.includes("--json") && !("NO_UPDATE_NOTIFIER" in env) && !("CI" in env);
}

/** The notice's lines; no braces, since the notifier fills `{name}` fields. */
export function noticeText({ current, latest, record, npm = false }) {
	const lines = [`A new Virama is out: ${current} → ${latest}`, npm ? `Run ${npmSteps()} to install it.` : "Run virama update to install it."];
	if (record.lastResult === "failed") lines.push(`The last update to ${record.lastTo} failed: ${record.lastError}`);
	return lines.join("\n").replace(/[{}]/g, "");
}

export const loadNotifier = async (options) => (await import("update-notifier")).default(options);

/**
 * Print the bordered notice when the last background check found a newer version; start at most one new
 * check a day, never waited for. Returns the text shown, or null. Any failure prints nothing.
 */
export async function showNotice({ argv = [], root = packageRoot, updatePath, env = process.env, isTTY = process.stdout.isTTY, notifierImpl = loadNotifier, now = Date.now } = {}) {
	try {
		if (!noticeAllowed({ argv, env, isTTY })) return null;
		const { name, version } = readPackage(root);
		const notifier = await notifierImpl({ pkg: { name, version }, updateCheckInterval: DAY_MS });
		const found = notifier.update;
		if (!found || !isNewer(found.latest, version)) return null;
		const record = writeUpdateJson(updatePath, { checkedAt: new Date(now()).toISOString(), current: version, latest: found.latest });
		const message = noticeText({ current: version, latest: found.latest, record, npm: inNpmFolder(root) });
		notifier.notify({ defer: false, isGlobal: true, message });
		return message;
	} catch {
		return null;
	}
}

// ── the update ──────────────────────────────────────────────────────────────

/** The launchd steps, by `gui/<uid>` domain. */
export function launchd({ exec, uid, label, path }) {
	const run = async (args) => {
		const r = await exec("launchctl", args);
		if (r.code !== 0) throw new Error(`launchctl ${args[0]}: ${firstLine(r.stderr) || `exit ${r.code}`}`);
	};
	return {
		// A changed job file is read again only by a new bootstrap; an unchanged one needs only a restart.
		async reload(changed) {
			if (!changed) return run(["kickstart", "-k", `gui/${uid}/${label}`]);
			await exec("launchctl", ["bootout", `gui/${uid}/${label}`]); // not loaded is fine
			return run(["bootstrap", `gui/${uid}`, path]);
		},
	};
}

/**
 * Wait until live.json was written after `since` by `version`, for up to `ms`. The old daemon writes live.json
 * until it stops, so only the version tells the new one apart.
 */
export async function liveFresh({ livePath, since, version, ms = LIVE_WAIT_MS, now = Date.now, sleep = sleepMs }) {
	const until = now() + ms;
	for (;;) {
		try {
			const live = JSON.parse(readFileSync(livePath, "utf8"));
			if (live.version === version && Date.parse(live.at) >= since) return true;
		} catch {
			// not written yet
		}
		if (now() >= until) return false;
		await sleep(1000);
	}
}

/** The exact trash-panda version a package names, or null when it names none. */
function trashPandaWanted(root) {
	const v = readPackage(root).dependencies?.["@oficiallyakshay/trash-panda"];
	return typeof v === "string" ? v : null;
}

/**
 * `virama update`. Exit codes: 0 updated or already the newest, 1 failed or not possible here, 3 another update
 * or a trash-panda cleanup is running (nothing changed). `auto` marks the automatic run: it never waits for a
 * cleanup and counts no try when one runs, so a later check tries again.
 */
export async function update({ cfg, home = process.env.HOME, label = "dev.virama", auto = false, exec = execRun, runNode, alive = isAlive, resumeAll, now = Date.now, sleep = sleepMs, uid = process.getuid?.(), log = console.log, err = console.error }) {
	const lock = join(dirname(cfg.updatePath), "update.lock");
	if (!takeLock(lock, { alive })) {
		err("An update is already running.");
		return 3;
	}
	try {
		return await updateLocked({ cfg, home, label, auto, exec, runNode, alive, resumeAll, now, sleep, uid, log, err });
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}

async function updateLocked({ cfg, home, label, auto, exec, runNode, alive, resumeAll, now, sleep, uid, log, err }) {
	const stamp = () => new Date(now()).toISOString();
	const record = (patch) => writeUpdateJson(cfg.updatePath, patch);
	const cleanupLock = join(cfg.trashPandaDir, "lock");
	const busy = () => {
		err("A trash-panda cleanup is running; nothing was changed. The update tries again later.");
		if (auto) record({ autoAt: null });
		return 3;
	};
	if (auto && lockHolder(cleanupLock, { alive })) return busy();
	const jobPath = agentPath(home, label);
	const saved = readAgent(jobPath);
	if (!saved?.script) {
		err(`No launchd job at ${jobPath}: run virama install-agent first.`);
		return 1;
	}
	const app = dirname(dirname(saved.script));
	// Only a folder the updater can rebuild is moved: never a git checkout or a folder npm manages.
	if (existsSync(join(app, ".git"))) {
		err(`The job runs ${app}, a git checkout this command does not manage; nothing was changed.`);
		return 1;
	}
	if (inNpmFolder(app)) {
		err(`The job runs ${app}, which npm manages; nothing was changed. Run ${npmSteps(label)} to update it.`);
		return 1;
	}
	let nodePath;
	try {
		nodePath = jobNode({ nodePath: cfg.nodePath, saved, ...(runNode ? { run: runNode } : {}) });
	} catch (e) {
		err(e.message);
		return 1;
	}
	const { name, version: current } = readPackage(app);
	const [npm, ...npmArgs] = npmCommand(nodePath);
	const view = await exec(npm, [...npmArgs, "view", `${name}@latest`, "version"]);
	const latest = view.stdout.trim();
	// No such package on the registry yet is "already the newest", never a failure.
	if (view.code !== 0 && /E404|404 Not Found/.test(view.stderr)) {
		record({ checkedAt: stamp(), current, latest: current });
		log(`virama ${current} is the newest version.`);
		return 0;
	}
	if (view.code !== 0 || !VERSION_RE.test(latest)) {
		record({ checkedAt: stamp(), current });
		err(`Could not read the newest version: ${firstLine(view.stderr) || "no answer"}`);
		return 1;
	}
	record({ checkedAt: stamp(), current, latest });
	if (!isNewer(latest, current)) {
		log(`virama ${current} is the newest version.`);
		return 0;
	}

	const staging = mkdtempSync(join(dirname(app), `.${basename(app)}-update-`));
	const old = `${app}.old`;
	const step = (r, what) => {
		if (r.code !== 0) throw new Error(`${what}: ${firstLine(r.stderr) || `exit ${r.code}`}`);
		return r;
	};
	const agent = launchd({ exec, uid, label, path: jobPath });
	const job = plist({ label, node: nodePath, script: saved.script, config: saved.config, logPath: saved.logPath });
	const jobChanged = job !== saved.text;
	let moved = false;
	let swapped = false;
	try {
		step(await exec(npm, [...npmArgs, "install", "--global", "--prefix", staging, "--ignore-scripts", "--no-audit", "--no-fund", `${name}@${latest}`]), "install");
		const fresh = join(staging, "lib", "node_modules", name);
		const got = readPackage(fresh).version;
		if (got !== latest) throw new Error(`the new copy says it is ${got}`);
		// trash-panda at exactly the version the new copy names; a copy that names none skips both checks.
		const wanted = trashPandaWanted(fresh);
		if (wanted) {
			let have = null;
			try {
				have = readPackage(join(fresh, "node_modules", "@oficiallyakshay", "trash-panda")).version;
			} catch {}
			if (have !== wanted) throw new Error(`the new copy holds trash-panda ${have ?? "none"}, not ${wanted}`);
		}
		// No run stays paused across the restart: the old daemon's pauses are resumed first.
		(resumeAll ?? defaultResumeAll)(cfg);
		if (wanted) {
			// A cleanup holding its run lock finishes first; the automatic update tries again later instead.
			while (lockHolder(cleanupLock, { alive })) {
				if (auto) throw BUSY;
				log("A trash-panda cleanup is running; waiting for it to finish.");
				await sleep(5000);
			}
		}
		rmSync(old, { recursive: true, force: true });
		renameSync(app, old);
		moved = true;
		renameSync(fresh, app);
		swapped = true;
		if (jobChanged) writeFileSync(jobPath, job);
		const since = now();
		await agent.reload(jobChanged);
		if (!(await liveFresh({ livePath: cfg.livePath, since, version: latest, now, sleep }))) throw new Error(`the new version ${latest} wrote no live.json within ${LIVE_WAIT_MS / 1000} seconds`);
		record({ lastResult: "ok", lastAt: stamp(), lastFrom: current, lastTo: latest, lastError: null });
		log(`virama updated: ${current} → ${latest}.`);
		return 0;
	} catch (e) {
		if (e === BUSY) return busy();
		const problems = [e.message];
		if (moved) {
			try {
				if (swapped) renameSync(app, join(staging, "failed"));
				renameSync(old, app);
				writeFileSync(jobPath, saved.text);
				await agent.reload(jobChanged);
			} catch (back) {
				problems.push(`putting the old copy back: ${back.message}`);
			}
		}
		record({ lastResult: "failed", lastAt: stamp(), lastFrom: current, lastTo: latest, lastError: problems.join("; ") });
		err(`The update to ${latest} failed: ${problems.join("; ")}. virama ${current} is still in place.`);
		return 1;
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

// ── the automatic update ────────────────────────────────────────────────────

/**
 * From the always-on job, never while hot: start `virama update --auto` in its own process, which outlives the
 * job's restart, when `autoUpdate` is on, no update runs, and no automatic try started in the last day (a failed
 * one counts). True when it started one.
 */
export function maybeAutoUpdate({ cfg, now = Date.now, spawnImpl = spawn, alive = isAlive, nodePath = cfg.nodePath ?? process.execPath, script = join(packageRoot, "bin", "virama.mjs"), args = [] }) {
	if (!cfg.autoUpdate || cfg.dryRun) return false;
	if (lockHolder(join(dirname(cfg.updatePath), "update.lock"), { alive })) return false;
	if (now() - Date.parse(readUpdateJson(cfg.updatePath).autoAt) < DAY_MS) return false;
	writeUpdateJson(cfg.updatePath, { autoAt: new Date(now()).toISOString() });
	spawnImpl(nodePath, [script, "update", "--auto", ...args], { detached: true, stdio: "ignore" }).unref();
	return true;
}

/** The `resume-all` path: every run in the pause record is resumed. */
function defaultResumeAll(cfg) {
	new Actors({ cfg, readProcesses, log: makeLogger(cfg) }).resume({ all: true, why: "update" });
}
