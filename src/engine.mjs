// The decision rule, kept pure so it can be tested with a fake clock and fake readings.
//
// Pressure levels follow macOS kern.memorystatus_vm_pressure_level: 1 normal (green),
// 2 warning (yellow), 4 critical (red).

export function initialState() {
	return { verdict: "cool", step: 0, hotStreak: 0, coolStreak: 0, greenStreak: 0, memSeen: false, cause: null };
}

/**
 * One check. Returns the next state and at most one action:
 *   { kind: "step", step: 1..4, cause }  run that step
 *   { kind: "resume" }                    resume the oldest paused run
 *   { kind: "none", why }                 nothing to do
 * `pausedCount` is how many runs are paused now.
 */
export function decide(prev, reading, cfg, pausedCount, canAct = true) {
	const cpuHot = reading.cpu >= cfg.highMark;
	const memHot = reading.pressure >= 2;
	const hotNow = cpuHot || memHot;
	const coolNow = reading.cpu < cfg.lowMark && reading.pressure === 1;
	const s = {
		...prev,
		hotStreak: hotNow ? prev.hotStreak + 1 : 0,
		coolStreak: coolNow ? prev.coolStreak + 1 : 0,
		greenStreak: reading.pressure === 1 ? (prev.greenStreak ?? 0) + 1 : 0,
		memSeen: Boolean(prev.memSeen) || memHot,
	};

	if (s.verdict === "cool") {
		if (s.hotStreak >= cfg.holdChecks) {
			const cause = cpuHot ? "cpu" : "memory";
			return { state: { ...s, verdict: "hot", step: 1, cause }, action: { kind: "step", step: 1, cause } };
		}
		if (pausedCount > 0 && s.coolStreak >= cfg.holdChecks && canAct) return { state: s, action: { kind: "resume" } };
		return { state: s, action: { kind: "none", why: "cool" } };
	}

	// verdict is hot
	if (hotNow) {
		const cause = cpuHot ? "cpu" : "memory";
		// Pausing and lowering free CPU only: a paused process keeps its memory.
		const last = cpuHot ? 4 : 2;
		if (s.step >= last && !(cpuHot && s.step === 4)) {
			return { state: { ...s, cause }, action: { kind: "none", why: "memory pressure: nothing more Virama can free" } };
		}
		// Readings come every second; steps come at most once per actSec, so each step's effect shows first.
		if (!canAct) return { state: { ...s, cause }, action: { kind: "none", why: "waiting before the next step" } };
		const step = Math.min(s.step + 1, 4);
		return { state: { ...s, step, cause }, action: { kind: "step", step, cause } };
	}
	// After yellow or red memory, it must also hold green for memCoolSec, so a short dip inside a memory-hot
	// spell keeps it one spell.
	if (s.coolStreak >= cfg.holdChecks && (!s.memSeen || s.greenStreak >= (cfg.memCoolChecks ?? cfg.holdChecks))) {
		const next = { ...s, verdict: "cool", step: 0, memSeen: false, cause: null };
		return { state: next, action: pausedCount > 0 && canAct ? { kind: "resume" } : { kind: "none", why: "cooled" } };
	}
	return { state: s, action: { kind: "none", why: "holding: between the marks" } };
}
