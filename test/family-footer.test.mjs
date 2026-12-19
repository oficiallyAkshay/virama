// The shared family footer (site/family/family.js) draws the numbers of footfall.numbers.json 1.1,
// which keeps them in a metrics map, and leaves out a row whose number is missing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const src = readFileSync(new URL("../site/family/family.js", import.meta.url), "utf8");
const metric = (display) => ({ display, kind: "count", as_of: "2026-12-18", stale_after_days: 7 });

// Runs the script on a page holding one footer and answers the numbers fetch with `file`; returns the footer HTML.
async function footer(file) {
	const el = { dataset: { repo: "example/virama", name: "Virama" }, innerHTML: "" };
	const document = { currentScript: { dataset: {}, src: "https://example.test/family/family.js" }, querySelectorAll: (sel) => (sel === ".ffb" ? [el] : []) };
	const fetch = async () => ({ ok: true, json: async () => file });
	vm.runInNewContext(src, { document, fetch });
	for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
	return el.innerHTML;
}
const dd = (html) => [...html.matchAll(/<dt>(\w+)<\/dt><dd>([^<]*)<\/dd>/g)].map((m) => [m[1], m[2]]);

test("a 1.1 numbers file with a metrics map draws its Clones, Views and Forks", async () => {
	const html = await footer({ version: "1.1", metrics: { "clonometer.clones_total": metric("316"), "github.page_views": metric("1,204"), "github.forks": metric("7"), "github.stars": metric("41") } });
	assert.deepEqual(dd(html), [["Clones", "316"], ["Views", "1,204"], ["Forks", "7"]]);
	assert.match(html, /<\/svg>41<\/em>/);
});

test("a number missing from the file leaves out its row, and no number leaves out the numbers row", async () => {
	assert.deepEqual(dd(await footer({ version: "1.1", metrics: { "clonometer.clones_total": metric("316") } })), [["Clones", "316"]]);
	const none = await footer({ version: "1.1", metrics: {} });
	assert.doesNotMatch(none, /k-nums|<dt>|<em>/);
});

test("the flat fields of the first format still draw", async () => {
	assert.deepEqual(dd(await footer({ clones: 1500, views: 80, forks: 2 })), [["Clones", "1,500"], ["Views", "80"], ["Forks", "2"]]);
});
