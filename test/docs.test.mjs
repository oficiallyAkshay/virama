// Text that states facts about the code must match the code: the changeset format the release step reads,
// when a capped run may resume, and how many checks a hot reading needs.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS } from "../src/config.mjs";

const root = new URL("../", import.meta.url).pathname;
const read = (p) => readFileSync(join(root, p), "utf8");

test("every changeset has the package and bump front matter and a one-line summary", () => {
	const cfg = JSON.parse(read(".changeset/config.json"));
	const files = readdirSync(join(root, ".changeset")).filter((f) => f.endsWith(".md") && f !== "README.md");
	for (const f of files) {
		assert.match(f, /^[a-z0-9]+(-[a-z0-9]+)*\.md$/, `${f}: kebab-case name`);
		const m = read(`.changeset/${f}`).match(/^---\npackage: (\S+)\nbump: (\S+)\n---\n([^\n]+)\n?$/);
		assert.ok(m, `${f}: front matter must be "package:" and "bump:", then one summary line`);
		assert.equal(m[1], cfg.package, `${f}: package`);
		assert.ok(cfg.bumps.includes(m[2]), `${f}: bump ${m[2]}`);
		assert.ok(m[3].length <= 200, `${f}: summary over 200 characters`);
	}
});

test("the docs say a capped run resumes only while cool, as capCheck does", () => {
	const readme = read("README.md").split("\n").find((l) => l.startsWith("**Per-kind run cap"));
	assert.doesNotMatch(readme, /while hot, only below the high mark/);
	assert.match(readme, /never while hot/);
	assert.doesNotMatch(read("src/actors.mjs"), /while hot, only when CPU is below the high mark/);
});

test("the ideas note names no project", () => {
	const lines = read("docs/ideas.md").split("\n");
	const entry = (n) => lines.find((l) => l.startsWith(`${n}. `));
	assert.match(entry(10), /one project's check run/);
	assert.match(entry(11), /a project's pre-push wrapper/);
	assert.match(entry(15), /a real check run of one project/);
});

test("the design notes cite only sources a reader can open", () => {
	for (const p of ["mac/design/README.md", "mac/design/index.html"]) {
		assert.doesNotMatch(read(p), /\bMO rows\b|\bDT2\b/, p);
	}
});

test("the ideas note gives the real number of hot checks", () => {
	const checks = Math.ceil(DEFAULTS.holdSec / DEFAULTS.intervalSec);
	const line = read("docs/ideas.md").split("\n").find((l) => l.startsWith("9. "));
	assert.doesNotMatch(line, /needs 3 hot checks/);
	assert.match(line, new RegExp(`needs ${checks} hot checks in a row`));
});

test("the local update script tests the copy it installs before it reloads the job, and reloads a changed job file", () => {
	const s = read("scripts/update-local.sh");
	const at = (needle) => {
		const i = s.indexOf(needle);
		assert.ok(i >= 0, `update-local.sh holds ${needle}`);
		return i;
	};
	const tests = at('(cd "$tmp" && node --test');
	assert.ok(tests > at("git archive HEAD"), "the tests run on the archived copy");
	assert.ok(tests < at('mv "$tmp" "$app"'), "the tests run before the copy replaces the app");
	assert.ok(tests < at('launchctl bootstrap "$domain" "$job"'), "the tests run before the reload");
	assert.doesNotMatch(s, /kickstart/, "a kickstart does not read a rewritten job file");
	assert.ok(at("fresh_since") < at('mv "$app.old" "$app"'), "a copy that does not start is put back");
});

test("the README gives the pace of resumes and of the cap as actSec, and lists virama report", () => {
	const readme = read("README.md");
	assert.doesNotMatch(readme, /one paused run per check|Every check, hot or not/);
	assert.match(readme, /resumes one paused run every `actSec`/);
	assert.match(readme, /^virama report +#/m);
	assert.doesNotMatch(read("src/actors.mjs"), /cap, every check/);
});
