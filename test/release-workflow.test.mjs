import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const yml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const steps = yml.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");

test("a release publishes straight to latest with no dist-tag move", () => {
	assert.doesNotMatch(steps, /npm dist-tag/, "no job moves a dist-tag (that needs the owner's sign-in)");
	assert.doesNotMatch(steps, /^\s{2}promote:/m, "no promote job");
	const publish = steps.match(/npm publish [^\n]*/)?.[0];
	assert.ok(publish, "the publish job runs npm publish");
	assert.doesNotMatch(publish, /--tag/, "the publish lands on latest, not another tag");
	assert.match(publish, /--provenance/);
});

test("a release needs no approved hash, and verify proves the registry holds the built tarball", () => {
	assert.doesNotMatch(yml, /artifact_sha256|approved hash|tarball is the approved one/);
	assert.match(steps, /^\s{2}verify:\n\s{4}needs: publish/m);
	assert.match(steps, /npm view [^\n]*dist\.integrity/);
	assert.match(steps, /npm view [^\n]*dist-tags\.latest/);
});
