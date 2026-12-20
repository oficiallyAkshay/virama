// Memory sweep finder: `node --test` runs whose owning session has ended.
//
// A Claude Code session puts its own process number (CLAUDE_PID) and session id (CLAUDE_CODE_SESSION_ID)
// into the environment of everything it starts. That survives a wrapper shell and an adoption by launchd,
// so it tells a leftover of an ended session from a background run of a live one. No proof, no action.

import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { label, splitExe } from "./names.mjs";
import { neverEndAny } from "./never-end.mjs";
import { childMap, matches, subtree } from "./proc.mjs";
import { mb, sweep } from "./sweep.mjs";

const SHELL = /^-?(sh|bash|zsh|dash)$/;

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
	const held = neverEndAny(all, cfg);
	if (held === "an agent session") return "its session is live";
	if (all.some((p) => alive(owners.get(p.pid), p))) return "its session is live";
	// The same session may go on in a new process after a resume: its id in any other process keeps the run,
	// in the environment or the command line. A process whose own session process has ended is no such proof.
	const ids = new Set(all.map((p) => owners.get(p.pid)?.session).filter(Boolean));
	const showsId = (q, id) => q.command.includes(id) || (owners.get(q.pid)?.session === id && (!owners.get(q.pid).pid || alive(owners.get(q.pid), q)));
	if ([...ids].some((id) => procs.some((q) => !mine.has(q.pid) && showsId(q, id)))) return "its session is live";
	if (held) return held;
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

/** Finder: test runs whose session has ended for certain (keepReason), each as a candidate for the judge. */
export const leftoverFinder = {
	action: "end-leftover-tests",
	find({ cfg, sys, readProcesses }) {
		const procs = readProcesses();
		const runs = testRuns(procs);
		if (runs.length === 0) return { candidates: [], kept: {} };
		const jobs = sys.launchdPids();
		const owners = sys.owners(procs);
		if (!jobs || !owners) return { skipped: "skipped: cannot read who owns each process" };
		const kept = {};
		const candidates = [];
		for (const run of runs) {
			const why = keepReason(run, { procs, cfg, jobs, owners });
			if (why) kept[why] = (kept[why] ?? 0) + 1;
			else
				candidates.push({
					pid: run.root.pid,
					startKey: run.root.startKey,
					class: "leftover-test",
					mb: mb(run.tree),
					tree: run.tree,
					guard: [...run.above, ...run.tree],
					proof: { sessionGone: true },
					summary: { run: label(run.root.command), processes: run.tree.length, memMb: mb(run.tree) },
					run,
					owners,
				});
		}
		return { candidates, kept };
	},
	// The session may come back between the check and a signal, and the force-end waits orphanKillSec: read the
	// proof again from a fresh process table and fresh marks. Unreadable: no proof.
	recheck(candidates, { cfg, sys, readProcesses }) {
		const now = readProcesses();
		const jobs = sys.launchdPids();
		const ownersNow = sys.owners(now);
		if (!jobs || !ownersNow) return null;
		return candidates.map((c) => (keepReason(c.run, { procs: now, cfg, jobs, owners: new Map([...c.owners, ...ownersNow]) }) ? null : { sessionGone: true }));
	},
};

/** One sweep of leftover test runs. Logs one line; returns when every ended run is gone or was given up on. */
export async function endLeftoverTests({ cfg, ...rest }, cause) {
	if (!cfg.endLeftoverTests) return;
	return sweep({ finder: leftoverFinder, cfg, ...rest }, cause);
}
