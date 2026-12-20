// The four steps, the memory lever, idle tool servers, the per-kind run cap, and resume. Every system call goes through `sys`, so tests can fake it.

import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { basename } from "node:path";
import { endLeftoverTests, realLeftoverSys } from "./leftovers.mjs";
import { mainProc, runName } from "./names.mjs";
import { neverEndAny } from "./never-end.mjs";
import { childMap, findRuns, samePid, subtree } from "./proc.mjs";
import { readRecord, updateRecord } from "./record.mjs";
import { mb } from "./sweep.mjs";
import { endIdleToolServers } from "./toolservers.mjs";
import { exitCodeOf, ownTrashPandaScript, readTrashPandaLive, startsTrashPanda, trashPandaCommand } from "./trash-panda.mjs";

export { label, splitExe } from "./names.mjs";

const LEFT_RUNNING = "left running: it started a process the rules protect";

/** End a whole process group; the group may have ended already. */
export function killGroup(pid) {
	try {
		process.kill(-pid, "SIGKILL");
		return true;
	} catch {
		return false;
	}
}

export const realSys = {
	...realLeftoverSys,
	signal(pid, sig) {
		try {
			process.kill(pid, sig);
			return true;
		} catch {
			return false;
		}
	},
	lower(pids) {
		if (pids.length === 0) return;
		try {
			execFileSync("renice", ["-n", "20", "-p", ...pids.map(String)], { stdio: "ignore" });
		} catch {}
		for (const pid of pids) {
			try {
				execFileSync("taskpolicy", ["-b", "-p", String(pid)], { stdio: "ignore" });
			} catch {}
		}
	},
	/** True when Terminal has any tab running a command; an unreadable state counts as busy (fail safe). */
	terminalBusy() {
		const script = `if application "Terminal" is running then
tell application "Terminal"
set isBusy to false
repeat with w in windows
repeat with t in tabs of w
if busy of t then set isBusy to true
end repeat
end repeat
return isBusy
end tell
else
return false
end if`;
		try {
			return execFileSync("osascript", ["-e", script], { encoding: "utf8", timeout: 3000 }).trim() !== "false"; // short: a slow answer counts as busy
		} catch {
			return true;
		}
	},
	/** Which of the named apps are open, from one read of the process table (no AppleScript). */
	openApps(names) {
		try {
			const cmds = execFileSync("ps", ["-axo", "comm="], { encoding: "utf8" });
			return names.filter((n) => cmds.includes(`/${n}.app/Contents/MacOS/`));
		} catch {
			return names;
		}
	},
	/** Ask an open app to quit, without waiting for it: a busy Mac makes each AppleScript call slow. onExit hears a refusal. */
	quitApp(name, { onExit } = {}) {
		const n = name.replace(/["\\]/g, "");
		return realSys.run(["osascript", "-e", `tell application "${n}" to quit`], { timeoutMs: 30000, onExit }) ? "quit" : "failed";
	},
	/** Each pid's process group, from one ps call; an unreadable pid is left out (it then counts as kept). */
	pgidOf(pids) {
		const out = new Map();
		if (pids.length === 0) return out;
		try {
			const text = execFileSync("ps", ["-o", "pid=,pgid=", "-p", pids.join(",")], { encoding: "utf8" });
			for (const line of text.split("\n")) {
				const [pid, pgid] = line.trim().split(/\s+/).map(Number);
				if (pid > 0 && pgid > 0) out.set(pid, pgid);
			}
		} catch {}
		return out;
	},
	cwdOf(pids) {
		const out = new Map();
		if (pids.length === 0) return out;
		try {
			const text = execFileSync("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], { encoding: "utf8" });
			let pid = null;
			for (const line of text.split("\n")) {
				if (line.startsWith("p")) pid = Number(line.slice(1));
				else if (line.startsWith("n") && pid !== null) out.set(pid, line.slice(1));
			}
		} catch {}
		return out;
	},
	launchdPids() {
		try {
			const out = execFileSync("launchctl", ["list"], { encoding: "utf8" });
			return new Set(out.split("\n").map((l) => Number(l.split(/\s+/)[0])).filter((n) => n > 0));
		} catch {
			return null; // unknown: then nothing counts as an orphan
		}
	},
	/**
	 * Start a command without waiting: a slow one must not stall Virama's readings. At timeoutMs the command and
	 * every process it started are ended (it leads its own process group). onExit gets the exit code, or "timeout".
	 */
	run(argv, { timeoutMs = 60000, env, outFile, onExit = () => {} } = {}) {
		let out = "ignore";
		try {
			if (outFile) out = openSync(outFile, "w");
			const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", out, out], detached: true, env: env ?? process.env });
			let ended = false;
			let told = false;
			const t = setTimeout(() => {
				ended = true;
				killGroup(child.pid);
			}, timeoutMs);
			t.unref();
			const done = (code) => {
				clearTimeout(t);
				if (!told) onExit(ended ? "timeout" : code);
				told = true;
			};
			child.on("exit", (code, sig) => done(code ?? sig));
			child.on("error", () => done("error"));
			child.unref();
			return true;
		} catch {
			return false;
		} finally {
			if (typeof out === "number") closeSync(out);
		}
	},
};

export class Actors {
	constructor({ cfg, sys = realSys, readProcesses, log, now = () => Date.now(), trashPandaScript = ownTrashPandaScript() }) {
		Object.assign(this, { cfg, sys, readProcesses, log, now, trashPandaScript });
		this.lowered = new Set(); // pid@startKey already lowered in this life
		this.termed = new Map(); // pid@startKey -> when an orphan was asked to stop
	}

	paused() {
		return readRecord(this.cfg.statePath).runs;
	}

	/** "folder · command": what the log, the pause record and every screen call a run. */
	name(run) {
		return runName(run, { cwdOf: this.sys.cwdOf });
	}

	/** Names for many runs from one read of their working folders: one lsof a pass, not one a run. */
	namer(runs) {
		const pids = runs.map((r) => mainProc(r).pid);
		const cwds = pids.length && this.sys.cwdOf ? this.sys.cwdOf(pids) : new Map();
		return (run) => runName(run, { cwdOf: () => cwds });
	}

	/** Runs paused for an incident or by hand: the ones a cool-down brings back. */
	incidentPaused() {
		return this.paused().filter((e) => e.reason !== "cap");
	}

	step(n, cause) {
		if (n === 1) return this.endDeadWork(cause);
		if (n === 2) return this.quitApps(cause);
		if (n === 3) return this.lowerBulk(cause);
		if (n === 4) {
			// One read of the process table serves both.
			const procs = this.readProcesses();
			this.lowerBulk(cause, procs);
			return this.pauseNewest(cause, procs);
		}
	}

	/**
	 * The lever that frees memory, only for the cause "memory": it ends leftover test runs. It runs beside
	 * the readings, one pass at a time; `stillHot` tells a pass at work whether memory is still the cause.
	 */
	async memoryLevers(cause, stillHot = () => true) {
		if (cause !== "memory" || this.leversBusy) return;
		this.leversBusy = true;
		try {
			await endLeftoverTests({ cfg: this.cfg, sys: this.sys, readProcesses: this.readProcesses, log: this.log, stillHot }, cause);
		} catch (e) {
			this.log({ action: "end-leftover-tests", cause, result: `failed: ${String(e?.message ?? e).slice(0, 200)}` });
		} finally {
			this.leversBusy = false;
		}
	}

	/** End idle tool server copies while hot, beside the readings, one pass at a time. */
	async idleToolServers(cause, { stillHot, openFiles, now }) {
		if (this.toolPassBusy) return;
		this.toolPassBusy = true;
		try {
			await endIdleToolServers({ cfg: this.cfg, sys: this.sys, readProcesses: this.readProcesses, log: this.log, openFiles, stillHot, now }, cause);
		} catch (e) {
			this.log({ action: "end-idle-tool-servers", cause, result: `failed: ${String(e?.message ?? e).slice(0, 200)}` });
		} finally {
			this.toolPassBusy = false;
		}
	}

	/** Bulk runs whose parent exited: re-parented to launchd (pid 1) but not a launchd job. */
	orphans(procs = this.readProcesses()) {
		const cutoff = this.now() - this.cfg.orphanGraceSec * 1000;
		const old = (p) => p.started > 0 && p.started <= cutoff;
		const byPid = new Map(procs.map((p) => [p.pid, p]));
		// No working folders: whether a run may be paused does not matter to ending it.
		// A tree that holds what the shared judge keeps (a session, an app, the engine, a never-touch match) is never ended.
		const kept = (tree) => neverEndAny(tree, this.cfg) !== null;
		const runs = findRuns(procs, this.cfg).filter((r) => !kept(r.procs));
		const direct = runs.filter((r) => r.procs[0].ppid === 1 && old(r));
		// A run whose own parent lives can still be orphaned higher up: the process launchd adopted above it (a push
		// check's test pool after the push check exited). That one counts when it is no launchd job and the leader of
		// its process group is gone: it lost its owner rather than detached itself (tmux, a daemon lead their own group).
		const above = new Map();
		const kids = childMap(procs);
		for (const r of runs) {
			if (r.procs[0].ppid === 1) continue;
			const seen = new Set();
			let cur = byPid.get(r.procs[0].ppid);
			while (cur && cur.ppid !== 1 && cur.pid > 1 && !seen.has(cur.pid)) (seen.add(cur.pid), (cur = byPid.get(cur.ppid)));
			if (cur?.ppid !== 1 || !old(cur) || above.has(cur.pid)) continue;
			const tree = subtree(cur, kids).filter((q) => q.pid !== process.pid);
			if (!kept(tree)) above.set(cur.pid, { top: cur, tree });
		}
		// launchctl only when some run has lost its parent: most checks find none.
		if (direct.length === 0 && above.size === 0) return [];
		const jobs = this.sys.launchdPids?.();
		if (!jobs) return [];
		const found = direct.filter((r) => !jobs.has(r.rootPid));
		const adopted = [...above.values()].filter(({ top }) => !jobs.has(top.pid));
		if (adopted.length === 0) return found;
		const groups = this.sys.pgidOf?.(adopted.map(({ top }) => top.pid)) ?? new Map();
		for (const { top, tree } of adopted) {
			const pgid = groups.get(top.pid);
			if (pgid === undefined || pgid === top.pid || byPid.has(pgid)) continue;
			found.push({ id: `${top.pid}@${top.startKey}`, rootPid: top.pid, startKey: top.startKey, command: top.command, procs: tree, cpu: tree.reduce((n, q) => n + (q.cpu || 0), 0) });
		}
		return found;
	}

	/** The orphan lever on its own pace, between incidents too: one line only when it ends something. */
	orphanSweep(procs) {
		if (this.cfg.endOrphans) this.endOrphans("sweep", { quiet: true, procs });
	}

	endDeadWork(cause) {
		if (this.cfg.endOrphans) this.endOrphans(cause);
		const argv = this.cfg.deadWorkCommand;
		if (!argv) {
			if (!this.cfg.endOrphans) this.log({ action: "end-dead-work", cause, result: "skipped: nothing set for step 1" });
			return;
		}
		// trash-panda is started by runTrashPanda alone, so two starters never race for its lock.
		if (this.cfg.runTrashPanda && startsTrashPanda(argv)) {
			return this.log({ action: "end-dead-work", cause, tool: basename(argv[0]), result: "skipped: deadWorkCommand starts trash-panda, which runTrashPanda already runs", warning: true });
		}
		return this.runDeadWork(cause, argv);
	}

	endOrphans(cause, { quiet = false, procs = this.readProcesses() } = {}) {
		const key = (p) => `${p.pid}@${p.startKey}`;
		const live = new Map(procs.map((p) => [key(p), p]));
		for (const k of this.termed.keys()) if (!live.has(k)) this.termed.delete(k);
		const found = this.orphans(procs);
		// A process asked to stop can outlive its run: its root ended, so it forms no run. It is still force-ended.
		const inRuns = new Set(found.flatMap((r) => r.procs.map(key)));
		const strays = [...this.termed.keys()].filter((k) => !inRuns.has(k)).map((k) => live.get(k));
		if (strays.length) found.push({ id: `${strays[0].pid}@${strays[0].startKey}`, rootPid: strays[0].pid, command: strays[0].command, procs: strays, cpu: strays.reduce((n, q) => n + (q.cpu || 0), 0) });
		const name = this.namer(found);
		const ended = [];
		let forced = 0;
		for (const r of found) {
			// A process asked to stop at least orphanKillSec ago that is still here gets SIGKILL.
			const late = r.procs.filter((p) => {
				const t = this.termed.get(key(p));
				return t !== undefined && this.now() - t >= this.cfg.orphanKillSec * 1000;
			});
			const sig = late.length ? "SIGKILL" : "SIGTERM";
			const targets = late.length ? late : r.procs;
			if (late.length) forced++;
			if (!this.cfg.dryRun) {
				for (const p of [...targets].reverse()) {
					this.sys.signal(p.pid, sig);
					// A stopped process acts on a signal only once it runs again: wake a paused orphan.
					this.sys.signal(p.pid, "SIGCONT");
					// The first ask starts the clock: asking again never pushes the force-end back.
					if (sig === "SIGTERM" && !this.termed.has(key(p))) this.termed.set(key(p), this.now());
				}
			}
			ended.push({ run: name(r), processes: targets.length, cpu: Math.round(r.cpu || 0), memMb: mb(r.procs) });
		}
		// One summary line per check; the runs list carries the detail.
		if (ended.length) {
			this.log({
				action: "end-dead-work",
				cause,
				result: this.cfg.dryRun ? "dry-run: orphan" : forced ? "force-ended orphan that ignored the stop" : "ended orphan",
				processes: ended.reduce((n, e) => n + e.processes, 0),
				forced,
				runs: ended,
			});
		}
		if (found.length && !this.cfg.dryRun) {
			const gone = new Set(found.map((r) => r.id));
			updateRecord(this.cfg.statePath, (rec) => (rec.runs.some((e) => gone.has(e.id)) ? { runs: rec.runs.filter((e) => !gone.has(e.id)) } : null));
		}
		if (found.length === 0 && !quiet) this.log({ action: "end-dead-work", cause, result: "no orphaned bulk runs" });
	}

	runDeadWork(cause, argv) {
		if (this.cfg.dryRun) return this.log({ action: "end-dead-work", cause, result: "dry-run", tool: basename(argv[0]) });
		const tool = basename(argv[0]);
		// The command runs on its own; a non-zero exit, a start error or a timeout is logged when it comes.
		const ok = this.sys.run(argv, { onExit: (code) => code !== 0 && this.log({ action: "end-dead-work", cause, tool, result: "failed", exitCode: code }) });
		this.log({ action: "end-dead-work", cause, tool, result: ok ? "started" : "failed" });
	}

	/** One trash-panda cleanup, by its separate-process `run`; resolves to the logged result. */
	async startTrashPanda(reason, { worktreesOnly = false } = {}) {
		const only = worktreesOnly ? { only: "worktrees" } : {};
		if (this.cfg.dryRun) {
			this.log({ action: "trash-panda", reason, result: "dry-run", ...only });
			return "dry-run";
		}
		const base = trashPandaCommand(readTrashPandaLive(this.cfg.trashPandaDir), { ownScript: this.trashPandaScript });
		// --by names Virama on trash-panda's screen and history; exit 0 started, 3 its lock is held, any other a failure.
		const code = base ? await exitCodeOf(this.sys, [...base, "run", "--by", "virama", ...(worktreesOnly ? ["--only", "worktrees"] : [])]) : null;
		const result = code === 0 ? "started" : code === 3 ? "already-running" : "failed";
		this.log({ action: "trash-panda", reason, result, ...only, ...(result === "failed" ? { exitCode: code, ...(base ? {} : { error: "no trash-panda copy found" }) } : {}) });
		return result;
	}

	quitApps(cause) {
		const apps = this.cfg.quitApps;
		if (apps.length === 0) return this.log({ action: "quit-apps", cause, result: "skipped: no apps listed" });
		const quit = [];
		const kept = [];
		const failed = [];
		// Only open apps are touched; the rest cost nothing.
		const open = this.sys.openApps ? this.sys.openApps(apps) : apps;
		for (const app of open) {
			// Terminal is quit only when no tab is running a command: quitting a busy one would kill the person's work.
			if (app === "Terminal" && this.sys.terminalBusy?.() !== false) {
				kept.push(app);
				continue;
			}
			if (this.cfg.dryRun) continue;
			// An app that refuses to quit, or an AppleScript that cannot start, is logged when the answer comes.
			const r = this.sys.quitApp(app, { onExit: (code) => code !== 0 && this.log({ action: "quit-apps", cause, result: "failed", quit: [], kept: [], failed: [app], exitCode: code }) });
			if (r === "quit" || r === true) quit.push(app);
			else if (r === "failed" || r === false) failed.push(app);
		}
		// One summary line: only apps that were open and were asked to quit are named.
		this.log({ action: "quit-apps", cause, result: this.cfg.dryRun ? "dry-run" : quit.length ? "quit" : "none running", quit, listed: apps.length, kept, failed });
	}

	lowerBulk(cause, procs = this.readProcesses()) {
		// No working folders: every run but a never-touch one is lowered, pausable or not.
		// A process that has exited is forgotten, so the set holds only what still runs.
		const live = new Set(procs.map((p) => `${p.pid}@${p.startKey}`));
		for (const k of this.lowered) if (!live.has(k)) this.lowered.delete(k);
		const runs = findRuns(procs, this.cfg).filter((r) => !r.neverTouch);
		const acted = [];
		for (const r of runs) {
			const fresh = r.procs.filter((p) => !this.lowered.has(`${p.pid}@${p.startKey}`));
			if (fresh.length === 0) continue;
			if (!this.cfg.dryRun) this.sys.lower(fresh.map((p) => p.pid));
			for (const p of fresh) this.lowered.add(`${p.pid}@${p.startKey}`);
			acted.push({ r, processes: fresh.length });
		}
		const name = this.namer(acted.map((a) => a.r));
		const done = acted.map(({ r, processes }) => ({ run: name(r), processes, cpu: Math.round(r.cpu || 0), memMb: mb(r.procs) }));
		// One summary line per check; the runs list carries the detail.
		if (done.length === 0) return this.log({ action: "lower-bulk", cause, result: "nothing new to lower" });
		this.log({ action: "lower-bulk", cause, result: this.cfg.dryRun ? "dry-run" : "lowered", processes: done.reduce((n, d) => n + d.processes, 0), runs: done });
	}

	/** Runs with their git rule read from working folders: the one reading the pause step and the cap share. */
	pausableRuns(procs) {
		return findRuns(procs, this.cfg, process.pid, { cwdOf: this.sys.cwdOf });
	}

	pauseNewest(cause, procs = this.readProcesses()) {
		const record = readRecord(this.cfg.statePath);
		const pausedIds = new Set(record.runs.map((r) => r.id));
		const candidates = this.pausableRuns(procs)
			.filter((r) => r.pausable && !pausedIds.has(r.id))
			.sort((a, b) => b.started - a.started);
		const run = candidates[0];
		if (!run) return this.log({ action: "pause-bulk", cause, result: "no pausable run" });
		if (this.cfg.dryRun) return this.log({ action: "pause-bulk", cause, run: this.name(run), processes: run.pids.length, result: "dry-run" });
		const entry = this.pauseRun(run);
		if (!entry) return this.log({ action: "pause-bulk", cause, run: this.name(run), result: LEFT_RUNNING });
		this.log({ action: "pause-bulk", cause, run: entry.label, processes: entry.procs.length, cpu: entry.cpuAtPause, memMb: entry.memMbAtPause, result: "paused" });
	}

	/**
	 * Pause one run, whole tree. `extra` marks the record entry (e.g. a cap pause). Returns null when the run
	 * started a process the rules protect (git in a real folder, a model call) between the read and the stop:
	 * it is then resumed and left running.
	 */
	pauseRun(run, extra = {}) {
		const entry = {
			id: run.id,
			rootPid: run.rootPid,
			startKey: run.startKey,
			label: this.name(run),
			pausedAt: new Date(this.now()).toISOString(),
			...extra,
			procs: run.procs.map((p) => ({ pid: p.pid, startKey: p.startKey })),
			memMbAtPause: mb(run.procs),
			cpuAtPause: Math.round(run.cpu || 0),
		};
		// Record first: if Virama dies mid-pause, a restart still resumes this run.
		updateRecord(this.cfg.statePath, (rec) => ({ runs: [...rec.runs.filter((r) => r.id !== entry.id), entry] }));
		for (const p of entry.procs) this.sys.signal(p.pid, "SIGSTOP");
		// A child forked between the read and the stop: catch it with a second pass.
		const again = this.pausableRuns(this.readProcesses()).find((r) => r.id === run.id);
		if (again && !again.pausable) {
			for (const p of entry.procs) this.sys.signal(p.pid, "SIGCONT");
			updateRecord(this.cfg.statePath, (rec) => ({ runs: rec.runs.filter((r) => r.id !== entry.id) }));
			return null;
		}
		if (again) {
			const known = new Set(entry.procs.map((p) => `${p.pid}@${p.startKey}`));
			const extraProcs = again.procs.filter((p) => !known.has(`${p.pid}@${p.startKey}`));
			if (extraProcs.length) {
				entry.procs.push(...extraProcs.map((p) => ({ pid: p.pid, startKey: p.startKey })));
				updateRecord(this.cfg.statePath, (rec) => ({ runs: rec.runs.map((r) => (r.id === entry.id ? entry : r)) }));
				for (const p of extraProcs) this.sys.signal(p.pid, "SIGSTOP");
			}
		}
		return entry;
	}

	/** Live runs of each capped kind, and how many of them are not paused. */
	kindCounts(runs, record) {
		// Only cap holds free a slot: a run paused for an incident or by hand comes back, so it keeps its slot.
		const pausedIds = new Set(record.runs.filter((r) => r.reason === "cap").map((r) => r.id));
		const out = new Map();
		for (const [kind, cap] of Object.entries(this.cfg.kindCaps)) {
			const live = runs.filter((r) => r.kind === kind);
			out.set(kind, { cap, live, running: live.filter((r) => !pausedIds.has(r.id)) });
		}
		return out;
	}

	/**
	 * The per-kind run cap, every actSec, whatever the verdict. Over the cap: pause the newest
	 * pausable runs of that kind. Under it: resume the kind's oldest cap pause, one per check,
	 * never while hot.
	 */
	capCheck({ hot = false, procs: shared } = {}) {
		// One read of the process table a check, shared with the orphan sweep when the caller passes it.
		let table;
		const read = shared ?? (() => (table ??= this.readProcesses()));
		// A hold of a kind that is no longer capped has no turn to wait for: it is freed.
		if (!this.cfg.dryRun) {
			const loose = readRecord(this.cfg.statePath).runs.filter((e) => e.reason === "cap" && !Object.hasOwn(this.cfg.kindCaps, e.kind));
			if (loose.length) this.resumeEntries(loose, "cap: kind no longer capped", read());
		}
		if (Object.keys(this.cfg.kindCaps).length === 0) return;
		const procs = read();
		const runs = this.pausableRuns(procs);
		// A cap hold whose run has exited is forgotten on every check, so it never shows as waiting forever.
		if (!this.cfg.dryRun) {
			updateRecord(this.cfg.statePath, (rec) => {
				const keep = rec.runs.filter((e) => e.reason !== "cap" || samePid(procs, e.rootPid, e.startKey));
				return keep.length === rec.runs.length ? null : { runs: keep };
			});
		}
		for (const [kind, { cap, live, running }] of this.kindCounts(runs, readRecord(this.cfg.statePath))) {
			if (running.length > cap) {
				// Never-touch and lower-only runs count toward the kind but are never paused.
				const anyPaused = new Set(readRecord(this.cfg.statePath).runs.map((e) => e.id));
				const extras = running
					.filter((r) => r.pausable && !anyPaused.has(r.id)) // an incident-paused run holds a slot but is already stopped
					.sort((a, b) => b.started - a.started)
					.slice(0, running.length - cap);
				let left = running.length;
				for (const run of extras) {
					if (this.cfg.dryRun) {
						this.log({ action: "cap-pause", kind, run: this.name(run), cap, live: live.length, running: left, result: "dry-run" });
						continue;
					}
					const entry = this.pauseRun(run, { reason: "cap", kind });
					if (!entry) {
						this.log({ action: "cap-pause", kind, run: this.name(run), cap, live: live.length, running: left, result: LEFT_RUNNING });
						continue;
					}
					left--;
					this.log({ action: "cap-pause", kind, run: entry.label, processes: entry.procs.length, cap, live: live.length, running: left, result: "paused" });
				}
			} else if (running.length < cap && !hot) {
				// A held run starts its turn only while the Mac is cool: during any incident it would add load or memory.
				if (this.cfg.dryRun) continue;
				const record = readRecord(this.cfg.statePath);
				// Oldest run first: the one that started earliest is likely nearest to done.
				const next = record.runs.filter((e) => e.reason === "cap" && e.kind === kind).sort((a, b) => Date.parse(a.startKey) - Date.parse(b.startKey))[0];
				if (next) this.resumeEntries([next], "cap", procs);
			}
		}
	}

	/** Resume the oldest paused run, or every run when `all` is set. */
	resume({ all = false, why = "cool", keepCapHolds = !all } = {}) {
		const record = readRecord(this.cfg.statePath);
		// Cap holds are the cap check's to release; an incident resume never touches them.
		const mine = keepCapHolds ? record.runs.filter((e) => e.reason !== "cap") : record.runs;
		if (mine.length === 0) return;
		if (this.cfg.dryRun) return this.log({ action: "resume", why, result: "dry-run", paused: mine.length });
		const procs = this.readProcesses();
		const ordered = [...mine].sort((a, b) => Date.parse(a.pausedAt) - Date.parse(b.pausedAt));
		const todo = all ? ordered : ordered.slice(0, 1);
		if (todo.length) this.resumeEntries(todo, why, procs);
	}

	resumeEntries(todo, why, procs) {
		for (const entry of todo) {
			let sent = 0;
			let memKb = 0;
			for (const p of entry.procs) {
				const live = procs.find((q) => q.pid === p.pid && q.startKey === p.startKey);
				if (live) memKb += live.rssKb || 0;
				if (live && this.sys.signal(p.pid, "SIGCONT")) sent++;
			}
			// Memory held at pause against memory still resident just before resume: how much a pause gave back.
			const mem = entry.memMbAtPause === undefined ? {} : { memMbAtPause: entry.memMbAtPause, memMbAtResume: Math.round(memKb / 1024) };
			this.log({ action: "resume", why, run: entry.label, processes: sent, pausedSince: entry.pausedAt, ...mem, ...(entry.kind ? { kind: entry.kind } : {}) });
		}
		// A run with a process still stopped stays on the record, so the next resume, a start or a stop tries it again.
		const stuck = this.safetyCheck(todo);
		const done = new Set(todo.filter((e) => !stuck.has(e.id)).map((e) => e.id));
		updateRecord(this.cfg.statePath, (rec) => ({ runs: rec.runs.filter((r) => !done.has(r.id)) }));
	}

	/** After a resume, no process of those runs may still be stopped. Returns the ids of runs that still have one. */
	safetyCheck(entries) {
		const left = new Set();
		const procs = this.readProcesses();
		for (const entry of entries) {
			const stuck = entry.procs.filter((p) => procs.some((q) => q.pid === p.pid && q.startKey === p.startKey && q.stat.startsWith("T")));
			if (stuck.length === 0) continue;
			for (const p of stuck) this.sys.signal(p.pid, "SIGCONT");
			const after = this.readProcesses();
			const still = stuck.filter((p) => after.some((q) => q.pid === p.pid && q.startKey === p.startKey && q.stat.startsWith("T")));
			if (still.length) left.add(entry.id);
			this.log({
				action: "safety-check",
				run: entry.label,
				result: still.length ? "ALERT: processes still stopped after resume" : "re-sent resume, now running",
				stuck: still.length || stuck.length,
				alert: still.length > 0,
			});
		}
		return left;
	}
}
