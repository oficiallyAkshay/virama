import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const code = (p) =>
	read(p)
		.split("\n")
		.filter((l) => !l.trimStart().startsWith("#"))
		.join("\n");

const TOOLS = ["zizmor", "actionlint", "spillproof", "osv-scanner", "lychee", "lychee-outside", "jscpd", "knip", "shellcheck", "publint"];
const WARN_ONLY = ["lychee-outside", "jscpd"];

// One block of the file for each step, split at each "- name:" or "- uses:" line of the steps list.
const blocks = code(".github/workflows/repo-checks.yml")
	.split(/\n(?=      - )/)
	.slice(1);
const named = (name) => blocks.find((b) => new RegExp(`^      - name: ${name}$`, "m").test(b));

test("repo-checks runs on every pull request with no path filter, in one job", () => {
	const y = code(".github/workflows/repo-checks.yml");
	assert.match(y, /^on:\n(?:  push:\n    branches: \[main\]\n)?  pull_request:\n/m);
	assert.doesNotMatch(y, /^\s+paths(-ignore)?:/m, "no path filter");
	assert.deepEqual(y.match(/^ {2}[\w-]+:$/gm).filter((l) => !/^ {2}(push|pull_request):$/.test(l)), ["  repo-checks:"], "one job named repo-checks");
});

test("each tool is one step named exactly as the tool, and a step runs even after an earlier failure", () => {
	for (const t of TOOLS) {
		const b = named(t);
		assert.ok(b, `a step named ${t}`);
		assert.match(b, /if: \$\{\{ !cancelled\(\)/, `${t} runs even when an earlier step failed`);
	}
});

test("only the warning tools may fail without failing the job", () => {
	for (const t of TOOLS) {
		const soft = /continue-on-error: true/.test(named(t));
		assert.equal(soft, WARN_ONLY.includes(t), `${t}: continue-on-error only on a warning step`);
	}
});

test("the job has a read-only token and no secret, and every action is pinned to a full commit", () => {
	const y = code(".github/workflows/repo-checks.yml");
	assert.match(y, /^permissions:\n  contents: read\n/m);
	assert.doesNotMatch(y, /secrets\.|contents: write|id-token|security-events/);
	for (const u of y.matchAll(/uses: ([^\s]+)/g)) assert.match(u[1], /@[0-9a-f]{40}$/, `${u[1]} is pinned to a full commit`);
});

test("spillproof runs the public rules only", () => {
	assert.doesNotMatch(named("spillproof"), /wordlist|private-list|hashes/);
});

test("no tool runs twice: spillproof and publint left their old homes", () => {
	assert.equal(existsSync(new URL("../.github/workflows/spillproof.yml", import.meta.url)), false);
	assert.doesNotMatch(code(".github/workflows/ci.yml"), /publint/);
});

test("the npm tools are exact pins in package.json, so Dependabot can raise them", () => {
	const dev = JSON.parse(read("package.json")).devDependencies;
	for (const n of ["knip", "jscpd", "publint"]) assert.match(dev[n], /^\d+\.\d+\.\d+$/, `${n} is an exact version`);
});
