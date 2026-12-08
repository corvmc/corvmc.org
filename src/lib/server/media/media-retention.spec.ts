import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Detaching a file starts its retention clock. The sweep's one-day grace counts
 * from upload, so before `media_removal` any file older than a day was deleted
 * from R2 by the next daily sweep after a detach (#3319). Real SQLite, because
 * the answer is in the sweep's `WHERE`.
 */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));

const removed: string[] = [];
vi.mock('#lib/server/storage.js', () => ({
	objectExists: vi.fn(async () => true),
	deleteObject: vi.fn(async (key: string) => void removed.push(key))
}));
vi.mock('#lib/server/private-storage.js', () => ({
	privateObjectExists: vi.fn(async () => false),
	deletePrivateObject: vi.fn(async () => undefined)
}));

const { detach, detachSlot, replaceSlot } = await import('./media-service');
const { sweepMedia } = await import('./media-sweep-service');

const DAY = 24 * 60 * 60 * 1000;
// The real clock: a removal is stamped by SQLite's `unixepoch()`, which fake timers do not move.
const NOW = new Date();
const FORTY_DAYS_AGO = Math.floor((NOW.getTime() - 40 * DAY) / 1000);

/** A file uploaded 40 days ago and attached to a live band since. */
function seed() {
	sqlite.exec(
		`insert into "group" (id, name, slug, kind) values ('band-1', 'The Velvets', 'the-velvets', 'band')`
	);
	sqlite.exec(
		`insert into media (id, key, content_type, byte_size, created_at)
		 values ('m-old', 'old.webp', 'image/webp', 10, ${FORTY_DAYS_AGO})`
	);
	sqlite.exec(
		`insert into media_attachment (id, media_id, attachable_type, attachable_id, slot, created_at)
		 values ('a-old', 'm-old', 'group', 'band-1', 'avatar', ${FORTY_DAYS_AGO})`
	);
}

const mediaIds = () =>
	(sqlite.prepare('select id from media order by id').all() as { id: string }[]).map((r) => r.id);

beforeEach(() => {
	removed.length = 0;
	for (const table of ['media_removal', 'media_attachment', 'media', '"group"']) {
		try {
			sqlite.exec(`delete from ${table}`);
		} catch {
			// media_removal does not exist before the migration that adds it.
		}
	}
	seed();
});

describe('a detached file is kept for the retention window', () => {
	it('survives a sweep the same day it was detached, however old the upload', async () => {
		await detachSlot('group', 'band-1', 'avatar');
		await sweepMedia(NOW);

		expect(removed).toEqual([]);
		expect(mediaIds()).toEqual(['m-old']);
	});

	it('survives a detach by attachment id', async () => {
		await detach('a-old');
		await sweepMedia(NOW);

		expect(mediaIds()).toEqual(['m-old']);
	});

	it('keeps the file a replacement released', async () => {
		await replaceSlot({
			attachableType: 'group',
			attachableId: 'band-1',
			slot: 'avatar',
			key: 'new.webp',
			contentType: 'image/webp',
			byteSize: 10
		});
		await sweepMedia(NOW);

		expect(mediaIds()).toContain('m-old');
	});

	it('is reaped once the retention window has passed', async () => {
		await detachSlot('group', 'band-1', 'avatar');
		await sweepMedia(new Date(NOW.getTime() + 31 * DAY));

		expect(removed).toEqual(['old.webp']);
		expect(mediaIds()).toEqual([]);
	});

	it('prunes only the removal records past the window', async () => {
		await detachSlot('group', 'band-1', 'avatar');
		const old = Math.floor((NOW.getTime() - 31 * DAY) / 1000);
		sqlite.exec(
			`insert into media_removal (id, media_id, attachable_type, attachable_id, slot, removed_at)
			 values ('r-old', 'm-old', 'group', 'band-1', 'gallery', ${old})`
		);

		const result = await sweepMedia(NOW);

		expect(result.prunedRemovals).toBe(1);
		expect((sqlite.prepare('select id from media_removal').all() as { id: string }[]).length).toBe(
			1
		);
	});

	it('records what was dropped, and who dropped it', async () => {
		sqlite.exec(`insert into user (id, name, email, email_verified, created_at, updated_at)
			values ('u-1', 'Staff', 'staff@example.com', 0, unixepoch(), unixepoch())`);
		await detachSlot('group', 'band-1', 'avatar', 'u-1');

		expect(sqlite.prepare('select * from media_removal').all()).toMatchObject([
			{
				media_id: 'm-old',
				attachable_type: 'group',
				attachable_id: 'band-1',
				slot: 'avatar',
				sort_order: 0,
				removed_by_user_id: 'u-1'
			}
		]);
	});

	it('still reaps a file that was never attached once its grace has passed', async () => {
		sqlite.exec('delete from media_attachment');
		await sweepMedia(NOW);

		expect(removed).toEqual(['old.webp']);
	});
});
