// Writes the launchd job that keeps Virama running at login.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { HELPER_PATH, helperScript } from "./spotlight.mjs";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

export const MIN_NODE = 22;
export const agentPath = (home = process.env.HOME, label = "dev.virama") => `${home}/Library/LaunchAgents/${label}.plist`;

/** The saved job file: its text, Node, script, settings file and log, or null when there is none. */
export function readAgent(path) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return null;
	}
	const strings = (body) => [...(body ?? "").matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unesc(m[1]));
	const args = strings(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1]);
	const i = args.indexOf("--config");
	return { text, node: args[0] ?? null, script: args[1] ?? null, config: i >= 0 ? args[i + 1] : undefined, logPath: strings(/<key>StandardOutPath<\/key>(<string>[^<]*<\/string>)/.exec(text)?.[1])[0] };
}

/**
 * The Node the job runs: the nodePath setting, else the one the saved job file runs; never the Node of the caller.
 * Checked by running it: Node 22 or later. Throws a message that names the setting.
 */
export function jobNode({ nodePath, saved, run = (node) => execFileSync(node, ["-p", "process.versions.node"], { encoding: "utf8", timeout: 10_000 }) }) {
	const node = nodePath ?? saved?.node ?? null;
	if (!node) throw new Error("no Node to run the job: set nodePath in the settings to the full path of Node 22 or later");
	if (!isAbsolute(node)) throw new Error(`nodePath must be a full path, got ${node}`);
	let version;
	try {
		version = String(run(node)).trim();
	} catch (e) {
		throw new Error(`nodePath ${node} does not run: ${String(e?.message ?? e).split("\n")[0]}`);
	}
	if (!(Number(version.split(".")[0]) >= MIN_NODE)) throw new Error(`nodePath ${node} is Node ${version}; Virama needs Node ${MIN_NODE} or later`);
	return node;
}

export function plist({ label = "dev.virama", node, script, config, logPath }) {
	if (!node) throw new Error("plist needs the Node to run");
	const args = [node, script, "run", ...(config ? ["--config", config] : [])];
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${esc(a)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>Nice</key><integer>-10</integer>
  <key>StandardOutPath</key><string>${esc(logPath)}</string>
  <key>StandardErrorPath</key><string>${esc(logPath)}</string>
</dict>
</plist>
`;
}

/** Write the plist; loading it is left to the person (`launchctl bootstrap gui/$UID <file>`). */
export function writeAgent({ home = process.env.HOME, label = "dev.virama", config, script, node }) {
	const path = agentPath(home, label);
	const logPath = `${home}/.virama/virama.log`;
	const text = plist({ label, node, script: resolve(script), config: config && resolve(config), logPath });
	mkdirSync(dirname(path), { recursive: true });
	mkdirSync(dirname(logPath), { recursive: true });
	writeFileSync(path, text);
	return { path, logPath, command: linkCommand({ home, script }) };
}

export const SUDOERS_PATH = "/etc/sudoers.d/virama-fseventsd";

/** A root rule: this user may run only `command`, without a password. */
export function sudoersRule(user, command = "/usr/bin/killall fseventsd") {
	if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(user ?? "")) throw new Error(`not a user name: ${JSON.stringify(user)}`);
	return `${user} ALL=(root) NOPASSWD: ${command}\n`;
}

const runShown = (argv) => execFileSync(argv[0], argv.slice(1), { stdio: "inherit" });

/**
 * Install a rule with the person's password, once. visudo checks the file before it is moved into place:
 * a broken sudoers file can stop sudo working on the whole Mac. `run` runs one command and throws on failure.
 */
export function installSudoers({ user = process.env.USER, dir, run = runShown, path = SUDOERS_PATH, command }) {
	const tmp = join(dir, `${basename(path)}.sudoers`);
	writeFileSync(tmp, sudoersRule(user, command), { mode: 0o440 });
	const steps = [
		["sudo", "/usr/sbin/visudo", "-cf", tmp],
		["sudo", "/usr/bin/install", "-m", "0440", "-o", "root", "-g", "wheel", tmp, path],
	];
	try {
		for (const argv of steps) run(argv);
	} finally {
		rmSync(tmp, { force: true });
	}
	return { path, steps };
}

export const SPOTLIGHT_SUDOERS_PATH = "/etc/sudoers.d/virama-spotlight";

const shellQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
const appleQuote = (s) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/**
 * The root-owned Spotlight helper first, then the rule that names it alone. The root steps run as one script
 * behind the macOS admin prompt: the person types the password once, into macOS, and nothing stores it.
 */
export function installSpotlight({ user = process.env.USER, home = process.env.HOME, dir, run = runShown }) {
	const rule = sudoersRule(user, HELPER_PATH); // a bad user name stops here, before anything is written
	const helper = join(dir, basename(HELPER_PATH));
	const sudoers = join(dir, `${basename(SPOTLIGHT_SUDOERS_PATH)}.sudoers`);
	writeFileSync(helper, helperScript({ user, home: realpathSync(home) }));
	writeFileSync(sudoers, rule, { mode: 0o440 });
	const steps = [
		["/bin/mkdir", "-p", dirname(HELPER_PATH)],
		["/usr/bin/install", "-m", "0755", "-o", "root", "-g", "wheel", helper, HELPER_PATH],
		// visudo checks the rule before it is moved into place: a broken sudoers file can stop sudo on the whole Mac.
		["/usr/sbin/visudo", "-cf", sudoers],
		["/usr/bin/install", "-m", "0440", "-o", "root", "-g", "wheel", sudoers, SPOTLIGHT_SUDOERS_PATH],
	];
	const line = steps.map((argv) => argv.map(shellQuote).join(" ")).join(" && ");
	try {
		run(["osascript", "-e", `do shell script ${appleQuote(line)} with prompt "Virama asks for your password once, to keep code folders out of Spotlight." with administrator privileges`]);
	} finally {
		rmSync(helper, { force: true });
		rmSync(sudoers, { force: true });
	}
	return { path: SPOTLIGHT_SUDOERS_PATH, steps };
}

/** Put `virama` on the PATH: a link in ~/.local/bin to this script. Returns the link and whether that folder is on the PATH. */
export function linkCommand({ home = process.env.HOME, script, pathEnv = process.env.PATH ?? "" }) {
	const dir = `${home}/.local/bin`;
	const link = `${dir}/virama`;
	mkdirSync(dir, { recursive: true });
	rmSync(link, { force: true });
	symlinkSync(resolve(script), link);
	return { link, onPath: pathEnv.split(":").includes(dir) };
}
