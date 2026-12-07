import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { sourceFiles } from './lib/source-files';

/**
 * Staff may book over a conflict, and `workflow-gates` says the override is
 * recorded (#3405). Any module that skips a conflict check when
 * `overrideConflicts` is set has to call `recordConflictOverride`, which is
 * what writes the audit row; a new override site that forgets fails here.
 */
const FILES = sourceFiles(
	['src/lib/server/**/*.ts', 'src/lib/remote/*.remote.ts'],
	new Set<string>()
).filter((f) => !f.endsWith('.spec.ts'));

/** `if (!x.overrideConflicts)` and `!opts?.overrideConflicts`: a check that override skips. */
const SKIPS_CHECK = /!\s*[\w.?]*overrideConflicts\b/;

describe('conflict overrides are audited', () => {
	const skippers = FILES.filter((f) => SKIPS_CHECK.test(readFileSync(f, 'utf8')));

	it('finds the modules that honour an override', () => {
		expect(skippers.length).toBeGreaterThanOrEqual(2);
	});

	it.each(skippers)('%s records the override it honours', (file) => {
		expect(readFileSync(file, 'utf8')).toContain('recordConflictOverride(');
	});
});
