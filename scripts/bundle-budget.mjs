#!/usr/bin/env node
// Gzipped JavaScript each page route preloads before it can hydrate, and the CSS
// that blocks its first paint, read from a finished `vite build`. Fails when the
// entry every route shares, or any one route, grows past its budget. Run after the
// build: `node scripts/bundle-budget.mjs`.
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { ENTRY_BUDGET_KB, budgetOf, overBudget } from './bundle-budgets.mjs';

const output = path.resolve(
	process.argv.slice(2).find((a) => !a.startsWith('--')) ?? '.svelte-kit/output'
);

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

const kb = (/** @type {number} */ n) => `${n.toFixed(1)} KB`;
const row = (/** @type {{ id: string; kb: number; cssKb: number }} */ r) => {
	const b = budgetOf(r.id);
	return `  ${kb(r.kb).padStart(9)} / ${String(b.kb).padStart(3)}  css ${kb(r.cssKb).padStart(7)} / ${String(b.cssKb).padStart(2)}  ${r.id}`;
};
console.log(`entry: ${kb(entryKb)} gzipped (budget ${ENTRY_BUDGET_KB} KB)`);
console.log(`${routes.length} page routes. JavaScript and CSS, size / budget, gzipped:`);
// Every route with its own row, then the heaviest under each prefix row; pass
// `--all` for every route.
const shown = process.argv.includes('--all')
	? routes
	: routes.filter((r, i) => {
			const { row: key } = budgetOf(r.id);
			const first = routes.findIndex((o) => budgetOf(o.id).row === key);
			return first === i || key === r.id || i < 8;
		});
for (const r of shown) console.log(row(r));

const problems = overBudget(routes, entryKb);
if (problems.length) {
	console.error(`\n${problems.length} budget(s) exceeded:`);
	for (const p of problems) console.error(`  ${p}`);
	console.error(
		'\nSomething heavy is now loaded before first paint. Import it dynamically where' +
			'\nit is used, or raise the row in scripts/bundle-budgets.mjs with the reason.'
	);
	process.exit(1);
}
