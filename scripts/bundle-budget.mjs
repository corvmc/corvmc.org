#!/usr/bin/env node
// Gzipped JavaScript each page route preloads before it can hydrate, and the CSS
// that blocks its first paint, read from a finished `vite build`. Fails when the
// entry every route shares, or any one route, grows past its budget. Run after the
// build: `node scripts/bundle-budget.mjs`.
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

/** Gzipped KB the app entry (`start`, `app` and their imports) may weigh. */
export const ENTRY_BUDGET_KB = 150;
/** Gzipped KB any one route's preloaded JavaScript, entry included, may weigh. */
export const ROUTE_BUDGET_KB = 520;
/**
 * Gzipped KB of stylesheet any one route loads before first paint, layouts and
 * leaf together. A browser holds paint until all of it has arrived, so on a slow
 * link every KB here is LCP (#3158). Mostly the root layout's `layout.css`.
 * 45 is the heaviest route (44.3 KB, a band profile, which loads `prose.css`) plus
 * a small margin. The home page is 38.4 KB since `prose` left `layout.css`.
 */
export const CSS_BUDGET_KB = 45;
/**
 * Routes allowed over ROUTE_BUDGET_KB, each with its own cap and the reason in a
 * comment beside it. Empty since #3158 split out what put routes there.
 * @type {Record<string, number>}
 */
export const KNOWN_HEAVY_KB = {};

const output = path.resolve(process.argv[2] ?? '.svelte-kit/output');

/**
 * @param {string} file
 * @param {'imports' | 'stylesheets'} name
 */
function nodeList(file, name) {
	const source = fs.readFileSync(file, 'utf8');
	const match = source.match(new RegExp(`export const ${name} = (\\[[^\\]]*\\])`));
	return match ? /** @type {string[]} */ (JSON.parse(match[1])) : [];
}

/** @type {Map<string, number>} */
const sizes = new Map();
/** @param {string[]} files */
function gzipKb(files) {
	let bytes = 0;
	for (const file of new Set(files)) {
		let size = sizes.get(file);
		if (size === undefined) {
			size = gzipSync(fs.readFileSync(path.join(output, 'client', file))).length;
			sizes.set(file, size);
		}
		bytes += size;
	}
	return bytes / 1024;
}

const { manifest } = await import(path.join(output, 'server', 'manifest.js'));
/** @type {string[]} */
const entry = [manifest.client.start, manifest.client.app, ...manifest.client.imports];
const entryKb = gzipKb(entry);

/** @type {Map<string, string[]>} */
const nodes = new Map();
/**
 * @param {number} index
 * @param {'imports' | 'stylesheets'} name
 */
function listOf(index, name) {
	const key = `${name}:${index}`;
	let list = nodes.get(key);
	if (!list) {
		list = nodeList(path.join(output, 'server', 'nodes', `${index}.js`), name);
		nodes.set(key, list);
	}
	return list;
}

/** @type {{ id: string; kb: number; cssKb: number }[]} */
const routes = [];
for (const route of manifest.routes) {
	if (!route.page) continue;
	/** @type {number[]} */
	const indexes = [...route.page.layouts, route.page.leaf].filter((i) => i !== undefined);
	routes.push({
		id: route.id,
		kb: gzipKb([...entry, ...indexes.flatMap((i) => listOf(i, 'imports'))]),
		cssKb: gzipKb(indexes.flatMap((i) => listOf(i, 'stylesheets')))
	});
}
routes.sort((a, b) => b.kb - a.kb);

const heaviestCss = routes.reduce((a, b) => (b.cssKb > a.cssKb ? b : a));
const kb = (/** @type {number} */ n) => `${n.toFixed(1)} KB`;
console.log(`entry: ${kb(entryKb)} gzipped (budget ${ENTRY_BUDGET_KB} KB)`);
console.log(`${routes.length} page routes; heaviest:`);
for (const { id, kb: size } of routes.slice(0, 8)) console.log(`  ${kb(size).padStart(9)}  ${id}`);
console.log(
	`render-blocking CSS: ${kb(heaviestCss.cssKb)} gzipped at most, on ${heaviestCss.id} (budget ${CSS_BUDGET_KB} KB)`
);

const budgetOf = (/** @type {string} */ id) => KNOWN_HEAVY_KB[id] ?? ROUTE_BUDGET_KB;
const over = routes.filter((r) => r.kb > budgetOf(r.id));
let failed = false;
if (entryKb > ENTRY_BUDGET_KB) {
	console.error(`\nThe app entry is ${kb(entryKb)}, over its ${ENTRY_BUDGET_KB} KB budget.`);
	failed = true;
}
if (heaviestCss.cssKb > CSS_BUDGET_KB) {
	const overCss = routes.filter((r) => r.cssKb > CSS_BUDGET_KB);
	console.error(
		`\n${overCss.length} route(s) load more than ${CSS_BUDGET_KB} KB of CSS before paint:`
	);
	for (const r of overCss.slice(0, 8)) console.error(`  ${kb(r.cssKb)}  ${r.id}`);
	console.error(
		'Check what was added to src/routes/layout.css or the daisyUI plugin block, or raise' +
			'\nCSS_BUDGET_KB with the reason.'
	);
	failed = true;
}
if (over.length) {
	console.error(`\n${over.length} route(s) over budget:`);
	for (const r of over) console.error(`  ${kb(r.kb)}  ${r.id} (budget ${budgetOf(r.id)} KB)`);
	failed = true;
}
if (failed) {
	console.error(
		'\nSomething heavy is now loaded before first paint. Import it dynamically where' +
			'\nit is used, or raise the budget in scripts/bundle-budget.mjs with the reason.'
	);
	process.exit(1);
}
