// One judge for every lever that ends a process (orphans, leftover test runs, idle tool servers): a process it
// names is never ended, whatever the lever and whatever the settings. Pausing and lowering keep their own rules.

import { label } from "./names.mjs";
import { matches } from "./proc.mjs";

/** An agent session, by its program's name: `claude`, `codex`. */
export const AGENT = /(^| )(claude|codex)$/;

// Always kept from ending. Patterns on the full command line, so a path with a space still matches.
export const NEVER_END = Object.freeze({
	"an agent session": [/\.app\/Contents\/MacOS\/(claude|codex)( |$)/], // a desktop app's session, beside AGENT
	"an app": [/^\/Applications\//, /^\/Users\/[^/]+\/Applications\//], // installed apps, their helpers and servers
	"the Outcome Factory engine": [/\/Outcome Factory\/engine\//, /(^|\/)outcome-factory( |$)/],
});

/** Why a process is never ended, or null when a lever may end it. */
export function neverEndReason(p, cfg) {
	if (AGENT.test(label(p.command))) return "an agent session";
	for (const [why, res] of Object.entries(NEVER_END)) if (res.some((re) => re.test(p.command))) return why;
	if (matches(cfg.neverTouchRe, p.command)) return "never touched";
	return null;
}

/** The first reason any of these processes gives, or null. */
export const neverEndAny = (procs, cfg) => procs.map((p) => neverEndReason(p, cfg)).find(Boolean) ?? null;
