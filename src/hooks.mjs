// Runs the person's scripts when the Mac turns hot or cold. engine.mjs stays pure: this part keeps its own
// CPU and memory streaks, with the marks and the hold time decide() uses, and starts each script without waiting.

import { basename } from "node:path";

/** Setting name -> the event a script sees in VIRAMA_EVENT. */
export const EVENTS = Object.freeze({ onHot: "hot", onCPUHot: "cpu-hot", onRAMHot: "ram-hot", onCold: "cold", onCPUCold: "cpu-cold", onRAMCold: "ram-cold" });

/** Returns observe(reading), called once per check; it returns the events that fired. */
export function createHooks(cfg, { sys, log, env = process.env, getuid = () => process.getuid() }) {
	const signals = { cpu: { hot: null, streak: 0 }, ram: { hot: null, streak: 0 } };

	// A signal changes only after holdChecks readings in a row on the other side (memory turns cold after
	// memCoolChecks), as in decide().
	function turns(s, hotNow, coolNow, coolChecks = cfg.holdChecks) {
		s.streak = (s.hot ? coolNow : hotNow) ? s.streak + 1 : 0;
		if (s.streak < (s.hot ? coolChecks : cfg.holdChecks)) return false;
		s.hot = !s.hot;
		s.streak = 0;
		return true;
	}

	function fire(key, reading) {
		const argv = cfg[key];
		if (!argv) return;
		const event = EVENTS[key];
		const tool = basename(argv[0]);
		if (getuid() === 0) return log({ action: "script", event, tool, result: "refused: root" });
		if (cfg.dryRun) return log({ action: "script", event, tool, result: "dry-run" });
		const ok = sys.run(argv, {
			timeoutMs: cfg.scriptTimeoutSec * 1000,
			env: { ...env, VIRAMA_EVENT: event, VIRAMA_CPU: String(Math.round(reading.cpu)), VIRAMA_PRESSURE: String(reading.pressure) },
			onExit: (r) => log({ action: "script", event, tool, result: r === "timeout" ? `ended at ${cfg.scriptTimeoutSec} s` : r === 0 ? "done" : `failed: ${r}` }),
		});
		log({ action: "script", event, tool, result: ok ? "started" : "failed to start" });
	}

	return function observe(reading) {
		const cpuHot = reading.cpu >= cfg.highMark;
		const ramHot = reading.pressure >= 2;
		// The first reading of a life only sets the start state.
		if (signals.cpu.hot === null) {
			signals.cpu.hot = cpuHot;
			signals.ram.hot = ramHot;
			return [];
		}
		const wasHot = signals.cpu.hot || signals.ram.hot;
		const fired = [];
		if (turns(signals.cpu, cpuHot, reading.cpu < cfg.lowMark)) fired.push(signals.cpu.hot ? "onCPUHot" : "onCPUCold");
		if (turns(signals.ram, ramHot, reading.pressure === 1, cfg.memCoolChecks ?? cfg.holdChecks)) fired.push(signals.ram.hot ? "onRAMHot" : "onRAMCold");
		const isHot = signals.cpu.hot || signals.ram.hot;
		if (!wasHot && isHot) fired.push("onHot");
		if (wasHot && !isHot) fired.push("onCold");
		for (const k of fired) fire(k, reading);
		return fired.map((k) => EVENTS[k]);
	};
}
