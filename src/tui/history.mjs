// `virama history`: the step-in feed for a past window, printed once (no live view).

import { readFileSync } from "node:fs";
import { createFormatter } from "./format.mjs";

const ANSI = { red: 31, green: 32, yellow: 33, magenta: 35, cyan: 36, gray: 90 };
const GUTTER = { start: "┌", mid: "│", end: "└" };

export function historyLines(lines, { color = true, tz, trashPanda } = {}) {
	const paint = (c, s, bold = false) => (color && ANSI[c] ? `\x1b[${bold ? "1;" : ""}${ANSI[c]}m${s}\x1b[0m` : s);
	const fmt = createFormatter({ ...(tz ? { tz } : {}), ...(trashPanda ? { trashPanda } : {}) });
	const out = [];
	for (const l of lines) {
		for (const r of fmt(l)) {
			if (r.gap && out.length) out.push("");
			const g = r.group ? paint("gray", `${GUTTER[r.group]} `) : "  ";
			if (r.indent) {
				out.push(`${g}${paint("gray", `          ↳ ${r.text}`)}`);
				continue;
			}
			const tag = r.tag ? paint(r.color, r.tag.padEnd(6), true) : "";
			const text = r.tag ? paint(r.color, r.text) : r.dim ? paint("gray", r.text) : r.text;
			out.push(`${g}${paint("gray", r.time.padEnd(12))}${paint(r.color, `${r.icon} `, !!r.tag)}${tag}${text}`);
		}
	}
	return out;
}

export function printHistory({ logPath, since, trashPandaDir }) {
	let lines = [];
	// trash-panda's live file, read once: what its runs freed, for the cleanup lines.
	let tp = null;
	try {
		tp = JSON.parse(readFileSync(`${trashPandaDir}/live.json`, "utf8"));
	} catch {}
	try {
		// The rotated file first, so a window across a rotation reads whole.
		const text = [`${logPath}.1`, logPath].map((f) => {
			try {
				return readFileSync(f, "utf8");
			} catch {
				return "";
			}
		}).join("");
		lines = text.split("\n").flatMap((l) => {
			try {
				return l.trim() ? [JSON.parse(l)] : [];
			} catch {
				return [];
			}
		});
	} catch {}
	const out = historyLines(lines.filter((l) => !since || l.at >= since), { color: process.stdout.isTTY, trashPanda: () => tp });
	console.log(out.length ? out.join("\n") : "no step-ins in this window");
}
