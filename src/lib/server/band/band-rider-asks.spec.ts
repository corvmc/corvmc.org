import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Two answers to "how far along is this band's rider" exist: the bill-wide
 * summary a staff advance reads and the single-band counts the dashboard reads.
 * Against a real SQLite, they have to agree, or a to-do and a badge disagree.
 */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));

const { bandRiderAsks, riderDocumentCountsFor } = await import('./band-rider-asks');
const { getEventRiderSummaries } = await import('./rider-service');
const { riderDocuments } = await import('#lib/utils/rider-documents.js');

const GROUP = 'band-1';
const ENTRY = 'entry-1';
const now = Math.floor(Date.now() / 1000);

beforeEach(() => {
	sqlite.pragma('foreign_keys = off');
	for (const t of [
		'artifact_request',
		'event_band',
		'event_listing',
		'rider_input',
		'rider_element',
		'rider',
		'media_attachment',
		'directory_entry',
		'"group"'
	]) {
		sqlite.exec(`delete from ${t}`);
	}
	sqlite.exec(
		`insert into "group" (id, name, slug, kind) values ('${GROUP}', 'The Velvets', 'the-velvets', 'band')`
	);
	sqlite.exec(
		`insert into directory_entry (id, name, visibility, group_id) values ('${ENTRY}', 'The Velvets', 'public', '${GROUP}')`
	);
	sqlite.exec(
		`insert into event_listing (id, title, starts_at, ends_at, created_by_user_id)
		 values ('evt-1', 'Harvest Show', ${now + 86_400}, ${now + 90_000}, 'u-1')`
	);
	sqlite.exec(
		`insert into event_band (id, event_id, name, directory_entry_id, billing_order)
		 values ('eb-1', 'evt-1', 'The Velvets', '${ENTRY}', 0)`
	);
});

/** Two elements, one placed and one with a channel; a tech contact; one plot file. */
function seedRider() {
	sqlite.exec(
		`insert into rider (id, group_id, tech_contact_user_id) values ('r1', '${GROUP}', 'u-1')`
	);
	sqlite.exec(
		`insert into rider_element (id, rider_id, kind, label, provided_by, x, y) values
			('el-1', 'r1', 'drums', 'Kit', 'band', 40, 50),
			('el-2', 'r1', 'guitar', 'Amp', 'band', null, null)`
	);
	sqlite.exec(
		`insert into rider_input (id, element_id, label, source) values ('in-1', 'el-1', 'Kick', 'mic')`
	);
	sqlite.exec(
		`insert into media_attachment (id, media_id, attachable_type, attachable_id, slot)
		 values ('att-1', 'med-1', 'group', '${GROUP}', 'stage_plot')`
	);
}

describe('riderDocumentCountsFor', () => {
	it('is all missing for a band with no rider', async () => {
		expect(riderDocuments(await riderDocumentCountsFor(GROUP))).toEqual({
			inputList: 'missing',
			stagePlot: 'missing',
			details: 'missing'
		});
	});

	it('gives the same documents as the bill-wide summary', async () => {
		seedRider();
		const [summary] = await getEventRiderSummaries('evt-1');
		const documents = riderDocuments(await riderDocumentCountsFor(GROUP));
		expect(documents).toEqual(summary.documents);
		expect(documents).toEqual({ inputList: 'done', stagePlot: 'done', details: 'done' });
	});
});

describe('bandRiderAsks', () => {
	it('is empty without a live ask', async () => {
		expect(await bandRiderAsks(GROUP)).toEqual([]);
	});

	it('pairs each upcoming ask with the rider state', async () => {
		sqlite.exec(
			`insert into artifact_request (id, event_id, entry_id, artifact) values ('ar-1', 'evt-1', '${ENTRY}', 'tech_rider')`
		);
		const [ask] = await bandRiderAsks(GROUP);
		expect(ask).toMatchObject({ eventId: 'evt-1', title: 'Harvest Show', dueAt: null });
		expect(ask.documents.inputList).toBe('missing');
	});

	it('is empty for a band with no listing', async () => {
		expect(await bandRiderAsks('someone-else')).toEqual([]);
	});
});
