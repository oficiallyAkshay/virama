#!/usr/bin/env node
// virama run | once | status | resume-all   [--config <file>] [--dry-run]

import { Actors, label } from "../src/actors.mjs";
import { ConfigError, configWatcher, DEFAULTS, loadConfig, parseValue, resolveConfig, setSetting } from "../src/config.mjs";
import { maybeSendDaily, metricsStatus, send, setMetrics } from "../src/metrics.mjs";
import { createDaemon, makeLogger } from "../src/daemon.mjs";
import { findRuns, readProcesses } from "../src/proc.mjs";
import { readRecord } from "../src/record.mjs";
import { memoryPressure } from "../src/sensor.mjs";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { agentPath, installSpotlight, installSudoers, jobNode, readAgent, writeAgent } from "../src/agent.mjs";
import { summary } from "../src/report.mjs";
import { maybeAutoUpdate, showNotice, update } from "../src/update.mjs";
import { fileURLToPath } from "node:url";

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
// watch and history start on a clean screen (and clear the scrollback), so earlier output does not mix in.
const clearScreen = () => {
	if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
};
const cmd = args[0];
const opt = (name) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};

const home = `${process.env.HOME}/.virama/config.json`;
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

let cfg;
try {
	// With no --config, the installed settings file is used when there is one, so `virama watch` works bare.
	const configPath = opt("--config") ?? (existsSync(home) ? home : undefined);
	// `virama config` may be the first writer of the file it names.
	cfg = loadConfig(cmd === "config" && configPath && !existsSync(configPath) ? undefined : configPath);
	if (args.includes("--dry-run")) cfg = resolveConfig({ ...rawOf(configPath), dryRun: true });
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
		reloadConfig: configWatcher(configPath, args.includes("--dry-run") ? { dryRun: true } : {}),
		command: [process.execPath, fileURLToPath(import.meta.url)],
		configPath,
		version,
	}).start();
} else if (cmd === "config") {
	const path = resolvePath(opt("--config") ?? home);
	const words = args.slice(1).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--config");
	const [key, value] = words;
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
	process.exitCode = await update({ cfg, auto: args.includes("--auto") });
} else if (cmd === "once") {
	const runs = findRuns(readProcesses(), cfg);
	for (const r of runs) {
		const may = r.neverTouch ? "never touched" : r.pausable ? "lower or pause" : "lower only";
		console.log(`${r.rootPid}\t${r.pids.length} processes\t${may}\t${label(r.command)}`);
	}
	if (runs.length === 0) console.log("no bulk runs");
} else if (cmd === "status") {
	let verdict = "unknown";
	try {
		verdict = readFileSync(cfg.verdictPath, "utf8").trim();
	} catch {}
	const paused = readRecord(cfg.statePath).runs;
	console.log(`verdict: ${verdict}`);
	console.log(`memory pressure: ${memoryPressure().level}`);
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
	const i = args.indexOf("--history");
	const hours = i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? Number(args[i + 1]) : 2;
	const replayFrom = i >= 0 ? (opt("--since") ?? new Date(Date.now() - hours * 3600_000).toISOString()) : new Date().toISOString();
	watch({ cfg, logPath: opt("--log") ?? cfg.logPath, replayFrom });
} else if (cmd === "history") {
	const { printHistory } = await import("../src/tui/history.mjs");
	clearScreen();
	const hours = Number(opt("--hours") ?? 24);
	printHistory({ logPath: opt("--log") ?? cfg.logPath, since: opt("--since") ?? new Date(Date.now() - hours * 3600_000).toISOString(), trashPandaDir: cfg.trashPandaDir });
} else if (cmd === "report") {
	const file = opt("--log") ?? cfg.logPath;
	const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => {
		try {
			return [JSON.parse(l)];
		} catch {
			return [];
		}
	});
	console.log(summary(lines, { since: opt("--since") ?? null }));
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
	if (args.includes("--fseventsd-restart")) {
		// The one step that asks for the person's password: the root rule for the fseventsd restart, and nothing else.
		const { path: rule } = installSudoers({ dir: mkdtempSync(join(tmpdir(), "virama-")) });
		console.log(`wrote ${rule}: Virama may restart fseventsd, and only that, as root`);
	}
	if (args.includes("--spotlight-exclusions")) {
		const { path: rule } = installSpotlight({ dir: mkdtempSync(join(tmpdir(), "virama-")) });
		console.log(`wrote ${rule}: Virama may add folders to Spotlight's exclusions, and only that, as root`);
	}
} else {
	console.error(USAGE);
	process.exit(cmd ? 2 : 0);
}
// Last after a command a person runs in a terminal; silent for run, watch and update, and never waited for.
await showNotice({ argv: args, updatePath: cfg.updatePath });
