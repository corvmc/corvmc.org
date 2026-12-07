import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockEventRow = {
	id: 'evt-1',
	title: 'Open Mic Night',
	description: 'Come play!',
	startsAt: new Date('2025-07-15T02:00:00Z'),
	endsAt: new Date('2025-07-15T05:00:00Z'),
	doorsAt: null,
	// `notNull` with this default on the real table: a listing always has a kind,
	// and the hold's booker turns on it (#855).
	kind: 'show',
	productionId: null,
	status: 'draft',
	publishedAt: null,
	reservationId: null,
	posterKey: null,
	tags: 'open mic,music',
	ticketingEnabled: false,
	ticketPrice: null,
	ticketPriceFloorCents: 0,
	ticketQuantity: null,
	// The column default, and the only source CMC sells tickets for. Left
	// implicit before the community layer existed, when the ticketing guard
	// tested for 'band' rather than not-'cmc'.
	source: 'cmc',
	groupId: null,
	location: null,
	externalTicketUrl: null,
	reviewNotes: null,
	createdByUserId: 'staff-1',
	createdAt: new Date(),
	updatedAt: new Date()
};

// Track what the mock DB does
let selectResult: unknown[] = [];
let selectResultQueue: unknown[][] = [];
let updateRowCount = 1;

// Every chain method a select builds, in order, so a spec can assert on the
// query that was constructed rather than on what the stub returned.
let selectChainCalls: { method: string; args: unknown[] }[] = [];

function chainable(result?: unknown[]) {
	const proxy: PromiseLike<unknown[]> = new Proxy(() => proxy, {
		get(_, prop) {
			if (prop === 'then') {
				return (resolve: (v: unknown[]) => void) => {
					if (result !== undefined) return resolve(result);
					if (selectResultQueue.length > 0) return resolve(selectResultQueue.shift()!);
					return resolve(selectResult);
				};
			}
			if (prop === 'meta') return { changes: updateRowCount };
			return (...args: unknown[]) => {
				selectChainCalls.push({ method: String(prop), args });
				return proxy;
			};
		}
	}) as unknown as PromiseLike<unknown[]>;
	return proxy;
}

let lastInsertedValues: Record<string, unknown> | null = null;
let lastUpdateSet: Record<string, unknown> | null = null;

// When set, the next db.insert(...).returning() rejects — used to exercise the
// compensating-delete path in create().
let insertShouldThrow = false;

// An array is `linkManagingGroup`'s bulk insert, not the listing's — recorded
// apart so it cannot overwrite the row under assertion, and so the managing-group
// invariant is assertable at all.
let lastLinkedGroups: Record<string, unknown>[] | null = null;
const insertValues = vi.fn((vals: Record<string, unknown> | Record<string, unknown>[]) => {
	if (Array.isArray(vals)) lastLinkedGroups = vals;
	// The listing, identified by the one column only it has. `create()` writes the
	// production first — the listing's `production_id` is a real foreign key — so
	// neither "first insert" nor "last insert" picks the right row.
	else if ('title' in vals) lastInsertedValues = vals;
	return {
		onConflictDoNothing: vi.fn(() => Promise.resolve()),
		returning: vi.fn(() =>
			insertShouldThrow
				? Promise.reject(new Error('insert failed'))
				: Promise.resolve([{ ...mockEventRow, ...(Array.isArray(vals) ? {} : vals) }])
		)
	};
});
// `select` is the insert-from-select that places pending duty-list windows as shifts.
const eventInsert = vi.fn(() => ({ values: insertValues, select: () => Promise.resolve([]) }));

const deleteWhere = vi.fn(() => Promise.resolve());
const eventDelete = vi.fn(() => ({ where: deleteWhere }));

// The sale terms live on `ticket_sale` (#1203). Recorded under the names the
// listing row reads them by, so an assertion says what the listing will show.
let lastSaleSet: Record<string, unknown> = {};
const saleNames: Record<string, string> = {
	enabled: 'ticketingEnabled',
	priceCents: 'ticketPrice',
	priceFloorCents: 'ticketPriceFloorCents',
	quantity: 'ticketQuantity',
	groupId: 'groupId'
};
vi.mock('#lib/server/ticket/ticket-sale.js', () => ({
	saveTicketSale: vi.fn((_id: string, terms: Record<string, unknown>) => {
		const set = Object.fromEntries(
			Object.entries(terms)
				.filter(([, v]) => v !== undefined)
				.map(([k, v]) => [saleNames[k], v])
		);
		if (Object.keys(set).length === 0) return null;
		lastSaleSet = set;
		return Promise.resolve();
	})
}));

const bandSaleBlocker = vi.fn();
const refundBandTicketSale = vi.fn();
vi.mock('#lib/server/ticket/ticket-seller.js', () => ({
	bandSaleBlocker: (...a: unknown[]) => bandSaleBlocker(...(a as [])),
	refundBandTicketSale: (...a: unknown[]) => refundBandTicketSale(...(a as []))
}));

vi.mock('#lib/server/db/index.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/db/index.js')>();
	return {
		...actual,
		db: {
			select: () => chainable(),
			// Referenced lazily — the factory is evaluated during the hoisted
			// import, before these module-level consts initialize.
			insert: (...args: unknown[]) => eventInsert(...(args as [])),
			delete: (...args: unknown[]) => eventDelete(...(args as [])),
			// In order, like D1's.
			batch: async (items: PromiseLike<unknown>[]) => {
				const out = [];
				for (const item of items) out.push(await item);
				return out;
			},
			update: vi.fn(() => ({
				set: vi.fn((vals: Record<string, unknown>) => {
					lastUpdateSet = vals;
					return {
						where: vi.fn(() => ({
							returning: vi.fn(() => Promise.resolve([{ ...mockEventRow, ...vals }])),
							then: (resolve: (v: unknown) => void) =>
								resolve({ meta: { changes: updateRowCount } })
						}))
					};
				})
			}))
		}
	};
});

// Hoisted so the specs can assert on the class itself rather than on the
// message the real one carries — the wording is free to change.
const { ReservationConflictError } = vi.hoisted(() => ({
	ReservationConflictError: class ReservationConflictError extends Error {
		constructor() {
			super('Time slot is not available');
		}
	}
}));

vi.mock('#lib/server/reservation/reservation-service.js', () => ({
	staffCreate: vi.fn().mockResolvedValue({ id: 'res-1' }),
	cancel: vi.fn().mockResolvedValue(undefined),
	adjustWindow: vi.fn().mockResolvedValue({
		previousStartsAt: new Date('2025-07-15T02:00:00Z'),
		previousEndsAt: new Date('2025-07-15T05:00:00Z')
	}),
	recordConflictOverride: vi.fn().mockResolvedValue(undefined),
	ReservationConflictError
}));

const mockSyncAccessWindow = vi.fn().mockResolvedValue(undefined);
vi.mock('#lib/server/lock/lock-service.js', () => ({
	syncAccessWindow: (...args: unknown[]) => mockSyncAccessWindow(...args)
}));

vi.mock('#lib/server/reservation/conflict-service.js', () => ({
	hasConflict: vi.fn().mockResolvedValue(false)
}));

const mockEmit = vi.fn().mockResolvedValue(undefined);
vi.mock('#lib/server/event-bus/event-bus.js', () => ({
	domainEvents: { emit: (...args: unknown[]) => mockEmit(...args) }
}));

vi.mock('#lib/server/storage.js', () => ({
	uploadFile: vi.fn().mockResolvedValue('events/posters/evt-1.jpg'),
	deleteObject: vi.fn().mockResolvedValue(undefined)
}));

// The two buckets. Both copies return the destination key on success and null
// when the source is gone — the real contract in private-storage.ts.
vi.mock('#lib/server/private-storage.js', () => ({
	copyToPrivate: vi.fn((_src: string, dest: string) => Promise.resolve(dest)),
	copyFromPrivate: vi.fn((_src: string, dest: string) => Promise.resolve(dest)),
	deletePrivateObject: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/server/media/media-service.js', () => ({
	replaceSlot: vi.fn().mockResolvedValue({ mediaId: 'm1', attachmentId: 'a1' }),
	detachSlot: vi.fn().mockResolvedValue(undefined),
	findByKey: vi.fn().mockResolvedValue({ contentType: 'image/jpeg', byteSize: 4096 }),
	// Nothing else points at a community listing's poster in the common case.
	isKeyReferenced: vi.fn().mockResolvedValue(false)
}));

const mockFileStaffAction = vi.fn().mockResolvedValue({ id: 'flag-staff' });
vi.mock('#lib/server/flag/flag-service.js', () => ({
	fileStaffAction: (...args: unknown[]) => mockFileStaffAction(...args)
}));

const mockTicketsSold = vi.fn().mockResolvedValue(0);
vi.mock('#lib/server/ticket/ticket-service.js', () => ({
	getTicketsSold: (...args: unknown[]) => mockTicketsSold(...args)
}));

const mockCancelProductions = vi.fn().mockResolvedValue(0);
vi.mock('#lib/server/directory/entry-service.js', () => ({
	createExternalAct: vi.fn(async () => 'entry-new'),
	findOutsideActByName: vi.fn(async () => null)
}));

const mockCreateProduction = vi.fn(async (_eventId: string, opts?: { id?: string }) => ({
	id: opts?.id ?? 'prod-new'
}));
const mockGetProductionByEvent = vi.fn(async () => null);
// A show's project, production and committees are one batch in their own module.
const mockCreateShowProject = vi.fn(async (_input: unknown) => undefined);
const mockDeleteShowProject = vi.fn(async (_id: string) => undefined);
vi.mock('#lib/server/production/production-project.js', () => ({
	createShowProject: (input: unknown) => mockCreateShowProject(input),
	deleteShowProject: (id: string) => mockDeleteShowProject(id),
	stampProductionTemplate: async () => undefined
}));
const mockAssertProjectTakesListing = vi.fn(async (_projectId: string, _eventId: string) => {});
vi.mock('#lib/server/production/production-scope.js', () => ({
	assertProjectTakesListing: (projectId: string, eventId: string) =>
		mockAssertProjectTakesListing(projectId, eventId)
}));
vi.mock('#lib/server/production/production-service.js', () => ({
	cancelProductionsForEvent: (...args: unknown[]) => mockCancelProductions(...args),
	createProduction: (...a: unknown[]) => mockCreateProduction(...(a as [string, { id?: string }])),
	getProductionByEvent: () => mockGetProductionByEvent()
}));

const mockRecordAudit = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock('#lib/server/audit/audit-service.js', () => ({
	recordAuditEntry: (...args: unknown[]) => mockRecordAudit(...args)
}));

const mockCancelShifts = vi.fn(async (..._args: unknown[]) => 0);
vi.mock('#lib/server/production/cancellation-notice.js', () => ({
	openDeliverablesOnListing: async () => []
}));
vi.mock('#lib/server/volunteer/show-cancellation.js', () => ({
	cancelDeliverablesForEvent: async () => undefined,
	cancelShiftsForEvent: (...args: unknown[]) => mockCancelShifts(...args)
}));

import {
	create,
	publish,
	cancel,
	update,
	listAll,
	checkRebookNeeded,
	unpublishWithNotice,
	listCreditInDirectory,
	listPublicUpcomingEvents,
	remove,
	openBandTicketSale,
	closeBandTicketSale,
	cancelBandEvent,
	BandTicketSaleUnavailableError,
	EventNotFoundError,
	EventValidationError,
	EventStateError,
	PublishReasonRequiredError,
	EventHasTicketsError,
	PosterRestoreError
} from './event-service';
import { createExternalAct } from '#lib/server/directory/entry-service.js';
import {
	staffCreate,
	cancel as cancelReservation,
	adjustWindow,
	recordConflictOverride
} from '#lib/server/reservation/reservation-service.js';
import { hasConflict } from '#lib/server/reservation/conflict-service.js';
import { uploadFile, deleteObject } from '#lib/server/storage.js';
import {
	copyToPrivate,
	copyFromPrivate,
	deletePrivateObject
} from '#lib/server/private-storage.js';
import { detachSlot, isKeyReferenced, replaceSlot } from '#lib/server/media/media-service.js';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';

describe('EventService', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		selectResult = [];
		selectResultQueue = [];
		selectChainCalls = [];
		updateRowCount = 1;
		lastInsertedValues = null;
		lastUpdateSet = null;
		lastSaleSet = {};
		insertShouldThrow = false;
	});

	// -----------------------------------------------------------------------
	// create
	// -----------------------------------------------------------------------

	describe('create', () => {
		const baseParams = {
			title: 'Open Mic Night',
			description: 'Come play!',
			startsAt: new Date('2025-07-15T02:00:00Z'),
			endsAt: new Date('2025-07-15T05:00:00Z'),
			tags: 'open mic,music',
			createdByUserId: 'staff-1'
		};

		it('creates an event without reservation or poster', async () => {
			const result = await create(baseParams);

			// The event id is generated client-side (D1 has no interactive txn to
			// read back a server default mid-flow) and used for the insert.
			expect(result.id).toBe(lastInsertedValues!.id);
			expect(eventInsert).toHaveBeenCalled();
			expect(lastInsertedValues!.reservationId).toBeNull();
			expect(staffCreate).not.toHaveBeenCalled();
			expect(uploadFile).not.toHaveBeenCalled();
		});

		it('records the committee running it, and its managing-group row', async () => {
			// The invariant `linkManagingGroup` documents: a write that sets
			// `event.groupId` owes the group its own `event_group` row, or every
			// read that lists "whose page does this appear on" has to branch on
			// whether the managing group is in its own list (#1199).
			await create({ ...baseParams, kind: 'work_party', groupId: 'group-facilities' });

			expect(lastInsertedValues!.groupId).toBe('group-facilities');
			expect(lastInsertedValues!.kind).toBe('work_party');
			expect(lastLinkedGroups).toEqual([
				expect.objectContaining({ eventId: lastInsertedValues!.id, groupId: 'group-facilities' })
			]);
		});

		it('leaves a show unattributed rather than inventing a group', async () => {
			lastLinkedGroups = null;
			await create(baseParams);

			expect(lastInsertedValues!.groupId).toBeNull();
			expect(lastLinkedGroups).toBeNull();
		});

		it('opens no production for a show unless one is asked for (#1947)', async () => {
			// A listing is the advertisement; the production is an optional
			// back-of-house layer. Putting a show on the calendar is not opening one.
			await create(baseParams);

			expect(mockCreateShowProject).not.toHaveBeenCalled();
			expect(lastInsertedValues).not.toHaveProperty('projectId');
		});

		it('opens the production with the listing when asked', async () => {
			await create({ ...baseParams, withProduction: true });

			const { projectId } = mockCreateShowProject.mock.calls[0][0] as { projectId: string };
			// The listing announces the show by sitting on its project, which the
			// one-listing rule is asked about first (#2076).
			expect(lastInsertedValues!.projectId).toBe(projectId);
			expect(mockAssertProjectTakesListing).toHaveBeenCalledWith(projectId, lastInsertedValues!.id);
		});

		it('books a show with neither a production nor a group to the listing (#2004)', async () => {
			await create({
				...baseParams,
				reservation: {
					startsAt: new Date('2025-07-15T01:00:00Z'),
					endsAt: new Date('2025-07-15T06:00:00Z'),
					overrideConflicts: true
				}
			});
			expect(staffCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					bookerType: 'event_listing',
					bookerId: lastInsertedValues!.id
				})
			);
			// An override with nothing recorded is the gap #3405 closed.
			expect(recordConflictOverride).toHaveBeenCalledWith(
				'res-1',
				'hold',
				new Date('2025-07-15T01:00:00Z'),
				new Date('2025-07-15T06:00:00Z')
			);
		});

		it('creates linked reservation when reservation params provided', async () => {
			await create({
				...baseParams,
				withProduction: true,
				reservation: {
					startsAt: new Date('2025-07-15T01:00:00Z'),
					endsAt: new Date('2025-07-15T06:00:00Z'),
					overrideConflicts: false
				}
			});

			expect(hasConflict).toHaveBeenCalled();
			// The reservation is created first, booked against the production id
			// minted before either row exists, and the listing is then inserted
			// already naming both (#855, #1202).
			expect(staffCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					bookerType: 'production',
					bookerId: (mockCreateShowProject.mock.calls[0][0] as { productionId: string })
						.productionId,
					status: 'confirmed'
				})
			);
			expect(lastInsertedValues!.reservationId).toBe('res-1');
		});

		it('deletes the orphan reservation when the event insert fails', async () => {
			insertShouldThrow = true;

			await expect(
				create({
					...baseParams,
					withProduction: true,
					reservation: {
						startsAt: new Date('2025-07-15T01:00:00Z'),
						endsAt: new Date('2025-07-15T06:00:00Z'),
						overrideConflicts: true
					}
				})
			).rejects.toThrow('insert failed');

			// Compensating write: the reservation we created must be removed.
			expect(staffCreate).toHaveBeenCalled();
			expect(eventDelete).toHaveBeenCalled();
			expect(deleteWhere).toHaveBeenCalled();
		});

		it('compensates the production but has no reservation to compensate', async () => {
			// A show opens its production before the listing, because the listing's
			// `production_id` is a real foreign key. So a failed listing insert
			// leaves a production nothing announces, and that has to go too — there
			// is simply no hold to release here (#1202).
			insertShouldThrow = true;

			await expect(create({ ...baseParams, withProduction: true })).rejects.toThrow(
				'insert failed'
			);

			expect(staffCreate).not.toHaveBeenCalled();
			const { productionId } = mockCreateShowProject.mock.calls[0][0] as {
				productionId: string;
			};
			expect(mockDeleteShowProject).toHaveBeenCalledWith(productionId);
			expect(eventDelete).not.toHaveBeenCalled();
		});

		it('skips conflict check when overrideConflicts is true', async () => {
			await create({
				...baseParams,
				withProduction: true,
				reservation: {
					startsAt: new Date('2025-07-15T01:00:00Z'),
					endsAt: new Date('2025-07-15T06:00:00Z'),
					overrideConflicts: true
				}
			});

			expect(hasConflict).not.toHaveBeenCalled();
			expect(staffCreate).toHaveBeenCalled();
		});

		it('throws when conflict exists and override is false', async () => {
			vi.mocked(hasConflict).mockResolvedValueOnce(true);

			await expect(
				create({
					...baseParams,
					withProduction: true,
					reservation: {
						startsAt: new Date('2025-07-15T01:00:00Z'),
						endsAt: new Date('2025-07-15T06:00:00Z'),
						overrideConflicts: false
					}
				})
			).rejects.toThrow(ReservationConflictError);
		});

		it('uploads poster when posterFile provided', async () => {
			const posterBuffer = new ArrayBuffer(1024);

			const result = await create({
				...baseParams,
				posterFile: { buffer: posterBuffer, contentType: 'image/jpeg' }
			});

			expect(uploadFile).toHaveBeenCalledWith(
				posterBuffer,
				expect.stringMatching(new RegExp(`^events/posters/${result.id}-[0-9a-f]{8}\\.jpg$`)),
				'image/jpeg'
			);
		});

		it('stores ticketing fields when ticketing is enabled', async () => {
			await create({
				...baseParams,
				ticketingEnabled: true,
				ticketPrice: 1500,
				ticketQuantity: 50
			});

			expect(lastSaleSet).toEqual({
				ticketingEnabled: true,
				ticketPrice: 1500,
				ticketQuantity: 50
			});
			expect(lastInsertedValues).not.toHaveProperty('ticketingEnabled');
		});

		it('writes no sale terms when ticketing is off and there is no price', async () => {
			await create(baseParams);

			expect(lastSaleSet).toEqual({});
		});

		// The price is what an attendee pays, wherever they buy — an off-site
		// seller or the door. Only capacity is ours to enforce, so only capacity
		// is tied to platform ticketing.
		it('keeps a display price when ticketing is disabled', async () => {
			await create({
				...baseParams,
				ticketingEnabled: false,
				ticketPrice: 1800,
				ticketQuantity: 50
			});

			expect(lastSaleSet).toEqual({ ticketPrice: 1800 });
		});

		it('rejects a zero or negative display price', async () => {
			await expect(
				create({ ...baseParams, ticketingEnabled: false, ticketPrice: 0 })
			).rejects.toThrow(EventValidationError);
		});

		it('throws when ticketing is enabled but price is missing', async () => {
			await expect(create({ ...baseParams, ticketingEnabled: true })).rejects.toThrow(
				EventValidationError
			);
		});

		it('throws when ticketing is enabled but price is zero', async () => {
			await expect(
				create({ ...baseParams, ticketingEnabled: true, ticketPrice: 0 })
			).rejects.toThrow(EventValidationError);
		});

		it('allows null ticketQuantity for unlimited capacity', async () => {
			await create({
				...baseParams,
				ticketingEnabled: true,
				ticketPrice: 1000
			});

			expect(lastSaleSet).toEqual({ ticketingEnabled: true, ticketPrice: 1000 });
		});
	});

	// -----------------------------------------------------------------------
	// publish
	// -----------------------------------------------------------------------

	describe('publish', () => {
		it('publishes a draft event', async () => {
			updateRowCount = 1;
			await expect(publish('evt-1')).resolves.toEqual({ published: true, warnings: [] });
		});

		it('throws when event is not in draft status', async () => {
			updateRowCount = 0;
			// A poster, so the readiness check passes and the status error is what
			// surfaces.
			selectResult = [{ ...mockEventRow, status: 'published', posterKey: 'events/p.jpg' }];

			await expect(publish('evt-1')).rejects.toThrow(EventStateError);
		});

		// -------------------------------------------------------------------
		// Readiness warns, records and allows (#1787, #3271)
		// -------------------------------------------------------------------
		//
		// A listing with no title, start or description is incomplete, not
		// corrupt: under docs/development/conventions.md#workflow-gates that is a
		// warning staff can publish over with a reason, which is audited. It
		// applies to every source, and poster or production status are not checked.

		it('returns the gaps unmoved when they are not acknowledged', async () => {
			selectResult = [{ ...mockEventRow, description: null }];

			const outcome = await publish('evt-1', { checkListing: true });

			expect(outcome).toEqual({ published: false, warnings: ['description'] });
			expect(lastUpdateSet).toBeNull();
			expect(mockRecordAudit).not.toHaveBeenCalled();
		});

		it('names every gap, in the order the Listing tab shows them', async () => {
			selectResult = [{ ...mockEventRow, title: '  ', description: '   ' }];

			const { warnings } = await publish('evt-1', { checkListing: true });

			expect(warnings).toEqual(['title', 'description']);
		});

		it('publishes over acknowledged gaps and records the override with their keys', async () => {
			updateRowCount = 1;
			selectResult = [{ ...mockEventRow, description: null }];

			const outcome = await publish('evt-1', {
				checkListing: true,
				acknowledged: true,
				reason: 'Copy is coming from the band'
			});

			expect(outcome.published).toBe(true);
			expect(lastUpdateSet).toMatchObject({ status: 'published' });
			expect(mockRecordAudit).toHaveBeenCalledWith(
				expect.objectContaining({
					action: 'event.published_over_warnings',
					subject: expect.objectContaining({ type: 'event', id: 'evt-1' }),
					details: { warnings: ['description'], reason: 'Copy is coming from the band' }
				})
			);
		});

		it('refuses an acknowledged publish with no reason, so the log says why', async () => {
			selectResult = [{ ...mockEventRow, description: null }];

			await expect(
				publish('evt-1', { checkListing: true, acknowledged: true, reason: '  ' })
			).rejects.toThrow(PublishReasonRequiredError);
			expect(lastUpdateSet).toBeNull();
		});

		it('publishes a poster-less CMC show with all three fields, with nothing to record', async () => {
			updateRowCount = 1;
			selectResult = [
				{ ...mockEventRow, source: 'cmc', posterKey: null, productionStatus: 'draft' }
			];

			await expect(publish('evt-1', { checkListing: true })).resolves.toEqual({
				published: true,
				warnings: []
			});
			expect(mockRecordAudit).not.toHaveBeenCalled();
		});

		it('does not check the fields for a caller that cannot acknowledge a warning', async () => {
			updateRowCount = 1;
			selectResult = [{ ...mockEventRow, source: 'community', description: null }];

			await expect(publish('evt-1')).resolves.toEqual({ published: true, warnings: [] });
			expect(mockRecordAudit).not.toHaveBeenCalled();
		});

		it('holds a community listing to the same three fields', async () => {
			selectResult = [{ ...mockEventRow, source: 'community', description: null }];

			await expect(publish('evt-1', { checkListing: true })).resolves.toEqual({
				published: false,
				warnings: ['description']
			});
		});

		it('throws when event does not exist', async () => {
			updateRowCount = 0;
			selectResult = [];

			await expect(publish('evt-999')).rejects.toThrow(EventNotFoundError);
		});

		// -------------------------------------------------------------------
		// Republish after a takedown
		// -------------------------------------------------------------------
		//
		// A takedown moves the poster into R2_PRIVATE, so republishing is no
		// longer a no-op: the bytes have to come back out or the listing goes
		// live with a poster nothing can fetch.

		const WITHHELD = 'events/posters/withheld/evt-1-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg';
		const freshPublicKey = expect.stringMatching(/^events\/posters\/evt-1-[0-9a-f]{8}\.jpg$/);

		it('copies a withheld poster back into the public bucket', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft', posterKey: WITHHELD }];

			await publish('evt-1');

			expect(copyFromPrivate).toHaveBeenCalledWith(WITHHELD, freshPublicKey);
			// A fresh key, never the one the takedown deleted: a URL that was public
			// before must not come back to life.
			expect(copyFromPrivate).not.toHaveBeenCalledWith(WITHHELD, WITHHELD);
		});

		it('re-points the listing at the restored public key', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft', posterKey: WITHHELD }];

			await publish('evt-1');

			expect(replaceSlot).toHaveBeenCalledWith(
				expect.objectContaining({
					attachableType: 'event_listing',
					attachableId: 'evt-1',
					slot: 'poster',
					key: freshPublicKey
				})
			);
		});

		/**
		 * The invariant from the takedown, in reverse. The bytes are at the public
		 * key and the row names it before the private copy is deleted, so the last
		 * copy can never be the one that goes.
		 */
		it('deletes the private copy only after the row names the public one', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft', posterKey: WITHHELD }];

			await publish('evt-1');

			expect(deletePrivateObject).toHaveBeenCalledWith(WITHHELD);
			expect(vi.mocked(replaceSlot).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(deletePrivateObject).mock.invocationCallOrder[0]
			);
			expect(vi.mocked(copyFromPrivate).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(deletePrivateObject).mock.invocationCallOrder[0]
			);
		});

		/**
		 * The regression this whole path exists to prevent: silently publishing a
		 * listing whose poster 404s. A missing private object fails the publish
		 * instead, leaving the listing down where an appeal can be re-run.
		 */
		it('refuses to publish when the copy back fails', async () => {
			vi.mocked(copyFromPrivate).mockResolvedValueOnce(null);
			selectResult = [{ ...mockEventRow, status: 'draft', posterKey: WITHHELD }];

			await expect(publish('evt-1')).rejects.toThrow(PosterRestoreError);
			expect(replaceSlot).not.toHaveBeenCalled();
			expect(deletePrivateObject).not.toHaveBeenCalled();
		});

		it('leaves an ordinary poster in the public bucket alone', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft', posterKey: 'events/posters/evt-1.jpg' }];

			await publish('evt-1');

			expect(copyFromPrivate).not.toHaveBeenCalled();
			expect(replaceSlot).not.toHaveBeenCalled();
		});

		// A status the update below would refuse. Restoring for it would put the
		// bytes back in the public bucket for a listing that stays down.
		it('restores nothing for a listing it cannot publish', async () => {
			updateRowCount = 0;
			selectResult = [{ ...mockEventRow, status: 'published', posterKey: WITHHELD }];

			await expect(publish('evt-1')).rejects.toThrow(EventStateError);
			expect(copyFromPrivate).not.toHaveBeenCalled();
		});

		// The bytes are already public and the row names them; a private leftover
		// is the sweep's problem, not a reason to fail somebody's appeal.
		it('publishes even when the private copy cannot be deleted', async () => {
			vi.mocked(deletePrivateObject).mockRejectedValueOnce(new Error('R2 down'));
			selectResult = [{ ...mockEventRow, status: 'draft', posterKey: WITHHELD }];

			await expect(publish('evt-1')).resolves.toMatchObject({ published: true });
		});

		it('leaves the private copy alone when something still references it', async () => {
			vi.mocked(isKeyReferenced).mockResolvedValueOnce(true);
			selectResult = [{ ...mockEventRow, status: 'draft', posterKey: WITHHELD }];

			await publish('evt-1');

			expect(deletePrivateObject).not.toHaveBeenCalled();
		});
	});

	// -----------------------------------------------------------------------
	// cancel
	// -----------------------------------------------------------------------

	describe('cancel', () => {
		it('cancels an event without reservation', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft' }];

			await cancel('evt-1', 'staff-1');

			expect(cancelReservation).not.toHaveBeenCalled();
			expect(deleteObject).not.toHaveBeenCalled();
		});

		it('cancels linked reservation when present', async () => {
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: 'res-1' }];

			await cancel('evt-1', 'staff-1');

			// Explicitly staff, even when the staffer created the booking (#1690).
			expect(cancelReservation).toHaveBeenCalledWith('res-1', 'staff-1', 'Event cancelled', {
				staffOverride: true,
				actor: 'staff',
				actorUserId: 'staff-1'
			});
		});

		// Without this the productions index would show a `confirmed` production
		// against a cancelled show — the status column lying on the day it shipped.
		it('pulls the production back with the listing', async () => {
			selectResult = [{ ...mockEventRow, status: 'published' }];

			await cancel('evt-1', 'staff-1');

			// The canceller travels with it, so Production is told who cancelled (#1675).
			expect(mockCancelProductions).toHaveBeenCalledWith('evt-1', 'staff-1', []);
		});

		it('calls off the show’s crew shifts, naming who cancelled it (#1705)', async () => {
			selectResult = [{ ...mockEventRow, status: 'published' }];

			await cancel('evt-1', 'staff-1');

			expect(mockCancelShifts).toHaveBeenCalledWith('evt-1', 'staff-1');
		});

		it('still cancels the show when the shift cascade fails', async () => {
			selectResult = [{ ...mockEventRow, status: 'published' }];
			mockCancelShifts.mockRejectedValueOnce(new Error('D1 down'));

			await expect(cancel('evt-1', 'staff-1')).resolves.toBeUndefined();
		});

		it('keeps the poster: a cancelled listing still shows on the calendar (#2180)', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft', posterKey: 'events/posters/evt-1.jpg' }];

			await cancel('evt-1', 'staff-1');

			expect(detachSlot).not.toHaveBeenCalled();
			expect(deleteObject).not.toHaveBeenCalled();
		});

		it('throws when event is already cancelled', async () => {
			selectResult = [{ ...mockEventRow, status: 'cancelled' }];

			await expect(cancel('evt-1', 'staff-1')).rejects.toThrow(EventStateError);
		});

		it('ignores error if linked reservation is already cancelled', async () => {
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: 'res-1' }];
			vi.mocked(cancelReservation).mockRejectedValueOnce(new Error('Cannot cancel'));

			// Should not throw — error from cancelReservation is caught
			await expect(cancel('evt-1', 'staff-1')).resolves.toBeUndefined();
		});

		it('voids live tickets and notifies holders without promising automatic refunds', async () => {
			const holder = { attendeeName: 'Ana', attendeeEmail: 'ana@example.com', userId: 'u-1' };
			selectResultQueue = [
				[{ ...mockEventRow, status: 'published' }], // getById
				[holder] // ticket holders (valid/pending)
			];

			await cancel('evt-1', 'staff-1');

			// The last update is the ticket sweep: valid/pending → cancelled.
			expect(lastUpdateSet?.status).toBe('cancelled');

			// Flush the fire-and-forget notification.
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(mockEmit).toHaveBeenCalledWith(
				'event.cancelled',
				expect.objectContaining({
					eventId: 'evt-1',
					ticketHolders: [{ attendeeName: 'Ana', attendeeEmail: 'ana@example.com', userId: 'u-1' }],
					refundNote: expect.not.stringContaining('automatically')
				})
			);
		});

		it('emits event.cancelled with no ticket holders when nothing was sold', async () => {
			selectResultQueue = [
				[{ ...mockEventRow, status: 'published' }], // getById
				[] // ticket holders — none
			];

			await cancel('evt-1', 'staff-1');

			// Flush the fire-and-forget notification.
			await new Promise((resolve) => setTimeout(resolve, 0));

			const cancelledEmits = mockEmit.mock.calls.filter(([name]) => name === 'event.cancelled');
			expect(cancelledEmits).toHaveLength(1);
			expect(cancelledEmits[0][1]).toMatchObject({
				eventId: 'evt-1',
				eventTitle: 'Open Mic Night',
				ticketHolders: []
			});
		});
	});

	// -----------------------------------------------------------------------
	// checkRebookNeeded
	// -----------------------------------------------------------------------

	describe('checkRebookNeeded', () => {
		const resRow = {
			id: 'res-1',
			startsAt: new Date('2025-07-15T01:00:00Z'),
			endsAt: new Date('2025-07-15T06:00:00Z')
		};

		it('returns not needed when event has no reservation', async () => {
			// getById returns event with no reservationId
			selectResult = [{ ...mockEventRow, reservationId: null }];

			const result = await checkRebookNeeded(
				'evt-1',
				new Date('2025-07-15T02:00:00Z'),
				new Date('2025-07-15T05:00:00Z')
			);

			expect(result.needed).toBe(false);
			expect(result.currentReservation).toBeNull();
		});

		it('returns not needed when new times fit within reservation', async () => {
			// First select: getById (event), second select: reservation row
			selectResultQueue = [[{ ...mockEventRow, reservationId: 'res-1' }], [resRow]];

			const result = await checkRebookNeeded(
				'evt-1',
				new Date('2025-07-15T02:00:00Z'), // within 01:00-06:00
				new Date('2025-07-15T05:00:00Z')
			);

			expect(result.needed).toBe(false);
		});

		it('returns needed when event starts earlier than reservation', async () => {
			selectResultQueue = [[{ ...mockEventRow, reservationId: 'res-1' }], [resRow]];

			const result = await checkRebookNeeded(
				'evt-1',
				new Date('2025-07-15T00:30:00Z'), // before 01:00
				new Date('2025-07-15T05:00:00Z')
			);

			expect(result.needed).toBe(true);
			expect(result.reason).toContain('starts earlier');
		});

		it('returns needed when event ends later than reservation', async () => {
			selectResultQueue = [[{ ...mockEventRow, reservationId: 'res-1' }], [resRow]];

			const result = await checkRebookNeeded(
				'evt-1',
				new Date('2025-07-15T02:00:00Z'),
				new Date('2025-07-15T07:00:00Z') // after 06:00
			);

			expect(result.needed).toBe(true);
			expect(result.reason).toContain('ends later');
		});

		it('returns needed with both reasons when extending both directions', async () => {
			selectResultQueue = [[{ ...mockEventRow, reservationId: 'res-1' }], [resRow]];

			const result = await checkRebookNeeded(
				'evt-1',
				new Date('2025-07-15T00:00:00Z'),
				new Date('2025-07-15T08:00:00Z')
			);

			expect(result.needed).toBe(true);
			expect(result.reason).toContain('starts earlier');
			expect(result.reason).toContain('ends later');
		});

		it('returns not needed when times match exactly', async () => {
			selectResultQueue = [[{ ...mockEventRow, reservationId: 'res-1' }], [resRow]];

			const result = await checkRebookNeeded(
				'evt-1',
				new Date('2025-07-15T01:00:00Z'),
				new Date('2025-07-15T06:00:00Z')
			);

			expect(result.needed).toBe(false);
		});
	});

	// -----------------------------------------------------------------------
	// update with rebook
	// -----------------------------------------------------------------------

	describe('update with rebook', () => {
		// Rebooking used to cancel the hold and create a replacement. The
		// replacement carried no `lock_code`, and the only thing that mints one is
		// a cron that has already run by the afternoon — so re-timing a show on the
		// day it happens left nobody with a door code. Moving the window on the row
		// that already has the code is the whole fix.
		it('moves the existing reservation window instead of replacing the row', async () => {
			// getById for the update call
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: 'res-1' }];

			await update('evt-1', {
				startsAt: new Date('2025-07-15T00:00:00Z'),
				endsAt: new Date('2025-07-15T07:00:00Z'),
				rebook: {
					userId: 'staff-1',
					reservationStartsAt: new Date('2025-07-15T00:00:00Z'),
					reservationEndsAt: new Date('2025-07-15T07:00:00Z'),
					overrideConflicts: false
				}
			});

			expect(adjustWindow).toHaveBeenCalledWith(
				'res-1',
				new Date('2025-07-15T00:00:00Z'),
				new Date('2025-07-15T07:00:00Z'),
				{ overrideConflicts: false }
			);
			expect(cancelReservation).not.toHaveBeenCalled();
			expect(staffCreate).not.toHaveBeenCalled();
			// Same row, so the event keeps pointing where it pointed.
			expect(lastUpdateSet?.reservationId).toBeUndefined();
		});

		// The regression that motivated adjustWindow: same day, code already
		// provisioned. The lock's temporary user still pins the OLD window, so the
		// door has to be re-synced — with the same code, because staff have already
		// been told what it is.
		it('re-syncs lock access when a show is re-timed on the day it runs', async () => {
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: 'res-1' }];

			await update('evt-1', {
				rebook: {
					userId: 'staff-1',
					reservationStartsAt: new Date('2025-07-15T01:00:00Z'),
					reservationEndsAt: new Date('2025-07-15T08:00:00Z'),
					overrideConflicts: false
				}
			});

			expect(mockSyncAccessWindow).toHaveBeenCalledWith(
				'res-1',
				new Date('2025-07-15T02:00:00Z'),
				new Date('2025-07-15T05:00:00Z')
			);
		});

		// A lock outage must not fail the re-time. The room booking is the
		// authoritative record; the door code is a convenience derived from it.
		it('still re-times the event when the lock is unreachable', async () => {
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: 'res-1' }];
			mockSyncAccessWindow.mockRejectedValueOnce(new Error('lock offline'));

			await expect(
				update('evt-1', {
					title: 'New Title',
					rebook: {
						userId: 'staff-1',
						reservationStartsAt: new Date('2025-07-15T01:00:00Z'),
						reservationEndsAt: new Date('2025-07-15T08:00:00Z'),
						overrideConflicts: false
					}
				})
			).resolves.toBeDefined();

			expect(lastUpdateSet?.title).toBe('New Title');
		});

		// A draft event's space is held the same way a published one's is. Booking
		// it as `scheduled` made it look like an uncommitted member booking, and
		// publish() never confirms it, so the unconfirmed sweep released the room.
		it('creates a confirmed reservation for draft events too', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft', reservationId: null }];

			await update('evt-1', {
				rebook: {
					userId: 'staff-1',
					reservationStartsAt: new Date('2025-07-15T00:00:00Z'),
					reservationEndsAt: new Date('2025-07-15T07:00:00Z'),
					overrideConflicts: true
				}
			});

			expect(staffCreate).toHaveBeenCalledWith(expect.objectContaining({ status: 'confirmed' }));
			expect(recordConflictOverride).toHaveBeenCalledWith(
				'res-1',
				'hold',
				new Date('2025-07-15T00:00:00Z'),
				new Date('2025-07-15T07:00:00Z')
			);
		});

		it('records no override when the first hold is not overriding', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft', reservationId: null }];

			await update('evt-1', {
				rebook: {
					userId: 'staff-1',
					reservationStartsAt: new Date('2025-07-15T00:00:00Z'),
					reservationEndsAt: new Date('2025-07-15T07:00:00Z'),
					overrideConflicts: false
				}
			});

			expect(recordConflictOverride).not.toHaveBeenCalled();
		});

		// The conflict check for an existing hold lives in adjustWindow, which
		// excludes the reservation from its own comparison. This asserts the
		// rejection reaches the caller rather than being swallowed here.
		it('throws on conflict when override is false', async () => {
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: 'res-1' }];
			vi.mocked(adjustWindow).mockRejectedValueOnce(new ReservationConflictError());

			await expect(
				update('evt-1', {
					rebook: {
						userId: 'staff-1',
						reservationStartsAt: new Date('2025-07-15T00:00:00Z'),
						reservationEndsAt: new Date('2025-07-15T07:00:00Z'),
						overrideConflicts: false
					}
				})
			).rejects.toThrow(ReservationConflictError);
		});

		// The create branch has no reservation to defer to, so it checks for itself.
		it('throws on conflict when booking a first hold', async () => {
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: null }];
			vi.mocked(hasConflict).mockResolvedValueOnce(true);

			await expect(
				update('evt-1', {
					rebook: {
						userId: 'staff-1',
						reservationStartsAt: new Date('2025-07-15T00:00:00Z'),
						reservationEndsAt: new Date('2025-07-15T07:00:00Z'),
						overrideConflicts: false
					}
				})
			).rejects.toThrow(ReservationConflictError);

			expect(staffCreate).not.toHaveBeenCalled();
		});

		it('skips conflict check when override is true', async () => {
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: 'res-1' }];

			await update('evt-1', {
				rebook: {
					userId: 'staff-1',
					reservationStartsAt: new Date('2025-07-15T00:00:00Z'),
					reservationEndsAt: new Date('2025-07-15T07:00:00Z'),
					overrideConflicts: true
				}
			});

			// event-service does not run the check itself; adjustWindow is told not
			// to either, so the override survives the hand-off.
			expect(hasConflict).not.toHaveBeenCalled();
			expect(adjustWindow).toHaveBeenCalledWith('res-1', expect.any(Date), expect.any(Date), {
				overrideConflicts: true
			});
		});

		// This used to assert the opposite — that an event without a reservation was
		// left alone. That silence was the bug: an event created without a hold had
		// no way to acquire one, so a calendar of reservation-less events piled up
		// with nothing in the app able to repair them.
		it('books the space for an event that has none', async () => {
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: null }];

			await update('evt-1', {
				title: 'New Title',
				rebook: {
					userId: 'staff-1',
					reservationStartsAt: new Date('2025-07-15T00:00:00Z'),
					reservationEndsAt: new Date('2025-07-15T07:00:00Z'),
					overrideConflicts: false
				}
			});

			// Nothing to release — this is an add, not a replace.
			expect(cancelReservation).not.toHaveBeenCalled();
			// No production and no group: the listing holds the room itself, and
			// holding it opens no production (#2004).
			expect(staffCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					bookerType: 'event_listing',
					bookerId: 'evt-1',
					status: 'confirmed'
				})
			);
			expect(mockCreateProduction).not.toHaveBeenCalled();
			expect(lastUpdateSet?.reservationId).toBe('res-1');
		});

		// The conflict check used to run *after* the cancellation, so a rejected
		// window released the room and left the event pointing at a cancelled
		// reservation, with nothing re-created and no compensating write. Nothing
		// is released any more, but the guarantee is still worth holding.
		it('leaves the existing hold intact when the new window conflicts', async () => {
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: 'res-1' }];
			vi.mocked(adjustWindow).mockRejectedValueOnce(new ReservationConflictError());

			await expect(
				update('evt-1', {
					rebook: {
						userId: 'staff-1',
						reservationStartsAt: new Date('2025-07-15T00:00:00Z'),
						reservationEndsAt: new Date('2025-07-15T07:00:00Z'),
						overrideConflicts: false
					}
				})
			).rejects.toThrow(ReservationConflictError);

			expect(cancelReservation).not.toHaveBeenCalled();
			expect(staffCreate).not.toHaveBeenCalled();
			expect(mockSyncAccessWindow).not.toHaveBeenCalled();
		});

		// An event must not collide with its own hold when it is only being
		// re-timed. The exclusion is adjustWindow's job now; what this asserts is
		// that the reservation id reaches it at all.
		it('hands the existing reservation id to adjustWindow', async () => {
			selectResult = [{ ...mockEventRow, status: 'published', reservationId: 'res-1' }];

			await update('evt-1', {
				rebook: {
					userId: 'staff-1',
					reservationStartsAt: new Date('2025-07-15T00:00:00Z'),
					reservationEndsAt: new Date('2025-07-15T07:00:00Z'),
					overrideConflicts: false
				}
			});

			expect(adjustWindow).toHaveBeenCalledWith(
				'res-1',
				expect.any(Date),
				expect.any(Date),
				expect.anything()
			);
			expect(hasConflict).not.toHaveBeenCalled();
		});
	});

	// -----------------------------------------------------------------------
	// update ticketing fields
	// -----------------------------------------------------------------------

	// -----------------------------------------------------------------------
	// listAll — the productions index reads through this
	// -----------------------------------------------------------------------

	describe('listAll', () => {
		function joinedTables() {
			return selectChainCalls
				.filter((c) => c.method === 'leftJoin')
				.map((c) => {
					const t = c.args[0] as { _: { name?: string } } & Record<symbol, unknown>;
					return (t as any)[Symbol.for('drizzle:Name')] ?? t?._?.name;
				});
		}
		function whereParams() {
			const call = selectChainCalls.find((c) => c.method === 'where');
			return new SQLiteSyncDialect().sqlToQuery(call!.args[0] as any).params;
		}

		// One query, three left joins, all 1:1 — the venue by its FK and the
		// production by uq_production_event — so the row set does not fan out and
		// the count query stays single-table over the same predicate.
		it('joins the venue and the production without fanning the rows out', async () => {
			await listAll({ source: 'cmc' });

			expect(joinedTables()).toEqual(expect.arrayContaining(['venue', 'production']));
		});

		it('folds the venue and date filters into the same predicate as the count', async () => {
			await listAll({
				source: 'cmc',
				venueId: 'ven-1',
				from: new Date('2026-09-01T00:00:00Z'),
				to: new Date('2026-09-30T23:59:00Z')
			});

			const wheres = selectChainCalls.filter((c) => c.method === 'where');
			// dataQ and countQ both get one, and they are the same predicate.
			expect(wheres).toHaveLength(2);
			const render = (c: (typeof wheres)[number]) =>
				new SQLiteSyncDialect().sqlToQuery(c.args[0] as any).params;
			expect(render(wheres[0])).toEqual(render(wheres[1]));
			expect(whereParams()).toContain('ven-1');
		});

		// The Events list's Productions view filters by the production's status (#2766).
		it('filters by production status in the shared predicate', async () => {
			await listAll({ source: 'cmc', productionStatus: 'offered' });

			const wheres = selectChainCalls.filter((c) => c.method === 'where');
			const sql = new SQLiteSyncDialect().sqlToQuery(wheres[1].args[0] as any);
			expect(sql.sql).toContain('"p"."status"');
			expect(sql.params).toContain('offered');
		});

		// A member's private working copy is not a staff browsing surface, and the
		// new filters must not have displaced the exclusion that says so.
		it('still holds back community drafts', async () => {
			await listAll({ venueId: 'ven-1' });

			const params = whereParams();
			expect(params).toContain('community');
			expect(params).toContain('draft');
		});
	});

	// #974: requestableActs filters on event_band.directoryEntryId, whose only
	// writer sets it from the group a lineup editor picked — so an act typed onto
	// a bill by name could never be asked for a rider.
	describe('listCreditInDirectory', () => {
		it('mints an external act for an unlisted credit and links it', async () => {
			selectResultQueue = [[{ id: 'eb-1', name: 'Willamette Static', entryId: null }]];
			vi.mocked(createExternalAct).mockResolvedValueOnce('entry-9');

			const id = await listCreditInDirectory('eb-1');

			expect(id).toBe('entry-9');
			expect(createExternalAct).toHaveBeenCalledWith({ name: 'Willamette Static' });
			expect(lastUpdateSet).toEqual({ directoryEntryId: 'entry-9' });
		});

		it('returns the existing entry rather than minting a second one', async () => {
			selectResultQueue = [[{ id: 'eb-1', name: 'Sun Kissed', entryId: 'entry-3' }]];
			vi.mocked(createExternalAct).mockClear();

			expect(await listCreditInDirectory('eb-1')).toBe('entry-3');
			expect(createExternalAct).not.toHaveBeenCalled();
		});

		it('refuses a credit that does not exist', async () => {
			selectResultQueue = [[]];

			await expect(listCreditInDirectory('nope')).rejects.toThrow(EventNotFoundError);
		});
	});

	describe('unpublishWithNotice', () => {
		const publishedBandEvent = {
			id: 'evt-1',
			title: 'Loud Show',
			status: 'published',
			source: 'band',
			groupId: 'band-1',
			bandName: 'The Squares'
		};

		it('unpublishes a band event and notifies its admins', async () => {
			selectResultQueue = [
				[publishedBandEvent], // event + band lookup
				[{ ...mockEventRow, status: 'published' }], // getById inside unpublish()
				[{ bandId: 'band-1' }], // confirmed lineup
				[{ id: 'u9', name: 'Admin', email: 'admin@example.com' }] // band admins
			];

			await unpublishWithNotice('evt-1', { notes: 'Poster violated guidelines' });

			expect(lastUpdateSet).toMatchObject({ status: 'draft', publishedAt: null });
			await Promise.resolve();
			await Promise.resolve();
			expect(mockEmit).toHaveBeenCalledWith(
				'event.unpublished_by_staff',
				expect.objectContaining({
					eventId: 'evt-1',
					eventTitle: 'Loud Show',
					bandId: 'band-1',
					bandName: 'The Squares',
					notes: 'Poster violated guidelines',
					bandAdmins: [{ userId: 'u9', userName: 'Admin', userEmail: 'admin@example.com' }]
				})
			);
		});

		it('notifies every confirmed band on the bill, not just the owner', async () => {
			selectResultQueue = [
				[publishedBandEvent],
				[{ ...mockEventRow, status: 'published' }],
				// A two-band bill: the owner plus a confirmed support act.
				[{ bandId: 'band-1' }, { bandId: 'band-2' }],
				[
					{ id: 'u9', name: 'Admin', email: 'admin@example.com' },
					{ id: 'u10', name: 'Support Admin', email: 'support@example.com' }
				]
			];

			await unpublishWithNotice('evt-1');

			await Promise.resolve();
			await Promise.resolve();
			expect(mockEmit).toHaveBeenCalledWith(
				'event.unpublished_by_staff',
				expect.objectContaining({
					bandAdmins: [
						{ userId: 'u9', userName: 'Admin', userEmail: 'admin@example.com' },
						{ userId: 'u10', userName: 'Support Admin', userEmail: 'support@example.com' }
					]
				})
			);
		});

		it('is a no-op when the event is already off the guide', async () => {
			selectResultQueue = [[{ ...publishedBandEvent, status: 'draft' }]];

			await unpublishWithNotice('evt-1');

			expect(lastUpdateSet).toBeNull();
			await Promise.resolve();
			expect(mockEmit).not.toHaveBeenCalled();
		});

		it('notifies nobody for a CMC event', async () => {
			selectResultQueue = [
				[{ ...publishedBandEvent, source: 'cmc', groupId: null, bandName: null }],
				[{ ...mockEventRow, status: 'published' }]
			];

			await unpublishWithNotice('evt-1');

			expect(lastUpdateSet).toMatchObject({ status: 'draft' });
			await Promise.resolve();
			await Promise.resolve();
			expect(mockEmit).not.toHaveBeenCalled();
		});

		// -------------------------------------------------------------------
		// Community listings
		// -------------------------------------------------------------------
		//
		// Posters are served straight from R2 and that URL consults nothing — not
		// status, not source. So for a community listing this path has to move the
		// bytes out of the public bucket, not just drop the row off the guide: it
		// is the advertised kill switch, and an image is the riskiest thing on the
		// page.

		const publishedCommunityListing = {
			id: 'evt-1',
			title: 'Basement show',
			status: 'published',
			source: 'community',
			bandId: null,
			bandName: null,
			posterKey: 'events/posters/evt-1.jpg',
			createdByUserId: 'member-1'
		};

		// #1421: a takedown outside the flag queue still leaves the member a report to appeal.
		it('files a staff_action report before a staffer pulls a community listing directly', async () => {
			mockFileStaffAction.mockClear();
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1', { notes: 'No venue given', staffActionBy: 'staff-1' });

			expect(mockFileStaffAction).toHaveBeenCalledWith({
				entityType: 'event',
				entityId: 'evt-1',
				staffId: 'staff-1',
				reason: 'No venue given'
			});
			expect(lastUpdateSet).toMatchObject({ reviewNotes: 'No venue given' });
		});

		it('leaves the listing up when the staff_action report cannot be filed', async () => {
			mockFileStaffAction.mockRejectedValueOnce(new Error('reason required'));
			selectResultQueue = [[publishedCommunityListing]];

			await expect(unpublishWithNotice('evt-1', { staffActionBy: 'staff-1' })).rejects.toThrow(
				'reason required'
			);
			expect(lastUpdateSet).toBeNull();
		});

		it('files nothing from the flag queue, which already has its upheld report', async () => {
			mockFileStaffAction.mockClear();
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1', { notes: 'No venue given' });

			expect(mockFileStaffAction).not.toHaveBeenCalled();
		});

		it('files nothing for a CMC event pulled by staff, which no member can appeal', async () => {
			mockFileStaffAction.mockClear();
			selectResultQueue = [
				[{ ...publishedBandEvent, source: 'cmc', groupId: null, bandName: null }],
				[{ ...mockEventRow, status: 'published' }]
			];

			await unpublishWithNotice('evt-1', { staffActionBy: 'staff-1' });

			expect(mockFileStaffAction).not.toHaveBeenCalled();
		});

		// The poster has to stop being fetchable — that is the whole control — but
		// a takedown is a moderation decision, not a reason to destroy the member's
		// artwork. Moving the bytes to the private bucket and deleting the public
		// object satisfies the first without the second.
		it('moves a community listing’s poster into the private bucket', async () => {
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1', { notes: 'No venue given' });

			const withheldKey = expect.stringMatching(
				/^events\/posters\/withheld\/evt-1-[0-9a-f-]{36}\.jpg$/
			);
			expect(copyToPrivate).toHaveBeenCalledWith('events/posters/evt-1.jpg', withheldKey);
			// The attachment names the withheld key; there is no mirror column
			// left to also carry it (#808).
			expect(replaceSlot).toHaveBeenCalledWith(
				expect.objectContaining({
					attachableType: 'event_listing',
					attachableId: 'evt-1',
					slot: 'poster',
					key: withheldKey
				})
			);
			expect(lastUpdateSet).toMatchObject({
				reviewNotes: 'No venue given'
			});
		});

		/**
		 * The exposure #771 is about. A withheld copy in the *public* bucket is
		 * unreachable in practice — unguessable, unlinked — and still fetchable by
		 * anyone holding the key from a log, a cache or a referrer. Nothing this
		 * path writes may land in the public bucket.
		 */
		it('puts the withheld bytes in the private bucket and nothing in the public one', async () => {
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1');

			expect(copyToPrivate).toHaveBeenCalledTimes(1);
			// The public bucket is written to nowhere on this path — only deleted from.
			expect(uploadFile).not.toHaveBeenCalled();
		});

		/**
		 * The ordering that survives the move to two buckets, and matters more for
		 * it: the private copy exists and the row names it before the public
		 * original is deleted, so a failed copy can never cost the last copy.
		 */
		it('writes the private copy before deleting the public original', async () => {
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1');

			expect(vi.mocked(copyToPrivate).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(deleteObject).mock.invocationCallOrder[0]
			);
			expect(vi.mocked(replaceSlot).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(deleteObject).mock.invocationCallOrder[0]
			);
		});

		it('deletes nothing when the copy into the private bucket fails', async () => {
			vi.mocked(copyToPrivate).mockRejectedValueOnce(new Error('R2 down'));
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1');

			expect(deleteObject).not.toHaveBeenCalled();
		});

		// The regression this pins: detaching alone left the old URL serving the
		// poster until the next daily sweep. A takedown is deliberate, so the
		// grace window that exists to undo an accidental detach does not apply.
		it('deletes the old object with the takedown rather than leaving it to the sweep', async () => {
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1', { notes: 'No venue given' });

			expect(isKeyReferenced).toHaveBeenCalledWith('events/posters/evt-1.jpg');
			expect(deleteObject).toHaveBeenCalledWith('events/posters/evt-1.jpg');
		});

		// Reinstatement: republishing has to bring the poster back, so the copy the
		// listing now points at is the one thing that must survive a takedown.
		it('keeps the withheld copy the listing was re-pointed at', async () => {
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1');

			// Read off the attachment, which is the only record of it now.
			const withheld = vi.mocked(replaceSlot).mock.calls[0][0].key;
			expect(withheld).toMatch(/^events\/posters\/withheld\//);
			expect(deleteObject).not.toHaveBeenCalledWith(withheld);
			expect(vi.mocked(deleteObject).mock.calls).toEqual([['events/posters/evt-1.jpg']]);
		});

		// The sweep still owns the case this request cannot decide: a recurring
		// occurrence sharing the object, or a listing whose column still names it.
		it('leaves the old object alone when something still references it', async () => {
			vi.mocked(isKeyReferenced).mockResolvedValueOnce(true);
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1');

			expect(deleteObject).not.toHaveBeenCalled();
		});

		// The `media` row is deliberately left behind, so a failed delete is
		// retried by the sweep rather than stranding the object with no record.
		it('completes the takedown when the delete fails', async () => {
			vi.mocked(deleteObject).mockRejectedValueOnce(new Error('R2 down'));
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1', { notes: 'No venue given' });

			expect(lastUpdateSet).toMatchObject({ reviewNotes: 'No venue given' });
			await Promise.resolve();
			await Promise.resolve();
			expect(mockEmit).toHaveBeenCalledWith(
				'community_event.unpublished',
				expect.objectContaining({ eventId: 'evt-1' })
			);
		});

		// Enforcement must not destroy member data: killing the URL is the goal,
		// erasing what was taken down or who did it is not. The listing, its staff
		// note and its flag all have to survive an appeal.
		it('deletes no row — the listing and its record survive the takedown', async () => {
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1', { notes: 'No venue given' });

			expect(eventDelete).not.toHaveBeenCalled();
			expect(lastUpdateSet).toMatchObject({ reviewNotes: 'No venue given' });
		});

		it('deletes nothing when there were no bytes to preserve', async () => {
			vi.mocked(copyToPrivate).mockResolvedValueOnce(null);
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1', { notes: 'No venue given' });

			// The detach below is what takes the poster off the page; the object
			// itself is already gone, so there is nothing to delete.
			expect(deleteObject).not.toHaveBeenCalled();
		});

		// The attachment half of the assertion above. Reads resolve the poster
		// through `media_attachment`, so a takedown that nulled only the mirror
		// column would leave the withheld image on the page.
		it('detaches the poster slot when the bytes could not be withheld', async () => {
			vi.mocked(copyToPrivate).mockResolvedValueOnce(null);
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1', { notes: 'No venue given' });

			expect(detachSlot).toHaveBeenCalledWith('event_listing', 'evt-1', 'poster');
		});

		it('re-points the slot rather than detaching it when the copy succeeds', async () => {
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1', { notes: 'No venue given' });

			// `replaceSlot` already detaches; a second detach would drop the withheld
			// poster the appeal in `publish()` exists to restore.
			expect(replaceSlot).toHaveBeenCalled();
			expect(detachSlot).not.toHaveBeenCalled();
		});

		// Same principle one column over: a takedown with no note used to write
		// `reviewNotes: null`, wiping whatever reason was already on the row.
		it('leaves an existing reviewNotes alone when no note is given', async () => {
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1');

			expect(lastUpdateSet).not.toHaveProperty('reviewNotes');
		});

		it('notifies the member who posted it, with the staff note', async () => {
			selectResultQueue = [
				[publishedCommunityListing],
				[{ ...mockEventRow, status: 'published' }],
				[{ name: 'Ada', email: 'ada@example.com' }]
			];

			await unpublishWithNotice('evt-1', { notes: 'No venue given' });

			await Promise.resolve();
			await Promise.resolve();
			expect(mockEmit).toHaveBeenCalledWith(
				'community_event.unpublished',
				expect.objectContaining({
					eventId: 'evt-1',
					submitterUserId: 'member-1',
					submitterEmail: 'ada@example.com',
					notes: 'No venue given'
				})
			);
		});

		it('leaves a band gig’s artwork alone — that takedown is reversible', async () => {
			selectResultQueue = [
				[{ ...publishedBandEvent, posterKey: 'events/posters/evt-1.jpg' }],
				[{ ...mockEventRow, status: 'published' }],
				[{ bandId: 'band-1' }],
				[{ id: 'u9', name: 'Admin', email: 'admin@example.com' }]
			];

			await unpublishWithNotice('evt-1');

			expect(deleteObject).not.toHaveBeenCalled();
		});
	});

	// -----------------------------------------------------------------------
	// remove()
	// -----------------------------------------------------------------------
	//
	// Deleting is for a row that should never have existed. The FKs alone get
	// four things wrong, and each of these pins one of them.

	describe('remove', () => {
		const deletableEvent = {
			...mockEventRow,
			status: 'draft',
			reservationId: 'res-1',
			posterKey: 'events/posters/evt-1.jpg'
		};

		it('refuses once any ticket exists, and says to cancel instead', async () => {
			selectResultQueue = [
				[deletableEvent], // getById
				[{ value: 2 }] // ticket count
			];

			await expect(remove('evt-1', 'staff-1')).rejects.toThrow(EventHasTicketsError);
		});

		it('does not delete anything when it refuses', async () => {
			selectResultQueue = [[deletableEvent], [{ value: 1 }]];

			await expect(remove('evt-1', 'staff-1')).rejects.toThrow();

			expect(eventDelete).not.toHaveBeenCalled();
			expect(deleteObject).not.toHaveBeenCalled();
			expect(cancelReservation).not.toHaveBeenCalled();
		});

		it('refuses a ticket in any status, not just live ones', async () => {
			// Cancelled tickets are still payment records. `cancel()` voids tickets
			// rather than removing them, so a cancelled ticketed event must not
			// become deletable afterwards.
			selectResultQueue = [[{ ...deletableEvent, status: 'cancelled' }], [{ value: 3 }]];

			await expect(remove('evt-1', 'staff-1')).rejects.toThrow(EventHasTicketsError);
		});

		it('cancels the linked reservation rather than deleting it', async () => {
			selectResultQueue = [[deletableEvent], [{ value: 0 }]];

			await remove('evt-1', 'staff-1');

			// Deleting the reservation would leave the room booked (no onDelete rule
			// on event.reservationId), and for a recurring instance the generation
			// job — which dedupes on reservation rows, not events — would quietly
			// recreate the event on its next run.
			// Explicitly staff, even when the staffer created the booking (#1690).
			expect(cancelReservation).toHaveBeenCalledWith('res-1', 'staff-1', 'Event deleted', {
				staffOverride: true,
				actor: 'staff',
				actorUserId: 'staff-1'
			});
		});

		// The delete nulls `work_order.event_id`, so this has to come first.
		it('calls off the crew shifts before deleting the listing (#1705)', async () => {
			selectResultQueue = [[deletableEvent], [{ value: 0 }]];

			await remove('evt-1', 'staff-1');

			expect(mockCancelShifts).toHaveBeenCalledWith('evt-1', 'staff-1');
			expect(mockCancelShifts.mock.invocationCallOrder[0]).toBeLessThan(
				eventDelete.mock.invocationCallOrder[0]
			);
		});

		it('releases the poster rather than deleting it', async () => {
			selectResultQueue = [[deletableEvent], [{ value: 0 }]];

			await remove('evt-1', 'staff-1');

			// This used to delete the object outright, which is what forced every
			// recurring occurrence to carry its own copy. Detaching is what lets
			// them share one, and the sweep reclaims it when the last one goes.
			expect(detachSlot).toHaveBeenCalledWith('event_listing', 'evt-1', 'poster');
			expect(deleteObject).not.toHaveBeenCalled();
		});

		it('deletes the row, and the flags that would dangle', async () => {
			selectResultQueue = [[deletableEvent], [{ value: 0 }]];

			await remove('evt-1', 'staff-1');

			// content_flag is polymorphic with no FK — a surviving report would
			// point at nothing and break the triage queue.
			expect(eventDelete).toHaveBeenCalledTimes(2);
		});

		it('survives a reservation that was already cancelled', async () => {
			selectResultQueue = [[deletableEvent], [{ value: 0 }]];
			vi.mocked(cancelReservation).mockRejectedValueOnce(new Error('Already cancelled'));

			await expect(remove('evt-1', 'staff-1')).resolves.toBeUndefined();
			expect(eventDelete).toHaveBeenCalled();
		});

		it('throws when the event does not exist', async () => {
			selectResultQueue = [[]];

			await expect(remove('evt-1', 'staff-1')).rejects.toThrow(EventNotFoundError);
			expect(eventDelete).not.toHaveBeenCalled();
		});
	});

	// -----------------------------------------------------------------------
	// Public statuses
	// -----------------------------------------------------------------------
	//
	// This is the line between "announced" and "never public". A cancelled show
	// belongs on the guide — the cancellation IS the announcement, and the
	// people who need it are the ones who already had the date. A `rejected`
	// listing is its exact opposite and must never reach these queries.

	describe('public queries', () => {
		it('selects published and cancelled, and nothing else', async () => {
			const { publicEventStatuses } = await import('#lib/server/db/schema/event.js');

			expect([...publicEventStatuses]).toEqual(['published', 'cancelled']);
			expect(publicEventStatuses).not.toContain('rejected');
			expect(publicEventStatuses).not.toContain('draft');
			expect(publicEventStatuses).not.toContain('pending_review');
		});

		it('binds those two statuses into listPublicUpcomingEvents', async () => {
			selectResult = [];
			await listPublicUpcomingEvents(new Date('2026-01-01'), { limit: 20, offset: 0 });

			// The chainable proxy erases the call shape, so assert on the SQL the
			// filter renders to instead.
			const { inArray } = await import('drizzle-orm');
			const { eventListing, publicEventStatuses } = await import('#lib/server/db/schema/event.js');
			const { params } = new SQLiteSyncDialect().sqlToQuery(
				inArray(eventListing.status, [...publicEventStatuses])
			);
			expect(params).toEqual(['published', 'cancelled']);
		});
	});

	// CMC only sells shows CMC produces: the money would otherwise land in CMC's
	// Stripe account with no payout path back to whoever is putting the show on.
	// Neither `createBandEvent` nor `createCommunityEvent` takes ticketing
	// params, so `update()` is the only remaining way a non-CMC row could
	// acquire `ticketingEnabled` — these pin that shut.
	describe('only CMC events can be ticketed', () => {
		const bandEvent = { ...mockEventRow, status: 'draft', source: 'band', groupId: 'band-1' };
		const communityListing = { ...mockEventRow, status: 'draft', source: 'community' };

		it('rejects enabling ticketing on a band event', async () => {
			selectResult = [bandEvent];

			await expect(update('evt-1', { ticketingEnabled: true, ticketPrice: 2000 })).rejects.toThrow(
				EventValidationError
			);
		});

		it('rejects enabling ticketing on a community listing', async () => {
			selectResult = [communityListing];

			await expect(update('evt-1', { ticketingEnabled: true, ticketPrice: 2000 })).rejects.toThrow(
				EventValidationError
			);
		});

		it('allows a door price on a community listing', async () => {
			selectResult = [communityListing];

			await update('evt-1', { ticketPrice: 2000 });

			expect(lastSaleSet).toMatchObject({ ticketPrice: 2000 });
			expect(lastSaleSet).not.toHaveProperty('ticketingEnabled');
		});

		it('allows a door price on a band event', async () => {
			// Only our checkout is off limits. `ticketPrice` is a display price for
			// the door or an outside seller, and the band forms let bands set one.
			selectResult = [bandEvent];

			await update('evt-1', { ticketPrice: 2000 });

			expect(lastSaleSet).toMatchObject({ ticketPrice: 2000 });
			expect(lastSaleSet).not.toHaveProperty('ticketingEnabled');
		});

		it('allows an external ticket link on a band event', async () => {
			selectResult = [bandEvent];

			await update('evt-1', { externalTicketUrl: 'https://venue.test/tickets' });

			expect(lastUpdateSet).toMatchObject({
				externalTicketUrl: 'https://venue.test/tickets'
			});
		});

		it('still allows disabling ticketing on a band event', async () => {
			// The escape hatch for a row written before the rule existed: staff
			// opening the edit form submits `false` and clears the stale flag. The
			// price stays — turning our checkout off doesn't make the show free.
			selectResult = [{ ...bandEvent, ticketingEnabled: true, ticketPrice: 2000 }];

			await update('evt-1', { ticketingEnabled: false });

			expect(lastSaleSet).toMatchObject({
				ticketingEnabled: false,
				ticketQuantity: null
			});
		});

		it('leaves non-ticketing edits to a band event alone', async () => {
			selectResult = [bandEvent];

			await update('evt-1', { title: 'New Title', location: 'The Whiteside' });

			expect(lastUpdateSet).toMatchObject({ title: 'New Title', location: 'The Whiteside' });
		});

		it('does not restrict ticketing on a CMC event', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft', source: 'cmc' }];

			await update('evt-1', { ticketingEnabled: true, ticketPrice: 2000 });

			expect(lastSaleSet).toMatchObject({ ticketingEnabled: true, ticketPrice: 2000 });
		});
	});

	describe('update ticketing fields', () => {
		it('enables ticketing with price and quantity', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft' }];

			await update('evt-1', {
				ticketingEnabled: true,
				ticketPrice: 2000,
				ticketQuantity: 100
			});

			expect(lastSaleSet).toMatchObject({
				ticketingEnabled: true,
				ticketPrice: 2000,
				ticketQuantity: 100
			});
		});

		// Turning off our checkout doesn't make the show free — the price stays as
		// the door / off-site price. Capacity is meaningless once we stop counting.
		it('clears quantity but keeps the price when disabling ticketing', async () => {
			selectResult = [
				{
					...mockEventRow,
					status: 'draft',
					ticketingEnabled: true,
					ticketPrice: 2000,
					ticketQuantity: 100
				}
			];

			await update('evt-1', {
				ticketingEnabled: false
			});

			expect(lastSaleSet).toMatchObject({
				ticketingEnabled: false,
				ticketQuantity: null
			});
			expect(lastSaleSet).not.toHaveProperty('ticketPrice');
		});

		it('sets a display price alongside disabling ticketing', async () => {
			selectResult = [
				{
					...mockEventRow,
					status: 'draft',
					ticketingEnabled: true,
					ticketPrice: 2000,
					ticketQuantity: 100
				}
			];

			await update('evt-1', { ticketingEnabled: false, ticketPrice: 1800 });

			expect(lastSaleSet).toMatchObject({
				ticketingEnabled: false,
				ticketPrice: 1800,
				ticketQuantity: null
			});
		});

		it('clears the price when explicitly set to null', async () => {
			selectResult = [
				{ ...mockEventRow, status: 'draft', ticketingEnabled: true, ticketPrice: 2000 }
			];

			await update('evt-1', { ticketingEnabled: false, ticketPrice: null });

			expect(lastSaleSet).toMatchObject({ ticketingEnabled: false, ticketPrice: null });
		});

		it('throws when enabling ticketing without price', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft' }];

			await expect(update('evt-1', { ticketingEnabled: true })).rejects.toThrow(
				EventValidationError
			);
		});

		it('throws when enabling ticketing with zero price', async () => {
			selectResult = [{ ...mockEventRow, status: 'draft' }];

			await expect(update('evt-1', { ticketingEnabled: true, ticketPrice: 0 })).rejects.toThrow(
				EventValidationError
			);
		});

		it('throws when editing the price to a non-positive value without toggling ticketing', async () => {
			selectResult = [
				{ ...mockEventRow, status: 'draft', ticketingEnabled: true, ticketPrice: 1500 }
			];

			await expect(update('evt-1', { ticketPrice: -100 })).rejects.toThrow(EventValidationError);
			await expect(update('evt-1', { ticketPrice: NaN })).rejects.toThrow(EventValidationError);
		});

		it('updates price independently when ticketingEnabled is not changed', async () => {
			selectResult = [
				{ ...mockEventRow, status: 'draft', ticketingEnabled: true, ticketPrice: 1500 }
			];

			await update('evt-1', { ticketPrice: 2500 });

			expect(lastSaleSet).toMatchObject({ ticketPrice: 2500 });
			expect(lastSaleSet).not.toHaveProperty('ticketingEnabled');
		});

		it('rejects update on cancelled event', async () => {
			selectResult = [{ ...mockEventRow, status: 'cancelled' }];

			await expect(update('evt-1', { ticketingEnabled: true, ticketPrice: 1000 })).rejects.toThrow(
				EventStateError
			);
		});
	});

	// Staff may correct a cancelled listing's record (#2126); members may not.
	describe('editing a cancelled event', () => {
		const cancelled = () => [
			{ ...mockEventRow, status: 'cancelled', ticketingEnabled: true, ticketPrice: 1500 }
		];

		it('still refuses without the staff allowance', async () => {
			selectResult = cancelled();
			await expect(update('evt-1', { title: 'Fixed' })).rejects.toThrow(EventStateError);
			expect(mockRecordAudit).not.toHaveBeenCalled();
		});

		it('saves the edit, leaves it cancelled, and records it as made while cancelled', async () => {
			selectResult = cancelled();
			const startsAt = new Date('2025-07-16T02:00:00Z');
			const endsAt = new Date('2025-07-16T05:00:00Z');

			await update(
				'evt-1',
				// Unchanged ticket terms, as the edit form always posts them.
				{ title: 'Fixed', startsAt, endsAt, ticketingEnabled: true, ticketPrice: 1500 },
				{ whileCancelled: true }
			);

			expect(lastUpdateSet).toMatchObject({ title: 'Fixed', startsAt, endsAt });
			expect(lastUpdateSet).not.toHaveProperty('status');
			expect(lastSaleSet).toEqual({});
			expect(mockRecordAudit).toHaveBeenCalledWith({
				action: 'event.edited_while_cancelled',
				subject: { type: 'event', id: 'evt-1', label: 'Fixed' },
				details: { fields: ['title', 'times'] }
			});
		});

		it('refuses a change to the ticket terms', async () => {
			selectResult = cancelled();
			await expect(
				update('evt-1', { ticketPrice: 2000 }, { whileCancelled: true })
			).rejects.toThrow(EventStateError);
			expect(lastSaleSet).toEqual({});
		});

		it('refuses to hold or move the space', async () => {
			selectResult = cancelled();
			await expect(
				update(
					'evt-1',
					{
						rebook: {
							userId: 'staff-1',
							reservationStartsAt: new Date('2025-07-16T02:00:00Z'),
							reservationEndsAt: new Date('2025-07-16T05:00:00Z'),
							overrideConflicts: false
						}
					},
					{ whileCancelled: true }
				)
			).rejects.toThrow(EventStateError);
			expect(staffCreate).not.toHaveBeenCalled();
			expect(adjustWindow).not.toHaveBeenCalled();
		});
	});

	describe('the bottom of the sliding scale', () => {
		const scaled = (over: Record<string, unknown> = {}) => [
			{
				...mockEventRow,
				status: 'draft',
				ticketingEnabled: true,
				ticketPrice: 1500,
				ticketPriceFloorCents: 0,
				...over
			}
		];

		it('accepts a floor of zero — the scale running all the way to free', () => {
			selectResult = scaled();

			return update('evt-1', { ticketPriceFloorCents: 0 }).then(() => {
				expect(lastSaleSet).toMatchObject({ ticketPriceFloorCents: 0 });
			});
		});

		it('accepts a floor equal to the price, which is a fixed price', async () => {
			selectResult = scaled();

			await update('evt-1', { ticketPriceFloorCents: 1500 });

			expect(lastSaleSet).toMatchObject({ ticketPriceFloorCents: 1500 });
		});

		it('refuses a floor above the suggested price', async () => {
			selectResult = scaled();

			await expect(update('evt-1', { ticketPriceFloorCents: 2000 })).rejects.toThrow(
				EventValidationError
			);
		});

		it('refuses a floor no buyer could satisfy', async () => {
			// $1 is inside the dead zone below the charge minimum, and $0 is below
			// the floor — the scale would refuse every amount, at the buyer's
			// checkout rather than here.
			selectResult = scaled();

			await expect(update('evt-1', { ticketPriceFloorCents: 100 })).rejects.toThrow(
				EventValidationError
			);
		});

		it('refuses a negative or fractional floor', async () => {
			selectResult = scaled();
			await expect(update('evt-1', { ticketPriceFloorCents: -500 })).rejects.toThrow(
				EventValidationError
			);
			selectResult = scaled();
			await expect(update('evt-1', { ticketPriceFloorCents: 12.5 })).rejects.toThrow(
				EventValidationError
			);
		});

		it('refuses dropping the price below a floor already set', async () => {
			// The same mistake as raising the floor over the price, arriving from
			// the other side — and only one of the two is a floor edit at all.
			selectResult = scaled({ ticketPriceFloorCents: 1000 });

			await expect(update('evt-1', { ticketPrice: 500 })).rejects.toThrow(EventValidationError);
		});

		it('leaves the floor alone when neither price nor floor is being edited', async () => {
			selectResult = scaled({ ticketPriceFloorCents: 1000 });

			await update('evt-1', { title: 'Renamed' });

			expect(lastSaleSet).toEqual({});
		});
	});
});

describe('a band selling its own gig (#1203)', () => {
	const bandGig = { ...mockEventRow, status: 'published', source: 'band', groupId: 'band-1' };
	const terms = { priceCents: 1500, priceFloorCents: 0, quantity: 100 };

	beforeEach(() => {
		bandSaleBlocker.mockReset().mockResolvedValue(null);
		refundBandTicketSale.mockReset().mockResolvedValue({ refunded: 0 });
		lastSaleSet = {};
	});

	it('puts the gig on sale with the band as the seller', async () => {
		selectResult = [bandGig];

		await openBandTicketSale('evt-1', 'band-1', terms);

		expect(lastSaleSet).toEqual({
			ticketingEnabled: true,
			ticketPrice: 1500,
			ticketPriceFloorCents: 0,
			ticketQuantity: 100,
			groupId: 'band-1'
		});
	});

	it('refuses a band that does not own the gig', async () => {
		selectResult = [bandGig];
		await expect(openBandTicketSale('evt-1', 'band-2', terms)).rejects.toThrow();
		expect(lastSaleSet).toEqual({});
	});

	it('refuses a CMC show, which the collective sells', async () => {
		selectResult = [{ ...bandGig, source: 'cmc' }];
		await expect(openBandTicketSale('evt-1', 'band-1', terms)).rejects.toThrow();
	});

	it.each(['not_premium', 'no_payouts'])('refuses while the band is %s', async (blocker) => {
		selectResult = [bandGig];
		bandSaleBlocker.mockResolvedValue(blocker);
		await expect(openBandTicketSale('evt-1', 'band-1', terms)).rejects.toThrow(
			BandTicketSaleUnavailableError
		);
		expect(lastSaleSet).toEqual({});
	});

	it('holds a band to the same price rules as a CMC show', async () => {
		selectResult = [bandGig];
		await expect(
			openBandTicketSale('evt-1', 'band-1', { ...terms, priceCents: 0 })
		).rejects.toThrow(EventValidationError);
		await expect(
			openBandTicketSale('evt-1', 'band-1', { ...terms, priceFloorCents: 2000 })
		).rejects.toThrow(EventValidationError);
	});

	it('takes the gig off sale, keeping the price as the door price', async () => {
		selectResult = [bandGig];

		await closeBandTicketSale('evt-1', 'band-1');

		expect(lastSaleSet).toEqual({ ticketingEnabled: false, ticketQuantity: null });
	});

	it('refunds every buyer when the band cancels (#1472)', async () => {
		selectResult = [{ ...bandGig, ticketingEnabled: true }];

		await cancelBandEvent('evt-1', 'band-1');

		expect(lastSaleSet).toMatchObject({ ticketingEnabled: false });
		expect(refundBandTicketSale).toHaveBeenCalledWith('evt-1');
	});
});
