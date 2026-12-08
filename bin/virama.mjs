#!/usr/bin/env node
// The virama command: USAGE below lists every command.

import { Actors, label } from "../src/actors.mjs";
import { ConfigError, configWatcher, DEFAULTS, loadConfig, parseValue, resolveConfig, setSetting } from "../src/config.mjs";
import { maybeSendDaily, metricsStatus, send, setMetrics } from "../src/metrics.mjs";
import { createDaemon, makeLogger } from "../src/daemon.mjs";
import { findRuns, readProcesses } from "../src/proc.mjs";
import { readLog, readRecord } from "../src/record.mjs";
import { memoryPressure } from "../src/sensor.mjs";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { agentPath, installSpotlight, installSudoers, jobNode, readAgent, writeAgent } from "../src/agent.mjs";
import { summary } from "../src/report.mjs";
import { maybeAutoUpdate, showNotice, update } from "../src/update.mjs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const USAGE = `usage: virama <run|once|status|watch|history|report|lower|pause|resume|resume-all|config|install-agent|update> [--config <file>] [--dry-run]
  run         keep checking every interval (the always-on job)
  once        list the bulk runs Virama sees now, and what it may do to each
  status      the verdict, paused runs and memory pressure
  resume-all  resume every paused run now
  lower       lower every bulk run now (by hand)
  pause       pause the newest pausable bulk run now (by hand)
  resume      resume the oldest paused run now (by hand)
  watch       live step-in feed with a status bar; --history [hours] shows that window first (default 2)
  history     past step-ins, grouped by incident (--hours <n>, default 24; --since <iso>)
  config      every setting; \`config <key>\` prints one, \`config <key> <value>\` saves it (the running job reloads it)
  report      the step-in count and the last step-in, from the action log (--log <file>, --since <iso>)
  install-agent  write the launchd job that runs Virama at login (you load it) and put virama on the PATH;
                 --fseventsd-restart and --spotlight-exclusions each install a root rule for that one command
                 (asks for your password once)
  update      install the newest version from npm in place of the one the launchd job runs, and restart it`;

const args = process.argv.slice(2);
// Node's strict parser: an unknown or misspelt flag is refused, never ignored.
let flags;
let words;
try {
	({ values: flags, positionals: words } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: {
			config: { type: "string" },
			"dry-run": { type: "boolean" },
			log: { type: "string" },
			since: { type: "string" },
			hours: { type: "string" },
			history: { type: "boolean" }, // `watch --history [hours]`: the hours are the next word
			auto: { type: "boolean" },
			"fseventsd-restart": { type: "boolean" },
			"spotlight-exclusions": { type: "boolean" },
		},
	}));
} catch (e) {
	console.error(`virama: ${e.message}\n${USAGE}`);
	process.exit(2);
}
// watch and history start on a clean screen (and clear the scrollback), so earlier output does not mix in.
const clearScreen = () => {
	if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
};
const cmd = words[0];
const opt = (name) => flags[name.slice(2)];

const home = `${process.env.HOME}/.virama/config.json`;
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

let cfg;
try {
	// With no --config, the installed settings file is used when there is one, so `virama watch` works bare.
	const configPath = opt("--config") ?? (existsSync(home) ? home : undefined);
	// `virama config` may be the first writer of the file it names.
	cfg = loadConfig(cmd === "config" && configPath && !existsSync(configPath) ? undefined : configPath);
	if (flags["dry-run"]) cfg = resolveConfig({ ...rawOf(configPath), dryRun: true });
} catch (e) {
	if (e instanceof ConfigError) {
		console.error(`virama: ${e.message}`);
		process.exit(2);
	}
	throw e;
}

function rawOf(path) {
	return path ? JSON.parse(readFileSync(path, "utf8")) : {};
}

if (cmd === "run") {
	const configArgs = opt("--config") ? ["--config", resolvePath(opt("--config"))] : [];
	// The settings file is watched even before it exists, so the first `virama config` applies at once.
	const configPath = resolvePath(opt("--config") ?? home);
	createDaemon(cfg, {
		autoUpdate: (live) => maybeAutoUpdate({ cfg: live, args: configArgs }),
		metrics: (live) => maybeSendDaily({ cfg: live, args: configArgs }),
		reloadConfig: configWatcher(configPath, flags["dry-run"] ? { dryRun: true } : {}),
		command: [process.execPath, fileURLToPath(import.meta.url)],
		configPath,
		version,
	}).start();
} else if (cmd === "config") {
	const path = resolvePath(opt("--config") ?? home);
	const [, key, value] = words;
	try {
		if (key !== undefined && !Object.hasOwn(DEFAULTS, key)) throw new ConfigError(`unknown setting ${key}`);
		if (key === undefined) {
			console.log(JSON.stringify(Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, cfg[k]])), null, 2));
		} else if (value === undefined) {
			console.log(key === "metrics" ? metricsStatus(path) : JSON.stringify(cfg[key]));
		} else if (key === "metrics") {
			setMetrics(path, parseValue(key, value));
			console.log(metricsStatus(path));
		} else {
			setSetting(path, key, parseValue(key, value));
			console.log(JSON.stringify(loadConfig(path)[key]));
		}
	} catch (e) {
		if (!(e instanceof ConfigError)) throw e;
		console.error(`virama: ${e.message}`);
		process.exitCode = 2;
	}
} else if (cmd === "_metrics") {
	// The internal sender: it reads the setting again, sends once and ends.
	await send({ configPath: opt("--config") ?? home, version });
} else if (cmd === "update") {
	process.exitCode = await update({ cfg, auto: !!flags.auto });
} else if (cmd === "once") {
	const runs = findRuns(readProcesses(), cfg);
	for (const r of runs) {
		const may = r.neverTouch ? "never touched" : r.pausable ? "lower or pause" : "lower only";
		console.log(`${r.rootPid}\t${r.pids.length} processes\t${may}\t${label(r.command)}`);
	}
	if (runs.length === 0) console.log("no bulk runs");
} else if (cmd === "status") {
	// Virama writes its live file every check, in a dry run too: an old or missing one means it is not running,
	// and its last verdict file is then no verdict at all.
	let live = null;
	try {
		live = JSON.parse(readFileSync(cfg.livePath, "utf8"));
	} catch {}
	const running = live && Date.now() - Date.parse(live.at) < Math.max(5000, cfg.intervalSec * 3000);
	let verdict = "unknown";
	try {
		verdict = readFileSync(cfg.verdictPath, "utf8").trim();
	} catch {}
	const paused = readRecord(cfg.statePath).runs;
	const p = memoryPressure();
	if (!running) console.log("Virama is not running");
	console.log(`verdict: ${running ? (live.verdict ?? verdict) : "unknown (not running)"}`);
	console.log(`memory pressure: ${p.ok ? { 1: "green", 2: "yellow", 4: "red" }[p.level] : "unreadable"}`);
	console.log(`paused runs: ${paused.length}`);
	for (const r of paused) console.log(`  ${r.label} (${r.procs.length} processes) since ${r.pausedAt}`);
} else if (cmd === "resume-all") {
	new Actors({ cfg, readProcesses, log: makeLogger(cfg) }).resume({ all: true, why: "resume-all command" });
} else if (cmd === "lower" || cmd === "pause" || cmd === "resume") {
	const a = new Actors({ cfg, readProcesses, log: makeLogger(cfg) });
	if (cmd === "lower") a.step(3, "by hand");
	else if (cmd === "pause") a.step(4, "by hand");
	else a.resume({ why: "by hand" });
} else if (cmd === "watch") {
	// Live only by default; --history [hours] first replays that window, then keeps watching.
	// React's production build: the development build does extra checks on every redraw and costs CPU.
	process.env.NODE_ENV ??= "production";
	const { watch } = await import("../src/tui/watch.mjs");
	const hours = flags.history && words[1] !== undefined ? Number(words[1]) : 2;
	const replayFrom = flags.history ? (opt("--since") ?? new Date(Date.now() - hours * 3600_000).toISOString()) : new Date().toISOString();
	watch({ cfg, logPath: opt("--log") ?? cfg.logPath, replayFrom });
} else if (cmd === "history") {
	const { printHistory } = await import("../src/tui/history.mjs");
	clearScreen();
	const hours = Number(opt("--hours") ?? 24);
	printHistory({ logPath: opt("--log") ?? cfg.logPath, since: opt("--since") ?? new Date(Date.now() - hours * 3600_000).toISOString(), trashPandaDir: cfg.trashPandaDir });
} else if (cmd === "report") {
	console.log(summary(readLog(opt("--log") ?? cfg.logPath), { since: opt("--since") ?? null }));
} else if (cmd === "install-agent") {
	// The job runs the Node the settings name, else the one the saved job runs: never the Node of this command.
	let node;
	try {
		node = jobNode({ nodePath: cfg.nodePath, saved: readAgent(agentPath()) });
	} catch (e) {
		console.error(`virama: ${e.message}`);
		process.exit(2);
	}
	const { path, logPath, command } = writeAgent({ config: opt("--config"), script: fileURLToPath(import.meta.url), node });
	console.log(`wrote ${path}\nlog: ${cfg.logPath} (crash output: ${logPath})\nlinked ${command.link}, so \`virama watch\` works from any terminal`);
	if (!command.onPath) console.log(`add ${command.link.replace(/\/virama$/, "")} to your PATH to use it`);
	console.log(`load it with: launchctl bootstrap gui/$(id -u) ${path}`);
	if (flags["fseventsd-restart"]) {
		// The one step that asks for the person's password: the root rule for the fseventsd restart, and nothing else.
		const { path: rule } = installSudoers({ dir: mkdtempSync(join(tmpdir(), "virama-")) });
		console.log(`wrote ${rule}: Virama may restart fseventsd, and only that, as root`);
	}
	if (flags["spotlight-exclusions"]) {
		const { path: rule } = installSpotlight({ dir: mkdtempSync(join(tmpdir(), "virama-")) });
		console.log(`wrote ${rule}: Virama may add folders to Spotlight's exclusions, and only that, as root`);
	}
} else {
	console.error(USAGE);
	process.exit(cmd ? 2 : 0);
}
// Last after a command a person runs in a terminal; silent for run, watch and update, and never waited for.
await showNotice({ argv: words, updatePath: cfg.updatePath });
