import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../src/config.mjs";
import { neverEndAny, neverEndReason } from "../src/never-end.mjs";

const cfg = resolveConfig({ neverTouch: ["(^|/)ollama "] }, { home: "/tmp/never-end-home" });
const why = (command) => neverEndReason({ command }, cfg);

test("the shared judge names agent sessions, apps, the Outcome Factory engine and the never-touch list", () => {
	assert.equal(why("/opt/homebrew/bin/claude --resume abc"), "an agent session");
	assert.equal(why("/Users/u/Library/Application Support/Claude/claude-code/a/claude.app/Contents/MacOS/claude --output-format stream-json"), "an agent session");
	assert.equal(why("/Applications/Claude.app/Contents/Helpers/disclaimer --pgroup -- x"), "an app");
	assert.equal(why("/Users/u/Applications/Tool.app/Contents/MacOS/Tool"), "an app");
	assert.equal(why("/usr/local/bin/node /Users/u/Library/Application Support/Outcome Factory/engine/0.47.8/src/job-process.mjs --db x"), "the Outcome Factory engine");
	assert.equal(why("/opt/homebrew/bin/ollama run small"), "never touched");
	for (const free of ["node --test test/", "/bin/zsh -c npm test", "/Users/u/Library/Caches/ms-playwright/chromium/Chromium.app/Contents/MacOS/Chromium"]) assert.equal(why(free), null, free);
	assert.equal(neverEndAny([{ command: "node --test" }, { command: "/Applications/Xcode.app/Contents/MacOS/Xcode" }], cfg), "an app");
	assert.equal(neverEndAny([{ command: "node --test" }], cfg), null);
});
