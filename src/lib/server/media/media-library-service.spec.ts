import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MEDIA_RETENTION_MS } from '#lib/config.js';

/** The staff Media listing, against real SQLite: the answer is in the `WHERE`s. */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));
vi.mock('#lib/server/storage.js', () => ({
	resolveImageUrl: (key: string) => `https://media.test/${key}`
}));

const { listMediaLibrary } = await import('./media-library-service');

const secs = (d: Date) => Math.floor(d.getTime() / 1000);
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const ago = (days: number) => secs(new Date(NOW - days * DAY));

function addMedia(id: string, key: string) {
	sqlite.exec(
		`insert into media (id, key, content_type, byte_size) values ('${id}', '${key}', 'image/jpeg', 10)`
	);
}
function attach(id: string, mediaId: string, type: string, parent: string, slot: string, days = 1) {
	sqlite.exec(
		`insert into media_attachment (id, media_id, attachable_type, attachable_id, slot, created_at)
		 values ('${id}', '${mediaId}', '${type}', '${parent}', '${slot}', ${ago(days)})`
	);
}
function remove(id: string, mediaId: string, type: string, parent: string, slot: string, days = 1) {
	sqlite.exec(
		`insert into media_removal (id, media_id, attachable_type, attachable_id, slot, removed_at, removed_by_user_id)
		 values ('${id}', '${mediaId}', '${type}', '${parent}', '${slot}', ${ago(days)}, 'u-staff')`
	);
}

beforeEach(() => {
	for (const t of [
		'media_removal',
		'media_attachment',
		'media',
		'event_listing',
		'"group"',
		'user'
	]) {
		sqlite.exec(`delete from ${t}`);
	}
	sqlite.exec(
		`insert into user (id, name, email) values ('u-staff', 'Sam Staff', 'sam@example.com')`
	);
	sqlite.exec(
		`insert into "group" (id, name, slug, kind) values ('band-1', 'The Velvets', 'the-velvets', 'band')`
	);
	sqlite.exec(
		`insert into event_listing (id, title, starts_at, ends_at, status, source, kind, created_by_user_id)
		 values ('ev-1', 'Spring show', ${ago(-9)}, ${ago(-10)}, 'published', 'cmc', 'show', 'u-staff')`
	);
});

describe('listMediaLibrary', () => {
	it('lists attached posters and band media, newest first, with parent labels', async () => {
		addMedia('m1', 'poster.jpg');
		addMedia('m2', 'gallery.jpg');
		attach('a1', 'm1', 'event_listing', 'ev-1', 'poster', 2);
		attach('a2', 'm2', 'group', 'band-1', 'gallery', 1);

		const { rows, pagination } = await listMediaLibrary({});

		expect(rows.map((r) => [r.id, r.source, r.state, r.parentLabel])).toEqual([
			['a2', 'bands', 'attached', 'The Velvets'],
			['a1', 'cmc', 'attached', 'Spring show']
		]);
		expect(rows[1].url).toBe('https://media.test/poster.jpg');
		expect(pagination.total).toBe(2);
	});

	it('shows who removed a file, when, and when the sweep may delete it', async () => {
		addMedia('m1', 'cleared.jpg');
		remove('r1', 'm1', 'event_listing', 'ev-1', 'poster', 3);

		const { rows } = await listMediaLibrary({ state: 'removed' });

		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ id: 'r1', state: 'removed', removedBy: 'Sam Staff' });
		expect(rows[0].sweepAfter!.getTime() - rows[0].at.getTime()).toBe(MEDIA_RETENTION_MS);
	});

	it('filters by source and by state', async () => {
		addMedia('m1', 'poster.jpg');
		addMedia('m2', 'gallery.jpg');
		addMedia('m3', 'old.jpg');
		attach('a1', 'm1', 'event_listing', 'ev-1', 'poster');
		attach('a2', 'm2', 'group', 'band-1', 'hero');
		remove('r1', 'm3', 'group', 'band-1', 'gallery');

		const ids = async (f: Parameters<typeof listMediaLibrary>[0]) =>
			(await listMediaLibrary(f)).rows.map((r) => r.id).sort();

		expect(await ids({ source: 'cmc' })).toEqual(['a1']);
		expect(await ids({ source: 'bands' })).toEqual(['a2', 'r1']);
		expect(await ids({ state: 'attached' })).toEqual(['a1', 'a2']);
		expect(await ids({ source: 'bands', state: 'removed' })).toEqual(['r1']);
	});

	it('leaves out private-bucket keys and slots that belong to finance or moderation', async () => {
		addMedia('m1', 'events/posters/withheld/ev-1-x.jpg');
		addMedia('m2', 'inventory/receipts/r.jpg');
		addMedia('m3', 'cert.pdf');
		attach('a1', 'm1', 'event_listing', 'ev-1', 'poster');
		attach('a2', 'm2', 'acquisition', 'acq-1', 'receipt');
		attach('a3', 'm3', 'group', 'band-1', 'certificate');
		remove('r1', 'm1', 'event_listing', 'ev-1', 'poster');

		const { rows, pagination } = await listMediaLibrary({});

		expect(rows).toEqual([]);
		expect(pagination.total).toBe(0);
	});

	it('leaves out attachments whose parent is deleted, and labels a removal with none', async () => {
		addMedia('m1', 'orphan.jpg');
		addMedia('m2', 'gone.jpg');
		attach('a1', 'm1', 'group', 'deleted-band', 'gallery');
		remove('r1', 'm2', 'group', 'deleted-band', 'gallery');

		const { rows } = await listMediaLibrary({});

		expect(rows.map((r) => [r.id, r.parentLabel])).toEqual([['r1', null]]);
	});

	it('pages across attached and removed rows together', async () => {
		for (let i = 0; i < 5; i++) {
			addMedia(`m${i}`, `k${i}.jpg`);
			if (i % 2 === 0) attach(`a${i}`, `m${i}`, 'group', 'band-1', 'gallery', i + 1);
			else remove(`r${i}`, `m${i}`, 'group', 'band-1', 'gallery', i + 1);
		}

		const first = await listMediaLibrary({}, { page: 1, pageSize: 2 });
		const second = await listMediaLibrary({}, { page: 2, pageSize: 2 });
		const third = await listMediaLibrary({}, { page: 3, pageSize: 2 });

		expect(first.rows.map((r) => r.id)).toEqual(['a0', 'r1']);
		expect(second.rows.map((r) => r.id)).toEqual(['a2', 'r3']);
		expect(third.rows.map((r) => r.id)).toEqual(['a4']);
		expect(first.pagination).toMatchObject({ total: 5, totalPages: 3 });
	});
});
