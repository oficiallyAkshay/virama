// The memory sweep: finders name candidates, one judge decides, the proof is read again just before each end,
// and each sweep writes one record.
//
// A finder is { action, find(ctx), recheck(candidates, ctx) }. `find` returns { candidates, kept?, skipped?, quiet? }:
// each candidate is { pid, startKey, class, mb, tree, guard, proof, idleMarkMs?, summary }, where `tree` is what an
// end signals, `guard` every process the judge must look at, and `proof` { sessionGone?, parentGone?, idleMs? } or
// null. `recheck` returns the fresh proof of each candidate, in order, or null when it cannot be read. A finder names
// its programs; the judge names none, only the holders no finder claims (never-end.mjs).

import { neverEndAny } from "./never-end.mjs";
import { updateRecord } from "./record.mjs";

const keyOf = (p) => `${p.pid}@${p.startKey}`;
export const mb = (list) => Math.round(list.reduce((n, p) => n + (p.rssKb || 0), 0) / 1024);

/**
 * The one judge: { end, why }. A holder whose session or parent is gone ends whatever its size; an idle holder
 * ends only past its class's idle mark; anything else, missing proof included, is kept.
 */
export function judge(c, cfg) {
	const held = neverEndAny(c.guard ?? c.tree ?? [], cfg);
	if (held) return { end: false, why: held };
	const p = c.proof;
	if (!p) return { end: false, why: "no proof" };
	if (p.sessionGone) return { end: true, why: "its session is gone" };
	if (p.parentGone) return { end: true, why: "its parent is gone" };
	if (Number.isFinite(p.idleMs) && Number.isFinite(c.idleMarkMs)) {
		return p.idleMs >= c.idleMarkMs ? { end: true, why: "idle past its mark" } : { end: false, why: "idle under its mark" };
	}
	return { end: false, why: "in doubt" };
}

/**
 * Ask these processes to stop, force the ones still here while `stillHot`, and drop them from the pause record.
 * Each signal goes only to a process that is still the one that was checked: same number, same start.
 * `recheck` reads the proof again just before each signal and returns the processes it still holds for.
 */
export async function endProcesses(list, { cfg, sys, readProcesses, stillHot, recheck = async (some) => some }) {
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
	const sure = async (some) => {
		const ok = await recheck(some);
		keptOnRecheck += some.length - ok.length;
		return ok;
	};
	const targets = await sure(here(list));
	send(targets, "SIGTERM");
	await sys.wait(cfg.orphanKillSec * 1000);
	let left = here(targets);
	let forced = 0;
	const force = left.length && stillHot() ? await sure(left) : [];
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

/** One sweep with one finder. Writes one log line, named by the finder's `action`, unless the finder is quiet. */
export async function sweep({ finder, cfg, sys, readProcesses, log, stillHot = () => true, ...rest }, cause) {
	const say = (fields) => log({ action: finder.action, cause, ...fields });
	const ctx = { cfg, sys, readProcesses, ...rest };
	const found = await finder.find(ctx);
	if (found.skipped) return say({ result: found.skipped });
	const kept = found.kept ? { ...found.kept } : null;
	const ends = [];
	for (const c of found.candidates) {
		const v = judge(c, cfg);
		if (v.end) ends.push({ ...c, why: v.why });
		else if (kept) kept[v.why] = (kept[v.why] ?? 0) + 1;
	}
	const keptField = kept ? { kept } : {};
	if (ends.length === 0) return found.quiet ? undefined : say({ result: "none found", ...keptField });
	const runs = ends.map((c) => c.summary);
	if (cfg.dryRun) return say({ result: "dry-run", runs, ...keptField });

	// Just before each signal: same holder, fresh proof, the same verdict for the same reason. Any change keeps it.
	const recheck = async (some) => {
		const fresh = await finder.recheck(ends, ctx);
		const ok = new Set();
		ends.forEach((c, i) => {
			const v = fresh?.[i] ? judge({ ...c, proof: fresh[i] }, cfg) : null;
			if (v?.end && v.why === c.why) for (const p of c.tree) ok.add(keyOf(p));
		});
		return some.filter((p) => ok.has(keyOf(p)));
	};
	const { gone, left, forced, keptOnRecheck } = await endProcesses(ends.flatMap((c) => c.tree), { cfg, sys, readProcesses, stillHot, recheck });

	// The record: each holder ended, its class, why, and the memory it held read before and after the end.
	const after = new Map(readProcesses().filter((p) => !p.stat.startsWith("Z")).map((p) => [keyOf(p), p]));
	const goneKeys = new Set(gone.map(keyOf));
	const ended = ends
		.filter((c) => c.tree.some((p) => goneKeys.has(keyOf(p))))
		.map((c) => ({ class: c.class, why: c.why, run: c.summary.run, freedMemMb: Math.max(0, c.mb - mb(c.tree.map((p) => after.get(keyOf(p))).filter(Boolean))) }));
	const result = left.length ? "asked to stop; some still running" : gone.length ? "ended" : "none ended: its proof changed";
	say({ result, processes: gone.length, forced, freedMemMb: ended.reduce((n, e) => n + e.freedMemMb, 0), runs, ends: ended, ...keptField, ...(keptOnRecheck && { keptOnRecheck }) });
}
