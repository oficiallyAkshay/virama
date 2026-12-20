// One log line per memory-hot spell, and the daily check that reads those lines back.
// A spell starts at the first yellow or red reading of a run that holds for the hold time, and ends at the
// first green reading of a run that holds for memCoolSec, the same edges the onRAMHot and onRAMCold scripts use.

/** A spell should end within this many seconds, with no hand step. */
export const SPELL_LIMIT_SEC = 300;
/** The daily check looks back this many days. */
export const SPELL_CHECK_DAYS = 7;

/** What a person runs by hand: `virama lower`, `pause`, `resume` and `resume-all`. */
const byHand = (l) => l.cause === "by hand" || l.why === "by hand" || l.why === "resume-all command";

/** The memory one log line says Virama freed, in MB. */
export function freedMb(l) {
	if (typeof l.freedMemMb === "number") return l.freedMemMb;
	if (l.action === "end-dead-work" && /^(ended orphan|force-ended)/.test(l.result ?? "")) return (l.runs ?? []).reduce((n, r) => n + (r.memMb ?? 0), 0);
	if (l.action === "fseventsd-restart" && l.result === "restarted") return Math.max(0, (l.beforeMb ?? 0) - (l.afterMb ?? 0));
	return 0;
}

/**
 * Returns observe(pressure, atMs), called once per check. It returns null, or { start, end, openAtStart } in ms
 * when a spell ends. `openAtStart` marks a spell already hot at the first reading of this life: its real start
 * is earlier, so its length is a lower bound.
 */
export function spellTracker(cfg) {
	let hot = false;
	let streak = 0;
	let edgeAt = null; // the first reading of the current run on the other side
	let first = null; // the first reading of this life
	let spell = null;
	return (pressure, at) => {
		first ??= at;
		const other = hot ? pressure === 1 : pressure >= 2;
		if (!other) {
			streak = 0;
			return null;
		}
		if (streak++ === 0) edgeAt = at;
		if (streak < (hot ? (cfg.memCoolChecks ?? cfg.holdChecks) : cfg.holdChecks)) return null; // read each time: a reloaded setting counts at once
		hot = !hot;
		streak = 0;
		if (hot) {
			spell = { start: edgeAt, openAtStart: edgeAt === first };
			return null;
		}
		const done = { ...spell, end: edgeAt };
		spell = null;
		return done;
	};
}

/** The log line of one spell, from the log lines written during it. */
export function spellLine(lines, { start, end, openAtStart }) {
	const during = lines.filter((l) => {
		const t = Date.parse(l.at);
		return t >= start && t <= end;
	});
	const hand = during.filter(byHand).length;
	return {
		action: "memory-spell",
		start: new Date(start).toISOString(),
		end: new Date(end).toISOString(),
		lengthSec: Math.round((end - start) / 1000),
		freedMemMb: Math.round(during.reduce((n, l) => n + freedMb(l), 0)),
		byHand: hand,
		...(openAtStart ? { openAtStart: true } : {}),
	};
}

/**
 * The daily check: every spell line of the last SPELL_CHECK_DAYS days. `ok` holds when each one ended within
 * SPELL_LIMIT_SEC with no hand step and a known start; `logFrom` is the oldest line the log still holds.
 */
export function spellCheck(lines, nowMs) {
	const from = nowMs - SPELL_CHECK_DAYS * 86_400_000;
	const spells = lines.filter((l) => l.action === "memory-spell" && Date.parse(l.end) >= from);
	const over = spells.filter((s) => s.lengthSec > SPELL_LIMIT_SEC).length;
	const hand = spells.filter((s) => s.byHand > 0).length;
	const open = spells.filter((s) => s.openAtStart).length;
	return {
		action: "memory-spell-check",
		days: SPELL_CHECK_DAYS,
		limitSec: SPELL_LIMIT_SEC,
		spells: spells.length,
		over,
		byHand: hand,
		openAtStart: open,
		longestSec: Math.max(0, ...spells.map((s) => s.lengthSec)),
		freedMemMb: spells.reduce((n, s) => n + (s.freedMemMb ?? 0), 0),
		logFrom: lines[0]?.at ?? null,
		ok: over === 0 && hand === 0 && open === 0,
	};
}
