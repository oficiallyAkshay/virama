// Tool servers: programs an agent session starts, directly or through npx, counted by copies. Each
// session starts its own copy of each server, so a program in many copies that never connected holds
// memory and does nothing. Virama reports them, and while hot ends the idle copies.

import { execFile } from "node:child_process";
import { basename } from "node:path";
import { endProcesses, mb } from "./leftovers.mjs";
import { AGENT, neverEndAny } from "./never-end.mjs";
import { label, splitExe } from "./names.mjs";
import { childMap, subtree } from "./proc.mjs";

const NEVER_CONNECTED_AFTER_MS = 2 * 60_000;
const END_AFTER_MS = 10 * 60_000;
const isAgent = (p) => AGENT.test(label(p.command));
const isShell = (p) => /^-?(sh|bash|zsh|dash)$/.test(basename(splitExe(p.command)[0] ?? ""));
const isNpx = (p) => /^(npx|node npx|node npx-cli\.js)$/.test(label(p.command)) || /^npm exec( |$)/.test(p.command);

/**
 * Every tool server, with the processes above it up to its agent session: its parent is a session, or
 * npx under one (npx may start it through a shell). A shell straight under a session is a tool call.
 */
export function toolServers(procs) {
	const byPid = new Map(procs.map((p) => [p.pid, p]));
	const out = [];
	for (const p of procs) {
		if (isAgent(p) || isNpx(p) || isShell(p)) continue;
		const chain = [];
		let cur = byPid.get(p.ppid);
		if (cur && isShell(cur)) {
			chain.push(cur);
			cur = byPid.get(cur.ppid);
			if (!cur || !isNpx(cur)) continue;
		}
		if (cur && isNpx(cur)) {
			chain.push(cur);
			cur = byPid.get(cur.ppid);
		}
		if (!cur || !isAgent(cur)) continue;
		out.push({ proc: p, chain: [...chain, cur] });
	}
	return out;
}

/** Parse `lsof -F pftdn`: pid -> its open files, each { type, dev, name }. */
export function parseLsof(text) {
	const out = new Map();
	let files = null;
	let f = null;
	for (const line of text.split("\n")) {
		const [k, v] = [line[0], line.slice(1)];
		if (k === "p") out.set(Number(v), (files = []));
		else if (k === "f" && files) files.push((f = { type: "", dev: "", name: "" }));
		else if (f && k === "t") f.type = v;
		else if (f && k === "d") f.dev = v;
		else if (f && k === "n") f.name = v;
	}
	return out;
}

/**
 * A copy has connected when it holds a network connection, or a pipe or local socket whose other end is
 * neither its own nor held by the session that started it (and the npx and shell between them).
 */
export function connected(server, files) {
	const ends = new Set();
	for (const q of [server.proc, ...server.chain]) for (const f of files.get(q.pid) ?? []) if (f.dev) ends.add(f.dev);
	return (files.get(server.proc.pid) ?? []).some((f) => {
		if (/^IPv[46]$/.test(f.type)) return f.name.includes("->");
		return (f.type === "PIPE" || f.type === "unix") && f.name.startsWith("->0x") && !ends.has(f.name.slice(2));
	});
}

/** The open files of these processes from one `lsof` call, or null when it fails. A gone pid is no failure. */
export function readOpenFiles(pids) {
	return new Promise((done) => {
		execFile("lsof", ["-n", "-P", "-F", "pftdn", "-p", pids.join(",")], { encoding: "utf8", timeout: 20_000, maxBuffer: 64 * 1024 * 1024 }, (err, out) =>
			done(err && !out ? null : parseLsof(out ?? "")),
		);
	});
}

/**
 * One pass over copies of the same command line. A copy is idle when it is over 10 minutes old and nothing in
 * its tree ever connected, while another copy did: a program with no connected copy may do all its work
 * through its session, so none of its copies counts. Logs one line each pass, so every sweep is recorded.
 */
export async function endIdleToolServers({ cfg, sys, readProcesses, log, openFiles = readOpenFiles, stillHot = () => true, now = Date.now() }, cause) {
	if (!cfg.endIdleToolServers) return;
	const say = (fields) => log({ action: "end-idle-tool-servers", cause, ...fields });
	const procs = readProcesses();
	const kids = childMap(procs);
	const groups = new Map();
	for (const s of toolServers(procs)) {
		const tree = subtree(s.proc, kids).filter((p) => !p.stat.startsWith("Z"));
		if (!groups.has(s.proc.command)) groups.set(s.proc.command, []);
		groups.get(s.proc.command).push({ ...s, tree });
	}
	const old = (s) => now - s.proc.started >= END_AFTER_MS;
	const dups = [...groups.values()].filter((copies) => copies.length > 1 && copies.some(old));
	if (dups.length === 0) return say({ result: "none idle" });
	const files = await openFiles([...new Set(dups.flat().flatMap((s) => [...s.tree, ...s.chain].map((p) => p.pid)))]);
	if (!files) return say({ result: "skipped: cannot read open files" });

	const used = (s) => s.tree.some((p) => connected({ proc: p, chain: [...s.tree, ...s.chain] }, files));
	// The session itself is not looked at: it is often on the never-touch list, and it is never signalled.
	const kept = (s) => neverEndAny([...s.tree, ...s.chain.slice(0, -1)], cfg) !== null;
	const idle = dups
		.filter((copies) => copies.some(used))
		.flat()
		.filter((s) => old(s) && s.tree.every((p) => files.has(p.pid)) && !used(s) && !kept(s));
	if (idle.length === 0) return say({ result: "none idle" });
	const runs = idle.map((s) => ({ run: label(s.proc.command), processes: s.tree.length, memMb: mb(s.tree) }));
	if (cfg.dryRun) return say({ result: "dry-run", runs });

	const { gone, left, forced } = await endProcesses(idle.flatMap((s) => s.tree), { cfg, sys, readProcesses, stillHot });
	say({ result: left.length ? "asked to stop; some still running" : "ended", processes: gone.length, forced, freedMemMb: mb(gone), runs });
}

/**
 * Programs running as a tool server in at least `warn` copies, with their total memory (null with no
 * memory reading) and how many copies older than 2 minutes never connected (null when unreadable).
 */
export async function toolServerReport(procs, { warn, mem = null, now = Date.now(), openFiles = readOpenFiles }) {
	const groups = new Map();
	for (const s of toolServers(procs)) {
		const program = label(s.proc.command);
		if (!groups.has(program)) groups.set(program, []);
		groups.get(program).push(s);
	}
	const big = [...groups].filter(([, copies]) => copies.length >= warn);
	if (big.length === 0) return [];
	const old = big.flatMap(([, copies]) => copies.filter((s) => now - s.proc.started >= NEVER_CONNECTED_AFTER_MS));
	const files = old.length ? await openFiles([...new Set(old.flatMap((s) => [s.proc, ...s.chain].map((p) => p.pid)))]) : new Map();
	return big
		.map(([program, copies]) => ({
			program,
			copies: copies.length,
			memMb: mem ? Math.round(copies.reduce((n, s) => n + (mem.get(s.proc.pid) ?? 0), 0)) : null,
			neverConnected: files ? copies.filter((s) => old.includes(s) && files.has(s.proc.pid) && !connected(s, files)).length : null,
		}))
		.sort((a, b) => b.copies - a.copies);
}
