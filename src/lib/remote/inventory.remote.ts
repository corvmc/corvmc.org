import { z } from 'zod';
import { toGenericRef } from '#lib/server/entity/refs.js';
import { error, invalid } from '@sveltejs/kit';
import { query, getRequestEvent } from '$app/server';
import { form } from './_remote';
import {
	can,
	requireCapability,
	requireCapabilityOrOwner,
	requireUser
} from '#lib/server/authorization.js';
import { itemSections } from '#lib/server/inventory/item-sections.js';
import {
	createCategory,
	createItem as createItemService,
	createLocation,
	deleteCategory,
	getItemById,
	listCategories,
	listItems,
	listLocations,
	listLocationsWithCounts,
	restoreItem,
	softDeleteItem,
	updateCategory,
	updateItem
} from '#lib/server/inventory/item-service.js';
import {
	bindAssetTag,
	createAsset as createAssetService,
	getAssetById,
	listAssets,
	listAvailableAssets,
	listUntaggedAssets,
	listForm8282Obligations,
	reopenAsset,
	resolveForm8282,
	setAssetStatus,
	updateAsset
} from '#lib/server/inventory/asset-service.js';
import { listLowStock } from '#lib/server/inventory/stock-service.js';
import {
	listAssetHistory,
	listLoanFeed,
	listMovementFeed
} from '#lib/server/inventory/inventory-history.js';
import { historyArgs } from './_history';
import {
	fulfilSuggestion,
	getSuggestionBrief,
	listPlannedGear
} from '#lib/server/suggestion/suggestion-service.js';
import { contractorSpend } from '#lib/server/contractor/contractor-job-service.js';
import {
	acknowledgeForm8283,
	adjustStock,
	consumeStock,
	getAcquisitionById,
	awaitingReimbursement,
	countAwaitingReimbursement,
	listAcquisitions,
	markReimbursed,
	addAcquisitionLine,
	recordAcquisition,
	recordAcquisitionBulk,
	spendByCategory,
	spendBySource,
	updateAcquisition
} from '#lib/server/inventory/acquisition-service.js';
import {
	applyReceipt,
	cancelOrder,
	closeOrderShort,
	createOrder,
	getOrderById,
	listOrdersPage,
	listSupplierNames,
	onOrderQuantities,
	placeOrder,
	reopenOrder
} from '#lib/server/inventory/order-service.js';
import { organizationNamed } from '#lib/server/party/organization-service.js';
import { form8282Status } from '#lib/server/inventory/form-8282.js';
import {
	linkArticle,
	listItemResources,
	listLinkableArticles,
	listMemberItemResources,
	reportDamage,
	unlinkArticle
} from '#lib/server/inventory/resources-service.js';
import { resolveHelpReader } from '#lib/server/help/help-service.js';
import { mapDomainError } from '#lib/server/errors.js';
import {
	getLoanById,
	scheduleLoan,
	checkoutLoan,
	requestLoan,
	cancelLoan as cancelLoanService,
	returnLoan as returnLoanService,
	listLoans,
	listUserLoans
} from '#lib/server/inventory/loan-service.js';
import { scheduleLoanSchema, checkoutLoanSchema } from '#lib/server/db/schema/inventory.js';
import {
	LONG_TEXT_MAX,
	SHORT_TEXT_MAX,
	acquisitionKinds,
	wishlistPledgeSubjects,
	assetStatuses,
	equipmentConditions,
	itemKinds,
	orderStatuses,
	inventoryListViews,
	inventoryListViewMeta,
	inventorySections,
	unitsOfMeasure,
	type AssetStatus,
	type AcquisitionKind,
	type ItemKind,
	type LoanStatus,
	DEFAULT_TIMEZONE,
	clubToday
} from '#lib/config.js';
import { buildDateInTz, startOfNextDay } from '#lib/server/reservation/timezone.js';
import { getDonationWishlist, isOnWishlist } from '#lib/server/inventory/wishlist-service.js';
import {
	confirmGuestPledge,
	fulfilPledges,
	getGuestPledge,
	listOpenPledgesForStaff,
	pledgeEntry,
	releasePledge,
	startGuestPledge
} from '#lib/server/inventory/pledge-service.js';
import { verifyTurnstile } from '#lib/server/turnstile.js';
import { allowRateLimited } from '#lib/server/rate-limit.js';
import { unaudited } from '#lib/server/audit/declared.js';
import { listCertifications } from '#lib/server/volunteer/volunteer-certification-service.js';
import { missingCertifications } from '#lib/server/volunteer/member-certification-service.js';

/**
 * A calendar date the operator typed, as an instant.
 *
 * Noon in venue time, which is the house convention — the reasoning is written
 * out at `schema/volunteer.ts`. Midnight UTC would land the previous evening
 * locally, so a stocktake entered on the 1st would file itself on the 31st.
 * Absent means today, because "when did this arrive" is answered by the form
 * only when the answer is not now.
 */
function calendarDate(value: string | undefined): Date {
	return value ? buildDateInTz(value, '12:00', DEFAULT_TIMEZONE) : new Date();
}

/** The bounds of a club day, for an inclusive date-range filter. */
function dayStart(value: string): Date {
	return buildDateInTz(value, '00:00', DEFAULT_TIMEZONE);
}

/** Exclusive: the next day's midnight, so the services compare with `<`. */
function dayEnd(value: string): Date {
	return startOfNextDay(value, DEFAULT_TIMEZONE);
}

// ---------------------------------------------------------------------------
// Queries — Staff
// ---------------------------------------------------------------------------

export const getItem = query(z.string(), async (id) => {
	await requireCapability('inventory.read');
	// Staff see deactivated items too — that page is where Reactivate lives.
	const item = await getItemById(id, { includeDeleted: true });
	if (!item) error(404, 'Item not found');
	return item;
});

export const getEquipmentCategories = query(z.void(), async () => {
	await requireCapability('inventory.read');
	return listCategories();
});

/** Suppliers' names, offered as the order forms' supplier field is typed. */
export const getSupplierNames = query(z.void(), async () => {
	await requireCapability('inventory.manageOrders');
	return listSupplierNames();
});

export const getLocations = query(z.void(), async () => {
	await requireCapability('inventory.read');
	return listLocations();
});

/** The locations page's one load-bearing query: the tree plus what sits in each. */
export const getLocationsWithCounts = query(z.void(), async () => {
	await requireCapability('inventory.read');
	return listLocationsWithCounts();
});

/** An item's Loan history card, newest request first. */
export const getItemLoanFeed = query(historyArgs, async ({ id, limit }) => {
	await requireCapability('inventory.read');
	return listLoanFeed(id, { limit });
});

/** An item's Stock movements card: every unit's and the bulk count's, with who moved it. */
export const getItemMovementFeed = query(historyArgs, async ({ id, limit }) => {
	await requireCapability('inventory.read');
	return listMovementFeed({ itemId: id }, { limit });
});

/** A unit's History card: its movements, and the paid work on it for a `contractor.read` holder. */
export const getAssetHistory = query(historyArgs, async ({ id, limit }) => {
	await requireCapability('inventory.read');
	// Contractor and cost are `contractor.read`'s (#2071): without it the card is the ledger alone.
	return listAssetHistory(id, { limit, withService: await can('contractor.read') });
});

export const getItemAssets = query(z.string(), async (itemId) => {
	await requireCapability('inventory.read');
	return listAssets({ itemId });
});

export const getLoan = query(z.string(), async (id) => {
	await requireCapability('inventory.read');
	const loan = await getLoanById(id);
	if (!loan) error(404, 'Loan not found');
	return loan;
});

export const getAvailableItems = query(z.void(), async () => {
	await requireCapability('inventory.read');
	const { rows } = await listItems({ loanableOnly: true });
	return rows;
});

export const getAvailableAssets = query(z.string(), async (itemId) => {
	await requireCapability('inventory.read');
	return listAvailableAssets(itemId);
});

const staffItemFilters = z.object({
	search: z.string().optional(),
	categoryId: z.string().optional(),
	kind: z.string().optional(),
	includeDeleted: z.boolean().optional(),
	section: z.enum(inventorySections).optional(),
	view: z.enum(inventoryListViews.filter((v) => v !== 'restock')).optional(),
	page: z.number().optional()
});

export const getStaffItemList = query(staffItemFilters, async (filters) => {
	await requireCapability('inventory.read');
	// Open problems name their reporter, so the view keeps the queue's capability.
	if (filters.view) await requireCapability(inventoryListViewMeta[filters.view].capability);
	const { rows, pagination } = await listItems(
		{
			search: filters.search || undefined,
			categoryId: filters.categoryId || undefined,
			kind: (filters.kind || undefined) as ItemKind | undefined,
			includeDeleted: filters.includeDeleted,
			section: filters.section,
			view: filters.view
		},
		{ page: filters.page ?? 1, pageSize: 50 }
	);
	const onOrder = await onOrderQuantities(rows.map((r) => r.id));
	return {
		rows: rows.map((e) => ({
			...e,
			onOrder: onOrder.get(e.id) ?? 0,
			ref: toGenericRef('equipment', {
				id: e.id,
				title: e.name
			})
		})),
		pagination
	};
});

const staffLoansFilters = z.object({
	search: z.string().optional(),
	status: z.string().optional(),
	page: z.number().optional()
});

export const getStaffLoans = query(staffLoansFilters, async (filters) => {
	await requireCapability('inventory.read');
	return listLoans(
		{
			search: filters.search || undefined,
			status: (filters.status || undefined) as LoanStatus | undefined
		},
		{ page: filters.page ?? 1, pageSize: 50 }
	);
});

/**
 * The tagging backlog — every unit with no tag bound.
 *
 * Derived, never stored: "needs tagging" is `asset_tag IS NULL`, so binding a
 * tag removes a row here with nothing to keep in sync. One query for the whole
 * page, per `no-concurrent-remote-queries`.
 */
export const getUntaggedAssets = query(z.void(), async () => {
	await requireCapability('inventory.read');
	return listUntaggedAssets();
});

export const getAsset = query(z.string(), async (id) => {
	await requireCapability('inventory.read');
	const asset = await getAssetById(id);
	if (!asset) error(404, 'Asset not found');
	return asset;
});

// ---------------------------------------------------------------------------
// Queries — Member
// ---------------------------------------------------------------------------

const memberEquipmentFilters = z.object({
	search: z.string().optional(),
	categoryId: z.string().optional()
});

export const getMemberEquipment = query(memberEquipmentFilters, async (filters) => {
	const currentUser = requireUser();
	const { rows } = await listItems({
		search: filters.search || undefined,
		categoryId: filters.categoryId || undefined,
		loanableOnly: true
	});
	// As of today; the request itself checks the pickup date and records the result.
	const missing = new Map(
		(
			await missingCertifications(
				currentUser.id,
				rows.flatMap((e) => (e.clearanceId ? [e.clearanceId] : []))
			)
		).map((c) => [c.id, c.name])
	);
	return rows.map((e) => ({
		missingClearance: e.clearanceId ? (missing.get(e.clearanceId) ?? null) : null,
		id: e.id,
		name: e.name,
		description: e.description,
		categoryId: e.categoryId,
		categoryName: e.category.name,
		pricingTier: e.category.pricingTier,
		kind: e.kind,
		onHand: e.onHand,
		availableQuantity: e.availableQuantity
	}));
});

export const getMemberEquipmentMeta = query(z.void(), async () => {
	const currentUser = requireUser();
	const { getBalance } = await import('#lib/server/finance/credit-service.js');
	const { isSustainingMember: checkSustaining } =
		await import('#lib/server/finance/subscription-service.js');

	// The local snapshot, not `getSubscription` — that is
	// `stripe.subscriptions.list()`, a network round trip to price one loan
	// estimate, and it took the whole catalog down with it when Stripe was
	// unreachable. `user.subscription` is the documented source of truth and is
	// what every other surface reads.
	const [categories, creditBalance, isSustainingMember] = await Promise.all([
		listCategories(),
		getBalance(currentUser.id, 'equipment_credits'),
		checkSustaining(currentUser.id)
	]);

	return {
		categories: categories.map((c) => ({ id: c.id, name: c.name, pricingTier: c.pricingTier })),
		creditBalance,
		isSustainingMember
	};
});

/** Still on the go. Bounded by how much gear one member can hold at once. */
const ACTIVE_LOAN_STATUSES = ['requested', 'scheduled', 'checked_out'] as const;
const PAST_LOAN_STATUSES = ['returned', 'cancelled'] as const;

/**
 * Two queries, not one split in memory.
 *
 * This used to read the first 50 of everything and partition the result, so a
 * member with more than 50 lost the rest silently (#1039). History is the half
 * that grows, so it is the half that pages; the active set is small by
 * definition and stays whole.
 */
export const getMemberEquipmentLoans = query(
	z.object({ pastPage: z.number().int().min(1).default(1) }).default({ pastPage: 1 }),
	async ({ pastPage }) => {
		const currentUser = requireUser();
		const [active, past] = await Promise.all([
			listUserLoans(currentUser.id, [...ACTIVE_LOAN_STATUSES]),
			listUserLoans(currentUser.id, [...PAST_LOAN_STATUSES], { page: pastPage })
		]);

		return { active: active.rows, past };
	}
);

/**
 * What a member sees after scanning the sticker on a piece of gear.
 *
 * Deliberately narrower than the staff record: what this is, what shape it is
 * in, and whether it can be borrowed. Not who has it, not what it cost, not who
 * gave it. Phase 4 adds the manual and the report-damage button here.
 */
export const getMemberAsset = query(z.string(), async (id) => {
	const user = requireUser();
	const asset = await getAssetById(id);
	if (!asset) error(404, 'Not found');

	return {
		id: asset.id,
		assetTag: asset.assetTag,
		name: asset.item.name,
		description: asset.item.description,
		categoryName: asset.category.name,
		pricingTier: asset.category.pricingTier,
		condition: asset.condition,
		status: asset.status,
		locationName: asset.location?.name ?? null,
		itemId: asset.itemId,
		isAvailable: asset.status === 'in_service',
		// Already in the shop or gone: the form would change nothing, so the page
		// says what is happening instead of offering it.
		canReportDamage: asset.status === 'in_service' || asset.status === 'on_loan',
		// Assembled here rather than fetched by the component. Both halves are
		// first paint and keyed by the same id, so a second query from the page
		// would be a fan-out — which the custom lint rule rejects and which kit
		// renders as `effect_update_depth_exceeded` past 2.64.
		resources: await listMemberItemResources(asset.itemId, await resolveHelpReader(user.id))
	};
});

// ---------------------------------------------------------------------------
// Forms — Items
// ---------------------------------------------------------------------------

const editItemSchema = z.object({
	name: z.string().min(1).max(SHORT_TEXT_MAX).optional(),
	description: z.string().max(LONG_TEXT_MAX).optional(),
	categoryId: z.string().uuid().optional(),
	unitOfMeasure: z.enum(unitsOfMeasure).optional(),
	gtin: z.string().max(14).optional(),
	isLoanable: z.boolean().optional().default(false),
	// `<Field type="number">` submits through `field.as('number')`, so SvelteKit
	// hands the handler a number (or `undefined` for an empty input) — never a string.
	reorderPoint: z.number().int().min(0).optional(),
	reorderQuantity: z.number().int().min(1).optional(),
	resourceId: z.string().max(100).optional(),
	clearanceId: z.string().max(64).optional(),
	notes: z.string().max(2000).optional()
});

export const editItem = form(editItemSchema.extend({ id: z.string() }), async (raw) => {
	await requireCapability('inventory.manageItems');
	const data = raw as z.infer<typeof editItemSchema> & { id: string };
	const id = data.id;
	await updateItem(id, data);
	void getStaffItemDetail(id).refresh();
	return { success: true };
});

export const createItem = form(
	z.object({
		name: z.string().min(1).max(SHORT_TEXT_MAX),
		description: z.string().max(LONG_TEXT_MAX).optional(),
		categoryId: z.string(),
		kind: z.enum(itemKinds),
		unitOfMeasure: z.enum(unitsOfMeasure).optional(),
		gtin: z.string().max(14).optional(),
		isLoanable: z.boolean().optional().default(false),
		reorderPoint: z.number().int().min(0).optional(),
		reorderQuantity: z.number().int().min(1).optional(),
		resourceId: z.string().max(100).optional(),
		notes: z.string().max(2000).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageItems');
		const data = raw as {
			name: string;
			description?: string;
			categoryId: string;
			kind: ItemKind;
			unitOfMeasure?: (typeof unitsOfMeasure)[number];
			gtin?: string;
			isLoanable?: boolean;
			reorderPoint?: number;
			reorderQuantity?: number;
			resourceId?: string;
			notes?: string;
		};
		const item = await createItemService({
			name: data.name,
			description: data.description,
			categoryId: data.categoryId,
			kind: data.kind,
			unitOfMeasure: data.unitOfMeasure,
			gtin: data.gtin,
			isLoanable: data.isLoanable ?? false,
			reorderPoint: data.reorderPoint,
			reorderQuantity: data.reorderQuantity,
			resourceId: data.resourceId,
			notes: data.notes
		});
		return { itemId: item.id };
	}
);

export const deactivateItem = form(z.object({ id: z.string() }), async (data) => {
	await requireCapability('inventory.manageItems');
	await softDeleteItem(data.id as string);
	void getStaffItemDetail(data.id as string).refresh();
	return { success: true };
});

export const reactivateItem = form(z.object({ id: z.string() }), async (data) => {
	await requireCapability('inventory.manageItems');
	await restoreItem(data.id as string);
	void getStaffItemDetail(data.id as string).refresh();
	return { success: true };
});

// ---------------------------------------------------------------------------
// Forms — Assets
// ---------------------------------------------------------------------------

export const createAsset = form(
	z.object({
		itemId: z.string(),
		assetTag: z.string().max(64).optional(),
		serialNumber: z.string().max(100).optional(),
		condition: z.enum(equipmentConditions),
		locationId: z.string().optional(),
		notes: z.string().max(2000).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageAssets');
		const data = raw as {
			itemId: string;
			assetTag?: string;
			serialNumber?: string;
			condition: (typeof equipmentConditions)[number];
			locationId?: string;
			notes?: string;
		};
		const currentUser = requireUser();
		const asset = await createAssetService({
			itemId: data.itemId,
			assetTag: data.assetTag || undefined,
			serialNumber: data.serialNumber || undefined,
			condition: data.condition,
			locationId: data.locationId || undefined,
			notes: data.notes,
			actorId: currentUser.id
		});
		void getStaffItemDetail(data.itemId).refresh();
		void getItemMovementFeed({ id: data.itemId }).refresh();
		return { assetId: asset.id };
	}
);

/**
 * Bind a printed tag to a unit — the everyday counterpart to buying a roll of
 * pre-numbered stickers. Rebinding is normal, not an error state.
 */
export const bindTag = form(
	z.object({ assetId: z.string(), assetTag: z.string().min(1).max(64) }),
	async (raw) => {
		await requireCapability('inventory.manageAssets');
		const data = raw as { assetId: string; assetTag: string };
		try {
			await bindAssetTag(data.assetId, data.assetTag);
		} catch (err) {
			mapDomainError(err);
		}
		void getStaffAssetDetail(data.assetId).refresh();
		// The tagging queue is a list of exactly the units this call removes from
		// it, so it has to be refreshed by name — the queue has no id to key on.
		void getUntaggedAssets().refresh();
		return { success: true };
	}
);

export const editAsset = form(
	z.object({
		id: z.string(),
		serialNumber: z.string().max(100).optional(),
		condition: z.enum(equipmentConditions).optional(),
		locationId: z.string().optional(),
		notes: z.string().max(2000).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageAssets');
		const data = raw as {
			id: string;
			serialNumber?: string;
			condition?: (typeof equipmentConditions)[number];
			locationId?: string;
			notes?: string;
		};
		await updateAsset(data.id, {
			serialNumber: data.serialNumber,
			condition: data.condition,
			// Absent and empty mean different things, and collapsing them erased
			// data: the unit form did not carry a location field, so every Save
			// sent no `locationId`, this coerced that to `null`, and `updateAsset`
			// — which skips `undefined` but writes `null` — filed the unit under
			// Unassigned. Typing a serial number silently moved gear out of the
			// room it was in.
			//
			// `undefined` is "the form did not ask", `''` is "the operator chose
			// Unassigned". Only the second may clear the column.
			locationId: data.locationId === undefined ? undefined : data.locationId || null,
			notes: data.notes
		});
		void getStaffAssetDetail(data.id).refresh();
		return { success: true };
	}
);

export const changeAssetStatus = form(
	z.object({
		id: z.string(),
		status: z.enum(assetStatuses),
		condition: z.enum(equipmentConditions).optional(),
		notes: z.string().max(2000).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageAssets');
		const data = raw as {
			id: string;
			status: AssetStatus;
			condition?: (typeof equipmentConditions)[number];
			notes?: string;
		};
		const currentUser = requireUser();
		await setAssetStatus(data.id, data.status, {
			condition: data.condition,
			notes: data.notes,
			actorId: currentUser.id
		});
		void getStaffAssetDetail(data.id).refresh();
		void getAssetHistory({ id: data.id }).refresh();
		return { success: true };
	}
);

/** Out of `retired` or `lost`. Admin-only: a terminal state is the past (#2259). */
export const reopenAssetForm = form(
	z.object({ id: z.string().min(1), reason: z.string().trim().min(1, 'Say why').max(500) }),
	async (raw) => {
		const actor = await requireCapability('inventory.reopen');
		const data = raw as { id: string; reason: string };
		try {
			await reopenAsset(data.id, data.reason, actor.id);
		} catch (err) {
			mapDomainError(err);
		}
		void getStaffAssetDetail(data.id).refresh();
		void getAssetHistory({ id: data.id }).refresh();
		return { success: true };
	}
);

// ---------------------------------------------------------------------------
// Forms — Stock
// ---------------------------------------------------------------------------

/**
 * Receiving. Every arrival goes through an acquisition, including a $4 pack of
 * strings — a receipt with no cost or source attached is a row nothing can
 * improve later, because by then the receipt itself is gone.
 */
export const receiveStock = form(
	z.object({
		itemId: z.string(),
		quantity: z.number().int().min(1),
		kind: z.enum(acquisitionKinds),
		sourceName: z.string().max(255).optional(),
		donorUserId: z.string().optional(),
		reference: z.string().max(100).optional(),
		unitValueCents: z.number().int().min(0).optional(),
		fairValueCents: z.number().int().min(0).optional(),
		fairValueBasis: z.string().max(1000).optional(),
		intendedUse: z.string().max(1000).optional(),
		monetized: z.boolean().optional().default(false),
		paidByUserId: z.string().optional(),
		paidAsGift: z.boolean().optional().default(false),
		locationId: z.string().optional(),
		/**
		 * When it actually arrived. Absent means today.
		 *
		 * A stocktake records gear bought years ago, and the arrival date was
		 * hardcoded to `new Date()` — so every one of ~200 units would have
		 * claimed to arrive on the day it was typed in, which is the one date it
		 * certainly did not arrive.
		 */
		occurredAt: z.string().optional(),
		notes: z.string().max(2000).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageStock');
		const currentUser = requireUser();
		const data = raw as {
			itemId: string;
			quantity: number;
			kind: AcquisitionKind;
			sourceName?: string;
			donorUserId?: string;
			reference?: string;
			unitValueCents?: number;
			fairValueCents?: number;
			fairValueBasis?: string;
			intendedUse?: string;
			monetized?: boolean;
			paidByUserId?: string;
			paidAsGift?: boolean;
			locationId?: string;
			occurredAt?: string;
			notes?: string;
		};

		await recordAcquisition({
			kind: data.kind,
			occurredAt: calendarDate(data.occurredAt),
			sourceName: data.sourceName || undefined,
			donorUserId: data.donorUserId || undefined,
			reference: data.reference || undefined,
			fairValueCents: data.fairValueCents,
			fairValueBasis: data.fairValueBasis || undefined,
			intendedUse: data.intendedUse || undefined,
			monetized: data.monetized ?? false,
			paidByUserId: data.paidByUserId || undefined,
			paidAsGift: data.paidAsGift ?? false,
			locationId: data.locationId || undefined,
			notes: data.notes,
			recordedByUserId: currentUser.id,
			lines: [
				{
					itemId: data.itemId,
					quantity: data.quantity,
					unitValueCents: data.unitValueCents
				}
			]
		});

		void getStaffItemDetail(data.itemId).refresh();
		void getItemMovementFeed({ id: data.itemId }).refresh();

		return { success: true };
	}
);

/**
 * Everything the intake page needs, in one query.
 *
 * One load-bearing query per page (`no-concurrent-remote-queries`): the item
 * picker and the running totals both read this. `LocationField` still owns its
 * own `getLocations()`, the same way `CategoryOptions` does — it is
 * unparameterized and refreshed by name, so folding it in here would leave it
 * stale after somebody adds a location mid-session.
 */
export const getIntakePage = query(z.object({ orderId: z.string().optional() }), async (input) => {
	await requireCapability('inventory.read');
	// Unpaginated on purpose: the picker filters in the browser, and a stocktake
	// jumps between categories constantly — a paged picker would put a round
	// trip between the operator and every second row they enter.
	//
	// The order is fetched here rather than by the page, because two remote
	// queries in flight from one component is what `no-concurrent-remote-queries`
	// forbids — and past kit 2.64 it renders the error boundary instead of the
	// page. Composed on the server, these are two local database hops.
	const [{ rows }, order, plannedGear, pledges] = await Promise.all([
		listItems({}, { pageSize: 1000 }),
		input.orderId ? getOrderById(input.orderId) : Promise.resolve(null),
		listPlannedGear(),
		listOpenPledgesForStaff()
	]);

	return {
		items: rows.map((i) => ({
			id: i.id,
			name: i.name,
			kind: i.kind,
			unitOfMeasure: i.unitOfMeasure,
			categoryName: i.category?.name ?? null
		})),
		order: order && {
			id: order.id,
			supplierName: order.supplierName,
			lines: order.lines.map((l) => ({
				itemId: l.itemId,
				outstanding: l.outstanding,
				unitCostCents: l.unitCostCents
			}))
		},
		// The gear members asked for and staff agreed to buy. Recording the
		// arrival against one is what finally tells the member it is here (#603).
		plannedGear,
		// Who said they would bring what (#1492), so the arrival can close it.
		pledges
	};
});

/**
 * Caps, enforced here as well as in the editor.
 *
 * The editor is a convenience; this is the boundary. A stocktake of the whole
 * building is a few hundred units, so these are set well above a real session
 * and exist to stop a malformed or hostile payload asking D1 for tens of
 * thousands of rows in one request.
 */
const INTAKE_MAX_LINES = 250;
const INTAKE_MAX_UNITS_PER_LINE = 500;

const intakeUnitSchema = z.object({
	assetTag: z.string().max(64).optional(),
	serialNumber: z.string().max(100).optional(),
	condition: z.enum(equipmentConditions).optional()
});

const intakeLineSchema = z.object({
	itemId: z.string().min(1),
	quantity: z.number().int().min(1).max(9999),
	unitValueCents: z.number().int().min(0).optional(),
	units: z.array(intakeUnitSchema).max(INTAKE_MAX_UNITS_PER_LINE).optional()
});

// No `.min(1)`: a receipt recorded before anyone itemises it posts `[]`, and
// the handler routes that to the header-only path.
const intakeLinesSchema = z.array(intakeLineSchema).max(INTAKE_MAX_LINES);

/**
 * The whole arrival, in one POST.
 *
 * Lines ride as a hidden JSON field, the same shape `LineupEditor` uses for a
 * bill — a remote form's `FormData` cannot express an array of objects, and the
 * alternative (a request per line) is the round-trip explosion this phase
 * exists to avoid.
 *
 * `recordAcquisitionBulk`, not `recordAcquisition`: the sequential path costs
 * a select per line and four round trips per unit, which two hundred units
 * turns into a Worker timeout.
 */
export const recordIntake = form(
	z.object({
		kind: z.enum(acquisitionKinds),
		occurredAt: z.string().optional(),
		sourceName: z.string().max(255).optional(),
		reference: z.string().max(100).optional(),
		donorUserId: z.string().optional(),
		paidByUserId: z.string().optional(),
		paidAsGift: z.boolean().optional().default(false),
		locationId: z.string().optional(),
		notes: z.string().max(2000).optional(),
		/** Set when this arrival is being received against an order. */
		purchaseOrderId: z.string().optional(),
		/** Set when this arrival fulfils a planned gear suggestion. */
		suggestionId: z.string().optional(),
		/**
		 * What the receipt says, which is not what the lines add up to: postage,
		 * tax and a discount are on the paper and never on a line. Authoritative
		 * where the two disagree — see `getStaffAcquisitionDetail`.
		 */
		totalCents: z.number().int().min(0).optional(),
		/** JSON, written by the line editor. */
		// Empty is legitimate: a receipt photographed now, itemised later by
		// whoever can read it.
		lines: z.string()
	}),
	async (raw, issue) => {
		await requireCapability('inventory.manageStock');
		const currentUser = requireUser();
		const data = raw as {
			kind: AcquisitionKind;
			occurredAt?: string;
			sourceName?: string;
			reference?: string;
			donorUserId?: string;
			paidByUserId?: string;
			paidAsGift?: boolean;
			locationId?: string;
			notes?: string;
			purchaseOrderId?: string;
			suggestionId?: string;
			totalCents?: number;
			lines: string;
		};

		let lines: z.infer<typeof intakeLinesSchema> = [];
		try {
			if (data.lines.trim()) lines = intakeLinesSchema.parse(JSON.parse(data.lines));
		} catch {
			// A field issue rather than a 400: the editor is on screen, and this
			// is the only thing on the form the operator cannot see or correct.
			invalid(
				issue.lines('That list of arrivals could not be read. Remove the last row and try again.')
			);
		}

		// A header with no lines is one insert, which is what the sequential path
		// is for; `recordAcquisitionBulk` refuses it outright. The two return
		// different shapes, so the branch is here rather than on the function.
		const headerOnly = lines.length === 0;

		try {
			const input = {
				kind: data.kind,
				occurredAt: calendarDate(data.occurredAt),
				sourceName: data.sourceName || undefined,
				reference: data.reference || undefined,
				donorUserId: data.donorUserId || undefined,
				paidByUserId: data.paidByUserId || undefined,
				paidAsGift: data.paidAsGift ?? false,
				locationId: data.locationId || undefined,
				notes: data.notes || undefined,
				totalCents: data.totalCents,
				recordedByUserId: currentUser.id,
				suggestionId: data.suggestionId || undefined,
				lines: lines.map((l) => ({
					itemId: l.itemId,
					quantity: l.quantity,
					unitValueCents: l.unitValueCents,
					units: l.units
				}))
			};

			const result = headerOnly
				? {
						acquisitionId: (await recordAcquisition(input)).id,
						lineCount: 0,
						unitCount: 0,
						movementCount: 0
					}
				: await recordAcquisitionBulk(input);

			// Receiving *is* intake, prefilled — so an arrival against an order
			// links back to it and bumps what has been received, partially or in
			// full. The acquisition is written first either way, so the ledger
			// never forks on whether something was ordered.
			if (data.purchaseOrderId) {
				await applyReceipt({
					orderId: data.purchaseOrderId,
					acquisitionId: result.acquisitionId,
					received: lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity }))
				});
				void getOrder(data.purchaseOrderId).refresh();
			}

			// The member who asked for it hears that it arrived. Best-effort in the
			// same sense as the order link above: the acquisition is the record,
			// and a suggestion that has already been decided is left alone.
			if (data.suggestionId) {
				await fulfilSuggestion(data.suggestionId, { staffId: currentUser.id });
			}
			await fulfilPledges({
				suggestionId: data.suggestionId || undefined,
				itemIds: lines.map((l) => l.itemId),
				donorUserId: data.kind === 'donation' ? data.donorUserId || undefined : undefined
			});
			void getPublicWishlist().refresh();

			// Everything this touched: the catalog's on-hand numbers, the tagging
			// backlog it just added to, and the register the receipt now appears in.
			void getUntaggedAssets().refresh();
			refreshRestockLists();

			return { success: true, ...result };
		} catch (err) {
			mapDomainError(err);
		}
	}
);

// ---------------------------------------------------------------------------
// Purchase orders
// ---------------------------------------------------------------------------

/** The Orders list (#2767): every purchase order, open ones first. */
export const getStaffOrders = query(
	z.object({ status: z.enum(orderStatuses).optional(), page: z.number().int().min(1).optional() }),
	async (filters) => {
		await requireCapability('inventory.read');
		return listOrdersPage({ status: filters.status }, { page: filters.page ?? 1, pageSize: 50 });
	}
);

export const getOrder = query(z.string(), async (id) => {
	await requireCapability('inventory.read');
	const order = await getOrderById(id);
	if (!order) error(404, 'Order not found');
	return order;
});

/**
 * "Mark as ordered" (#2022): writes a `placed` order straight away, because the
 * point of recording it is that the restock view stops asking. Lines ride as
 * JSON — a remote form's `FormData` cannot express an array of objects.
 */
const orderLinesSchema = z
	.array(
		z.object({
			itemId: z.string().min(1),
			quantityOrdered: z.number().int().min(1).max(9999),
			unitCostCents: z.number().int().min(0).optional()
		})
	)
	.min(1)
	.max(250);

const orderHeader = {
	supplierName: z.string().max(255).optional(),
	reference: z.string().max(100).optional(),
	expectedAt: z.string().min(1, 'When is it expected?'),
	notes: z.string().max(2000).optional()
};

async function placeNewOrder(
	header: { supplierName?: string; reference?: string; expectedAt: string; notes?: string },
	lines: z.infer<typeof orderLinesSchema>
) {
	let orderId: string;
	const supplier = header.supplierName?.trim();
	try {
		orderId = await createOrder({
			// A name not on file becomes a supplier in Contacts.
			organizationId: supplier ? await organizationNamed(supplier, 'supplier') : undefined,
			reference: header.reference || undefined,
			expectedAt: calendarDate(header.expectedAt),
			notes: header.notes?.trim() || undefined,
			createdByUserId: requireUser().id,
			placedAt: new Date(),
			lines
		});
	} catch (err) {
		mapDomainError(err);
	}
	refreshRestockLists();
	if (supplier) void getSupplierNames().refresh();
	for (const l of lines) {
		void getStaffItemDetail(l.itemId).refresh();
		void getItemMovementFeed({ id: l.itemId }).refresh();
	}
	return orderId;
}

/** Bulk, from the at-or-below-reorder-point view: one order, a line per item. */
export const markOrdered = form(
	z.object({ ...orderHeader, lines: z.string().min(1) }),
	async (raw, issue) => {
		await requireCapability('inventory.manageOrders');
		const data = raw as {
			supplierName?: string;
			reference?: string;
			expectedAt: string;
			notes?: string;
			lines: string;
		};

		let lines: z.infer<typeof orderLinesSchema>;
		try {
			lines = orderLinesSchema.parse(JSON.parse(data.lines));
		} catch {
			invalid(issue.lines('Pick at least one thing to order.'));
		}

		return { success: true, orderId: await placeNewOrder(data, lines) };
	}
);

/** One item, from its own page. */
export const markItemOrdered = form(
	z.object({
		...orderHeader,
		itemId: z.string().min(1),
		quantityOrdered: z.number().int().min(1).max(9999),
		unitCostCents: z.number().int().min(0).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageOrders');
		const data = raw as {
			supplierName?: string;
			reference?: string;
			expectedAt: string;
			notes?: string;
			itemId: string;
			quantityOrdered: number;
			unitCostCents?: number;
		};
		const orderId = await placeNewOrder(data, [
			{
				itemId: data.itemId,
				quantityOrdered: data.quantityOrdered,
				unitCostCents: data.unitCostCents
			}
		]);
		return { success: true, orderId };
	}
);

export const markOrderPlaced = form(z.object({ id: z.string() }), async (raw) => {
	await requireCapability('inventory.manageOrders');
	const data = raw as { id: string };
	try {
		await placeOrder(data.id);
	} catch (err) {
		mapDomainError(err);
	}
	// Placing is what removes an item from the restock list, so that list has to
	// be refreshed by name — it has no id to key on.
	void getOrder(data.id).refresh();
	refreshRestockLists();
	return { success: true };
});

export const dropOrder = form(z.object({ id: z.string() }), async (raw) => {
	await requireCapability('inventory.manageOrders');
	const data = raw as { id: string };
	try {
		await cancelOrder(data.id);
	} catch (err) {
		mapDomainError(err);
	}
	void getOrder(data.id).refresh();
	// Cancelling puts the shortfall back on the shopping list.
	refreshRestockLists();
	return { success: true };
});

export const closeOrder = form(z.object({ id: z.string() }), async (raw) => {
	await requireCapability('inventory.manageOrders');
	const data = raw as { id: string };
	try {
		await closeOrderShort(data.id);
	} catch (err) {
		mapDomainError(err);
	}
	void getOrder(data.id).refresh();
	refreshRestockLists();
	return { success: true };
});

/** Out of `received` or `cancelled`. Admin-only: a terminal state is the past (#2259). */
export const reopenOrderForm = form(
	z.object({ id: z.string().min(1), reason: z.string().trim().min(1, 'Say why').max(500) }),
	async (raw) => {
		await requireCapability('inventory.reopen');
		const data = raw as { id: string; reason: string };
		try {
			await reopenOrder(data.id, data.reason);
		} catch (err) {
			mapDomainError(err);
		}
		void getOrder(data.id).refresh();
		refreshRestockLists();
		return { success: true };
	}
);

export const useStock = form(
	z.object({
		itemId: z.string(),
		quantity: z.number().int().min(1),
		notes: z.string().max(1000).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageStock');
		const currentUser = requireUser();
		const data = raw as { itemId: string; quantity: number; notes?: string };
		await consumeStock({
			itemId: data.itemId,
			quantity: data.quantity,
			actorId: currentUser.id,
			notes: data.notes
		});
		void getStaffItemDetail(data.itemId).refresh();
		void getItemMovementFeed({ id: data.itemId }).refresh();
		return { success: true };
	}
);

/** A stocktake correction — the honest way to change a count. */
export const correctStock = form(
	z.object({
		itemId: z.string(),
		delta: z.number().int(),
		notes: z.string().max(1000).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageStock');
		const currentUser = requireUser();
		const data = raw as { itemId: string; delta: number; notes?: string };
		if (data.delta === 0) error(400, 'An adjustment of zero changes nothing');
		await adjustStock({
			itemId: data.itemId,
			delta: data.delta,
			actorId: currentUser.id,
			notes: data.notes
		});
		void getStaffItemDetail(data.itemId).refresh();
		void getItemMovementFeed({ id: data.itemId }).refresh();
		return { success: true };
	}
);

// ---------------------------------------------------------------------------
// Forms — Categories & locations
// ---------------------------------------------------------------------------

export const addCategory = form(
	z.object({
		name: z.string().min(1).max(100),
		displayOrder: z.string().optional(),
		pricingTier: z.string()
	}),
	async (raw) => {
		await requireCapability('inventory.manageItems');
		const data = raw as { name: string; displayOrder?: string; pricingTier: string };
		const cat = await createCategory({
			name: data.name,
			displayOrder: data.displayOrder ? parseInt(data.displayOrder, 10) : 0,
			pricingTier: data.pricingTier as 'major' | 'accessory'
		});
		void getEquipmentCategories().refresh();
		return { categoryId: cat.id };
	}
);

export const editCategory = form(
	z.object({
		id: z.string(),
		name: z.string().min(1).max(100).optional(),
		displayOrder: z.string().optional(),
		pricingTier: z.string().optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageItems');
		const data = raw as {
			id: string;
			name?: string;
			displayOrder?: string;
			pricingTier?: string;
		};
		const { id, ...rest } = data;
		await updateCategory(id, {
			name: rest.name,
			displayOrder: rest.displayOrder ? parseInt(rest.displayOrder, 10) : undefined,
			pricingTier: rest.pricingTier as 'major' | 'accessory' | undefined
		});
		void getEquipmentCategories().refresh();
		return { success: true };
	}
);

export const removeCategory = form(
	z.object({ id: z.string() }),
	unaudited('A catalogue grouping; the items and their records stay.', async (data) => {
		await requireCapability('inventory.manageItems');
		await deleteCategory(data.id as string);
		void getEquipmentCategories().refresh();
		return { success: true };
	})
);

export const addLocation = form(
	z.object({
		name: z.string().min(1).max(100),
		parentId: z.string().optional(),
		notes: z.string().max(2000).optional(),
		displayOrder: z.number().int().min(0).max(9999).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageItems');
		const data = raw as { name: string; parentId?: string; notes?: string; displayOrder?: number };
		const loc = await createLocation({
			name: data.name,
			parentId: data.parentId || undefined,
			notes: data.notes,
			displayOrder: data.displayOrder
		});
		void getLocations().refresh();
		void getLocationsWithCounts().refresh();
		return { locationId: loc.id };
	}
);

// ---------------------------------------------------------------------------
// Forms — Loans
// ---------------------------------------------------------------------------

export const scheduleLoanForm = form('unchecked', async (data, issue) => {
	await requireCapability('inventory.manageLoans');
	const result = scheduleLoanSchema.safeParse(data);
	if (!result.success) {
		const issues = result.error.issues
			.map((err) => {
				const key = String(err.path[0] ?? '');
				// `issue` is the form() helper's per-field bag, keyed by field name;
				// the field being reported comes from Zod at runtime, so the lookup
				// is a string index rather than a known property.
				// `issue` is kit's per-field bag, whose members are
				// `(message: string) => Issue`. The field name comes from Zod at
				// runtime, so this is a string index; the value type is taken from
				// `issue` itself rather than from `@standard-schema/spec`, which kit
				// pulls in transitively and this package does not depend on.
				type IssueFn = Extract<(typeof issue)[keyof typeof issue], (message: string) => unknown>;
				return (issue as Record<string, IssueFn | undefined>)[key]?.(err.message);
			})
			.filter(Boolean);
		(await import('@sveltejs/kit')).invalid(...issues);
	}
	const loanId = (data as { loanId: string }).loanId;
	await scheduleLoan(loanId, {
		itemId: result.data!.itemId,
		scheduledPickupDate: calendarDate(result.data!.scheduledPickupDate)
	});
	void getStaffLoanDetail(loanId).refresh();
	return { success: true };
});

export const checkoutLoanForm = form('unchecked', async (data, issue) => {
	await requireCapability('inventory.manageLoans');
	const currentUser = requireUser();
	const result = checkoutLoanSchema.safeParse(data);
	if (!result.success) {
		const issues = result.error.issues
			.map((err) => {
				const key = String(err.path[0] ?? '');
				// `issue` is the form() helper's per-field bag, keyed by field name;
				// the field being reported comes from Zod at runtime, so the lookup
				// is a string index rather than a known property.
				// `issue` is kit's per-field bag, whose members are
				// `(message: string) => Issue`. The field name comes from Zod at
				// runtime, so this is a string index; the value type is taken from
				// `issue` itself rather than from `@standard-schema/spec`, which kit
				// pulls in transitively and this package does not depend on.
				type IssueFn = Extract<(typeof issue)[keyof typeof issue], (message: string) => unknown>;
				return (issue as Record<string, IssueFn | undefined>)[key]?.(err.message);
			})
			.filter(Boolean);
		(await import('@sveltejs/kit')).invalid(...issues);
	}
	const loanId = (data as { loanId: string }).loanId;
	await checkoutLoan(loanId, {
		dueDate: calendarDate(result.data!.dueDate),
		assetId: result.data!.assetId,
		actorId: currentUser.id,
		reason: result.data!.reason
	});
	void getStaffLoanDetail(loanId).refresh();
	return { success: true };
});

export const createLoan = form(
	z.object({
		userId: z.string(),
		itemId: z.string().optional(),
		// Staff's Create Loan modal binds this with `field=`, so it arrives as a
		// number. The member-facing `submitLoanRequest` below uses a bare `name=`
		// and still gets a string.
		quantity: z.number().int().min(1).optional(),
		requestedPickupDate: z.string().min(1),
		estimatedReturnDate: z.string().min(1),
		memberNotes: z.string().max(1000).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageLoans');
		const data = raw as {
			userId: string;
			itemId?: string;
			quantity?: number;
			requestedPickupDate: string;
			estimatedReturnDate: string;
			memberNotes?: string;
		};
		await requestLoan(data.userId, {
			itemId: data.itemId || undefined,
			quantity: data.quantity ?? 1,
			requestedPickupDate: calendarDate(data.requestedPickupDate),
			estimatedReturnDate: calendarDate(data.estimatedReturnDate),
			memberNotes: data.memberNotes
		});
		return { success: true };
	}
);

export const submitLoanRequest = form(
	z.object({
		itemId: z.string().optional(),
		quantity: z.string().optional(),
		requestedPickupDate: z.string().min(1),
		estimatedReturnDate: z.string().min(1),
		memberNotes: z.string().max(1000).optional()
	}),
	async (raw) => {
		const data = raw as {
			itemId?: string;
			quantity?: string;
			requestedPickupDate: string;
			estimatedReturnDate: string;
			memberNotes?: string;
		};
		const currentUser = requireUser();

		const loan = await requestLoan(currentUser.id, {
			itemId: data.itemId || undefined,
			quantity: data.quantity ? parseInt(data.quantity, 10) : 1,
			requestedPickupDate: calendarDate(data.requestedPickupDate),
			estimatedReturnDate: calendarDate(data.estimatedReturnDate),
			memberNotes: data.memberNotes
		});

		return { success: true, loanId: loan.id, missingClearance: loan.missingClearanceName };
	}
);

export const cancelLoan = form(z.object({ id: z.string() }), async (data) => {
	const { locals } = getRequestEvent();
	if (!locals.user) throw error(401, 'Not authenticated');

	const loanId = data.id as string;
	const loan = await getLoanById(loanId);
	if (!loan) throw error(404, 'Loan not found');

	// Staff may cancel at any point; the borrower only before pickup.
	const role = await requireCapabilityOrOwner('inventory.manageLoans', loan.userId);
	if (role === 'owner') {
		if (loan.status !== 'requested' && loan.status !== 'scheduled') {
			throw error(400, 'Cannot cancel a loan that has been checked out');
		}
	}

	await cancelLoanService(loanId);
	void getStaffLoanDetail(loanId).refresh();
	return { success: true };
});

export const returnLoan = form(
	z.object({
		id: z.string(),
		staffNotes: z.string().max(2000).optional(),
		// `''` is the "not checked" option; see `reportAssetDamage`.
		condition: z.enum(['', ...equipmentConditions]).optional(),
		flagNote: z.string().max(1000).optional(),
		flagBlocksUse: z.boolean().optional()
	}),
	async (data) => {
		await requireCapability('inventory.manageLoans');
		const currentUser = requireUser();
		const flagNote = data.flagNote?.trim();
		await returnLoanService(data.id as string, (data.staffNotes as string) || undefined, {
			actorId: currentUser.id,
			condition: data.condition || undefined,
			flags: flagNote ? [{ note: flagNote, blocksUse: data.flagBlocksUse ?? false }] : undefined
		});
		void getStaffLoanDetail(data.id as string).refresh();
		return { success: true };
	}
);

// ---------------------------------------------------------------------------
// Staff user record (/staff/members/[id])
// ---------------------------------------------------------------------------
// Read-only, staff-guarded, and scoped by an explicit userId argument rather
// than `params.id`, which on a remote call comes from a caller-supplied header.
// ---------------------------------------------------------------------------

export const getUserLoans = query(z.string(), async (userId) => {
	await requireCapability('inventory.read');
	const { rows } = await listUserLoans(userId, [...ACTIVE_LOAN_STATUSES, ...PAST_LOAN_STATUSES]);
	return rows;
});

// ---------------------------------------------------------------------------
// Replenishment & spend
// ---------------------------------------------------------------------------

/**
 * Everything at or below its reorder point — the list you take to the shop.
 *
 * Deliberately the whole list, not a page of it: it is bounded by how many
 * things the collective stocks, and a paginated shopping list is a worse
 * shopping list.
 */
export const getRestockList = query(z.enum(inventorySections), async (section) => {
	await requireCapability('inventory.report');
	const rows = await listLowStock({ section });
	return {
		rows,
		outCount: rows.filter((r) => r.isOut).length
	};
});

/** One restock list per section (#2573); a stock change can move either. */
function refreshRestockLists() {
	for (const section of inventorySections) void getRestockList(section).refresh();
}

const spendRange = z.object({
	from: z.string().optional(),
	to: z.string().optional()
});

/**
 * Purchase spend per category over a window.
 *
 * Defaults to the current calendar year, because that is the window the board
 * and the funders ask about. Donations and grants are excluded by
 * `spendByCategory` itself — counting a gift as spend would overstate the
 * budget by exactly what the collective was given.
 */
export const getSpendReport = query(spendRange, async (range) => {
	await requireCapability('inventory.report');

	const now = new Date();
	const yearStart = `${clubToday(now).slice(0, 4)}-01-01`;
	const from = dayStart(range.from ?? yearStart);
	const to = range.to ? dayEnd(range.to) : now;

	// Two sources, deliberately not one. `spendByCategory` counts acquisition
	// lines, and an acquisition means goods arrived and entered stock — a labor
	// invoice arrives as nothing, has no line and belongs to no equipment
	// category. Two blocks on one page is honest; one source that has quietly
	// learned to mean two things is not.
	const [rows, sources, services] = await Promise.all([
		spendByCategory(from, to),
		spendBySource(from, to),
		contractorSpend(from, to)
	]);
	const totalCents = rows.reduce((sum, r) => sum + Number(r.totalCents), 0);
	const servicesCents = services.reduce((sum, r) => sum + Number(r.totalCents), 0);

	return {
		from: range.from ?? yearStart,
		to: range.to ?? clubToday(now),
		rows: rows.map((r) => ({
			categoryId: r.categoryId,
			categoryName: r.categoryName,
			totalCents: Number(r.totalCents),
			units: Number(r.units),
			// Share of the window's spend, so the table reads without arithmetic.
			share: totalCents > 0 ? Number(r.totalCents) / totalCents : 0
		})),
		totalCents,
		sources: sources.map((r) => ({
			sourceName: r.sourceName,
			acquisitionCount: Number(r.acquisitionCount),
			totalCents: Number(r.totalCents),
			share: totalCents > 0 ? Number(r.totalCents) / totalCents : 0
		})),
		services: services.map((r) => ({
			trade: r.trade,
			jobCount: Number(r.jobCount),
			totalCents: Number(r.totalCents)
		})),
		servicesCents
	};
});

// ---------------------------------------------------------------------------
// Form 8282
// ---------------------------------------------------------------------------

/**
 * Donated units disposed of within three years, where nobody has yet recorded
 * what happened about Form 8282.
 *
 * Only gifts CMC signed a Form 8283 for can owe a filing — that signature is
 * what makes something "charitable deduction property" — so the rest come back
 * as `noFormOnRecord`, a count rather than a queue.
 *
 * Still a flag for a human rather than a determination: the remaining facts
 * (what was claimed, whether the disposal counts) live on paper.
 */
export const getForm8282Obligations = query(z.void(), async () => {
	await requireCapability('inventory.manageAcquisitions');
	const { obligations, noFormOnRecord } = await listForm8282Obligations();
	return {
		noFormOnRecord,
		rows: obligations.map((r) => ({
			id: r.id,
			assetTag: r.assetTag,
			itemName: r.item.name,
			donor: r.donor,
			acquiredAt: r.acquiredAt,
			disposedAt: r.retiredAt,
			retiredReason: r.retiredReason,
			acknowledged: r.acknowledgedAt !== null,
			fairValueCents: r.fairValueCents,
			state: r.status.state,
			dueBy: r.status.dueBy,
			daysRemaining: r.status.daysRemaining
		})),
		overdueCount: obligations.filter((r) => r.status.state === 'overdue').length
	};
});

export const recordForm8282 = form(
	z.object({ id: z.string(), note: z.string().min(1).max(1000) }),
	async (raw) => {
		await requireCapability('inventory.manageAcquisitions');
		const data = raw as { id: string; note: string };
		await resolveForm8282(data.id, data.note);
		void getForm8282Obligations().refresh();
		void getStaffAssetDetail(data.id).refresh();
		return { success: true };
	}
);

// ---------------------------------------------------------------------------
// Acquisitions
// ---------------------------------------------------------------------------

/**
 * What arrived, from whom, for how much.
 *
 * Receiving has always written these rows; nothing has ever been able to read
 * them back. That is why the disclosure columns sat empty in production — a
 * Form 8283 is signed weeks after the gift walks in, and there was no acquisition
 * to come back to.
 */
/** Twenty-five fits a screen without scrolling the header away. */
const ACQUISITIONS_PAGE_SIZE = 25;

export const getAcquisitions = query(
	z.object({
		kind: z.enum(acquisitionKinds).optional(),
		from: z.string().optional(),
		to: z.string().optional(),
		awaitingReimbursement: z.boolean().optional(),
		page: z.number().int().positive().optional()
	}),
	async (opts) => {
		await requireCapability('inventory.manageAcquisitions');

		const [{ rows, pagination }, owedCount] = await Promise.all([
			listAcquisitions(
				{
					kind: opts.kind,
					from: opts.from ? dayStart(opts.from) : undefined,
					to: opts.to ? dayEnd(opts.to) : undefined,
					awaitingReimbursement: opts.awaitingReimbursement
				},
				{ page: opts.page ?? 1, pageSize: ACQUISITIONS_PAGE_SIZE }
			),
			countAwaitingReimbursement()
		]);

		return {
			rows: rows.map((r) => ({
				id: r.id,
				kind: r.kind,
				occurredAt: r.occurredAt,
				donorName: r.donorName,
				reference: r.reference,
				totalCents: r.totalCents ?? r.linesTotalCents,
				lineCount: r.lineCount,
				paidByName: r.paidByName,
				awaitingReimbursement: awaitingReimbursement(r),
				paidAsGift: r.paidAsGift,
				reimbursedAt: r.reimbursedAt,
				acknowledgedAt: r.acknowledgedAt
			})),
			pagination,
			owedCount
		};
	}
);

/**
 * One acquisition, everything about it.
 *
 * Composed rather than fanned out: the page reads this once and nothing else.
 * `getAcquisitionById` already gathers lines, movements and receipts in one
 * round trip, so this only shapes the DTO. The payer picker searches through
 * the existing `/api/users/search`, the way `CreateLoanAction` does, rather
 * than shipping a member list nobody has asked for yet.
 */
export const getStaffAcquisitionDetail = query(z.string(), async (id) => {
	await requireCapability('inventory.read');

	// The catalog rides along so the page can itemise a receipt without a second
	// query in flight — `no-concurrent-remote-queries`, and the same reason
	// `getIntakePage` composes its picker server-side.
	const [acq, { rows: items }] = await Promise.all([
		getAcquisitionById(id),
		listItems({}, { pageSize: 1000 })
	]);
	if (!acq) error(404, 'Acquisition not found');

	// The gear request this arrival answered, named rather than left as an id.
	const fulfils = acq.suggestionId ? await getSuggestionBrief(acq.suggestionId) : null;

	return {
		...acq,
		fulfils,
		items: items.map((i) => ({ id: i.id, name: i.name, kind: i.kind })),
		linesTotalCents: acq.lines.reduce((sum, l) => sum + l.quantity * (l.unitValueCents ?? 0), 0),
		awaitingReimbursement: awaitingReimbursement(acq)
	};
});

/**
 * Amending an acquisition.
 *
 * A cleared number field is *dropped* from a remote `form()` payload rather than
 * sent as null, so an absent key here means untouched. Clearing a value that is
 * already set therefore needs its own signal, which the text fields carry as an
 * empty string.
 */
export const editAcquisition = form(
	z.object({
		id: z.string(),
		sourceName: z.string().max(255).optional(),
		reference: z.string().max(100).optional(),
		fairValueCents: z.number().int().min(0).optional(),
		fairValueBasis: z.string().max(1000).optional(),
		intendedUse: z.string().max(1000).optional(),
		monetized: z.boolean().optional().default(false),
		paidByUserId: z.string().optional(),
		paidAsGift: z.boolean().optional().default(false),
		/** What the receipt says. Authoritative over the lines — see the detail page. */
		totalCents: z.number().int().min(0).optional(),
		/**
		 * Who gave it. Deliberately not `paidByUserId`: that one is a debt, and
		 * the schema's own comment warns against conflating the two.
		 */
		donorUserId: z.string().optional(),
		/**
		 * Date and kind are editable because both are now *guessed* at entry.
		 * Two hundred rows typed in one sitting will contain wrong ones, and a
		 * mistyped kind is the expensive kind of wrong: it decides whether the
		 * row lands in this year's spend, in the gifts-in-kind report, or in
		 * neither. Without this the only fix was to delete and re-enter.
		 */
		occurredAt: z.string().optional(),
		kind: z.enum(acquisitionKinds).optional(),
		notes: z.string().max(2000).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageAcquisitions');
		const data = raw as {
			id: string;
			sourceName?: string;
			reference?: string;
			totalCents?: number;
			donorUserId?: string;
			fairValueCents?: number;
			fairValueBasis?: string;
			intendedUse?: string;
			monetized?: boolean;
			paidByUserId?: string;
			paidAsGift?: boolean;
			occurredAt?: string;
			kind?: AcquisitionKind;
			notes?: string;
		};

		try {
			await updateAcquisition(data.id, {
				// Absent means "the form did not ask", not "clear it" — the same
				// distinction that made saving a unit erase its location.
				...(data.occurredAt ? { occurredAt: calendarDate(data.occurredAt) } : {}),
				...(data.kind ? { kind: data.kind } : {}),
				sourceName: data.sourceName || null,
				reference: data.reference || null,
				fairValueCents: data.fairValueCents ?? null,
				fairValueBasis: data.fairValueBasis || null,
				intendedUse: data.intendedUse || null,
				monetized: data.monetized ?? false,
				paidByUserId: data.paidByUserId || null,
				paidAsGift: data.paidAsGift ?? false,
				totalCents: data.totalCents ?? null,
				donorUserId: data.donorUserId || null,
				notes: data.notes || null
			});
		} catch (err) {
			mapDomainError(err);
		}

		void getStaffAcquisitionDetail(data.id).refresh();
		return { success: true };
	}
);

/**
 * Recording that CMC signed the donor's Form 8283.
 *
 * **This is the switch that arms Form 8282.** Until it is set, a donated unit
 * can be disposed of and the Form 8282 filter on Acquisitions stays silent, because a
 * gift with no signed 8283 is not "charitable deduction property" and owes
 * nothing. The rule shipped in #302/#309 with no way to reach it.
 */
export const recordForm8283 = form(
	z.object({
		id: z.string(),
		signedOn: z.string().min(1),
		appraisalRef: z.string().max(255).optional()
	}),
	async (raw) => {
		await requireCapability('inventory.manageAcquisitions');
		const data = raw as { id: string; signedOn: string; appraisalRef?: string };

		if (!/^\d{4}-\d{2}-\d{2}$/.test(data.signedOn)) error(400, 'That is not a date');
		const signedOn = calendarDate(data.signedOn);

		try {
			await acknowledgeForm8283(data.id, {
				acknowledgedAt: signedOn,
				appraisalRef: data.appraisalRef || null
			});
		} catch (err) {
			mapDomainError(err);
		}

		void getStaffAcquisitionDetail(data.id).refresh();
		// A newly-signed 8283 can make an already-disposed unit reportable, so the
		// compliance queue has to be re-read rather than left to go stale.
		void getForm8282Obligations().refresh();
		return { success: true };
	}
);

/**
 * Add one line to an acquisition recorded from its receipt alone.
 *
 * The stock moves now rather than when the header was written, which is the
 * honest order: nobody knew what arrived until somebody read the picture.
 */
export const addAcquisitionLineForm = form(
	z.object({
		acquisitionId: z.string().min(1),
		itemId: z.string().min(1, 'Pick what it was'),
		quantity: z.number().int().min(1).max(9999),
		unitValueCents: z.number().int().min(0).optional()
	}),
	async (raw) => {
		const currentUser = requireUser();
		await requireCapability('inventory.manageAcquisitions');
		const data = raw as {
			acquisitionId: string;
			itemId: string;
			quantity: number;
			unitValueCents?: number;
		};

		try {
			await addAcquisitionLine(
				data.acquisitionId,
				{
					itemId: data.itemId,
					quantity: data.quantity,
					unitValueCents: data.unitValueCents
				},
				currentUser.id
			);
		} catch (err) {
			mapDomainError(err);
		}

		// The line moved stock, so the catalog's on-hand numbers and the tagging
		// backlog both changed with it.
		void getStaffAcquisitionDetail(data.acquisitionId).refresh();
		void getUntaggedAssets().refresh();
		refreshRestockLists();
		return { success: true };
	}
);

export const markAcquisitionReimbursed = form(z.object({ id: z.string() }), async (raw) => {
	await requireCapability('inventory.manageAcquisitions');
	const data = raw as { id: string };

	try {
		await markReimbursed(data.id);
	} catch (err) {
		mapDomainError(err);
	}

	void getStaffAcquisitionDetail(data.id).refresh();
	return { success: true };
});

// ---------------------------------------------------------------------------
// Attached resources
// ---------------------------------------------------------------------------

export const getItemResources = query(z.string(), async (itemId) => {
	await requireCapability('inventory.read');
	const [resources, linkable] = await Promise.all([
		listItemResources(itemId),
		listLinkableArticles(itemId)
	]);
	return { ...resources, linkable };
});

export const linkItemArticle = form(
	z.object({ itemId: z.string(), articleId: z.string() }),
	async (raw) => {
		await requireCapability('inventory.manageItems');
		const data = raw as { itemId: string; articleId: string };
		await linkArticle(data.itemId, data.articleId);
		void getItemResources(data.itemId).refresh();
		return { success: true };
	}
);

export const unlinkItemArticle = form(
	z.object({ itemId: z.string(), linkId: z.string() }),
	async (raw) => {
		await requireCapability('inventory.manageItems');
		const data = raw as { itemId: string; linkId: string };
		await unlinkArticle(data.linkId);
		void getItemResources(data.itemId).refresh();
		return { success: true };
	}
);

/**
 * A member reporting a broken unit.
 *
 * `requireUser` and not a capability, deliberately — whoever finds a cracked
 * cabinet is usually the person who just picked it up. The service takes the
 * unit out of service on their say-so; the trade is argued there.
 */
export const reportAssetDamage = form(
	z.object({
		assetId: z.string(),
		note: z.string().min(1).max(1000),
		// `''` is in the enum because the "Not sure" option submits one, and a
		// bare `.optional()` rejects an empty string rather than ignoring it —
		// which silently failed the whole submit, so the unit never went out of
		// service and the note was never recorded. Not `.transform()`: that breaks
		// `fields` inference on a remote `form()`.
		condition: z.enum(['', 'fair', 'poor']).optional()
	}),
	async (raw) => {
		const currentUser = requireUser();
		const data = raw as { assetId: string; note: string; condition?: '' | 'fair' | 'poor' };
		try {
			await reportDamage({
				assetId: data.assetId,
				note: data.note,
				condition: data.condition || undefined,
				reportedByUserId: currentUser.id
			});
		} catch (err) {
			mapDomainError(err);
		}
		void getMemberAsset(data.assetId).refresh();
		void getStaffAssetDetail(data.assetId).refresh();
		return { success: true };
	}
);

// ---------------------------------------------------------------------------
// Composed page queries — one load-bearing query per page
// ---------------------------------------------------------------------------

/**
 * The staff item detail page's one load-bearing query.
 *
 * The item, its units, its ledger and its loan history are all keyed by the same
 * id and all first paint, so they assemble here rather than racing each other
 * out of the component — the shape that stops a page rendering past kit 2.64.
 *
 * The category list is deliberately *not* here. It is unparameterized and its
 * own mutations refresh it by name, with no item id to key a wrapper with, so it
 * lives in `CategoryOptions` instead.
 */
export const getStaffItemDetail = query(z.string(), async (id) => {
	// Movements and loans are the page's lazy history cards, not part of this read.
	const [item, assets] = await Promise.all([getItem(id), getItemAssets(id)]);
	// After the guarded reads above: `getItem` has already required `inventory.read`.
	const sections = await itemSections(id, { canTriage: await can('inventory.manageAssets') });
	// The edit form's clearance choices: live ones, and the item's own even if archived.
	const clearances = (await listCertifications({ includeInactive: true }))
		.filter((c) => c.isActive || c.id === item.clearanceId)
		.map((c) => ({ id: c.id, name: c.name }));
	return { item, assets, clearances, ...sections };
});

/** The staff asset detail page's one load-bearing query. Its history is `getAssetHistory`. */
export const getStaffAssetDetail = query(z.string(), async (id) => {
	const asset = await getAsset(id);

	// Computed here rather than in the component: the rule is server-side and
	// depends on the acquisition this unit arrived on, which the asset row only
	// points at.
	const acq = asset.acquisitionId ? await getAcquisitionById(asset.acquisitionId) : null;
	const form8282 = form8282Status(
		{
			acquiredAt: acq?.occurredAt ?? null,
			wasDonated: acq?.kind === 'donation',
			acknowledged: acq?.acknowledgedAt != null,
			disposedAt: asset.retiredAt,
			resolvedAt: asset.form8282ResolvedAt
		},
		new Date()
	);

	return { asset, form8282, donor: acq?.donorName ?? null };
});

/**
 * The staff loan detail page's one load-bearing query.
 *
 * `getAvailableItems` has no mutations refreshing it, so unlike the category
 * list it composes cleanly. It stays exported for `CreateLoanAction`, which
 * loads it in its own markup.
 */
export const getStaffLoanDetail = query(z.string(), async (id) => {
	const [loan, availableItems] = await Promise.all([getLoan(id), getAvailableItems()]);
	const availableAssets = loan.itemId ? await getAvailableAssets(loan.itemId) : [];
	return { loan, availableItems, availableAssets };
});

/** The member equipment page's one load-bearing query. */
export const getMemberEquipmentPage = query(memberEquipmentFilters, async (filters) => {
	const [equipment, meta] = await Promise.all([
		getMemberEquipment(filters),
		getMemberEquipmentMeta()
	]);
	return { equipment, meta };
});

/**
 * The donation wishlist on `/contribute`. **Unguarded on purpose** — it is a
 * public page — so the service returns names and a claimed flag only. A
 * signed-in viewer additionally learns which pledge is their own.
 */
export const getPublicWishlist = query(async () => {
	const { locals } = getRequestEvent();
	return {
		...(await getDonationWishlist(locals.user?.id)),
		signedIn: Boolean(locals.user)
	};
});

/** "I'll bring it" (#1492). Members only, so staff know whom to expect. */
export const pledgeWishlistItem = form(
	z.object({ subjectType: z.enum(wishlistPledgeSubjects), subjectId: z.string().min(1).max(64) }),
	async (data) => {
		const currentUser = requireUser();
		if (!(await isOnWishlist(data.subjectType, data.subjectId))) {
			error(404, 'That is no longer on the wishlist.');
		}
		try {
			await pledgeEntry({ userId: currentUser.id, ...data });
		} catch (err) {
			mapDomainError(err);
		}
		void getPublicWishlist().refresh();
		return { success: true };
	}
);

/**
 * A non-member's "I'll bring it" (#1565). Unguarded like the page it sits on:
 * Turnstile and a per-address limit stand in for an account, and nothing is
 * held until the address confirms from the email.
 */
export const pledgeWishlistAsGuest = form(
	z.object({
		subjectType: z.enum(wishlistPledgeSubjects),
		subjectId: z.string().min(1).max(64),
		name: z.string().trim().min(1, 'Tell us who to expect').max(SHORT_TEXT_MAX),
		email: z.string().trim().email('We need an email to confirm it').max(320),
		turnstileToken: z.string().min(1)
	}),
	async ({ turnstileToken, ...data }, issue) => {
		const { request } = getRequestEvent();
		if (!(await verifyTurnstile(turnstileToken, request.headers.get('CF-Connecting-IP')))) {
			invalid(issue.turnstileToken('Verification failed. Please try again.'));
		}
		const email = data.email.toLowerCase();
		if (!(await allowRateLimited(`wishlist-pledge:${email}`, 5, 86_400))) {
			error(429, 'Too many pledges from this address today. Try again tomorrow.');
		}
		if (!(await isOnWishlist(data.subjectType, data.subjectId))) {
			error(404, 'That is no longer on the wishlist.');
		}
		try {
			await startGuestPledge(data);
		} catch (err) {
			mapDomainError(err);
		}
		return { success: true };
	}
);

/** What a confirmation link is for. Reading it changes nothing; the POST does. */
export const getWishlistPledgeConfirmation = query(z.string().min(1).max(128), async (token) =>
	getGuestPledge(token)
);

export const confirmWishlistPledge = form(
	z.object({ token: z.string().min(1).max(128) }),
	async ({ token }) => {
		const result = await confirmGuestPledge(token);
		if (result.status === 'confirmed') void getPublicWishlist().refresh();
		return result;
	}
);

export const releaseWishlistPledge = form(
	z.object({ pledgeId: z.string().min(1).max(64) }),
	async (data) => {
		const currentUser = requireUser();
		try {
			await releasePledge({ userId: currentUser.id, pledgeId: data.pledgeId });
		} catch (err) {
			mapDomainError(err);
		}
		void getPublicWishlist().refresh();
		return { success: true };
	}
);
