import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const yml = readFileSync(new URL("../.github/workflows/app-release.yml", import.meta.url), "utf8");
const NAMES = ["MACOS_SIGN_P12_BASE64", "MACOS_SIGN_P12_PASSWORD", "ASC_KEY_P8", "ASC_KEY_ID", "ASC_ISSUER_ID"];

function job(name) {
	const m = yml.match(new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)*)`, "m"));
	assert.ok(m, `job ${name} exists`);
	return m[1];
}

// The check step's script, with its 10-space indent removed.
function checkScript() {
	const body = job("signing");
	const run = body.match(/^ {8}run: \|\n((?: {10}.*\n)+)/m);
	assert.ok(run, "the signing job has a run block");
	return run[1].replace(/^ {10}/gm, "");
}

function runCheck(env) {
	const dir = mkdtempSync(join(tmpdir(), "app-release-"));
	const out = join(dir, "out");
	const stdout = execFileSync("bash", ["-c", checkScript()], {
		env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env },
		encoding: "utf8",
	});
	return { stdout, output: readFileSync(out, "utf8") };
}

test("the signing job reads all five secrets from the release environment", () => {
	const body = job("signing");
	assert.match(body, /environment: release/);
	assert.match(body, /runs-on: ubuntu-latest/, "the check runs on a cheap Linux runner, not macOS");
	for (const n of NAMES) assert.match(body, new RegExp(`${n}: \\$\\{\\{ secrets\\.${n} \\}\\}`));
});

test("the macOS release job runs only when the signing check is ready", () => {
	const body = job("release");
	assert.match(body, /needs: \[decide, signing\]/);
	assert.match(body, /needs\.signing\.outputs\.ready == 'true'/);
});

test("with no secrets the check ends green with a notice naming all five", () => {
	const { stdout, output } = runCheck({});
	assert.match(output, /^ready=false$/m);
	assert.match(stdout, /^::notice::app release skipped/m);
	for (const n of NAMES) assert.match(stdout, new RegExp(n));
});

test("with one secret unset the notice names only that one", () => {
	const env = Object.fromEntries(NAMES.map((n) => [n, "made-up"]));
	delete env.ASC_KEY_ID;
	const { stdout, output } = runCheck(env);
	assert.match(output, /^ready=false$/m);
	assert.match(stdout, /has no ASC_KEY_ID$/m);
	assert.doesNotMatch(stdout, /made-up/, "no value is printed");
});

test("with all five set the check is ready and prints nothing", () => {
	const env = Object.fromEntries(NAMES.map((n) => [n, "made-up"]));
	const { stdout, output } = runCheck(env);
	assert.equal(output.trim(), "ready=true");
	assert.equal(stdout, "");
});
