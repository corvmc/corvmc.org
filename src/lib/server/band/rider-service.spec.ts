import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The tech rider.
 *
 * Three things are worth pinning, and they are the three a reader cannot check
 * by eye:
 *
 * - **Channel order comes from `kind`, not from `sortOrder`.** A drum kit
 *   somebody entered last is still channel one. This is the rule that lets two
 *   members edit their own corners without either renumbering the other, so a
 *   regression here is silent until an engineer is standing at a desk.
 * - **A member's save cannot reach another member's rows.** `saveOwnElements`
 *   takes no owner argument; the scoping is structural, and this asserts it
 *   stays that way.
 * - **Submitted order is ignored.** `sortOrder` is re-derived from array
 *   position, so a client cannot post a position at all.
 */

let selectResults: unknown[][] = [];
let inserts: { table: unknown; values: unknown }[] = [];
let deletes: unknown[] = [];
let updates: Record<string, unknown>[] = [];

function chain(queue: () => unknown[]): unknown {
	const proxy: unknown = new Proxy(() => proxy, {
		get(_, prop) {
			if (prop === 'then') {
				return (resolve: (v: unknown[]) => void) => resolve(queue());
			}
			return () => proxy;
		}
	});
	return proxy;
}

const next = () => (selectResults.length > 0 ? selectResults.shift()! : []);

vi.mock('#lib/server/db/index.js', () => ({
	db: {
		select: vi.fn(() => chain(next)),
		insert: vi.fn((table: unknown) => ({
			values: (values: unknown) => {
				inserts.push({ table, values });
				return chain(() => [{ id: 'rider-1' }]);
			}
		})),
		update: vi.fn(() => ({
			set: (values: Record<string, unknown>) => {
				updates.push(values);
				return chain(() => []);
			}
		})),
		delete: vi.fn((table: unknown) => ({
			where: (condition: unknown) => {
				deletes.push({ table, condition });
				return chain(() => []);
			}
		}))
	}
}));

const { riderElement, riderInput } = await import('#lib/server/db/schema/rider.js');
const { getTableColumns } = await import('drizzle-orm');
const {
	getEventRiderSummaries,
	numberChannels,
	compareElements,
	getRider,
	saveOwnElements,
	saveElementsFor,
	savePlacements,
	clampCoord,
	RiderTooLargeError,
	RiderSeatKindError,
	RiderNotPlaceableError
} = await import('./rider-service');
const { RIDER_MAX_ELEMENTS, RIDER_MAX_INPUTS_PER_ELEMENT, RIDER_MAX_OUTLETS } =
	await import('#lib/config.js');

type Element = Parameters<typeof numberChannels>[0][number];

const el = (over: Partial<Element> = {}): Element => ({
	id: 'e-1',
	userId: null,
	ownerName: null,
	x: null,
	y: null,
	kind: 'vocals',
	label: 'Vocal',
	providedBy: 'band',
	outlets: 0,
	notes: null,
	sortOrder: 0,
	inputs: [],
	...over
});

const input = (label: string) => ({
	id: `i-${label}`,
	channel: 0,
	label,
	source: 'mic' as const,
	providedBy: 'venue' as const,
	micPref: null,
	phantom: false,
	stand: 'none' as const,
	monitorMixUserId: null,
	notes: null
});

beforeEach(() => {
	selectResults = [];
	inserts = [];
	deletes = [];
	updates = [];
});

describe('numberChannels', () => {
	it('numbers by kind, not by the order rows were entered', () => {
		// The singer filled their corner in first and the drummer last. The
		// engineer still reads the kit first.
		const numbered = numberChannels([
			el({ id: 'vox', kind: 'vocals', label: 'Lead vocal', sortOrder: 0, inputs: [input('Vox')] }),
			el({
				id: 'kit',
				kind: 'drum_kit',
				label: "Sam's kit",
				sortOrder: 9,
				inputs: [input('Kick'), input('Snare')]
			})
		]);

		expect(numbered.map((e) => e.id)).toEqual(['kit', 'vox']);
		expect(numbered.flatMap((e) => e.inputs.map((i) => [i.label, i.channel]))).toEqual([
			['Kick', 1],
			['Snare', 2],
			['Vox', 3]
		]);
	});

	it('runs one sequence across elements rather than restarting per element', () => {
		const numbered = numberChannels([
			el({ id: 'a', kind: 'drum_kit', inputs: [input('Kick'), input('Snare')] }),
			el({ id: 'b', kind: 'bass_rig', inputs: [input('Bass DI')] })
		]);

		expect(numbered.flatMap((e) => e.inputs.map((i) => i.channel))).toEqual([1, 2, 3]);
	});

	it('gives a monitor no channel — it is on the stage, not on the desk', () => {
		const numbered = numberChannels([
			el({ id: 'wedge', kind: 'monitor', label: 'Sam wedge', inputs: [] }),
			el({ id: 'vox', kind: 'vocals', inputs: [input('Vox')] })
		]);

		expect(numbered.find((e) => e.id === 'wedge')!.inputs).toEqual([]);
		expect(numbered.find((e) => e.id === 'vox')!.inputs[0].channel).toBe(1);
	});

	it('does not mutate what it was handed', () => {
		const original = [el({ id: 'a', kind: 'vocals', inputs: [input('Vox')] })];
		numberChannels(original);
		expect(original[0].inputs[0].channel).toBe(0);
	});
});

describe('compareElements', () => {
	it('breaks a tie inside one kind by label', () => {
		const a = { kind: 'guitar_amp' as const, sortOrder: 0, label: 'Guitar 2' };
		const b = { kind: 'guitar_amp' as const, sortOrder: 0, label: 'Guitar 1' };
		expect(compareElements(a, b)).toBeGreaterThan(0);
	});

	it('prefers the owner’s own ordering over the label', () => {
		const a = { kind: 'guitar_amp' as const, sortOrder: 0, label: 'Zeta' };
		const b = { kind: 'guitar_amp' as const, sortOrder: 1, label: 'Alpha' };
		expect(compareElements(a, b)).toBeLessThan(0);
	});
});

describe('getRider', () => {
	it('reports an unstarted rider without creating one', async () => {
		selectResults = [[]];

		const view = await getRider('band-1');

		expect(view.id).toBeNull();
		expect(view.elements).toEqual([]);
		expect(view.channelCount).toBe(0);
		expect(inserts).toHaveLength(0);
	});

	it('counts channels, phantom and what the band needs from CMC', async () => {
		selectResults = [
			[{ id: 'rider-1', groupId: 'band-1', techContactUserId: null, monitorFormat: null }],
			[
				{
					id: 'kit',
					userId: 'u-1',
					ownerName: 'Sam',
					kind: 'drum_kit',
					label: 'Kit',
					providedBy: 'band',
					notes: null,
					sortOrder: 0
				},
				{
					id: 'amp',
					userId: 'u-2',
					ownerName: 'Ali',
					kind: 'bass_rig',
					label: 'Bass rig',
					providedBy: 'venue',
					notes: null,
					sortOrder: 0
				}
			],
			[
				{
					id: 'i1',
					elementId: 'kit',
					label: 'Kick',
					source: 'mic',
					micPref: null,
					phantom: false,
					stand: 'clip',
					monitorMixUserId: null,
					notes: null,
					sortOrder: 0
				},
				{
					id: 'i2',
					elementId: 'kit',
					label: 'Overheads',
					source: 'mic',
					micPref: null,
					phantom: true,
					stand: 'tall_boom',
					monitorMixUserId: null,
					notes: null,
					sortOrder: 1
				},
				{
					id: 'i3',
					elementId: 'amp',
					label: 'Bass DI',
					source: 'di',
					micPref: null,
					phantom: true,
					stand: 'none',
					monitorMixUserId: null,
					notes: null,
					sortOrder: 0
				}
			]
		];

		const view = await getRider('band-1');

		expect(view.channelCount).toBe(3);
		expect(view.phantomCount).toBe(2);
		expect(view.venueProvidedCount).toBe(1);
		expect(view.elements[0].inputs.map((i) => i.channel)).toEqual([1, 2]);
	});
});

describe('saveOwnElements', () => {
	it('writes every row against the caller, and re-derives the order', async () => {
		selectResults = [
			[{ id: 'rider-1', groupId: 'band-1' }], // findRider
			[] // the caller had no rows yet
		];

		await saveOwnElements('band-1', 'u-1', [
			{ kind: 'vocals', label: 'Lead vocal', inputs: [{ label: 'Vox', source: 'mic' }] },
			{ kind: 'guitar_amp', label: 'Deluxe', inputs: [] }
		]);

		const elementInsert = inserts.find((i) => i.table === riderElement);
		const rows = elementInsert!.values as { userId: string; sortOrder: number; label: string }[];

		expect(rows.map((r) => r.userId)).toEqual(['u-1', 'u-1']);
		expect(rows.map((r) => r.sortOrder)).toEqual([0, 1]);
		expect(rows.map((r) => r.label)).toEqual(['Lead vocal', 'Deluxe']);
	});

	it('hangs inputs off the element they arrived with', async () => {
		selectResults = [[{ id: 'rider-1', groupId: 'band-1' }], []];

		await saveOwnElements('band-1', 'u-1', [
			{ kind: 'drum_kit', label: 'Kit', inputs: [{ label: 'Kick', source: 'mic' }] },
			{ kind: 'vocals', label: 'Vocal', inputs: [{ label: 'Vox', source: 'mic' }] }
		]);

		const elementRows = inserts.find((i) => i.table === riderElement)!.values as { id: string }[];
		const inputRows = inserts.find((i) => i.table === riderInput)!.values as {
			elementId: string;
			label: string;
		}[];

		expect(inputRows.find((r) => r.label === 'Kick')!.elementId).toBe(elementRows[0].id);
		expect(inputRows.find((r) => r.label === 'Vox')!.elementId).toBe(elementRows[1].id);
	});

	it('keeps the outlets and input supplier a draft leaves out', async () => {
		selectResults = [
			[{ id: 'rider-1', groupId: 'band-1' }],
			[{ id: 'old-1', label: 'Deluxe', x: null, y: null, inventoryItemId: null, outlets: 2 }],
			[{ elementId: 'old-1', label: 'Amp mic', providedBy: 'band' }]
		];

		await saveOwnElements('band-1', 'u-1', [
			{ kind: 'guitar_amp', label: 'Deluxe', inputs: [{ label: 'Amp mic', source: 'mic' }] },
			{ kind: 'vocals', label: 'Vocal', inputs: [{ label: 'Vox', source: 'mic' }] }
		]);

		const elementRows = inserts.find((i) => i.table === riderElement)!.values as {
			outlets: number;
		}[];
		const inputRows = inserts.find((i) => i.table === riderInput)!.values as {
			providedBy: string;
		}[];
		expect(elementRows.map((r) => r.outlets)).toEqual([2, 0]);
		expect(inputRows.map((r) => r.providedBy)).toEqual(['band', 'venue']);
	});

	it('takes the outlets and input supplier a draft does send, clamped', async () => {
		selectResults = [
			[{ id: 'rider-1', groupId: 'band-1' }],
			[{ id: 'old-1', label: 'Deluxe', x: null, y: null, inventoryItemId: null, outlets: 2 }],
			[{ elementId: 'old-1', label: 'Amp mic', providedBy: 'band' }]
		];

		await saveOwnElements('band-1', 'u-1', [
			{
				kind: 'guitar_amp',
				label: 'Deluxe',
				outlets: 500,
				inputs: [{ label: 'Amp mic', source: 'mic', providedBy: 'venue' }]
			}
		]);

		const [element] = inserts.find((i) => i.table === riderElement)!.values as {
			outlets: number;
		}[];
		const [row] = inserts.find((i) => i.table === riderInput)!.values as { providedBy: string }[];
		expect(element.outlets).toBe(RIDER_MAX_OUTLETS);
		expect(row.providedBy).toBe('venue');
	});

	// The class: a column the rebuild does not write falls back to its default on
	// every save. Each column must be written, or be one the database owns.
	it('writes every column of both tables, so a save resets nothing', async () => {
		selectResults = [[{ id: 'rider-1', groupId: 'band-1' }], []];

		await saveOwnElements('band-1', 'u-1', [
			{ kind: 'vocals', label: 'Vocal', inputs: [{ label: 'Vox', source: 'mic' }] }
		]);

		const written = (table: unknown) =>
			Object.keys((inserts.find((i) => i.table === table)!.values as object[])[0]);
		const columns = (table: typeof riderElement | typeof riderInput, dbOwned: string[]) =>
			Object.keys(getTableColumns(table)).filter((c) => !dbOwned.includes(c));

		expect(written(riderElement)).toEqual(
			expect.arrayContaining(columns(riderElement, ['createdAt']))
		);
		expect(written(riderInput)).toEqual(expect.arrayContaining(columns(riderInput, ['id'])));
	});

	it('refuses a seat, which only the stage plot tab sets', async () => {
		await expect(
			saveOwnElements('band-1', 'u-1', [{ kind: 'chair', label: 'Chair' }])
		).rejects.toThrow(RiderSeatKindError);
		expect(inserts).toHaveLength(0);
	});

	it('refuses a payload larger than a real band', async () => {
		const tooMany = Array.from({ length: RIDER_MAX_ELEMENTS + 1 }, () => ({
			kind: 'other' as const,
			label: 'Thing'
		}));

		await expect(saveOwnElements('band-1', 'u-1', tooMany)).rejects.toThrow(RiderTooLargeError);
		expect(inserts).toHaveLength(0);
	});

	it('refuses an element carrying more inputs than a console channel strip', async () => {
		const overloaded = [
			{
				kind: 'drum_kit' as const,
				label: 'Kit',
				inputs: Array.from({ length: RIDER_MAX_INPUTS_PER_ELEMENT + 1 }, (_, i) => ({
					label: `Mic ${i}`,
					source: 'mic' as const
				}))
			}
		];

		await expect(saveOwnElements('band-1', 'u-1', overloaded)).rejects.toThrow(RiderTooLargeError);
	});
});

describe('saveElementsFor', () => {
	it('refuses a target who is not on the roster', async () => {
		selectResults = [[]]; // the roster lookup finds nobody

		await expect(
			saveElementsFor('band-1', 'stranger', [{ kind: 'other', label: 'Amp' }])
		).rejects.toThrow(RiderTooLargeError);
		expect(inserts).toHaveLength(0);
	});

	it('writes the band’s shared items with no owner at all', async () => {
		selectResults = [
			[{ id: 'rider-1', groupId: 'band-1' }], // findRider — no roster lookup for shared
			[]
		];

		await saveElementsFor('band-1', null, [{ kind: 'playback', label: 'Backing tracks' }]);

		const rows = inserts.find((i) => i.table === riderElement)!.values as {
			userId: string | null;
		}[];
		expect(rows[0].userId).toBeNull();
	});
});

describe('savePlacements', () => {
	/**
	 * The placement writes only. Every save also bumps `rider.updatedAt`, which
	 * is a third `update` call and not what any of these are about — counting raw
	 * updates would make these tests fail the day something else touches the row.
	 */
	const placementWrites = () => updates.filter((u) => 'x' in u);

	it('lets a member move their own gear', async () => {
		selectResults = [[{ id: 'rider-1', groupId: 'band-1' }], [{ id: 'e-1', userId: 'u-1' }]];

		await savePlacements('band-1', { userId: 'u-1', isAdmin: false }, [
			{ elementId: 'e-1', x: 20, y: 80 }
		]);

		expect(placementWrites()[0]).toMatchObject({ x: 20, y: 80 });
	});

	/**
	 * The one that matters. The plot only offers you your own items to drag, so
	 * reaching this means a hand-written payload — and the guard on the remote
	 * function alone would not catch it, because a plain member is allowed to
	 * call this at all.
	 */
	it('refuses a member moving somebody else’s', async () => {
		selectResults = [
			[{ id: 'rider-1', groupId: 'band-1' }],
			[{ id: 'e-1', userId: 'someone-else' }]
		];

		await expect(
			savePlacements('band-1', { userId: 'u-1', isAdmin: false }, [
				{ elementId: 'e-1', x: 10, y: 10 }
			])
		).rejects.toThrow(RiderNotPlaceableError);
		expect(placementWrites()).toHaveLength(0);
	});

	it('lets an admin move anything, including the band’s shared kit', async () => {
		selectResults = [
			[{ id: 'rider-1', groupId: 'band-1' }],
			[
				{ id: 'e-1', userId: 'someone-else' },
				{ id: 'e-2', userId: null }
			]
		];

		await savePlacements('band-1', { userId: 'admin-1', isAdmin: true }, [
			{ elementId: 'e-1', x: 10, y: 10 },
			{ elementId: 'e-2', x: 90, y: 90 }
		]);

		expect(placementWrites()).toHaveLength(2);
	});

	it('refuses an element that is not on this rider at all', async () => {
		selectResults = [[{ id: 'rider-1', groupId: 'band-1' }], []];

		await expect(
			savePlacements('band-1', { userId: 'u-1', isAdmin: true }, [
				{ elementId: 'from-another-band', x: 0, y: 0 }
			])
		).rejects.toThrow(RiderNotPlaceableError);
	});

	it('clamps outlets, and leaves them out of the write when none were sent', async () => {
		selectResults = [[{ id: 'rider-1', groupId: 'band-1' }], [{ id: 'e-1', userId: 'u-1' }]];
		await savePlacements('band-1', { userId: 'u-1', isAdmin: false }, [
			{ elementId: 'e-1', x: 1, y: 1, outlets: 500 }
		]);
		expect(placementWrites()[0]).toMatchObject({ outlets: RIDER_MAX_OUTLETS });

		updates = [];
		selectResults = [[{ id: 'rider-1', groupId: 'band-1' }], [{ id: 'e-1', userId: 'u-1' }]];
		await savePlacements('band-1', { userId: 'u-1', isAdmin: false }, [
			{ elementId: 'e-1', x: 1, y: 1 }
		]);
		expect(placementWrites()[0]).not.toHaveProperty('outlets');
	});

	it('unplaces on null rather than dropping the item at the origin', async () => {
		selectResults = [[{ id: 'rider-1', groupId: 'band-1' }], [{ id: 'e-1', userId: 'u-1' }]];

		await savePlacements('band-1', { userId: 'u-1', isAdmin: false }, [
			{ elementId: 'e-1', x: null, y: null }
		]);

		expect(placementWrites()[0]).toMatchObject({ x: null, y: null });
	});
});

describe('clampCoord', () => {
	it('holds the 0–100 bound a client could otherwise post past', () => {
		expect(clampCoord(-40)).toBe(0);
		expect(clampCoord(1e6)).toBe(100);
		expect(clampCoord(33.6)).toBe(34);
	});

	it('does not let a NaN through as a coordinate', () => {
		expect(clampCoord(Number.NaN)).toBe(0);
	});
});

describe('getEventRiderSummaries', () => {
	/**
	 * A bill can legitimately carry the same name twice — an unlinked credit
	 * beside a linked one, or a band playing two sets — and the advance page keys
	 * its list on what this returns. Keying on the name threw
	 * `each_key_duplicate` and took the whole page down, showing "Failed to load"
	 * where the production was. The id is what makes that impossible.
	 */
	it('gives each credit its own id, even when two share a name', async () => {
		selectResults = [
			[
				{ id: 'eb-1', name: 'Paper Wolves', billingOrder: 0, groupId: null, slug: null },
				{ id: 'eb-2', name: 'Paper Wolves', billingOrder: 1, groupId: null, slug: null }
			]
		];

		const rows = await getEventRiderSummaries('evt-1');

		expect(rows.map((r) => r.id)).toEqual(['eb-1', 'eb-2']);
		expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
	});

	it('marks an act with no CMC group as one to chase directly', async () => {
		selectResults = [
			[{ id: 'eb-1', name: 'Sun Kissed', billingOrder: 0, groupId: null, slug: null }]
		];

		const [row] = await getEventRiderSummaries('evt-1');

		expect(row).toMatchObject({ slug: null, empty: true, channelCount: 0 });
	});

	it('reports each document, and leaves empty meaning no channels and no files', async () => {
		selectResults = [
			[{ id: 'eb-1', name: 'Wrens', billingOrder: 0, groupId: 'g-1', slug: 'wrens' }],
			[
				{
					groupId: 'g-1',
					channelCount: 6,
					phantomCount: 1,
					elementCount: 4,
					placedCount: 2,
					techContact: 0
				}
			],
			[],
			[{ groupId: 'g-1', riderFiles: 0, plotFiles: 0 }]
		];

		const [row] = await getEventRiderSummaries('evt-1');

		expect(row.empty).toBe(false);
		expect(row.documents).toEqual({ inputList: 'done', stagePlot: 'started', details: 'missing' });
	});

	it('counts an uploaded stage plot as that document and as not empty', async () => {
		selectResults = [
			[{ id: 'eb-1', name: 'Wrens', billingOrder: 0, groupId: 'g-1', slug: 'wrens' }],
			[
				{
					groupId: 'g-1',
					channelCount: 0,
					phantomCount: 0,
					elementCount: 0,
					placedCount: 0,
					techContact: 1
				}
			],
			[],
			[{ groupId: 'g-1', riderFiles: 0, plotFiles: 1 }]
		];

		const [row] = await getEventRiderSummaries('evt-1');

		expect(row).toMatchObject({ empty: false, uploadCount: 1 });
		expect(row.documents).toEqual({ inputList: 'missing', stagePlot: 'done', details: 'done' });
	});
});
