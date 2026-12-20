// Memory lever: end `node --test` runs whose owning session has ended.
//
// A Claude Code session puts its own process number (CLAUDE_PID) and session id (CLAUDE_CODE_SESSION_ID)
// into the environment of everything it starts. That survives a wrapper shell and an adoption by launchd,
// so it tells a leftover of an ended session from a background run of a live one. No proof, no action.

import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { label, splitExe } from "./names.mjs";
import { childMap, matches, subtree } from "./proc.mjs";
import { updateRecord } from "./record.mjs";

const SHELL = /^-?(sh|bash|zsh|dash)$/;
export const AGENT = /(^| )(claude|codex)$/;
const keyOf = (p) => `${p.pid}@${p.startKey}`;

/**
 * The session marks of each process, from `ps` lines of "pid start command environment". Only what
 * follows the known command line is read, and only these two names; two different answers count as none.
 * A process with either mark gets { pid, session }, the missing one null.
 */
export function parseOwners(text, procs) {
	const byPid = new Map(procs.map((p) => [p.pid, p]));
	const out = new Map();
	for (const line of text.split("\n")) {
		const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
		const p = m && byPid.get(Number(m[1]));
		if (!p || p.startKey !== m[2].replace(/\s+/g, " ") || !m[3].startsWith(`${p.command} `)) continue;
		const env = m[3].slice(p.command.length);
		const only = (re) => {
			const found = new Set([...env.matchAll(re)].map((x) => x[1]));
			return found.size === 1 ? [...found][0] : null;
		};
		const pid = Number(only(/(?<= )CLAUDE_PID=(\d+)(?= |$)/g));
		const session = only(/(?<= )CLAUDE_CODE_SESSION_ID=([\w-]+)(?= |$)/g);
		if (pid > 1 || session) out.set(p.pid, { pid: pid > 1 ? pid : null, session });
	}
	return out;
}

export const realLeftoverSys = {
	/** pid -> { pid, session } of the session that started it, or null when unreadable. */
	owners(procs, run = execFileSync) {
		try {
			return parseOwners(run("ps",["-Eaxww", "-o", "pid=,lstart=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }), procs);
		} catch {
			return null;
		}
	},
	wait: (ms) => new Promise((done) => setTimeout(done, ms)),
};

/** `node`, then only flags up to `--test`: never a script that takes --test, or a shell that names it. */
function isTestRun(p) {
	const [exe, ...args] = splitExe(p.command);
	if (basename(exe ?? "") !== "node") return false;
	const flags = args.slice(0, args.findIndex((a) => !a.startsWith("-")) >>> 0);
	return flags.includes("--test");
}

/** Every test run, each with its whole tree and the processes above it, nearest first. */
function testRuns(procs) {
	const byPid = new Map(procs.map((p) => [p.pid, p]));
	const kids = childMap(procs);
	const runs = [];
	for (const root of procs.filter(isTestRun)) {
		const above = [];
		for (let cur = byPid.get(root.ppid); cur && cur.pid > 1 && !above.includes(cur); cur = byPid.get(cur.ppid)) above.push(cur);
		if (!above.some(isTestRun)) runs.push({ root, above, tree: subtree(root, kids) });
	}
	return runs;
}

/** Why a run must be left alone, or null when its session has ended for certain. */
export function keepReason({ root, above, tree }, { procs, cfg, jobs, owners }) {
	const all = [...above, ...tree];
	const mine = new Set(all.map((p) => p.pid));
	// An owner started before what it owns: a process with its number that started later is another one.
	const alive = (owner, p) => owner?.pid > 1 && procs.some((q) => q.pid === owner.pid && q.started <= p.started);
	if (all.some((p) => AGENT.test(label(p.command)))) return "its session is live";
	if (all.some((p) => alive(owners.get(p.pid), p))) return "its session is live";
	// The same session may go on in a new process after a resume: its id in any other process keeps the run,
	// in the environment or the command line. A process whose own session process has ended is no such proof.
	const ids = new Set(all.map((p) => owners.get(p.pid)?.session).filter(Boolean));
	const showsId = (q, id) => q.command.includes(id) || (owners.get(q.pid)?.session === id && (!owners.get(q.pid).pid || alive(owners.get(q.pid), q)));
	if ([...ids].some((id) => procs.some((q) => !mine.has(q.pid) && showsId(q, id)))) return "its session is live";
	if (all.some((p) => matches(cfg.neverTouchRe, p.command))) return "never touched";
	// From here, proof that the session owned it: up to launchd, every process shows both marks of one
	// session, and each is a shell or part of a bulk run. A service or tmux a session once started is neither.
	const chain = [root, ...above];
	const top = chain.at(-1);
	if (top.ppid !== 1 || jobs.has(top.pid)) return "no ended session owns it";
	if (!chain.every((p) => owners.get(p.pid)?.pid && owners.get(p.pid)?.session)) return "a session mark is missing";
	if (new Set(chain.map((p) => owners.get(p.pid).session)).size !== 1) return "two sessions in its chain";
	const isBulk = (p) => matches(cfg.bulkRe, p.command);
	const isShell = (p) => SHELL.test(basename(splitExe(p.command)[0]));
	const inBulk = (i) => above.slice(i).some((p) => !isShell(p) && isBulk(p));
	if (!above.every((p, i) => isShell(p) || inBulk(i))) return "no ended session owns it";
	return null;
}

export const mb = (list) => Math.round(list.reduce((n, p) => n + (p.rssKb || 0), 0) / 1024);

/**
 * Ask these processes to stop, force the ones still here while `stillHot`, and drop them from the pause record.
 * Each signal goes only to a process that is still the one that was checked: same number, same start.
 * `recheck` reads the proof again just before each signal and returns the processes it still holds for.
 */
export async function endProcesses(list, { cfg, sys, readProcesses, stillHot, recheck = (some) => some }) {
	const here = (some) => {
		const live = new Set(readProcesses().filter((p) => !p.stat.startsWith("Z")).map(keyOf));
		return some.filter((p) => live.has(keyOf(p)));
	};
	const send = (some, sig) => {
		for (const p of [...some].reverse()) {
			sys.signal(p.pid, sig);
			sys.signal(p.pid, "SIGCONT"); // a paused process acts on a stop only once it runs again
		}
	};
	let keptOnRecheck = 0;
	const sure = (some) => {
		const ok = recheck(some);
		keptOnRecheck += some.length - ok.length;
		return ok;
	};
	const targets = sure(here(list));
	send(targets, "SIGTERM");
	await sys.wait(cfg.orphanKillSec * 1000);
	let left = here(targets);
	let forced = 0;
	const force = left.length && stillHot() ? sure(left) : [];
	if (force.length) {
		forced = force.length;
		send(force, "SIGKILL");
		await sys.wait(1000);
		left = here(left);
	}
	const still = new Set(left.map(keyOf));
	const gone = targets.filter((p) => !still.has(keyOf(p)));
	const goneKeys = new Set(gone.map(keyOf));
	updateRecord(cfg.statePath, (rec) => {
		const keep = rec.runs.filter((e) => !goneKeys.has(`${e.rootPid}@${e.startKey}`));
		return keep.length === rec.runs.length ? null : { runs: keep };
	});
	return { gone, left, forced, keptOnRecheck };
}

/** One pass. Logs one line; returns when every ended run is gone or was given up on. */
export async function endLeftoverTests({ cfg, sys, readProcesses, log, stillHot = () => true }, cause) {
	if (!cfg.endLeftoverTests) return;
	const say = (fields) => log({ action: "end-leftover-tests", cause, ...fields });
	const procs = readProcesses();
	const runs = testRuns(procs);
	if (runs.length === 0) return say({ result: "none found", kept: {} });
	const jobs = sys.launchdPids();
	const owners = sys.owners(procs);
	if (!jobs || !owners) return say({ result: "skipped: cannot read who owns each process" });

	const kept = {};
	const found = [];
	for (const run of runs) {
		const why = keepReason(run, { procs, cfg, jobs, owners });
		if (why) kept[why] = (kept[why] ?? 0) + 1;
		else found.push(run);
	}
	if (found.length === 0) return say({ result: "none found", kept });
	const summary = found.map((r) => ({ run: label(r.root.command), processes: r.tree.length, memMb: mb(r.tree) }));
	if (cfg.dryRun) return say({ result: "dry-run", runs: summary, kept });

	// The session may come back between the check and a signal, and the force-end waits orphanKillSec:
	// read the proof again, from a fresh process table and fresh marks, before each one. Unreadable: no proof.
	const recheck = (some) => {
		const now = readProcesses();
		const jobsNow = sys.launchdPids();
		const ownersNow = sys.owners(now);
		if (!jobsNow || !ownersNow) return [];
		const marks = new Map([...owners, ...ownersNow]);
		const still = new Set(found.filter((r) => !keepReason(r, { procs: now, cfg, jobs: jobsNow, owners: marks })).flatMap((r) => r.tree.map(keyOf)));
		return some.filter((p) => still.has(keyOf(p)));
	};
	const { gone, left, forced, keptOnRecheck } = await endProcesses(found.flatMap((r) => r.tree), { cfg, sys, readProcesses, stillHot, recheck });
	const result = left.length ? "asked to stop; some still running" : gone.length ? "ended" : "none ended: its session came back";
	say({ result, processes: gone.length, forced, freedMemMb: mb(gone), runs: summary, kept, ...(keptOnRecheck && { keptOnRecheck }) });
}
