import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { sourceFiles } from './lib/source-files';

/**
 * A usage dropped without a `media_removal` row has no retention clock, so the
 * next daily sweep deletes its file from R2 once the upload is a day old (#3319).
 * `detach` and `detachSlot` write the record and the delete in one batch; the
 * sweep deletes attachments of parents that no longer exist. Nothing else may
 * delete a `media_attachment`, so a new detach path has to go through them.
 */
const MAY_DELETE_ATTACHMENTS = new Set([
	'src/lib/server/media/media-service.ts',
	'src/lib/server/media/media-sweep-service.ts'
]);

const DELETES_ATTACHMENTS =
	/\.delete\(\s*(?:\w+\.)?mediaAttachment\b|delete\s+from\s+["`]?media_attachment\b/i;

describe('every detach path records a removal', () => {
	const files = sourceFiles(['src/**/*.{ts,svelte}'], MAY_DELETE_ATTACHMENTS).filter(
		(f) => !/\.(spec|test)\.ts$/.test(f)
	);

	it('recognises the shapes it refuses', () => {
		expect(DELETES_ATTACHMENTS.test('await db.delete(mediaAttachment).where(x)')).toBe(true);
		expect(DELETES_ATTACHMENTS.test('db.delete(\n\tschema.mediaAttachment)')).toBe(true);
		expect(DELETES_ATTACHMENTS.test('DELETE FROM media_attachment WHERE 1')).toBe(true);
		expect(DELETES_ATTACHMENTS.test('db.delete(media)')).toBe(false);
	});

	it('lets only the media service and the sweep delete an attachment', () => {
		const offenders = files.filter((f) => DELETES_ATTACHMENTS.test(readFileSync(f, 'utf8')));
		expect(
			offenders,
			'Call detach() or detachSlot() from media-service instead: they record the removal that keeps the file.'
		).toEqual([]);
	});

	it('keeps the allow-list to modules that still delete attachments', () => {
		const stale = [...MAY_DELETE_ATTACHMENTS].filter(
			(f) => !DELETES_ATTACHMENTS.test(readFileSync(f, 'utf8'))
		);
		expect(stale, 'These no longer delete attachments: delete them from the list.').toEqual([]);
	});
});
