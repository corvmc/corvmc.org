#!/usr/bin/env node
// Size of the Worker script wrangler would upload, read from a dry-run deploy of a
// finished `vite build`. Every cold start downloads and parses the whole script, and
// `await import()` does not shrink it: wrangler inlines it (#3451). Fails when the
// gzipped script grows past its budget or a denied package is bundled.
// Run after the build: `node scripts/worker-budget.mjs`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

/** Gzipped KB the Worker script may weigh. Lower it when a change shrinks the script. */
export const WORKER_GZIP_BUDGET_KB = 3705;
/** Packages that must not be in the script. Read from the built bundle's metafile, so
 * a devDependency used only by specs is fine. */
export const DENIED_PACKAGES = /** @type {string[]} */ (['twilio']);

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-budget-'));
try {
	execFileSync(
		'pnpm',
		['exec', 'wrangler', 'deploy', '--dry-run', '--outdir', out, '--metafile', `${out}/meta.json`],
		{ stdio: ['ignore', 'ignore', 'inherit'] }
	);
	const script = fs.readFileSync(path.join(out, 'worker.js'));
	const meta = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8'));

	/** @type {Map<string, number>} */
	const packages = new Map();
	for (const output of Object.values(/** @type {Record<string, any>} */ (meta.outputs))) {
		for (const [input, { bytesInOutput }] of Object.entries(output.inputs ?? {})) {
			const marker = 'node_modules/';
			const at = input.lastIndexOf(marker);
			if (at === -1) continue;
			const parts = input.slice(at + marker.length).split('/');
			const name = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
			packages.set(name, (packages.get(name) ?? 0) + /** @type {number} */ (bytesInOutput));
		}
	}

	const gzipKb = gzipSync(script).length / 1024;
	const mb = (/** @type {number} */ n) => `${(n / 1024 / 1024).toFixed(2)} MB`;
	console.log(
		`worker.js: ${mb(script.length)} raw, ${gzipKb.toFixed(0)} KB gzipped (budget ${WORKER_GZIP_BUDGET_KB} KB)`
	);
	console.log('largest packages:');
	const largest = [...packages].sort((a, b) => b[1] - a[1]).slice(0, 10);
	for (const [name, bytes] of largest) console.log(`  ${mb(bytes).padStart(9)}  ${name}`);

	let failed = false;
	if (gzipKb > WORKER_GZIP_BUDGET_KB) {
		console.error(
			`\nThe Worker script is ${gzipKb.toFixed(0)} KB gzipped, over its ${WORKER_GZIP_BUDGET_KB} KB budget.`
		);
		failed = true;
	}
	const denied = DENIED_PACKAGES.filter((name) => packages.has(name));
	if (denied.length) {
		console.error(`\nDenied package(s) in the Worker script: ${denied.join(', ')}.`);
		failed = true;
	}
	if (failed) {
		console.error(
			'\nA heavy dependency entered the Worker. Cold starts pay for every byte, so drop it' +
				'\nor replace it, or raise the budget in scripts/worker-budget.mjs with the reason.'
		);
		process.exitCode = 1;
	}
} finally {
	fs.rmSync(out, { recursive: true, force: true });
}
