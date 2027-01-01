import type { CreditType } from '#lib/server/db/schema/finance.js';

// ---------------------------------------------------------------------------
// Site
// ---------------------------------------------------------------------------

export const DEFAULT_TIMEZONE = 'America/Los_Angeles';

/** Site name appended to every document title, as `<page> | <SITE_NAME>`. */
export const SITE_NAME = 'Corvallis Music Collective';

/** Build a document title. Pass nothing for the bare site name. */
export function pageTitle(title?: string): string {
	return title ? `${title} | ${SITE_NAME}` : SITE_NAME;
}

// ---------------------------------------------------------------------------
// Surfaces switched off in code
// ---------------------------------------------------------------------------

/**
 * The only feature switches (#2116, #3117): turning one on is a deploy, and no
 * staff page or KV key can. Nav, routes, remotes and links all read this object
 * at call time, never at module load, which is what lets a spec switch one on.
 * Server code gates with `requireFeature`/`isFeatureEnabled`, universal code
 * with `requireSurface`.
 */
export const surfaces: Record<
	'classifieds' | 'ballots' | 'directMessages' | 'bandAudio' | 'cmcRadio',
	boolean
> = {
	classifieds: false,
	ballots: false,
	directMessages: false,
	bandAudio: false,
	cmcRadio: false
};
export type Surface = keyof typeof surfaces;

// The e2e build (playwright.config.ts) switches on the surfaces its specs walk.
// The cast is for tsx scripts, which import this file with no `import.meta.env`.
for (const name of String(
	(import.meta.env as ImportMetaEnv | undefined)?.VITE_E2E_SURFACES ?? ''
).split(',')) {
	if (isSurface(name)) surfaces[name] = true;
}

/** Is this string a key of `surfaces`? For names written outside code, like frontmatter. */
export function isSurface(name: string): name is Surface {
	return Object.hasOwn(surfaces, name);
}

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

export const SEARCH_LIMIT = 20;
export const LIST_LIMIT = 100;

// ---------------------------------------------------------------------------
// Text field limits
// ---------------------------------------------------------------------------
//
// These are *application* conventions, not database constraints — every text
// column in the schema is a bare SQLite `text()` with no length at all. The 255
// is inherited from the Laravel/MySQL app this replaced, where it meant
// varchar(255). Kept because it is a sane cap and changing it would be churn,
// but do not read it as something the database enforces.
//
// Named per *kind of field*, deliberately, rather than one constant reused
// everywhere the number happens to be the same. A shared constant asserts that
// two fields must change together; that is true of "every single-line name in
// the app" and false of, say, a flag reason, which has its own limit next to
// the rest of the flag rules.

/** Single-line text: names, titles, slugs, locations. */
export const SHORT_TEXT_MAX = 255;

/** A one-or-two-sentence field: summaries, short bios, availability notes. */
export const BLURB_MAX = 500;

/** Multi-paragraph prose: descriptions, longer bios. */
export const LONG_TEXT_MAX = 2000;

/** Free-text staff/member notes attached to a record. */
export const NOTES_MAX = 1000;

// ---------------------------------------------------------------------------
// Finance
// ---------------------------------------------------------------------------

export const DOLLARS_PER_UNIT = 5;

// Free-hours credits are stored as 30-minute blocks: one credit covers half an
// hour of practice-room time. The credit currency lives in the data layer (DB,
// services, remotes); the UI presents it as hours via `creditsToHours`, and the
// money path values one credit at half the hourly room rate.
export const MINUTES_PER_CREDIT = 30;

/** Convert a credit count (30-min blocks) to display hours. 24 → 12. */
export function creditsToHours(credits: number): number {
	return (credits * MINUTES_PER_CREDIT) / 60;
}

/** Convert hours of room time to credits (30-min blocks). 1.5h → 3. */
export function hoursToCredits(hours: number): number {
	return Math.round((hours * 60) / MINUTES_PER_CREDIT);
}

/** Cents value of one free-hours credit at a given hourly room rate. */
export function creditValueCents(hourlyRateCents: number): number {
	return Math.round((hourlyRateCents * MINUTES_PER_CREDIT) / 60);
}

/**
 * Cents value of donated time, at a given hourly rate.
 *
 * Beside `creditValueCents` but deliberately not merged with it: that one is
 * what an hour of volunteering *buys* a member, this one is what an hour was
 * *worth* to the collective. They answer to different rates and different
 * audiences, and a shared helper would invite reading one number as the other.
 *
 * Rounds rather than truncates, and rounds once at the end -- valuing minutes
 * in SQL would truncate on integer division, which is why the aggregate queries
 * return minutes and the money is computed here.
 */
export function valueOfMinutesCents(minutes: number, hourlyRateCents: number): number {
	return Math.round((minutes * hourlyRateCents) / 60);
}

// Equipment credits are denominated in cents (1 credit = 1¢ of equipment-loan
// charge), granted 1:1 with the member's monthly contribution. The cap bounds
// rollover hoarding — 25000 = $250 of accrued credit.
export const creditTypeConfig: Record<CreditType, { maxBalance: number | null }> = {
	free_hours: { maxBalance: null },
	equipment_credits: { maxBalance: 25000 }
};

/**
 * The most one `credit.comp` adjustment may add, per credit type. Anything
 * above it, any deduction, and any type at 0 needs `credit.adjust`.
 */
export const creditCompCeiling: Record<CreditType, number> = {
	free_hours: 4, // 2 hours
	equipment_credits: 0
};

// ---------------------------------------------------------------------------
// Reservations
// ---------------------------------------------------------------------------

/**
 * How far ahead a confirmed booking is issued its door code, and how far ahead
 * the member dashboard asks for a balance owed. The lock has finite user slots,
 * so codes are not minted for the whole calendar at once.
 */
export const BOOKING_LEAD_DAYS = 3;

/**
 * How long an unreferenced `media` row is left alone before the sweep reaps it
 * and deletes its R2 object.
 *
 * Uploading and attaching are two steps, so an object that nothing points at is
 * an ordinary intermediate state, not garbage — a member picking an image and
 * then filling in the rest of a form sits in it for as long as the form takes.
 * The window is what keeps the sweep from deleting a file out from under someone
 * mid-upload. Rails' `purge_unattached` guards the same hazard.
 *
 * A day is far longer than any form takes and still bounds how long an abandoned
 * upload is billed for. See docs/architecture/domain-model.md#already-unified-references.
 */
export const MEDIA_SWEEP_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * How long a file stays in R2 after its newest `media_removal`. Not
 * `MEDIA_SWEEP_GRACE_MS`, which counts from upload and guards an unfinished
 * form: here staff restore a file they learn about later, so the window is long.
 */
export const MEDIA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How long a soft-deleted `file` row is left alone before the sweep reaps it and
 * deletes its private R2 object.
 *
 * **Deliberately not `MEDIA_SWEEP_GRACE_MS`.** The two constants sit together
 * and guard different hazards. Media's day protects the gap between uploading an
 * object and attaching it, which is a state a member passes through. A
 * document's row and object are written in one request, so no such gap exists —
 * what the delay buys instead is an undo window on a destructive click, and a
 * week is the useful size for "the minutes I deleted on Monday". See
 * docs/architecture/domain-model.md#already-unified-references.
 */
export const DOCUMENT_SWEEP_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** The longest note that may ride a group document. */
export const DOCUMENT_DESCRIPTION_MAX = 500;

/** The latest start that is inside `BOOKING_LEAD_DAYS` at `now`. */
export function bookingLeadHorizon(now: Date = new Date()): Date {
	return new Date(now.getTime() + BOOKING_LEAD_DAYS * 24 * 60 * 60 * 1000);
}

// ---------------------------------------------------------------------------
// Ticket contributions
// ---------------------------------------------------------------------------

/** Quick-pick amounts, in cents, offered beside the ticket contribution field. */
export const TICKET_CONTRIBUTION_PRESETS = [500, 1000, 2500] as const;

/** Anything above this is a typo, not a gift. */
export const TICKET_CONTRIBUTION_MAX_CENTS = 100_000;
// ---------------------------------------------------------------------------
// The ticket sliding scale
// ---------------------------------------------------------------------------

/**
 * Where the split bar opens on a ticket: the collective's suggested share of
 * what is actually divisible, in basis points.
 *
 * This is the house suggestion, and it is not the deal. CMC's standing
 * arrangement is 70% of the door to the bands, but a bill with three acts on
 * three different deals has no single percentage — the deal itself lives on
 * `production_slot` (see `docs/architecture/domain-model.md#where-event_listing-sits`). Say "we
 * suggest 70% to the acts" in copy, never "the acts' deal is 70%".
 *
 * The acts' 70% is a guarantee against the **suggested price**, not against
 * what the buyer paid. Anything above the suggestion opens as the collective's
 * and stays the buyer's to redirect — a gift they cannot direct is not one.
 */
export const TICKET_COLLECTIVE_SHARE_BPS = 3000;

/**
 * Where the split bar opens on a band's own gig sold through us (#1470).
 *
 * The collective books no room and runs no door there, so it asks what it asks
 * of a record sale rather than a show's 30%. A default, not a rake: the buyer
 * may drag it to zero, and processing comes off the top either way.
 */
export const BAND_TICKET_PLATFORM_FEE_BPS = 1000;

/**
 * A ticket is free, or it costs at least this. Nothing in between: Stripe's own
 * charge minimum is 50¢ and its 30¢ fixed fee is a third of a $1 sale, so the
 * amounts this excludes are the ones where almost nothing reaches the acts.
 *
 * Load-bearing beyond the copy: `checkout()` skips the fee-coverage line item
 * entirely below 100¢ (`payment-service.ts`), which would silently charge a
 * buyer who ticked "cover fees" less than the preview promised. That branch is
 * unreachable from ticket checkout only because this floor sits above it. Move
 * it below 100 and the two diverge.
 */
export const TICKET_MIN_CHARGE_CENTS = 200;

/**
 * The most free tickets one email may hold for one show, across every purchase.
 *
 * A paid ticket has a card behind it, which is friction enough. A free one has
 * none, and the 1–10 cap on the purchase form is per submission rather than per
 * person — so without this, ten requests mint a sold-out show that nobody can
 * get into. Set at a party rather than a person: someone bringing five friends
 * is the case this exists to allow, not the case it exists to stop.
 */
export const FREE_TICKETS_PER_EMAIL = 6;

// ---------------------------------------------------------------------------
// Equipment pricing
// ---------------------------------------------------------------------------

export const DAILY_RATE_MAJOR = 500;
export const DAILY_RATE_ACCESSORY = 100;

/** Daily loan rate in cents; accessories are free for sustaining members. */
export function loanDailyRateCents(pricingTier: PricingTier, isSustainingMember: boolean): number {
	if (pricingTier === 'accessory' && isSustainingMember) return 0;
	return pricingTier === 'major' ? DAILY_RATE_MAJOR : DAILY_RATE_ACCESSORY;
}

/** Chargeable loan days: started 24-hour blocks from pickup, minimum one day. */
export function loanChargeDays(from: Date, to: Date): number {
	return Math.max(1, Math.ceil((to.getTime() - from.getTime()) / (1000 * 60 * 60 * 24)));
}

// Single formula shared with settlement (loan-service calculateLoanCharge) so
// the quoted estimate and the final charge can only differ by actual
// checkout/return times, never by a different rate or rounding rule.
export function estimateLoanCost(
	pickupDate: Date,
	returnDate: Date,
	pricingTier: PricingTier,
	isSustainingMember: boolean
): number {
	return (
		loanDailyRateCents(pricingTier, isSustainingMember) * loanChargeDays(pickupDate, returnDate)
	);
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

/**
 * What a group is. Roles, roster, announcements and documents behave identically
 * across all three — kind carries governance and nothing else: who may create
 * one, who may delete it, and whose events may hold the room for free.
 *
 * A band is a member's own project, created self-service. A club or committee is
 * a CMC program, and only staff can bring one into existence — which is what
 * makes free room time safe to grant by kind rather than by per-event approval.
 */
export const groupKinds = ['band', 'club', 'committee'] as const;
export type GroupKind = (typeof groupKinds)[number];

/** An announcement's title and markdown body — see docs/development/business-workflows.md#4-bands-creation-invitations-premium-pages. */
export const ANNOUNCEMENT_TITLE_MAX = 200;
export const ANNOUNCEMENT_BODY_MAX = 10000;

// What to call a group kind (`groupKindLabels`) lives in `#lib/terms.js`.

/**
 * How someone gets onto the roster.
 *
 * `invite_only` — you are added by someone with authority. Today's behaviour.
 * `open`        — any signed-in member may join themselves, landing directly on
 *                 an active membership with no approval step. The point of a
 *                 drop-in program.
 *
 * `by_application` — you apply (`group_application`), and a reviewer's
 *                    acceptance invites you. For the program that wants
 *                    everyone to be able to *find* it but not everyone to be in
 *                    it. Every committee is one.
 *
 * The policy governs self-service joining only. Invitations work identically
 * under all three. A band is always `invite_only` and the service refuses any
 * other value for `kind: 'band'` — a band member may spend the band's credits on
 * rehearsal time, so an `open` band would be a way to join a stranger's band and
 * spend their money. See `docs/development/business-workflows.md#4-bands-creation-invitations-premium-pages`.
 */
export const groupJoinPolicies = ['invite_only', 'open', 'by_application'] as const;
export type GroupJoinPolicy = (typeof groupJoinPolicies)[number];

// ---------------------------------------------------------------------------
// Inventory enum values (used in UI dropdowns)
// ---------------------------------------------------------------------------

/**
 * How a catalog entry is *tracked* — and only that.
 *
 * `serialized` items get one `inventory_asset` row per physical unit, each with
 * its own serial, condition, donor and repair history. `bulk` items are a count
 * in the ledger and nothing else.
 *
 * **This is deliberately not the same axis as "is it a consumable".** Twelve XLR
 * cables are lent out and come back, but nobody tracks which cable; a pack of
 * strings is also counted, but leaves and never returns. Both are `bulk`, and
 * what separates them is `isLoanable`. Folding the two axes into one enum was
 * the first draft, and it had no way to say "counted, but returnable" — which is
 * most of the cable drawer.
 *
 * So: **a consumable is a `bulk` item that is not loanable.** It is derived, not
 * stored, because a stored flag could contradict the loan rules.
 *
 * InvenTree reaches the same split with its `trackable` flag.
 */
export const itemKinds = ['serialized', 'bulk'] as const;
export type ItemKind = (typeof itemKinds)[number];

/**
 * Why a `stock_movement` row exists — the "why" of the EPCIS event shape the
 * ledger borrows (what / when / where / why / who).
 *
 * Seeded from the GS1 EPCIS `bizStep` vocabulary and trimmed to what this domain
 * actually does: `receiving`, `storing`, `inspecting`, `repairing` and
 * `decommissioning` survive under local names, the rest of the supply-chain
 * vocabulary does not apply to a music collective.
 *
 * **A quantity is always signed by the reason**, never by the caller: `receive`,
 * `loan_return` and `repair_in` add, everything else subtracts. `adjust` is the
 * one that goes both ways, and is how a stocktake correction gets recorded
 * without anybody overwriting a total.
 *
 * `retail_selling` is deliberately absent — consignment is a different domain.
 */
export const stockReasons = [
	'receive',
	'loan_out',
	'loan_return',
	'consume',
	'adjust',
	'transfer',
	'repair_out',
	'repair_in',
	'loss',
	'retire'
] as const;
export type StockReason = (typeof stockReasons)[number];

export const stockReasonLabels: Record<StockReason, string> = {
	receive: 'Received',
	loan_out: 'Loaned out',
	loan_return: 'Returned from loan',
	consume: 'Used',
	adjust: 'Adjusted',
	transfer: 'Transferred',
	repair_out: 'Out for repair',
	repair_in: 'Back from repair',
	loss: 'Lost',
	retire: 'Retired'
};

/**
 * Where one physical unit is in its life.
 *
 * `retired` and `lost` are terminal, and both are reached by writing a movement
 * rather than deleting the row — an asset's history has to outlive the asset,
 * which is the whole reason the ledger exists.
 */
export const assetStatuses = ['in_service', 'on_loan', 'maintenance', 'retired', 'lost'] as const;
export type AssetStatus = (typeof assetStatuses)[number];

export const assetStatusLabels: Record<AssetStatus, string> = {
	in_service: 'In service',
	on_loan: 'On loan',
	maintenance: 'Maintenance',
	retired: 'Retired',
	lost: 'Lost'
};

/**
 * How a thing came to be ours. One table covers every kind; only the fields differ.
 *
 * `opening_balance` is the odd one out and exists for the stocktake: gear the
 * collective has owned for years, with no receipt and no traceable donor. Every
 * arrival must hang off an acquisition — that rule is what makes provenance and
 * spend answerable — so without a fourth kind, recording a decade-old amp means
 * inventing a purchase that never happened and inflating this year's spend by
 * the value of the entire building.
 *
 * It is deliberately excluded from both money reports rather than filtered out
 * of them: `spendByCategory` counts `kind = 'purchase'` and the FASB
 * gifts-in-kind report counts `kind = 'donation'`, so an opening balance is
 * invisible to both by construction and cannot drift back in.
 */
// ---------------------------------------------------------------------------
// The financial record
// ---------------------------------------------------------------------------

/**
 * What a `financial_entry` amount **means** to the collective.
 *
 * `in_kind` and `pass_through` are exactly what a naive `sum()` gets wrong, which
 * is why they are a column rather than a convention. See
 * `docs/architecture/domain-model.md` (the append-only ledger).
 */
export const financialEntryKinds = ['earned', 'spent', 'in_kind', 'pass_through'] as const;
export type FinancialEntryKind = (typeof financialEntryKinds)[number];

export const financialEntryKindLabels: Record<FinancialEntryKind, string> = {
	earned: 'Earned',
	spent: 'Spent',
	in_kind: 'In kind',
	pass_through: 'Pass-through'
};

/**
 * The chart of accounts — what an amount was **for**.
 *
 * A const rather than a table: reports group by it and the annual report's lines
 * are named after it, so adding one is a deploy and that is correct.
 */
export const financialCategories = [
	'ticket_sales',
	'band_ticket_sales',
	'act_payout',
	'act_guarantee',
	'payout_rounding',
	'card_fees',
	'fee_coverage',
	'reservation',
	'membership',
	'gift',
	'band_premium',
	'music_sales',
	'market_fees',
	'donation',
	'grant',
	'equipment',
	'facility',
	'utilities',
	'insurance',
	'software',
	'production',
	'contractor',
	'refund_absorbed',
	'other'
] as const;
export type FinancialCategory = (typeof financialCategories)[number];

/** The line names on the annual report, and the only place they are spelled. */
export const financialCategoryLabels: Record<FinancialCategory, string> = {
	ticket_sales: 'Ticket sales',
	band_ticket_sales: 'Band ticket sales',
	act_payout: 'Paid to bands',
	act_guarantee: 'Band guarantees',
	payout_rounding: 'Payout rounding',
	card_fees: 'Card fees',
	fee_coverage: 'Fees covered by buyers',
	reservation: 'Practice room',
	membership: 'Memberships',
	gift: 'Practice hour gifts',
	band_premium: 'Band premium',
	music_sales: 'Music sales',
	market_fees: 'Market vendor fees',
	donation: 'Donations',
	grant: 'Grants',
	equipment: 'Equipment',
	facility: 'Rent and facility',
	utilities: 'Utilities',
	insurance: 'Insurance',
	software: 'Software and services',
	production: 'Show costs',
	contractor: 'Contracted work',
	refund_absorbed: 'Refunds',
	other: 'Other'
};

/**
 * What the expense form may file under. Equipment is entered at intake, show
 * costs on the show and contracted work on its work order, so each of those is
 * counted once.
 */
export const expenseCategories = [
	'facility',
	'utilities',
	'insurance',
	'software',
	'other'
] as const satisfies readonly FinancialCategory[];
export type ExpenseCategory = (typeof expenseCategories)[number];

/** What the expense list can be narrowed to: the form's own, and what other screens record. */
export const spendingCategories = [
	...expenseCategories.filter((c) => c !== 'other'),
	'equipment',
	'production',
	'act_guarantee',
	'contractor',
	'other'
] as const satisfies readonly FinancialCategory[];

/**
 * Who paid. `owed` is a person waiting to be repaid. `gift` is a person who
 * will not be, and it books a donation beside the cost.
 */
export const expensePayers = ['cmc', 'owed', 'gift'] as const;
export type ExpensePayer = (typeof expensePayers)[number];

/**
 * What a show's expense was for.
 *
 * `deductible` on the category is what `production_slot.againstNet` divides
 * against: a percentage-of-net deal shares the door after these come out, and a
 * cost the collective carries whatever happens is not one of them.
 */
export const productionExpenseCategories = [
	'sound',
	'staffing',
	'hospitality',
	'marketing',
	'rental',
	'other'
] as const;
export type ProductionExpenseCategory = (typeof productionExpenseCategories)[number];

export const productionExpenseCategoryLabels: Record<ProductionExpenseCategory, string> = {
	sound: 'Sound',
	staffing: 'Staffing',
	hospitality: 'Hospitality',
	marketing: 'Marketing',
	rental: 'Rental',
	other: 'Other'
};

/**
 * What CMC asks an act or an artist to hand over before a show.
 *
 * The collection surfaces already exist — `/band/[slug]/rider`,
 * `/band/[slug]/press-kit`, and `/act/[token]` for an act with no account.
 * A request is the asking, and whether it arrived is **derived** from the
 * artifact rather than stored, so a rider filled in without being asked still
 * counts. See `docs/development/feature-analysis.md` on one mechanism serving
 * several features.
 */
export const requestableArtifacts = ['tech_rider', 'epk', 'poster_art'] as const;
export type RequestableArtifact = (typeof requestableArtifacts)[number];

export const requestableArtifactLabels: Record<RequestableArtifact, string> = {
	tech_rider: 'Tech rider',
	epk: 'Press kit',
	poster_art: 'Poster art'
};

/** How the money actually moved, and the key a Stripe cross-check joins on. */
export const financialSettlements = ['stripe', 'cash', 'credit', 'none'] as const;
export type FinancialSettlement = (typeof financialSettlements)[number];

/** What an entry is about. No foreign key — an entry outlives what it describes. */
export const financialSubjects = [
	'ticket',
	'reservation',
	'audio_purchase',
	'acquisition',
	'purchase_order',
	'contractor_job',
	'production',
	'production_expense',
	'volunteer_hour',
	'inventory_loan',
	'membership',
	'band_premium',
	'market_vendor',
	'donation',
	'expense',
	// The giver of an in-kind gift (#2727); `metadata.giftId` tells gifts apart.
	'organization',
	'contact',
	'other'
] as const;
export type FinancialSubject = (typeof financialSubjects)[number];

export const acquisitionKinds = ['purchase', 'donation', 'grant', 'opening_balance'] as const;
export type AcquisitionKind = (typeof acquisitionKinds)[number];

export const acquisitionKindLabels: Record<AcquisitionKind, string> = {
	purchase: 'Purchase',
	donation: 'Donation',
	grant: 'Grant',
	opening_balance: 'Already owned'
};

/**
 * A donor's "I'll bring it" against a wishlist entry (#1492). `suggestion` is a
 * planned gear request, `item` a low consumable — the two lists the wishlist
 * projects. An open pledge past its expiry counts as released without a sweep.
 */
export const wishlistPledgeSubjects = ['suggestion', 'item'] as const;
export type WishlistPledgeSubject = (typeof wishlistPledgeSubjects)[number];
/** `pending` is a guest pledge whose email is unconfirmed; it holds nothing. */
export const wishlistPledgeStatuses = ['pending', 'open', 'fulfilled', 'released'] as const;

/**
 * Where a purchase order is in its life.
 *
 * Deliberately *not* a column on `acquisition`. The spec's central rule is that
 * an acquisition is the thing a `receive` movement hangs off — allow one to
 * exist with nothing received and that rule becomes conditional, and every
 * money report would need a status filter it does not have, starting with
 * `spendByCategory`, which would begin counting money for goods that have not
 * arrived. An order is a separate record of intent; the acquisition it
 * eventually produces still means what it always meant.
 */
export const orderStatuses = ['draft', 'placed', 'received', 'cancelled'] as const;
export type OrderStatus = (typeof orderStatuses)[number];

export const orderStatusLabels: Record<OrderStatus, string> = {
	draft: 'Draft',
	placed: 'Placed',
	received: 'Received',
	cancelled: 'Cancelled'
};

/**
 * The badge colour carries the same meaning as the word, so the status does not
 * have to be read twice. `as const` keeps the values as literals, which is what
 * `Badge`'s `variant` prop accepts — a plain `Record<_, string>` widens them and
 * every call site needs a cast.
 */
export const orderStatusBadge = {
	draft: 'outline',
	placed: 'info',
	received: 'success',
	cancelled: 'ghost'
} as const satisfies Record<OrderStatus, string>;

/**
 * How a counted item is counted. Display only — the ledger is always integers,
 * so a "pack" is one unit and never 6 strings.
 */
export const unitsOfMeasure = ['each', 'pack', 'box', 'set', 'pair', 'roll'] as const;
export type UnitOfMeasure = (typeof unitsOfMeasure)[number];

export const equipmentConditions = ['excellent', 'good', 'fair', 'poor'] as const;
export type EquipmentCondition = (typeof equipmentConditions)[number];

/**
 * Condition is an ordinal scale, so it gets colour rather than four identical
 * ghost badges. Keyed by the same values as `equipmentConditions` — keep in sync.
 */
export const equipmentConditionBadge: Record<(typeof equipmentConditions)[number], string> = {
	excellent: 'badge-success',
	good: 'badge-info',
	fair: 'badge-warning',
	poor: 'badge-error'
};

/**
 * The Inventory list's cross-item views (`?show=`), which replaced the Restock and
 * Orders pages (#2021, #2022). Each needs the capability its old page or queue did.
 */
export const inventoryListViews = [
	'restock',
	'on-order',
	'late',
	'on-loan',
	'overdue',
	'problems'
] as const;
export type InventoryListView = (typeof inventoryListViews)[number];

export const inventoryListViewMeta = {
	restock: { label: 'At or below reorder point', capability: 'inventory.report' },
	'on-order': { label: 'On order', capability: 'inventory.read' },
	late: { label: 'Order late', capability: 'inventory.read' },
	'on-loan': { label: 'On loan', capability: 'inventory.read' },
	overdue: { label: 'Loan overdue', capability: 'inventory.read' },
	problems: { label: 'Open problem', capability: 'inventory.manageAssets' }
} as const satisfies Record<InventoryListView, { label: string; capability: Capability }>;

/**
 * Staff inventory's two lists (#2573). Gear is tracked unit by unit or lent out;
 * Supplies is what is used up. `src/lib/server/inventory/sections.ts` holds the
 * predicate, so every list and count reads the same definition.
 */
export const inventorySections = ['gear', 'supplies'] as const;
export type InventorySection = (typeof inventorySections)[number];

/** Which `?show=` views each list offers. A view with no rows in a list is left off it. */
export const inventorySectionViews = {
	gear: ['on-loan', 'overdue', 'problems', 'on-order', 'late', 'restock'],
	supplies: ['restock', 'on-order', 'late']
} as const satisfies Record<InventorySection, readonly InventoryListView[]>;

export const pricingTiers = ['major', 'accessory'] as const;
export type PricingTier = (typeof pricingTiers)[number];
export const loanStatuses = [
	'requested',
	'scheduled',
	'checked_out',
	'returned',
	'cancelled'
] as const;
export type LoanStatus = (typeof loanStatuses)[number];

// ---------------------------------------------------------------------------
// Contractor work
// ---------------------------------------------------------------------------

/**
 * What a contractor does. Broad on purpose: the collective calls a handful of
 * trades, and a list long enough to need searching would be a list nobody
 * maintains. `general` is the handyman who does three of these; `other` is the
 * escape hatch that keeps someone from filing a piano tuner under `electrical`.
 */
export const contractorTrades = [
	'instrument_repair',
	'electrical',
	'plumbing',
	'hvac',
	'fire_safety',
	'locksmith',
	'general',
	'other'
] as const;
export type ContractorTrade = (typeof contractorTrades)[number];

export const contractorTradeLabels: Record<ContractorTrade, string> = {
	instrument_repair: 'Instrument repair',
	electrical: 'Electrical',
	plumbing: 'Plumbing',
	hvac: 'HVAC',
	fire_safety: 'Fire safety',
	locksmith: 'Locksmith',
	general: 'General',
	other: 'Other'
};

/**
 * Standing building access recorded by hand: things the app cannot issue or
 * revoke itself. Standing lock codes are not here — `lock_member_code` already
 * records who holds one, and the register reads it rather than copying it.
 */
export const accessHoldingKinds = ['key', 'alarm_code'] as const;
export type AccessHoldingKind = (typeof accessHoldingKinds)[number];

export const accessHoldingKindLabels: Record<AccessHoldingKind, string> = {
	key: 'Key',
	alarm_code: 'Alarm code'
};

/** A local resource listing. `rejected` is a return state, not terminal. */
export const localResourceStatuses = ['pending', 'published', 'rejected'] as const;
export type LocalResourceStatus = (typeof localResourceStatuses)[number];

/** What kind of thing went wrong. docs/development/business-workflows.md §20 */
export const incidentCategories = [
	'noise_complaint',
	'injury',
	'safety_hazard',
	'conduct',
	'property_damage',
	'theft',
	'other'
] as const;
export type IncidentCategory = (typeof incidentCategories)[number];

export const incidentCategoryLabels: Record<IncidentCategory, string> = {
	noise_complaint: 'Noise complaint',
	injury: 'Injury or medical',
	safety_hazard: 'Safety hazard',
	conduct: 'Conduct',
	property_damage: 'Property damage',
	theft: 'Theft',
	other: 'Other'
};

/** `reported` is a crew member's filing, waiting for staff to accept or complete it (#1469). */
export const incidentStatuses = ['reported', 'open', 'resolved'] as const;
export type IncidentStatus = (typeof incidentStatuses)[number];
/** The log's filter: a stored status, or `unresolved` for everything not yet resolved. */
export const incidentStatusFilters = [...incidentStatuses, 'unresolved'] as const;
export type IncidentStatusFilter = (typeof incidentStatusFilters)[number];

/**
 * Where one contractor's engagement on a work order stands — not whether the
 * work is done, which the work order owns. Asking two shops for a quote and
 * booking one is two engagements, one `declined`.
 *
 * There is no `overdue`. Late is `booked` plus an `expectedBackAt` in the past,
 * derived on read like `listLateOrders`.
 */
export const contractorJobStatuses = [
	'asked',
	'declined',
	'booked',
	'completed',
	'cancelled',
	'no_show'
] as const;
export type ContractorJobStatus = (typeof contractorJobStatuses)[number];

/** Engagements whose money is not spend: nobody did the work. */
export const contractorJobStatusesWithoutSpend = [
	'declined',
	'cancelled',
	'no_show'
] as const satisfies readonly ContractorJobStatus[];

export const contractorJobStatusLabels: Record<ContractorJobStatus, string> = {
	asked: 'Asked',
	declined: 'Declined',
	booked: 'Booked',
	completed: 'Completed',
	cancelled: 'Cancelled',
	no_show: 'No-show'
};

export const contractorJobStatusBadge = {
	asked: 'outline',
	declined: 'ghost',
	booked: 'info',
	completed: 'success',
	cancelled: 'ghost',
	no_show: 'error'
} as const satisfies Record<ContractorJobStatus, string>;

/** The jobs list's filters. Late and Awaiting invoice are derived, not statuses. */
export const contractorJobViews = ['open', 'late', 'awaiting-invoice', 'all'] as const;
export type ContractorJobView = (typeof contractorJobViews)[number];

export const contractorJobViewLabels: Record<ContractorJobView, string> = {
	open: 'Open',
	late: 'Late',
	'awaiting-invoice': 'Awaiting invoice',
	all: 'All'
};

// ---------------------------------------------------------------------------
// Parties: the outside organizations and people CMC deals with (#2622)
// ---------------------------------------------------------------------------

/**
 * What an organization or a person is to CMC. Rows, not a column: one business
 * can sponsor a season and service the PA in the same year.
 */
export const partyRoles = [
	'funder',
	'sponsor',
	'contractor',
	'performer',
	'vendor',
	'press',
	'partner',
	'supplier',
	'donor'
] as const;
export type PartyRole = (typeof partyRoles)[number];

/** The Contacts list's rows (#2760): an organization, or a person with none. */
export const contactListTypes = ['organization', 'person'] as const;
export type ContactListType = (typeof contactListTypes)[number];

/** The Contacts list's sorts; a leading `-` is descending. */
export const contactListSorts = [
	'name',
	'-name',
	'activity',
	'-activity',
	'task',
	'-task'
] as const;
export type ContactListSort = (typeof contactListSorts)[number];

/** What staff log on a party's timeline (#2622): a call, a meeting, an email or a note. */
export const activityKinds = ['call', 'meeting', 'email', 'note'] as const;
export type ActivityKind = (typeof activityKinds)[number];
export const ACTIVITY_BODY_MAX = 4000;
export const activityKindLabels: Record<ActivityKind, string> = {
	call: 'Call',
	meeting: 'Meeting',
	email: 'Email',
	note: 'Note'
};

/**
 * How long an act's contact is kept after the act becomes a member band: long
 * enough to answer a question about what they were paid. The daily sweep
 * deletes it after that.
 */
export const CONTACT_CLAIM_RETENTION_DAYS = 365;

export const partyRoleLabels: Record<PartyRole, string> = {
	funder: 'Funder',
	sponsor: 'Sponsor',
	contractor: 'Contractor',
	performer: 'Outside act',
	vendor: 'Vendor',
	press: 'Press',
	partner: 'Partner',
	supplier: 'Supplier',
	donor: 'Donor'
};

/** The Contacts page's role filter options, one per role. */
export const partyRoleViewLabels: Record<PartyRole, string> = {
	funder: 'Funders',
	sponsor: 'Sponsors',
	contractor: 'Contractors',
	performer: 'Outside acts',
	vendor: 'Vendors',
	press: 'Press',
	partner: 'Partners',
	supplier: 'Suppliers',
	donor: 'Donors'
};

// ---------------------------------------------------------------------------
// Sponsors: businesses and their sponsorship terms
// ---------------------------------------------------------------------------

/** The order is advice, not a guard: no transition has a side effect. */
export const sponsorshipStatuses = ['prospect', 'active', 'ended', 'declined'] as const;
export type SponsorshipStatus = (typeof sponsorshipStatuses)[number];

export const sponsorshipStatusLabels: Record<SponsorshipStatus, string> = {
	prospect: 'Pitched',
	active: 'Active',
	ended: 'Ended',
	declined: 'Declined'
};

/** A term whose placements are shown publicly: the deal happened. */
export const creditedSponsorshipStatuses = [
	'active',
	'ended'
] as const satisfies readonly SponsorshipStatus[];

export const sponsorshipStatusBadge = {
	prospect: 'outline',
	active: 'success',
	ended: 'ghost',
	declined: 'ghost'
} as const satisfies Record<SponsorshipStatus, string>;

// ---------------------------------------------------------------------------
// Grants: funders, applications, awards and the reports they require
// ---------------------------------------------------------------------------

/** The order is advice, not a guard: no transition has a side effect. */
export const grantStatuses = ['prospect', 'applied', 'awarded', 'declined', 'closed'] as const;
export type GrantStatus = (typeof grantStatuses)[number];

/** An award that was made: what a funded project counts as given. */
export const awardedGrantStatuses = ['awarded', 'closed'] as const satisfies readonly GrantStatus[];

export const grantStatusLabels: Record<GrantStatus, string> = {
	prospect: 'Prospect',
	applied: 'Applied',
	awarded: 'Awarded',
	declined: 'Declined',
	closed: 'Closed'
};

export const grantStatusBadge = {
	prospect: 'outline',
	applied: 'info',
	awarded: 'success',
	declined: 'ghost',
	closed: 'ghost'
} as const satisfies Record<GrantStatus, string>;

export type GrantDeadlineKind = 'apply' | 'end';

export const grantDeadlineLabels: Record<GrantDeadlineKind, string> = {
	apply: 'Apply by',
	end: 'Award ends'
};

/**
 * The three grant templates, each found by its stage rather than its name so
 * staff can rename it. `application` is applied when the grant is created;
 * the other two are offered, never applied unasked.
 */
export const grantStages = ['application', 'award', 'close_out'] as const;
export type GrantStage = (typeof grantStages)[number];

/**
 * Where a grant or sponsorship stands on the Funding page (#2622), in list
 * order. Both statuses map onto it; `closed` sits behind "Show closed".
 */
export const fundingStages = ['prospect', 'applied', 'active', 'closed'] as const;
export type FundingStage = (typeof fundingStages)[number];

// ---------------------------------------------------------------------------
// Credit transaction sources
// ---------------------------------------------------------------------------

/**
 * Display labels for `transactionSources`
 * (src/lib/server/db/schema/finance.ts). Kept here rather than in the schema so
 * the staff credits page can import it without pulling in server code.
 * `creditSourceLabels.spec.ts` asserts it stays exhaustive.
 */
export const creditSourceLabels: Record<string, string> = {
	monthly_allocation: 'Monthly allocation',
	checkout: 'Checkout',
	checkout_failed: 'Checkout failed',
	refund: 'Refund',
	cancelled: 'Cancelled',
	admin_adjustment: 'Admin adjustment',
	staff_comp: 'Staff comp',
	reservation: 'Reservation',
	volunteering: 'Volunteering',
	gift: 'Gift',
	expired: 'Expired',
	opening_balance: 'Opening balance'
};

/** Where free hours came from, as a member or staffer reads it (#3512). */
export const creditOriginLabels: Record<string, string> = {
	subscription: 'Membership',
	volunteering: 'Volunteering',
	gift: 'Gift'
};

// ---------------------------------------------------------------------------
// Inbox enum values
// ---------------------------------------------------------------------------

/**
 * The house share of undesignated door cash that goes to the acts.
 *
 * Cash handed over at the door is not designated to an act the way an online
 * ticket is, so something has to say how it splits. A production may override
 * it for one night with `doorSplitActsPercent`; null there means this (#929).
 */
export const DOOR_SPLIT_ACTS_PERCENT = 70;

/**
 * The volunteer role that owns a show on the night.
 *
 * A host is a **shift**, not a column and not a standing position: the
 * producer books the advance, and on the night either works it themselves or
 * hands it over. Modelling it as a work order means claiming, confirming,
 * check-in and hours all already work, and "who is running this show tonight"
 * is answered by a `volunteer_signup` (#932). Matched by name, which
 * `volunteer_role.name` makes unique.
 */
export const HOST_VOLUNTEER_ROLE = 'Show Host';

/**
 * The volunteer role that works with a show's acts before the night (#3274).
 *
 * A task with no shift, assigned from the event page's Crew box. Its
 * assignee holds `production.run` on the show's project and
 * `event.manageGuests` on the event, from the moment they are assigned until
 * `graceDays` after the show: no lead time, so no `ROLE_GRANT_LEAD_DAYS_MAX`.
 * Matched by name, which `volunteer_role.name` makes unique.
 */
export const EVENT_LEAD_VOLUNTEER_ROLE = 'Event lead';

/**
 * Who may post in a group's room, and how a post reaches its readers (#1304).
 *
 * The two axes an announcement differs from a chat topic on. A chat topic is
 * `(members, in_app)`; an announcement is `(leadership, email)`. Keeping them
 * as policy rather than as a channel is what makes turning discussion on for
 * one announcement a column change.
 */
export const threadPostPolicies = ['members', 'leadership'] as const;
export type ThreadPostPolicy = (typeof threadPostPolicies)[number];

/**
 * `in_app` is the chat default and deliberately quiet — a room of five people
 * can produce twenty messages in an hour, and mailing each one teaches people
 * to filter the sender. `email` is the announcement default, and is the only
 * way a post reaches somebody who is not looking at the site.
 */
export const threadNotifyPolicies = ['in_app', 'email'] as const;
export type ThreadNotifyPolicy = (typeof threadNotifyPolicies)[number];

export const inboxChannels = [
	'email',
	'sms',
	'web',
	'portal',
	'direct',
	'band',
	// A group's own shared thread. Separate from `band`, which is a stranger
	// using the public booking form — this is a member typing in the app, and
	// the two differ on who may read, who may write and where a reply goes
	// (#1252).
	'group',
	'instagram',
	'messenger'
] as const;

/**
 * The channels the staff inbox is a party to — every channel except `direct`,
 * `band` and `group`.
 *
 * `direct` is member↔member. Staff have no queue role in it: `staffVisibleThread`
 * keeps direct threads out of every staff read, `dispatchReply` throws rather
 * than write into one, and there is no external system behind it to authenticate.
 * So it has nothing to configure, and the staff settings page must not be handed
 * it — `channelMeta` there is keyed by this list, not by `inboxChannels`.
 *
 * `band` is out for the same reason with a different owner: a booking enquiry
 * belongs to the act, `staffVisibleThread` excludes it too, and the act answers
 * it from `/band/{slug}/messages`. It is *always enabled* — that is what lets
 * `dispatchReply` send a band's reply — so its absence here is about who
 * administers it, not about whether it is on.
 *
 * `group` is out for the third version of the same reason: a group's chat is
 * its members talking to each other, staff have no queue role in it, and
 * `dispatchReply` throws rather than write into one (#1252).
 *
 * `inboxChannels` stays the `inbox_thread.channel` vocabulary; this is the
 * subset staff administer.
 */
export const staffInboxChannels = [
	'email',
	'sms',
	'web',
	'portal',
	'instagram',
	'messenger'
] as const;
export type StaffInboxChannel = (typeof staffInboxChannels)[number];

/** How far back a thread's first inbound message may be to count toward first-reply times. */
export const FIRST_RESPONSE_WINDOW_DAYS = 30;

/**
 * The contact-form subject that reveals the event-tip fields.
 *
 * Here rather than beside the schema it validates: the public contact page has
 * to branch on it, and anything under `$lib/server/**` is barred from the
 * browser bundle.
 */
export const EVENT_TIP_SUBJECT = 'Event Tip';

/**
 * What the contact form lets someone say they are writing about.
 *
 * Also the inbox's "inquiry type" filter, which is why it lives here rather
 * than in the contact page that renders it: a fixed vocabulary written into
 * `inbox_thread.subject` is a filter facet already, and a second column
 * duplicating it would only have to be kept in step with this list.
 *
 * Threads that arrive by email or SMS carry a free-text subject or none at
 * all, and fall into the filter's "Other" bucket rather than being forced into
 * one of these.
 */
/** The contact-form subject whose alert goes to `BOOKING_CONTACT_EMAIL`. */
export const PERFORMANCE_INQUIRY_SUBJECT = 'Performance Inquiry';

export const contactSubjects = [
	'General Inquiry',
	'Membership Questions',
	'Practice Space',
	PERFORMANCE_INQUIRY_SUBJECT,
	EVENT_TIP_SUBJECT,
	'Volunteer Opportunities',
	'Donations'
] as const;
/**
 * The subject every band booking enquiry gets.
 *
 * The band contact form has no subject field — a stranger writing to an act is
 * always writing about one thing — so the value is fixed rather than chosen.
 * Deliberately *not* a member of `contactSubjects`: that list is the staff
 * queue's inquiry-type facet, and band threads are never in the staff queue.
 */
export const BAND_ENQUIRY_SUBJECT = 'Booking enquiry';

export const inboxThreadStatuses = ['open', 'resolved', 'snoozed'] as const;
/**
 * The four views the staff queue offers, in tab order.
 *
 * Not the same list as the statuses above. Open is `status = 'open'` with
 * nothing owed from the other end — what still needs a human, the same set the
 * staff nav badge counts. Snoozed is the rest of the live queue: a conversation
 * parked on a date, or one waiting on a reply (`awaiting_reply_since`). Those
 * are one view because they are one proposition — out of the queue, and coming
 * back on their own — and which of the two a thread is stays on its row badge.
 *
 * `awaiting` was a fifth view until Snoozed absorbed it. Old URLs and saved
 * views still say it and are mapped on read, in `parseView` and in the query's
 * Zod schema; there is no migration rewriting the stored rows.
 *
 * Here rather than in `inbox.remote.ts` because a `.remote.ts` file may export
 * nothing but remote functions, and the list has to be readable from the URL
 * parser in the list component as well as from the query's Zod schema.
 */
export const inboxViews = ['open', 'snoozed', 'resolved', 'all'] as const;
export type InboxView = (typeof inboxViews)[number];
/**
 * Which way a message went, relative to CorvMC. `inbound` is someone writing to
 * us; `outbound` is us writing back, and is what we are responsible for
 * delivering. `peer` is neither: a member↔member message that we only hold.
 *
 * Keeping `peer` out of `inbound` matters — `addOutboundMessage` builds its
 * email References chain from `direction = 'inbound'`, and anything measuring
 * staff response times counts the same rows. Neither should see a DM.
 */
export const inboxMessageDirections = ['inbound', 'outbound', 'peer'] as const;

/**
 * How a participant relates to a thread. Only threads with signed-in parties
 * have participants at all — the outward channels identify their contact by
 * email/phone/external id, denormalized onto the thread.
 */
export const inboxParticipantRoles = ['member', 'staff'] as const;

/**
 * Channels with no external system behind them: nothing to authenticate, so
 * nothing to turn off. The contact form, the member portal and a band's booking
 * form all deliver through the site itself. `band` is here for the same reason
 * `web` is: its *outbound* half is email, but that goes out on the transactional
 * stream we already own, and the `email` toggle governs the inbound support
 * mailbox rather than our ability to reply. Lives here rather than in the inbox
 * service so the settings page can ask the same question the server does.
 */
export const alwaysEnabledInboxChannels: readonly (typeof inboxChannels)[number][] = [
	'web',
	'portal',
	'band'
];

/**
 * How long Meta lets us answer an Instagram or Messenger contact.
 *
 * Their platforms accept a plain reply for 24 hours after the contact's last
 * message and a HUMAN_AGENT-tagged one for seven days; past that nothing is
 * delivered at all. Here rather than beside the Graph client because the
 * composer has to grey itself out on the same rule the dispatcher sends on, and
 * anything under `$lib/server/**` is barred from the browser bundle. Two copies
 * of this number drift, and the drift shows up as a reply that looked sendable
 * and was not.
 */
export const META_STANDARD_WINDOW_MS = 24 * 60 * 60 * 1000;
export const META_HUMAN_AGENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** How many people may be sitting on an unanswered request from you at once. */
export const MAX_PENDING_SENT_REQUESTS = 5;

/** How many of your reports may be waiting in the staff queue at once. */
export const MAX_UNRESOLVED_REPORTS = 5;

/** Longest a single direct message may be. */
export const DIRECT_MESSAGE_BODY_MAX = 5000;

export function isAlwaysEnabledChannel(channel: string): boolean {
	return (alwaysEnabledInboxChannels as readonly string[]).includes(channel);
}

/**
 * Whether a thread's channel is one staff administer and can reply on.
 *
 * `direct` is the only one that is not, and a direct thread does reach staff
 * surfaces: reporting one makes it staff-visible. This is what tells the
 * composer there is no channel behind it to enable.
 */
export function isStaffInboxChannel(channel: string): channel is StaffInboxChannel {
	return (staffInboxChannels as readonly string[]).includes(channel);
}

// ---------------------------------------------------------------------------
// Member standing
// ---------------------------------------------------------------------------

/**
 * The privileges a member can be put on probation for, one per domain that
 * reads standing. Each one has a code path that consults it
 * — a scope nothing reads is a column that lies. `member_profile` and
 * `band_profile` reports cost nobody anything on uphold today, so they get no
 * scope; `scopeForFlag` maps them to null.
 */
export const standingScopes = ['community_event', 'suggestion', 'messaging', 'classified'] as const;
export type StandingScope = (typeof standingScopes)[number];

/**
 * One ladder for every scope.
 *
 * `none`       — no restriction. Also what a lifted one becomes, so "we looked
 *                at this and cleared it" still reads differently from "this
 *                never came up".
 * `restricted` — you may still act, but with a gate. For the two posting
 *                scopes that gate is staff review; for messaging it is
 *                reply-only.
 * `disabled`   — you may not act at all.
 */
export const standingStatuses = ['none', 'restricted', 'disabled'] as const;
export type StandingStatus = (typeof standingStatuses)[number];

/**
 * Which rungs each scope may actually hold, and what to call it on screen.
 *
 * Only messaging has a use for `disabled`: it is the escalation past reply-only
 * `restricted`, for somebody who may not write at all. "You may not post
 * community listings at all" is not a thing anyone can do, so `setStanding`
 * rejects it rather than leaving an unreachable value lying in the column.
 *
 * It used to double as the switch-off for under-18 members, "since the site has
 * no age of its own". The site has one now — `user.dateOfBirth`, with messaging
 * eligibility derived from it — so this rung is a moderation rung again and
 * nothing else. See #556.
 */
export const standingScopeConfig: Record<
	StandingScope,
	{ statuses: readonly StandingStatus[]; label: string }
> = {
	community_event: { statuses: ['none', 'restricted'], label: 'Community listings' },
	suggestion: { statuses: ['none', 'restricted'], label: 'Suggestions' },
	messaging: { statuses: ['none', 'restricted', 'disabled'], label: 'Direct messages' },
	classified: { statuses: ['none', 'restricted'], label: 'Classifieds' }
};

/**
 * Longest staff note stored on a standing. 500 was already the cap on both the
 * staff messaging form and `revokeSuggestionTrust`; community listings trimmed
 * nowhere, which was the outlier.
 */
export const STANDING_REASON_MAX = 500;

// ---------------------------------------------------------------------------
// Account removals
// ---------------------------------------------------------------------------

/** A suspension ends on a date; a ban lasts until staff lift it. */
export const removalKinds = ['suspension', 'ban'] as const;
export type RemovalKind = (typeof removalKinds)[number];
export const removalKindLabels: Record<RemovalKind, string> = {
	suspension: 'Suspension',
	ban: 'Ban'
};

export const removalLiftReasons = ['appeal_granted', 'term_lapsed', 'staff_lifted'] as const;
export type RemovalLiftReason = (typeof removalLiftReasons)[number];
export const removalLiftReasonLabels: Record<RemovalLiftReason, string> = {
	appeal_granted: 'Appeal granted',
	term_lapsed: 'Term ended',
	staff_lifted: 'Lifted by staff'
};

/** Why an address is on the blocklist: a ban put it there, or staff added it. */
export const blocklistSources = ['ban', 'staff'] as const;
export type BlocklistSource = (typeof blocklistSources)[number];
export const blocklistSourceLabels: Record<BlocklistSource, string> = {
	ban: 'Ban',
	staff: 'Added by staff'
};

export const BLOCKLIST_NOTE_MAX = 500;

// ---------------------------------------------------------------------------
// Moderation appeals
// ---------------------------------------------------------------------------

/**
 * What an appeal decided about one consequence of an upheld report.
 * `not_applicable` is written by the service from actual state — the report
 * never took the content down, or never cost standing — and is not offered.
 */
export const appealOutcomes = ['restored', 'upheld', 'not_applicable'] as const;
export type AppealOutcome = (typeof appealOutcomes)[number];

export const APPEAL_BODY_MAX = 2000;

export type AppealVerdict = 'granted' | 'partly_granted' | 'denied';

/** The label a human reads, derived from the outcomes and never stored. */
export function appealVerdict(
	content: AppealOutcome,
	standing: AppealOutcome,
	account: AppealOutcome = 'not_applicable'
): AppealVerdict {
	const applicable = [content, standing, account].filter((o) => o !== 'not_applicable');
	const restored = applicable.filter((o) => o === 'restored').length;
	if (applicable.length > 0 && restored === applicable.length) return 'granted';
	return restored > 0 ? 'partly_granted' : 'denied';
}

export const appealVerdictLabels: Record<AppealVerdict, string> = {
	granted: 'Granted',
	partly_granted: 'Partly granted',
	denied: 'Denied'
};

// ---------------------------------------------------------------------------
// Volunteering
// ---------------------------------------------------------------------------

export const volunteerHourStatuses = ['pending', 'approved', 'rejected'] as const;

/**
 * The DB says `rejected`, but nothing user-facing does: staff return a log for
 * correction and the member logs it again, which "rejected" reads as final. The
 * stored value is unchanged — this is the display layer only.
 */
export const volunteerHourStatusLabels: Record<(typeof volunteerHourStatuses)[number], string> = {
	pending: 'Pending',
	approved: 'Approved',
	rejected: 'Returned'
};

/**
 * Why a member's log waits for staff instead of counting on entry (#1943).
 * Anything else lands approved; staff can still return it afterwards.
 */
export const hourLogExceptions = ['uncleared', 'specialized', 'long'] as const;
export type HourLogException = (typeof hourLogExceptions)[number];

export const hourLogExceptionLabels: Record<HourLogException, string> = {
	uncleared: 'No clearance',
	specialized: 'Specialized skill',
	long: 'Long entry'
};

/**
 * How a role is grouped when roles are shown as a list to choose from. Purely
 * presentational — nothing branches on it. Committee work is volunteering that
 * happens in a monthly meeting rather than at the space, which is why it reads
 * as its own group rather than as more "away from shows".
 */
/**
 * What a group asks its applicants, per kind, in the order the form asks it.
 *
 * Per kind rather than per group (#1728): a committee's two are the board's and
 * the same for all six, which is what lets one application name several. A
 * club's chairs say what they want to know in `joinInstructions`, shown above
 * `note`. Answers are keyed by `id`, so rewording a prompt leaves them readable.
 */
export const groupApplicationQuestions = {
	committee: [
		{ id: 'experience', prompt: 'Describe any relevant experience.' },
		{ id: 'vision', prompt: 'What would you like your music community to look like?' }
	],
	club: [{ id: 'note', prompt: 'Anything the chairs should know?' }]
} as const satisfies Record<'club' | 'committee', readonly { id: string; prompt: string }[]>;

/** The kinds that take applications. A band is always `invite_only`. */
export type ApplicationGroupKind = keyof typeof groupApplicationQuestions;

/** How long an answer may be. Generous: the paper form gives three lines and a margin. */
export const APPLICATION_ANSWER_MAX = 2000;

/**
 * Where one group's half of an application has got to.
 *
 * Per group, not per application: a committee application ticks several, and
 * Booking accepting you says nothing about what Facility decided. `contacted`
 * is a real state — the form promises "a chair will contact you to discuss
 * it", and a chair needs to know which of those calls they have made.
 */
export const groupApplicationStatuses = ['submitted', 'contacted', 'accepted', 'declined'] as const;
export type GroupApplicationStatus = (typeof groupApplicationStatuses)[number];

export const groupApplicationStatusLabels: Record<GroupApplicationStatus, string> = {
	submitted: 'Submitted',
	contacted: 'Contacted',
	accepted: 'Accepted',
	declined: 'Declined'
};

// `committee` retired 2026-09-14. A committee is a `group` and is applied to
// through `group_application`, not signed up for — see decision 2 of
// docs/architecture/domain-model.md#ownership-is-a-roster-row. The six roles that shadowed them are archived
// in `away-from-shows` rather than deleted, because hour logs point at two.
export const volunteerRoleGroups = ['at-shows', 'away-from-shows'] as const;

export const volunteerRoleGroupLabels: Record<(typeof volunteerRoleGroups)[number], string> = {
	'at-shows': 'At shows',
	'away-from-shows': 'Away from shows'
};

/**
 * Which time a template measures its offsets from.
 *
 * On a project, `doors`, `start` and `end` are its earliest event's, and the
 * five production anchors are that event's production clock. `doors` falls back
 * to the start when no doors time is set, as the production page's shift modal
 * does. A rehearsal booking has only a start and an end.
 */
export const dutyListAnchors = [
	'doors',
	'start',
	'end',
	'load_in',
	'soundcheck',
	'first_set',
	'curfew',
	'load_out',
	'project_start',
	'apply_by',
	'award_start',
	'award_end'
] as const;
export type DutyListAnchor = (typeof dutyListAnchors)[number];

/**
 * The production anchors are the show's own clock rather than the listing's.
 * Staffing a show from `doorsAt` alone puts every shift against the one time
 * the run of show does not turn on: a sound tech is wanted at load-in, a stage
 * hand at the first set, and a lock-up at load-out.
 */
export const productionDutyListAnchors = [
	'load_in',
	'soundcheck',
	'first_set',
	'curfew',
	'load_out'
] as const;

/** Read off the project's event: its listing times, or its production's. */
export const eventDutyListAnchors = [
	'doors',
	'start',
	'end',
	...productionDutyListAnchors
] as const satisfies readonly DutyListAnchor[];

export const dutyListAnchorLabels: Record<DutyListAnchor, string> = {
	doors: 'Doors',
	start: 'Event start',
	end: 'Event end',
	load_in: 'Load-in',
	soundcheck: 'Soundcheck',
	first_set: 'First set',
	curfew: 'Curfew',
	load_out: 'Load-out',
	project_start: 'Project start',
	apply_by: 'Apply-by date',
	award_start: 'Award start',
	award_end: 'Award end'
};

/** Read off the grant application whose project it is; missing on any other project. */
export const grantDutyListAnchors = [
	'apply_by',
	'award_start',
	'award_end'
] as const satisfies readonly DutyListAnchor[];

/**
 * Every value `duty_list.subject` has held. Only `project` is written now:
 * `event` was backfilled to it, and `reservation` lists were orientation, which
 * is a setting (#2034). Kept for the column type, since changing the column's
 * default would rebuild the table on prod.
 */
export const dutyListStoredSubjects = ['event', 'reservation', 'project'] as const;

/**
 * The domain event that stamps a template out with nobody pressing a button.
 * `reservation.first` is retired with the reservation subject; nothing reads it.
 * A show's template is picked instead (#2387). Rules replace this column (#2389),
 * so it takes no new values.
 */
export const dutyListAutoApplyTriggers = ['reservation.first'] as const;
export type DutyListAutoApplyTrigger = (typeof dutyListAutoApplyTriggers)[number];

/**
 * The fact about a show that says a committee's work order is done
 * (docs/development/business-workflows.md#committee-deliverables). Closed, because each member is a
 * typed function in `volunteer/done-conditions.ts`; a template picks one. Adding
 * a condition is one entry here and one in that registry.
 */
export const workDoneConditions = [
	'production_confirmed',
	'artifacts_requested',
	'poster_set',
	'description_set',
	'event_published',
	'shifts_filled',
	'close_out_done',
	'production_settled',
	'tasks_ticked'
] as const;
export type WorkDoneCondition = (typeof workDoneConditions)[number];

/**
 * What opened a task on its own (#2756): the kind of record whose state calls
 * for the work. With `work_order.source_id`, at most one open task per record.
 */
export const taskSources = [
	'repair',
	'restock',
	'late_order',
	'form_8282',
	'insurance',
	'door_payment'
] as const;
export type TaskSource = (typeof taskSources)[number];

export const workDoneConditionLabels: Record<WorkDoneCondition, string> = {
	production_confirmed: 'The production is confirmed',
	artifacts_requested: 'Every band has been asked for its artifacts',
	poster_set: 'The listing has a poster',
	description_set: 'The listing has a description',
	event_published: 'The listing is published',
	shifts_filled: 'Every crew shift is filled',
	close_out_done: 'The load-out checklist is done',
	production_settled: 'The production is settled',
	tasks_ticked: 'Its own tasks are ticked'
};

/**
 * A volunteer profile is `active` or it is not. There is exactly one reason to be
 * `blocked` today — an under-18 self-signup — and it always means "a person has to
 * look at this", so `blocked` doubles as the staff review queue.
 *
 * Minor-ness is a separate fact (`isAdult`), not a status. Staff still need it
 * after they approve someone, and folding the two together would lose it at the
 * exact moment the override runs.
 */
export const volunteerProfileStatuses = ['active', 'blocked'] as const;

export const volunteerProfileStatusLabels: Record<
	(typeof volunteerProfileStatuses)[number],
	string
> = {
	active: 'Active',
	// "Blocked" reads as a punishment for answering honestly. Only an under-18
	// sign-up is blocked, and what it waits on is a guardian's sign-off.
	blocked: 'Awaiting sign-off'
};

/** First and last name on a volunteer profile. Matches VOLUNTEER_ROLE_NAME_MAX. */
export const VOLUNTEER_NAME_MAX = 100;

/** The free-text "when am I around" note. A sentence or two, not an essay. */
export const VOLUNTEER_AVAILABILITY_MAX = 500;

/** How many roles one member may express interest in — every role and then some. */
export const VOLUNTEER_MAX_INTERESTS = 50;

/**
 * How far back a member may backdate an hour log. Too tight and someone loses a
 * busy season's hours after a stretch of not logging; too loose and the "this
 * quarter" figure keeps moving under the board.
 */
export const VOLUNTEER_BACKDATE_LIMIT_DAYS = 90;

/** 12 hours. The DB check constraint backstops at 24. */
export const VOLUNTEER_MAX_MINUTES_PER_LOG = 720;

/** A single member log longer than this (8 hours) waits for staff review. */
export const VOLUNTEER_REVIEW_MINUTES_OVER = 480;

export const VOLUNTEER_DESCRIPTION_MAX = 1000;
export const VOLUNTEER_REVIEW_NOTES_MAX = 1000;
/** How many hour logs one bulk approval may move. A page of the queue, not a year of it. */
export const VOLUNTEER_BULK_REVIEW_MAX = 200;
export const VOLUNTEER_ROLE_NAME_MAX = 100;
export const VOLUNTEER_ROLE_DESCRIPTION_MAX = 2000;

/** Hours a member may enter per log, as a step for the number input. */
export const VOLUNTEER_HOUR_STEP = 0.25;

// ---------------------------------------------------------------------------
// Shifts
// ---------------------------------------------------------------------------

/**
 * The same words `reservationStatuses` uses for the same states, deliberately:
 * a shift claim and a room booking move through the same shape, and two
 * vocabularies for one lifecycle is a tax on everyone reading the code.
 *
 * `claimed` is a member putting their hand up; `confirmed` is staff saying yes.
 */
/**
 * Where one person stands on one shift.
 *
 * `invited` and `declined` sit before the rest: an invitation is a coordinator
 * asking, and it holds no place. Every capacity predicate names the three that
 * do — `claimed`, `confirmed`, `completed` — rather than excluding the others,
 * which is what keeps a new value out of a count by construction.
 */
export const volunteerSignupStatuses = [
	'invited',
	'declined',
	'claimed',
	'confirmed',
	'completed',
	'cancelled',
	'no_show'
] as const;
export type VolunteerSignupStatus = (typeof volunteerSignupStatuses)[number];

/** A single shift can't run longer than a day — a typo'd end date, not a real shift. */
export const VOLUNTEER_SHIFT_MAX_MINUTES = 1440;

/** How many people one shift can ask for. Higher than any real call. */
export const VOLUNTEER_SHIFT_MAX_CAPACITY = 50;

export const VOLUNTEER_SHIFT_NOTES_MAX = 1000;
/** A shift's own name, for one that hangs off no event. Short: it is a heading. */
export const VOLUNTEER_SHIFT_TITLE_MAX = 100;
/** The longest a recurring work order may wait between occurrences: a year and a day. */
export const MAINTENANCE_INTERVAL_MAX_DAYS = 366;

// ---------------------------------------------------------------------------
// Orientation
// ---------------------------------------------------------------------------

/**
 * Where a member is in being shown around the space.
 *
 * **Derived, never stored** — `member_orientation` holds timestamps and
 * `stateOf()` reads them, the same call `member_certification` makes. Two of
 * these four states would be wrong the moment a clock passed midnight if they
 * were written down:
 *
 * - `scheduled` is a fact about whether the shift is still live, and cancelling
 *   the booking cancels the shift. A stored `scheduled` is a lie unless the
 *   cascade remembers to rewrite it — the write most likely to be missed.
 * - An orientation **nobody claims emits no completion event at all**, so a
 *   stored status would sit at `scheduled` for ever with its time in the past,
 *   and un-sticking it would need a cron. Derived, it falls back to `pending`
 *   on its own.
 *
 * `completed` beats `waived`: actually being shown around outranks a staff note
 * saying it was not needed.
 */
export const memberOrientationStates = ['pending', 'scheduled', 'completed', 'waived'] as const;
export type MemberOrientationState = (typeof memberOrientationStates)[number];

export const memberOrientationStateLabels: Record<MemberOrientationState, string> = {
	pending: 'Not yet booked',
	scheduled: 'Booked',
	completed: 'Done',
	waived: 'Waived'
};

export const ORIENTATION_WAIVED_REASON_MAX = 1000;
export const ORIENTATION_NOTES_MAX = 1000;

// ---------------------------------------------------------------------------
// Certifications
// ---------------------------------------------------------------------------

/** A card inside this window of expiry reads as "expiring soon" rather than current. */
export const CERT_EXPIRY_WARNING_DAYS = 60;

/**
 * The "Practice space" clearance's catalog id, fixed by the migration that seeds
 * the row. Keyed on the id rather than the name: staff may rename a catalog entry,
 * and the booking-notice rule must not switch off when they do.
 */
export const PRACTICE_SPACE_CLEARANCE_ID = 'practice-space';

/** How long a group invite stays valid. The invite email's footnote interpolates it. */
export const INVITE_EXPIRY_DAYS = 7;

/**
 * Invitations to join CMC one member without `user.invite` may send per rolling
 * day. Each is mail from CMC's Postmark account, so an uncapped one is a relay.
 */
export const MEMBER_INVITE_DAILY_LIMIT = 5;

/**
 * Distinct addresses one staff roster import may carry. Postmark takes 500 per
 * batch call, so the invitations go out as one subrequest.
 */
export const ROSTER_IMPORT_MAX = 500;

export const CERT_NAME_MAX = 100;
export const CERT_DESCRIPTION_MAX = 2000;
export const CERT_REFERENCE_MAX = 100;
export const CERT_NOTES_MAX = 1000;
export const CERT_REVOKED_REASON_MAX = 1000;

// ---------------------------------------------------------------------------
// Post-shift feedback
// ---------------------------------------------------------------------------

export const SHIFT_FEEDBACK_MIN_RATING = 1;
export const SHIFT_FEEDBACK_MAX_RATING = 5;
export const SHIFT_FEEDBACK_COMMENT_MAX = 2000;

/** The date presets a staff list's date filter offers, and `custom` for a typed range. */
export const listDateRanges = ['from_today', 'next_7', 'past_30', 'any', 'custom'] as const;
export type ListDateRange = (typeof listDateRanges)[number];

/**
 * Today's calendar date in club time, as YYYY-MM-DD.
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC date, which is tomorrow's
 * date in club time from 5pm PT onward — a date-input defaulted that way offers
 * a day the service rejects as being in the future. Client-safe: `#lib/config.js`
 * carries no server imports.
 */
export function clubToday(now: Date = new Date()): string {
	// en-CA formats as YYYY-MM-DD, which is also what <input type="date"> wants.
	return new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_TIMEZONE }).format(now);
}

/** Minutes → display hours. 180 → "3 hrs", 90 → "1.5 hrs", 60 → "1 hr". */
export function formatVolunteerHours(minutes: number): string {
	const hours = minutes / 60;
	const rendered = Number.isInteger(hours) ? String(hours) : hours.toFixed(2).replace(/0+$/, '');
	return `${rendered} ${hours === 1 ? 'hr' : 'hrs'}`;
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Ballots — see docs/development/business-workflows.md#23-formal-ballots-a-frozen-roll-a-secret-or-recorded-vote-a-certified-result
// ---------------------------------------------------------------------------

/** `group`: a committee's roster, recorded. `member`: members of record, secret. */
export const ballotKinds = ['group', 'member'] as const;
export type BallotKind = (typeof ballotKinds)[number];

export const ballotKindLabels: Record<BallotKind, string> = {
	group: 'Committee ballot',
	member: 'Member-wide ballot'
};

/** Derived from timestamps by `ballotStatusOf`; never stored. */
export const ballotStatuses = ['draft', 'open', 'closed', 'certified', 'cancelled'] as const;
export type BallotStatus = (typeof ballotStatuses)[number];

export const ballotStatusLabels: Record<BallotStatus, string> = {
	draft: 'Draft',
	open: 'Open',
	closed: 'Awaiting certification',
	certified: 'Certified',
	cancelled: 'Cancelled'
};

export const BALLOT_TITLE_MAX = 200;
export const BALLOT_DESCRIPTION_MAX = 4000;
export const BALLOT_OPTION_LABEL_MAX = 200;
export const BALLOT_OPTIONS_MIN = 2;
export const BALLOT_OPTIONS_MAX = 10;
export const BALLOT_REASON_MAX = 500;

export const suggestionCategories = [
	'website_tools',
	'gear_equipment',
	'events_programming',
	'the_space',
	'policy',
	'other'
] as const;

/**
 * Editorial lifecycle — what has been decided about the idea. `in_ballot` is
 * set only by a linked ballot opening, and undone by its cancellation.
 */
export const suggestionStatuses = [
	'open',
	'in_ballot',
	'planned',
	'in_progress',
	'done',
	'declined'
] as const;

/**
 * Whether the suggestion is on the board at all — a separate axis from status,
 * so a public "Declined, here's why" can't be confused with a silent takedown.
 */
export const suggestionVisibilities = [
	'visible',
	'pending_review',
	'under_review',
	'hidden'
] as const;

export const SUGGESTION_TITLE_MAX = 120;
export const SUGGESTION_BODY_MAX = 2000;
export const SUGGESTION_RESPONSE_MAX = 2000;
export const SUGGESTION_NOTE_MAX = 500;

/**
 * How many distinct pending reporters it takes to pull a suggestion off the
 * board. One is a deliberate choice for a collective this size — reports here
 * are authenticated, attributable, and member-only — but it does mean any
 * member can hide any post until staff look at it. Raising this is the fix if
 * the board is ever abused, which is why it's a constant and not an `if`.
 */
export const SUGGESTION_FLAGS_TO_WITHHOLD = 1;

export const suggestionCategoryLabels: Record<(typeof suggestionCategories)[number], string> = {
	website_tools: 'Website & tools',
	gear_equipment: 'Gear & equipment',
	events_programming: 'Events & programming',
	the_space: 'The space',
	policy: 'Policy',
	other: 'Other'
};

/** Only `in_progress` needs help; the rest humanise fine on their own. */
export const suggestionStatusLabels: Record<(typeof suggestionStatuses)[number], string> = {
	open: 'Open',
	in_ballot: 'In ballot',
	planned: 'Planned',
	in_progress: 'In progress',
	done: 'Done',
	declined: 'Declined'
};

export const suggestionVisibilityLabels: Record<(typeof suggestionVisibilities)[number], string> = {
	visible: 'On the board',
	pending_review: 'Waiting for review',
	under_review: 'Pulled for review',
	hidden: 'Hidden'
};

/** Select options, in declaration order. */
export const suggestionCategoryOptions = suggestionCategories.map((value) => ({
	value,
	label: suggestionCategoryLabels[value]
}));

export const suggestionStatusOptions = suggestionStatuses.map((value) => ({
	value,
	label: suggestionStatusLabels[value]
}));

// ---------------------------------------------------------------------------
// Classifieds
// ---------------------------------------------------------------------------

/** `trade` is gear-only; the service refuses it in any other category. */
export const classifiedKinds = ['wanted', 'offered', 'trade'] as const;
export type ClassifiedKind = (typeof classifiedKinds)[number];

/** `gear` is buy, sell or trade between members, #1488. Contact is by DM; no money moves in-app. */
export const classifiedCategories = ['musician', 'jam', 'service', 'gear', 'other'] as const;
export type ClassifiedCategory = (typeof classifiedCategories)[number];

/** The same four states as `suggestionVisibilities`, for the same reasons. */
export const classifiedVisibilities = suggestionVisibilities;
export type ClassifiedVisibility = (typeof classifiedVisibilities)[number];

export const classifiedStatuses = ['open', 'closed'] as const;
export type ClassifiedStatus = (typeof classifiedStatuses)[number];

/** `directory_tag`'s vocabulary plus `skill` (#1440), so post and profile tags compare equal. */
export const classifiedTagKinds = ['instrument', 'genre', 'skill'] as const;
export type ClassifiedTagKind = (typeof classifiedTagKinds)[number];

export const CLASSIFIED_TITLE_MAX = 120;
export const CLASSIFIED_BODY_MAX = 2000;
export const CLASSIFIED_NOTE_MAX = 500;
export const CLASSIFIED_TAGS_MAX = 10;
export const CLASSIFIED_TAG_MAX = 50;
export const CLASSIFIED_LIFETIME_DAYS = 30;
/** How far ahead of expiry the author is reminded to renew. */
export const CLASSIFIED_EXPIRY_REMINDER_DAYS = 3;
/** Open, unexpired posts one member may hold at once. */
export const MAX_OPEN_CLASSIFIEDS = 5;

export const classifiedKindLabels: Record<ClassifiedKind, string> = {
	wanted: 'Wanted',
	offered: 'Offered',
	trade: 'Trade'
};

/** An offered gear post is a sale, and reads that way. */
export function classifiedKindLabel(kind: string, category: string): string {
	if (kind === 'offered' && category === 'gear') return 'For sale';
	return classifiedKindLabels[kind as ClassifiedKind] ?? kind;
}

/** Shown wherever a gear post is read or written. */
export const CLASSIFIED_GEAR_DISCLAIMER =
	'CMC is not party to any sale, trade or swap. Arrange it directly with the other member: CMC does not handle payments, check gear, or settle disputes.';

export const classifiedCategoryLabels: Record<ClassifiedCategory, string> = {
	musician: 'Musicians',
	jam: 'Jams',
	service: 'Services',
	gear: 'Gear',
	other: 'Other'
};

export const classifiedTagKindLabels: Record<ClassifiedTagKind, string> = {
	instrument: 'Instruments',
	genre: 'Genres',
	skill: 'Skills'
};

export const classifiedVisibilityLabels = suggestionVisibilityLabels;

export const classifiedKindOptions = classifiedKinds.map((value) => ({
	value,
	label: classifiedKindLabels[value]
}));

export const classifiedCategoryOptions = classifiedCategories.map((value) => ({
	value,
	label: classifiedCategoryLabels[value]
}));

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

/**
 * A project's lifecycle: the suggestion's, less `in_ballot`. A project exists
 * only once something is decided, and its status is what the suggestion it
 * answers reports back (docs/architecture/domain-model.md#where-event_listing-sits).
 */
export const projectStatuses = [
	'open',
	'planned',
	'in_progress',
	'done',
	'declined'
] as const satisfies readonly (typeof suggestionStatuses)[number][];
export type ProjectStatus = (typeof projectStatuses)[number];

export const projectStatusLabels: Record<ProjectStatus, string> = suggestionStatusLabels;
export const projectStatusOptions = projectStatuses.map((value) => ({
	value,
	label: projectStatusLabels[value]
}));

/**
 * What staff see: a project is active or archived, and progress is its tasks.
 * The five stored statuses stay because a linked suggestion mirrors them and
 * members read that outcome; archiving picks done or declined for it.
 */
export const projectArchivedStatuses = [
	'done',
	'declined'
] as const satisfies readonly ProjectStatus[];
export type ProjectArchiveOutcome = (typeof projectArchivedStatuses)[number];
/** Where Unarchive puts a project: active, with whatever progress it has. */
export const PROJECT_UNARCHIVED_STATUS: ProjectStatus = 'in_progress';
export function isProjectArchived(status: ProjectStatus): boolean {
	return (projectArchivedStatuses as readonly ProjectStatus[]).includes(status);
}
export const projectArchiveOutcomeOptions: { value: ProjectArchiveOutcome; label: string }[] = [
	{ value: 'done', label: 'Completed' },
	{ value: 'declined', label: 'Declined' }
];
export const projectViews = ['active', 'archived', 'all'] as const;
export type ProjectView = (typeof projectViews)[number];

/**
 * A `'production'` project is the generic half of a show: its production row
 * carries the show layer and points back here, one to one.
 * See docs/development/business-workflows.md#14-producing-a-show-the-production-record. A `'grant'` or
 * `'sponsorship'` project is the work of one grant application or sponsorship,
 * whose side table points back the same way (#2622).
 */
export const projectKinds = ['general', 'production', 'grant', 'sponsorship'] as const;
export type ProjectKind = (typeof projectKinds)[number];

/** The kinds a funding side table makes: never chosen, never started from a template. */
export const fundingProjectKinds = [
	'grant',
	'sponsorship'
] as const satisfies readonly ProjectKind[];

export const projectKindLabels: Record<ProjectKind, string> = {
	general: 'General',
	production: 'Production',
	grant: 'Grant',
	sponsorship: 'Sponsorship'
};

/**
 * Why a committee takes part in a project. A label only: what its members may
 * do there is the committee's own grant list, whatever the role.
 */
export const projectCommitteeRoles = ['owner', 'booking', 'production'] as const;
export type ProjectCommitteeRole = (typeof projectCommitteeRoles)[number];

export const projectCommitteeRoleLabels: Record<ProjectCommitteeRole, string> = {
	owner: 'Owner',
	booking: 'Booking',
	production: 'Production'
};

/** The committees every show is created with, by slug. A missing one is skipped. */
export const showCommitteeSlugs = {
	booking: 'booking-committee',
	production: 'production-committee'
} as const satisfies Partial<Record<ProjectCommitteeRole, string>>;

// ---------------------------------------------------------------------------
// Tech riders
// ---------------------------------------------------------------------------

/**
 * What stands on the stage — one value per physical thing a member brings or
 * asks the room for.
 *
 * **Declaration order is the conventional channel order**, and the rider editor
 * uses it to place a new element rather than dropping it at the end: drums,
 * then bass, then guitars and keys, then horns and strings, then vocals. Every input-list guide
 * converges on that sequence because a console is laid out in banks of eight
 * and an engineer reads down the rhythm section first. It is a default a band
 * can reorder, not a rule — `rider_element.sortOrder` is what the list actually
 * reads.
 *
 * `monitor` is here rather than in a table of its own. A wedge is a thing on
 * the stage that belongs to somebody, which is exactly what an element is; it
 * simply has no inputs. That makes the mix count derivable and gives the stage
 * plot something to draw, both for free.
 */
export const riderElementKinds = [
	'drum_kit',
	'percussion',
	'bass_rig',
	'guitar_amp',
	'keys',
	'horns',
	'strings',
	'playback',
	'vocals',
	'monitor',
	'chair',
	'music_stand',
	'other'
] as const;
export type RiderElementKind = (typeof riderElementKinds)[number];

/**
 * Seats and stands: stage needs with no channels, set from the stage plot tab
 * and asked of the venue. The input list editor never offers them, and its
 * save leaves them alone (#3330).
 */
export const riderSeatKinds = [
	'chair',
	'music_stand'
] as const satisfies readonly RiderElementKind[];
export type RiderSeatKind = (typeof riderSeatKinds)[number];

/** Everything the input list and packing list can name: the kinds that are not seats. */
export const riderGearKinds = riderElementKinds.filter(
	(kind): kind is Exclude<RiderElementKind, RiderSeatKind> =>
		!(riderSeatKinds as readonly string[]).includes(kind)
);

export const riderElementKindLabels: Record<RiderElementKind, string> = {
	drum_kit: 'Drum kit',
	percussion: 'Percussion',
	bass_rig: 'Bass rig',
	guitar_amp: 'Guitar amp',
	keys: 'Keys',
	horns: 'Horns',
	strings: 'Strings',
	playback: 'Playback / tracks',
	vocals: 'Vocals',
	monitor: 'Monitor',
	chair: 'Chair',
	music_stand: 'Music stand',
	other: 'Other'
};

export const riderElementKindOptions = riderElementKinds.map((value) => ({
	value,
	label: riderElementKindLabels[value]
}));

/** The kind choices for gear rows: no seats. */
export const riderGearKindOptions = riderGearKinds.map((value) => ({
	value,
	label: riderElementKindLabels[value]
}));

/** How a channel gets to the desk. */
export const riderInputSources = ['mic', 'di', 'line', 'wireless'] as const;
export type RiderInputSource = (typeof riderInputSources)[number];

export const riderInputSourceLabels: Record<RiderInputSource, string> = {
	mic: 'Mic',
	di: 'DI',
	line: 'Line',
	wireless: 'Wireless'
};

export const riderInputSourceOptions = riderInputSources.map((value) => ({
	value,
	label: riderInputSourceLabels[value]
}));

/** What the mic hangs on. `clip` is a drum or horn clip — no stand at all. */
export const riderStandTypes = ['none', 'short_boom', 'tall_boom', 'clip'] as const;
export type RiderStandType = (typeof riderStandTypes)[number];

export const riderStandTypeLabels: Record<RiderStandType, string> = {
	none: 'No stand',
	short_boom: 'Short boom',
	tall_boom: 'Tall boom',
	clip: 'Clip'
};

export const riderStandTypeOptions = riderStandTypes.map((value) => ({
	value,
	label: riderStandTypeLabels[value]
}));

/**
 * Who brings it. The domain convention is two lists — "provided by artist" and
 * "required from venue" — and this is that, as one column: a `venue` element is
 * a **request**, not a statement of fact, and the staff view filters on exactly
 * this to answer "what does this band need from us".
 */
export const riderProvidedBy = ['band', 'venue'] as const;
export type RiderProvidedBy = (typeof riderProvidedBy)[number];

export const riderProvidedByLabels: Record<RiderProvidedBy, string> = {
	band: 'Band brings it',
	venue: 'Needed from CMC'
};

export const riderProvidedByOptions = riderProvidedBy.map((value) => ({
	value,
	label: riderProvidedByLabels[value]
}));

/**
 * The documents a rider is made of. Each has one of three states, answered in
 * one place by `riderDocuments()` in `$lib/utils/rider-documents`.
 */
export const riderDocumentKeys = ['inputList', 'stagePlot', 'details'] as const;
export type RiderDocKey = (typeof riderDocumentKeys)[number];

export const riderDocumentLabels: Record<RiderDocKey, string> = {
	inputList: 'Input list',
	stagePlot: 'Stage plot',
	details: 'Rider details'
};

export type RiderDocState = 'done' | 'started' | 'missing';

/** Each document's `?tab=` value on the rider page and `?doc=` on its print page. The input list is the default tab. */
export const riderDocumentSlugs: Record<RiderDocKey, string> = {
	inputList: 'input-list',
	stagePlot: 'stage-plot',
	details: 'details'
};

/** Wedges, in-ears, or no preference. Band-level, since the room supplies one system. */
export const riderMonitorFormats = ['wedges', 'iems', 'either'] as const;
export type RiderMonitorFormat = (typeof riderMonitorFormats)[number];

export const riderMonitorFormatLabels: Record<RiderMonitorFormat, string> = {
	wedges: 'Wedges',
	iems: 'In-ear monitors',
	either: 'Either is fine'
};

export const riderMonitorFormatOptions = riderMonitorFormats.map((value) => ({
	value,
	label: riderMonitorFormatLabels[value]
}));

/** Power, load-in constraints, anything that is not an element. */
export const RIDER_NOTES_MAX = 4000;

/** "Sam's Twin Reverb". */
export const RIDER_ELEMENT_LABEL_MAX = 120;

/** "Kick in". */
export const RIDER_INPUT_LABEL_MAX = 120;

/**
 * "SM57 or similar" — a **preference**, never a demand. Every guide says to be
 * specific and then defer to the house engineer, who may well have a better
 * answer for their own room.
 */
export const RIDER_MIC_PREF_MAX = 120;

/** Per-row free text on an element or an input. */
export const RIDER_ITEM_NOTES_MAX = 500;

/**
 * Ceilings, validated in the service as well as the schema. Generous against
 * any real band and small enough that one submitted payload stays sane.
 */
export const RIDER_MAX_ELEMENTS = 60;
export const RIDER_MAX_INPUTS_PER_ELEMENT = 24;

/** Power outlets one element asks for. More than a full pedalboard and rack needs. */
export const RIDER_MAX_OUTLETS = 12;

// ---------------------------------------------------------------------------
// Packing lists
// ---------------------------------------------------------------------------

/**
 * What kind of thing goes in the van — one value per shelf you would sort a
 * load-out onto.
 *
 * **Declaration order is the order the page groups by**, and it is the order a
 * van gets packed rather than alphabetical: the heavy backline goes in first
 * and the thing you carry in your hand goes last. Unlike `riderElementKinds`,
 * nothing numeric is derived from this order — no channel count depends on it —
 * so it is a presentation default rather than a load-bearing sequence. What it
 * *is* load-bearing for is the same thing `kind` is on a rider element: it is
 * the spine that lets two members save their own rows without either
 * renumbering the other, because `sortOrder` only ever breaks ties inside one
 * owner's rows in one category.
 *
 * `personal` is here because the answer to "what do you bring to a gig?" from
 * an actual musician contains earplugs and a spare shirt, and a vocabulary that
 * refuses those is one people work around in the `other` box.
 */
export const packingCategories = [
	'backline',
	'instruments',
	'audio',
	'cables_power',
	'merch',
	'documents',
	'personal',
	'other'
] as const;
export type PackingCategory = (typeof packingCategories)[number];

export const packingCategoryLabels: Record<PackingCategory, string> = {
	backline: 'Backline',
	instruments: 'Instruments',
	audio: 'Audio & mics',
	cables_power: 'Cables & power',
	merch: 'Merch',
	documents: 'Paperwork',
	personal: 'Personal',
	other: 'Other'
};

export const packingCategoryOptions = packingCategories.map((value) => ({
	value,
	label: packingCategoryLabels[value]
}));

/** "Fender Twin", "Merch tub". The rider's element label, same bound. */
export const PACKING_LABEL_MAX = 120;

/** Per-row free text: "the one with the broken latch". */
export const PACKING_ITEM_NOTES_MAX = 500;

/**
 * Band-level notes. Deliberately shorter than `RIDER_NOTES_MAX` — a rider's
 * notes are a document a venue reads and a packing list's are a sticky note the
 * band reads, and the two should not invite the same amount of prose.
 */
export const PACKING_NOTES_MAX = 2000;

/**
 * Ceilings, validated in the service as well as the schema.
 *
 * Twice `RIDER_MAX_ELEMENTS` because a packing list is longer than a rider by
 * nature: every cable, stand, tub and clipboard is a row here and none of them
 * is an element there.
 */
export const PACKING_MAX_ITEMS = 120;

/** Mirrored by the `packing_item_quantity_bounded` check; a client can post anything. */
export const PACKING_MAX_QUANTITY = 99;

// ---------------------------------------------------------------------------
// Instructors
// ---------------------------------------------------------------------------

/**
 * The five states of an instructor record — see `docs/development/business-workflows.md`
 * (Teaching bookings).
 *
 * `requested` and `rejected` are the application; the other three are the grant.
 * Keeping them in one enum on one row is what makes the application *be* the
 * draft listing rather than a second table staff have to reconcile against it.
 *
 * **Every consumer must match positively** — `eq(status, 'active')`, never
 * `ne(status, 'retired')`. That is the rule `groupMemberStatuses` already
 * carries, and here it is what makes an applicant unable to book *by
 * construction*: `requireInstructor` refuses `requested` and `rejected` without
 * anyone having written a check for them.
 *
 * `rejected` is **the same value meaning the same thing as everywhere else in
 * this codebase**, not a near-homonym. `StatusBadge` already labels it
 * "Returned" and its comment already says why — "sent back to its author to
 * fix" — and `volunteerHourStatusLabels` argues it in prose: staff return a log
 * for correction and the member logs it again, which "rejected" reads as final.
 * `event.status = 'rejected'` paired with `event.reviewNotes` is the same shape
 * again. Reusing the vocabulary is the point; a fifth word for it would not be.
 */
export const instructorStatuses = ['requested', 'rejected', 'active', 'paused', 'retired'] as const;

export type InstructorStatus = (typeof instructorStatuses)[number];

/**
 * **There is deliberately no `instructorStatusLabels`.**
 *
 * `StatusBadge` merges every vocabulary's label map into one flat record keyed
 * by the bare status string, so a label here would apply to every other
 * vocabulary sharing the value. Two would have collided: `requested` would have
 * relabelled equipment loans, and `rejected` would have overwritten
 * `volunteerHourStatusLabels`' "Returned".
 *
 * Nothing is lost, because that "Returned" is already the label this module
 * wants — and for the reason written there: staff return the thing for
 * correction and the member submits it again, which "rejected" reads as final.
 * The other four humanise correctly on their own.
 */

/** Headline on an instructor listing — one line, shown on the card. */
export const INSTRUCTOR_HEADLINE_MAX = 120;

/** What and how they teach. Markdown, sanitised on write. */
export const INSTRUCTOR_BLURB_MAX = 2000;

/**
 * Free text, never cents. CMC does not process lesson money and must not imply
 * it does by storing a number it could total.
 */
export const INSTRUCTOR_RATES_NOTE_MAX = 200;

/** Member-written, staff-only. Never rendered publicly, never in a DTO. */
export const INSTRUCTOR_APPLICATION_NOTE_MAX = 2000;

/** Staff-written, member-visible: why an application came back. */
export const INSTRUCTOR_REVIEW_NOTES_MAX = 2000;

// ---------------------------------------------------------------------------
// Capabilities and positions
// ---------------------------------------------------------------------------
//
// A **capability** is what a guard names. A **position** is what a person
// holds. The matrix below is the association between them; assignment — who
// holds which position — is data: a seat in the Operations committee
// (`group_position.job`), or a `model_has_roles` row for `admin`.
// See docs/architecture/overview.md#roles.
//
// Guards name capabilities rather than roles so that re-answering "who may do
// this" is an edit to one file instead of a hunt through several hundred call
// sites. The indirection that matters is at the call site, not in a table:
// this repo already ran the roles-as-data experiment — `permissions`,
// `model_has_permissions` and `role_has_permissions` are spatie's model,
// carried over by a deleted Postgres ETL, and read by nothing.
//
// **Nothing in this file may import better-auth.** config.ts is imported by 88
// `.svelte` files and is therefore client-bundled; `createAccessControl` is
// called once, server-side, in `src/lib/server/authorization.ts`. eslint
// enforces this with a `no-restricted-imports` block scoped to this file.

/**
 * Every action a guard can name, grouped by the resource it acts on.
 *
 * A capability exists when a guard names it. Adding one here without a call
 * site is how the spatie tables rotted, so `config.spec.ts` fails on a
 * capability no position grants.
 *
 * `audit.read` guards only the cross-member log; one member's History card is
 * part of their record and stays on `user.read`.
 */
export const capabilities = {
	user: ['list', 'read', 'update', 'setRole', 'setEmail', 'invite', 'deactivate', 'ban', 'purge'],
	audit: ['read'],
	credit: ['read', 'adjust', 'comp'],
	// `collect` is taking a card at the door (#612). It is not `refund`: taking
	// money and giving it back are different authorities, and the door is the
	// least supervised place in the building.
	// `record` is entering expenses and bills. A reviewer holds `read` without it.
	finance: ['read', 'record', 'refund', 'collect'],
	settings: ['read', 'update'],
	directory: ['readContact', 'shareContactSheet'],
	band: ['read', 'manage', 'manageMembers', 'setTier'],
	group: ['read', 'manage'],
	// `reviewApplications` is what arrives on a committee, for somebody with no
	// seat on it; its chair (the chair position) is the other door. `manage` is
	// staff oversight of committees: their positions, chair and grants (#3009).
	// `group.manage` keeps bands and clubs.
	committee: ['reviewApplications', 'manage'],
	// `uploadRecap`, `checkIn` and `manageGuests` are also held for one show by its
	// crew, through a volunteer-role grant: see `grantableCapabilities`.
	event: ['read', 'manage', 'publish', 'manageTickets', 'manageGuests', 'uploadRecap', 'checkIn'],
	reservation: ['read', 'manage', 'comp', 'manageRecurring', 'manageClosures'],
	// Door access: granting and revoking standing member codes, adopting the
	// hand-made ones already on the lock, re-provisioning a booking, rotating the
	// break-glass code. Split out of `settings.update`, which was only ever the
	// nearest thing to hand — these are member-affecting acts on a physical door,
	// not configuration.
	lock: ['manage'],
	// `manageRecurring` is standing work (maintenance schedules, a committee's
	// checklists); `manageShifts` is one-off work orders and the schedule.
	volunteer: [
		'read',
		'manageShifts',
		'manageRecurring',
		'reviewHours',
		'manageRoster',
		'manageRoles',
		'manageCertifications',
		'report'
	],
	inventory: [
		'read',
		'manageItems',
		'manageAssets',
		'manageLoans',
		'manageStock',
		'manageOrders',
		'manageAcquisitions',
		'report',
		// A retired or lost unit, or a received or cancelled order, back: admin-only.
		'reopen'
	],
	instructor: ['read', 'review'],
	// `reopen` takes a finished, called-off or refused engagement back: admin-only.
	contractor: ['read', 'manage', 'recordInvoice', 'reopen'],
	// Its own resource, not `moderation`: an incident report can name a member,
	// and who may read one is a decision separate from who reviews flags.
	// `file` is the crew's own report from a show (#1469): held for one event
	// through a volunteer-role grant, never as a position's standing power.
	incident: ['read', 'record', 'file'],
	sponsor: ['read', 'manage'],
	grant: ['read', 'manage'],
	// Outside organizations and their people (#2622). The rows behind
	// `grant`, `sponsor` and `contractor` records keep those guards.
	contact: ['read', 'manage'],
	project: ['read', 'manage'],
	// The two halves of a show (business-workflows.md §14). `book`
	// is acts, offers, deals and billing; `run` is the run of show, the advance,
	// crew, the door and settlement. Held by committees through a show's project.
	// `create` opens a production, before any project exists to reach (#1675).
	// `reopen` takes a closed or cancelled show back: admin-only, see below.
	production: ['book', 'run', 'create', 'reopen'],
	inbox: ['read', 'reply', 'assign', 'dispose', 'manageChannels'],
	marketing: ['read', 'manageAudiences', 'manageCampaigns', 'send'],
	moderation: ['reviewFlags', 'setStanding'],
	suggestion: ['read', 'respond', 'review'],
	// Member-wide ballots, and the staff fallback on committee ballots. Also
	// grantable to a committee, org-wide: see `grantableCapabilities`.
	ballot: ['manage'],
	// One market's vendors: decide, seat, check in, take table fees. Held for
	// that market by its vendor host, through a volunteer-role grant (#2993).
	market: ['host'],
	listing: ['review'],
	// The staff music tools. Refunding a sale is `finance.refund`, not a music
	// action: it moves money, and the treasurer is who does that.
	music: ['read', 'moderate'],
	help: ['read', 'manage'],
	// The public local resources directory: categories and listings.
	localResource: ['manage'],
	// Staff view of event posters and band press-kit media, kept after removal.
	media: ['manage']
} as const;

export type Capabilities = typeof capabilities;
export type Resource = keyof Capabilities;

/** `"user.purge"` — the string a guard names and the UI checks. */
export type Capability = {
	[R in Resource]: `${R & string}.${Capabilities[R][number]}`;
}[Resource];

/** A position's grants: a subset of `capabilities`, resource by resource. */
export type Grants = { readonly [R in Resource]?: readonly Capabilities[R][number][] };

/**
 * Positions, in display precedence order.
 *
 * The order drives the member badge (`topPositionFor`) and nothing else. It is
 * **not** a hierarchy, and no guard may rank one position against another —
 * that ranking is exactly what made the help centre's role ladder hide
 * articles from anyone it had not heard of.
 *
 * A position is one job, grantable alone (#2838): a real person holds that
 * title, or a volunteer does that job. `staff` is the union of them until it
 * retires. `config.spec.ts` fails on a capability no job position holds.
 * Every position but `admin` is held as a seat in the Operations committee
 * (`jobs`, #2992); `admin` alone stays a `model_has_roles` row.
 *
 * A committee is NOT a position. Committee membership is plural, rotating and
 * domain-scoped, and it already has a table and a lifecycle: a committee is a
 * `group` row, guarded by `requireGroupRole`. Positions are singular and
 * cross-cutting — the volunteer coordinator serves every committee, which is
 * precisely why they cannot be on one.
 */
export const positionLabels = {
	admin: 'Administrator',
	staff: 'Staff',
	operations_chair: 'Operations chair',
	technology_coordinator: 'Technology coordinator',
	volunteer_coordinator: 'Volunteer coordinator',
	site_moderator: 'Site moderator',
	treasurer: 'Treasurer',
	finance_reviewer: 'Finance reviewer',
	outreach_coordinator: 'Outreach coordinator',
	content_editor: 'Content editor',
	teacher_reviewer: 'Teacher reviewer',
	auditor: 'Auditor'
} as const;

export type Position = keyof typeof positionLabels;
export const positionOrder = Object.keys(positionLabels) as Position[];

/**
 * One sentence on what each position does, shown in place of its capability
 * list everywhere but the staff person page (#3241). `positions` below stays
 * what the guards ask; a change there that alters the job changes this too.
 */
export const positionDescriptions: Record<Position, string> = {
	admin: 'Runs the whole site: members, money, settings and every panel.',
	staff:
		'Does everything an administrator does except change roles, delete accounts and adjust credit.',
	operations_chair: 'Oversees the committees and their work.',
	technology_coordinator: 'Manages site settings, door locks, inbox channels and help articles.',
	volunteer_coordinator:
		'Runs volunteer shifts, roles and hours, and reviews committee applications.',
	site_moderator: 'Reviews flags, suggestions, listings and releases, and answers the inbox.',
	treasurer:
		'Records expenses, and handles refunds, contractor invoices, equipment purchases and comped reservations.',
	finance_reviewer: 'Reads the money records and reports, and changes nothing.',
	outreach_coordinator: 'Sends the newsletter and show announcements.',
	content_editor: 'Edits the local resources directory and the help articles.',
	teacher_reviewer: 'Reviews teacher applications.',
	auditor: 'Reads the audit log.'
};

/** A position held as a seat in Operations: every one but `admin` (#2992). */
export type Job = Exclude<Position, 'admin'>;
export const jobs = positionOrder.filter((p): p is Job => p !== 'admin') as [Job, ...Job[]];

export function isJob(name: string): name is Job {
	return (jobs as readonly string[]).includes(name);
}

/**
 * The Operations committee: the staff department. Its id is fixed so the
 * migration, the seed and the resolver name the same row.
 */
export const OPERATIONS_GROUP_ID = 'operations';

/** Every action of every resource — what `admin` holds. */
export const allCapabilities = Object.fromEntries(
	Object.entries(capabilities).map(([resource, actions]) => [resource, [...actions]])
) as { [R in Resource]: Capabilities[R][number][] };

/**
 * Actions that belong to no one's job description — the complement of every
 * named position's domain, and what `staff` gives up once every call site
 * names a capability.
 *
 * `staff` still holds these today; see `positions` below. The list is declared
 * now so the policy is reviewable and typechecked before the narrowing lands.
 *
 * `settings.update` is deliberately NOT here, though the spec's illustrative
 * table lists it. The spec's own rule is that the admin-only set is the
 * complement of every position's domain, and the same document gives the
 * Technology Coordinator `settings: ['read', 'update']` — changing site
 * settings is that position's job description. The rule beats the table.
 *
 * `credit.adjust` IS here for now. Comping practice-room hours is arguably a
 * front-desk kindness rather than an administrative act, but there is no
 * front-desk comp workflow to hang it on yet, and when there is, the better
 * bound is on the amount rather than on the role.
 */
export const adminOnlyCapabilities = [
	'user.setRole',
	'user.purge',
	'credit.adjust',
	// A terminal state is the past; leaving one is an audited admin act
	// (docs/development/conventions.md#workflow-gates).
	'production.reopen',
	'contractor.reopen',
	'inventory.reopen'
] as const satisfies readonly Capability[];

/**
 * The matrix.
 *
 * `staff` is transitional and deliberately identical to `admin`: it means
 * "elevated, function not yet named", so every capability guard is inert for
 * today's holders and handlers can be narrowed one at a time with no flag day.
 * Removing `adminOnlyCapabilities` from it is the single behavioural change of
 * this whole effort and gets its own PR, once every call site names a
 * capability. `staff` then retires by assignment — each holder moves onto a
 * named position — which is data, not code, and a half-migrated org chart is a
 * legal steady state.
 */
/**
 * Everything except the admin-only complement — what `staff` holds from here.
 *
 * Derived rather than written out, so adding a capability grants it to `staff`
 * automatically and the ONLY way to withhold one is to name it in
 * `adminOnlyCapabilities`. A hand-maintained list would drift silently in the
 * dangerous direction: a new capability forgotten there is one `staff` quietly
 * gains.
 */
const staffCapabilities = Object.fromEntries(
	Object.entries(allCapabilities).map(([resource, actions]) => [
		resource,
		(actions as string[]).filter(
			(action) => !(adminOnlyCapabilities as readonly string[]).includes(`${resource}.${action}`)
		)
	])
) as Grants;

/** The checklist an orientation shift carries until staff edit it in Settings. */
export const ORIENTATION_DEFAULT_TASKS = [
	'Meet them at the door',
	'Door code, and how to lock up',
	'Where the gear lives and what is off limits',
	'How to report something broken',
	'Booking, credits, and how to cancel'
];

export const positions: Record<Position, Grants> = {
	admin: allCapabilities,
	// This is it — the one line in the whole migration where authority moves.
	// A `staff` holder can no longer grant themselves `admin`, purge an account,
	// or move credit. Everything else they could do, they still can.
	staff: staffCapabilities,

	// The chair seat of Operations: oversight of the other committees (#3009).
	// `group.read` reaches the committee pages that oversight is done from.
	operations_chair: {
		committee: ['manage'],
		group: ['read']
	},
	technology_coordinator: {
		settings: ['read', 'update'],
		// They ran the lock self-test under `settings.update` before it was split
		// out; keeping it here means the split is not a demotion.
		lock: ['manage'],
		user: ['list', 'read'],
		inbox: ['read', 'manageChannels'],
		help: ['read', 'manage']
	},
	volunteer_coordinator: {
		volunteer: [
			'read',
			'manageShifts',
			'manageRecurring',
			'reviewHours',
			'manageRoster',
			'manageRoles',
			'manageCertifications',
			'report'
		],
		user: ['list', 'read'],
		directory: ['readContact'],
		event: ['read'],
		// The coordinator is who people reach when they want to get involved, and
		// a committee with no chair yet has nobody else to answer. Not a seat on
		// any committee — they review and decide, they do not attend.
		committee: ['reviewApplications'],
		// Read only: recording, notes and resolution stay with staff.
		incident: ['read'],
		// Project templates are edited under `project.manage` (#2102).
		project: ['read', 'manage']
	},
	site_moderator: {
		moderation: ['reviewFlags', 'setStanding'],
		suggestion: ['read', 'respond', 'review'],
		listing: ['review'],
		// Withholding a release, or pulling it off the air, is a takedown.
		music: ['read', 'moderate'],
		inbox: ['read', 'reply', 'assign', 'dispose'],
		user: ['list', 'read', 'deactivate'],
		incident: ['read'],
		// A takedown of member content includes its images.
		media: ['manage']
	},
	treasurer: {
		finance: ['read', 'record', 'refund'],
		// Read, not adjust: see `adminOnlyCapabilities`.
		credit: ['read'],
		contractor: ['read', 'recordInvoice'],
		// Read only: an award or a sponsorship is money coming in.
		sponsor: ['read'],
		grant: ['read'],
		inventory: ['read', 'manageAcquisitions', 'report'],
		reservation: ['read', 'comp'],
		// Read only: enough to reach the music page's sales and refund one.
		music: ['read'],
		// A show's settlement is on the production console, behind `event.read`
		// like everything else on that page, so the one person whose job is the
		// money could not see where it went. Read only — the advance, the lineup
		// and the run of show come with it, which is the same breadth
		// `volunteer_coordinator` already has and for the same reason: a console
		// is not divisible into per-reader slices without splitting the page's
		// one load-bearing query.
		event: ['read'],
		user: ['list', 'read']
	},
	finance_reviewer: {
		finance: ['read']
	},
	// The newsletter and show announcements. The campaign editor's show picker is
	// `searchEventsForCampaign`, so no `event.read` comes with it.
	outreach_coordinator: {
		marketing: ['read', 'manageAudiences', 'manageCampaigns', 'send']
	},
	// The public content: the local resources directory and the help articles.
	content_editor: {
		localResource: ['manage'],
		help: ['read', 'manage']
	},
	// `user.read` opens the applicant's record beside the queue.
	teacher_reviewer: {
		instructor: ['read', 'review'],
		user: ['read']
	},
	// `user.read` opens the member an entry names.
	auditor: {
		audit: ['read'],
		user: ['read']
	}
};

/**
 * Does this grant set contain this capability? Pure, synchronous, client-safe.
 *
 * Duplicates what better-auth's `authorize()` decides, on purpose: this side of
 * the wire cannot import better-auth, and `positionsGranting` needs to *invert*
 * the matrix rather than evaluate it, which the library has no equivalent for.
 * `authorization.spec.ts` asserts the two agree for every capability, which is
 * what stops them drifting.
 */
export function grantsCapability(grants: Grants, cap: Capability): boolean {
	const dot = cap.indexOf('.');
	const actions = grants[cap.slice(0, dot) as Resource] as readonly string[] | undefined;
	return actions?.includes(cap.slice(dot + 1)) ?? false;
}

/**
 * Which positions grant this capability.
 *
 * Backs "notify whoever can do X" — the referent that replaces
 * `listStaffUsers()` — so the policy inversion stays pure config and the
 * lookup stays one query.
 */
export function positionsGranting(cap: Capability): Position[] {
	return positionOrder.filter((p) => grantsCapability(positions[p], cap));
}

/**
 * UI gating: does the capability list shipped by `layout.remote` contain `cap`?
 *
 * Hiding a control is not a guard — it only stops someone walking into a 403.
 * The guard is `requireCapability` on the remote function.
 */
export function hasCapability(held: readonly string[], cap: Capability): boolean {
	return held.includes(cap);
}

/** Is this string a capability in the matrix? For names written outside code, like frontmatter. */
export function isCapability(name: string): name is Capability {
	const dot = name.indexOf('.');
	const actions = (capabilities as Record<string, readonly string[]>)[name.slice(0, dot)];
	return dot > 0 && (actions?.includes(name.slice(dot + 1)) ?? false);
}

// ---------------------------------------------------------------------------
// Capability grants: volunteer roles and committees
// ---------------------------------------------------------------------------

/**
 * How a grantable capability may be carried.
 *
 * `role`: a confirmed signup on a shift in that role, or an assignment to a
 * task in it, grants it for that event only, from the shift's start (or the
 * role's lead time before the event) until `graceDays` after it ends.
 * `committee`: `'org'` means active members hold it everywhere; `'owned'` means
 * only on records the committee owns, so a guard must name the committee.
 */
export type GrantRule = {
	readonly label: string;
	readonly role?: { readonly graceDays: number };
	readonly committee?: 'org' | 'owned';
};

/**
 * The allowlist: the only capabilities a volunteer role or a committee may
 * carry. Admin-only capabilities and refunds never go here; `config.spec.ts`
 * fails on one, and the grant service refuses anything missing from this list.
 */
export const grantableCapabilities = {
	'event.uploadRecap': { label: 'Upload recap photos', role: { graceDays: 7 } },
	'incident.file': { label: 'File an incident report for the show', role: { graceDays: 7 } },
	// The door shift takes card payments for its own show, during the shift (#1630).
	'finance.collect': { label: 'Take card payments at the door', role: { graceDays: 0 } },
	// The door list: every attendee's name and ticket code, during the shift (#2794).
	'event.checkIn': { label: 'Check people in at the door', role: { graceDays: 0 } },
	// The event lead (#3274): the guest lists of the show's acts.
	'event.manageGuests': { label: "Keep each act's guest list", role: { graceDays: 7 } },
	// The vendor host: give the role a lead time to open it before the market (#2993).
	'market.host': {
		label: 'Decide vendors, check them in and take table fees',
		role: { graceDays: 7 }
	},
	'sponsor.read': { label: 'See sponsors', committee: 'org' },
	'sponsor.manage': { label: 'Manage sponsors', committee: 'org' },
	'grant.read': { label: 'See grants', committee: 'org' },
	'grant.manage': { label: 'Manage grants', committee: 'org' },
	'contact.read': { label: 'See contacts', committee: 'org' },
	'contact.manage': { label: 'Manage contacts', committee: 'org' },
	// Powers over records a committee owns or takes part in (projects, its
	// markets, its schedules). The guard names the record; the resolver finds the
	// committees on it.
	'project.manage': { label: 'Move its projects along and apply templates', committee: 'owned' },
	'volunteer.manageRecurring': { label: 'Keep its recurring work', committee: 'owned' },
	'volunteer.manageShifts': { label: 'Open and keep its work orders', committee: 'owned' },
	'event.publish': { label: "Publish its projects' draft events", committee: 'owned' },
	'event.manage': { label: 'Decide vendor applications for its markets', committee: 'owned' },
	'finance.read': { label: 'See its own numbers', committee: 'owned' },
	// What commits CMC to someone outside it (#2959): org-wide, so no show a
	// committee works on widens who may make the deal.
	'production.book': {
		label: 'Set deals, confirm lineups and cancel shows',
		committee: 'org'
	},
	// The show's own work, for every committee on the show: named on its project
	// or owning one of its deliverables (#2959).
	// A volunteer role carries it for one show too: the event lead (#3274).
	'production.run': {
		label: 'Work on its shows: times, run of show, advance, expenses, poster and description',
		committee: 'owned',
		role: { graceDays: 7 }
	},
	// Org-wide: no project exists until the production does, so `'owned'` could
	// never reach the act of opening one.
	'production.create': { label: 'Open a production for a show', committee: 'org' },
	// Org-wide: a member-wide ballot belongs to no committee, so `'owned'` could
	// never reach one. Every active member of the holding committee runs them.
	'ballot.manage': { label: 'Run member-wide ballots', committee: 'org' }
} as const satisfies { readonly [C in Capability]?: GrantRule };

/** The furthest ahead of its event a volunteer role's grants may start (#2993). */
export const ROLE_GRANT_LEAD_DAYS_MAX = 90;

export type GrantableCapability = keyof typeof grantableCapabilities;
export type GrantCarrier = 'role' | 'committee';

/** The rule for `cap`, or undefined when nothing may grant it. */
export function grantRuleFor(cap: string): GrantRule | undefined {
	if (!Object.hasOwn(grantableCapabilities, cap)) return undefined;
	return (grantableCapabilities as Record<string, GrantRule>)[cap];
}

/** Which capabilities a volunteer role, or a committee, may carry. */
export function grantableBy(carrier: GrantCarrier): GrantableCapability[] {
	return (Object.keys(grantableCapabilities) as GrantableCapability[]).filter(
		(cap) => grantRuleFor(cap)?.[carrier] !== undefined
	);
}
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Table-name discriminators
// ---------------------------------------------------------------------------

/**
 * Polymorphic pointers: a `*_type` tag naming which table an id points into,
 * because SQLite cannot express "this FK targets one of four tables".
 *
 * **These values are stored data, not schema.** Every one of them happens to
 * equal a table name today, and that coincidence is the trap: a table rename
 * silently makes every stored tag wrong. Drizzle's `text({ enum })` emits no
 * CHECK, so the database keeps holding the old word and simply stops resolving
 * — no error, no failing query, just a booking whose booker has vanished from
 * the panel. Renaming `event` to `event_listing` (#527) had to carry three
 * `UPDATE` statements for exactly this reason.
 *
 * So they live here, next to `entityTypes`, rather than beside the tables they
 * name. Two reasons, and the second is the load-bearing one:
 *
 *  1. `$lib/components/ui/**` cannot import `$lib/server` (a lint rule), which
 *     is why `entityKinds.subtypes` was typed `Record<string, …>` and let a
 *     stale key through. From here the union is importable and the map is typed.
 *  2. Someone renaming a table works in `src/lib/server/db/schema/`. Anything
 *     they find there looks like part of the rename. These are not, and putting
 *     a file boundary between the two is the cheapest way to say so.
 *
 * **If you are renaming a table, do not touch these to match.** Change them only
 * with a migration that rewrites the stored rows — see the `event_listing`
 * migration for the shape.
 */

/**
 * Which table `reservation.bookerId` points into — a table discriminator, never
 * a category. `'instructor'` earns its place because `instructor` is a real
 * table with real ids; it is the capacity a person is booking in, not a label
 * on the booking.
 *
 * A `'lesson'` value sat here unwritten from the reservation system's first day,
 * reserved for a module that had not been designed. It was removed once
 * production confirmed **zero rows carried it** — so nothing was renamed and
 * nothing was backfilled, which is what a rename would have required and what
 * would have minted staff grants out of historical data.
 */
export const bookerTypes = ['user', 'group', 'production', 'instructor', 'event_listing'] as const;
export type BookerType = (typeof bookerTypes)[number];

/**
 * The bookers whose hold is CMC's own room time for a listing: a production's,
 * or the listing's own when it has no production (#2004). `'event_listing'` is
 * not #853's fossil back — that one booked every show's room, this only the
 * ones nobody opened a back-of-house for.
 */
export const eventHoldBookers = ['production', 'event_listing'] as const satisfies BookerType[];

/**
 * The one booker whose booking needs the Practice space clearance: a member's
 * own practice time. The new-member notice, the tour and the orientation shift
 * all key on it. Teaching (`instructor`) does not need it (#2808), nor does a
 * band's or CMC's own hold.
 */
export const CLEARANCE_BOOKER = 'user' as const satisfies BookerType;

export function isEventHold(bookerType: string): boolean {
	return (eventHoldBookers as readonly string[]).includes(bookerType);
}

export function isBookerType(value: string): value is BookerType {
	return bookerTypes.includes(value as BookerType);
}

/**
 * Who cancelled a reservation. `member` is the booking's own side (the member,
 * or a band admin acting for the band), `owner` a band owner deleting the band,
 * and `system` a scheduled job — the reason then says which one.
 */
export const reservationCancellers = ['member', 'owner', 'staff', 'system'] as const;
export type ReservationCanceller = (typeof reservationCancellers)[number];

/** Completes "Cancelled …". */
export const reservationCancellerLabels: Record<ReservationCanceller, string> = {
	member: 'by member',
	owner: 'by band owner',
	staff: 'by staff',
	system: 'automatically'
};

/**
 * What a `media_attachment` can hang off. Extending this emits **zero SQL** —
 * drizzle's SQLite dialect treats a text enum as a TypeScript-only constraint —
 * which is the property that makes adding `production` later free.
 */
export const attachableTypes = [
	'event_listing',
	'group',
	'user',
	/** A catalog entry: manuals and spec sheets, the same for every unit of it. */
	'inventory_item',
	/** One physical unit: photographs of damage to *this* amp. */
	'inventory_asset',
	/**
	 * One report about a unit. Evidence belongs to the *observation*, not the
	 * amp: three people flag the same crackle and each photographed something
	 * different, and dismissing one report should not strand its picture.
	 */
	'work_request',
	/** How stock arrived: the receipt or the donation paperwork behind it. */
	'acquisition',
	/** What was paid, and the receipt for it. */
	'expense',
	/**
	 * A band's record. Its cover art only — the recordings themselves are in the
	 * private bucket and deliberately outside this table, since everything here
	 * is one `getPublicUrl()` away from being addressable. See
	 * `audio_track.objectKey`.
	 */
	'audio_release',
	/**
	 * An act with no CMC account. `rider` only: the structured rider is keyed on
	 * `group_id` and an external act has no group, so a file is the only tech
	 * rider it can ever hand over (#863).
	 */
	'directory_entry',
	/**
	 * What an artist delivered against an ask, in `poster`. On the request rather
	 * than the event: the `/act` token authorizes the artist's own record, and
	 * the event's public poster is not that until staff promote it.
	 */
	'artifact_request',
	/** An organization's `logo`, shown beside a sponsor's credit on an event (#583). */
	'organization'
] as const;
export type AttachableType = (typeof attachableTypes)[number];

/**
 * Which table `recurring_series.prototypeId` points into.
 *
 * `'lesson'` was removed alongside `bookerTypes`'. A lesson series could only
 * ever have had a lesson reservation as its prototype, and production holds
 * none of those. Removing it emits no SQL — this is a TypeScript-only enum.
 */
export const prototypeTypes = ['event_listing', 'reservation'] as const;
export type PrototypeType = (typeof prototypeTypes)[number];

// ---------------------------------------------------------------------------
// Entity vocabulary
// ---------------------------------------------------------------------------
/**
 * Who authored an event listing, and therefore which surface it belongs to.
 *
 * Not a table discriminator — `cmc` and `community` name no table — but it lives
 * here because `entityKinds` keys a subtype map by it and `$lib/components/ui/**`
 * cannot import `$lib/server`.
 *
 * `group` is a club's or committee's session — a CMC program, held in the room,
 * and unlike a band gig it reserves that room. It is a separate value from
 * `band` rather than a reuse of it because the two differ in exactly that: a
 * band event is an off-site listing with a `location`, a group event holds the
 * space. Adding a value emits zero SQL — drizzle's `text({ enum })` is a
 * TypeScript-only constraint.
 */
export const eventSources = ['cmc', 'band', 'community', 'group'] as const;

/**
 * What kind of occasion a listing is, for display.
 *
 * Declared here rather than beside `eventKinds` because the schema module
 * imports this one and a component may not import the schema at all. Two staff
 * pages hand-rolled these strings before this existed; `event.spec.ts` asserts
 * the keys still match `eventKinds`, which is the half a literal map loses.
 *
 * Plural: every reader so far is a count.
 */
export const eventKindLabels = {
	show: 'Shows',
	work_party: 'Work parties',
	meeting: 'Meetings',
	class: 'Classes',
	market: 'Markets'
} as const;

/** The month calendar poster's sizes: two print PDFs and a social-feed PNG. */
export const posterFormats = ['letter', 'tabloid', 'social'] as const;
export type PosterFormat = (typeof posterFormats)[number];

/**
 * Where a market vendor's application stands. `withdrawn` is terminal; a
 * decision can be reversed, a vendor's own withdrawal cannot. `no_show` is an
 * accepted vendor who never arrived, set on the day and undone only to `accepted`.
 */
export const marketVendorStatuses = [
	'applied',
	'waitlisted',
	'accepted',
	'declined',
	'withdrawn',
	'no_show'
] as const;
export const marketVendorStatusLabels: Record<(typeof marketVendorStatuses)[number], string> = {
	applied: 'Applied',
	waitlisted: 'Waitlisted',
	accepted: 'Accepted',
	declined: 'Declined',
	withdrawn: 'Withdrawn',
	no_show: 'No-show'
};
export type MarketVendorStatus = (typeof marketVendorStatuses)[number];
/** The statuses a decision on an application may set. */
export const marketVendorDecisions = ['accepted', 'waitlisted', 'declined'] as const;

/** A vendor may ask for up to this many tables on one application. */
export const MARKET_MAX_TABLES_REQUESTED = 4;
export type EventSource = (typeof eventSources)[number];

/** The member kinds `memberSubtype()` can report. */
export const memberSubtypes = ['admin', 'staff', 'sustaining'] as const;
export type MemberSubtype = (typeof memberSubtypes)[number];

/**
 * Every key `entityKinds[type].subtypes` may carry, across all types.
 *
 * A union rather than a per-type map: it is what makes the subtype maps typed at
 * all from inside `ui/`, and it is enough to catch a key belonging to no
 * vocabulary — which is how a stale `event` key survived the #527 rename.
 * `registry.spec.ts` does the tighter per-type check against the right
 * vocabulary.
 */
export type EntitySubtypeKey = MemberSubtype | EventSource | BookerType;

/**
 * Every record type the app renders a reference to — a chip, a list row, a
 * card, or a detail page.
 *
 * This is the client-side half of the entity presentation system. It lives in
 * `config.ts` rather than beside the tables because `$lib/server` cannot be
 * imported from the browser, and every one of these values is read by a
 * `.svelte` file. The rendering half (icon, avatar shape) lives in
 * `#lib/components/ui/entity/registry.js`, which carries Svelte icon
 * components and so cannot be imported by server code.
 *
 * Adding a value here without adding it to `entityKinds` fails
 * `registry.spec.ts`.
 */
export const entityTypes = [
	'member',
	'band',
	'event',
	'reservation',
	'suggestion',
	'thread',
	'flag',
	'campaign',
	'audience',
	'equipment',
	'asset',
	'loan',
	'shift',
	'role',
	'recurring',
	'help',
	'classified',
	'incident',
	'project',
	'local_resource',
	'hour_log',
	'work_request',
	'group_application',
	'market_vendor',
	'volunteer',
	'organization',
	'contact',
	'setting'
] as const;
export type EntityType = (typeof entityTypes)[number];

// What to call each one (`entityLabels`) lives in `#lib/terms.js`, read from the
// message catalog.

/**
 * `contentFlag.entityType` has its own vocabulary, older and narrower than
 * `entityTypes` — it names the *profile* rather than the record behind it.
 * This is the bridge, and it is what lets a flag link to what it reports
 * instead of re-deriving the route with a nested ternary.
 *
 * Keyed by string rather than `FlagEntityType` because that type lives in
 * `#lib/server/db/schema/flag.js` and cannot be imported here.
 * `registry.spec.ts` asserts every value of it is covered.
 */
export const flagEntityTypeToEntity: Record<string, EntityType> = {
	member_profile: 'member',
	band_profile: 'band',
	event: 'event',
	suggestion: 'suggestion',
	inbox_thread: 'thread',
	classified_post: 'classified'
};

// ---------------------------------------------------------------------------
// Band audio — releases, pricing, radio
// ---------------------------------------------------------------------------

/** What a band is putting out. Editorial only — nothing branches on it. */
export const releaseKinds = ['single', 'ep', 'album', 'live', 'demo'] as const;
export type ReleaseKind = (typeof releaseKinds)[number];

export const releaseKindLabels: Record<ReleaseKind, string> = {
	single: 'Single',
	ep: 'EP',
	album: 'Album',
	live: 'Live recording',
	demo: 'Demo'
};

export const RELEASE_TITLE_MAX = 200;
export const TRACK_TITLE_MAX = 200;

/**
 * Where the split bar opens: CMC's suggested share of a sale, in basis points.
 *
 * A *default*, not a rake — the buyer drags it, and the floor is zero. At zero
 * `application_fee_amount` is exactly Stripe's fee, so the collective nets
 * nothing and loses nothing; that is what makes refusing it safe to offer.
 * Staff can move this default from site config without a deploy.
 */
export const AUDIO_PLATFORM_FEE_BPS = 1000;

/**
 * A release is free, or it costs at least this. Nothing in between: Stripe's
 * own charge minimum is 50¢, and its 30¢ fixed fee is a third of a $1 sale, so
 * the prices this excludes are the ones where almost nothing reaches the band.
 */
export const AUDIO_MIN_PRICE_CENTS = 200;

/** A single upload. Comfortable for MP3 and FLAC, tight for a WAV master. */
export const AUDIO_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * The station skips anything outside this window. The ceiling is the load-bearing
 * one: a 40-minute live set would otherwise hold the stream for 40 minutes, and
 * the rotation reads as broken rather than long.
 */
export const RADIO_MIN_TRACK_MS = 30 * 1000;
export const RADIO_MAX_TRACK_MS = 15 * 60 * 1000;

/**
 * What a band attests, per release, before it can go on CMC Radio. The station
 * holds no performing-rights or webcast license, so it plays only originals by
 * writers no PRO collects for. `version` is stored with each attestation;
 * changing `text` means changing `version`, and every release then needs a fresh
 * attestation before it plays again. One lasts `termMonths` from when it is given.
 */
export const RADIO_PRO_ATTESTATION = {
	version: '2026-09-24',
	termMonths: 12,
	text: 'Every song on this release was written only by members of this band; none of them is a member of a performing-rights organisation (ASCAP, BMI, SESAC, GMR or a foreign equivalent); and no song is a cover or includes material written by anyone else.'
} as const;
// Help audiences
// ---------------------------------------------------------------------------

/**
 * Who a help category or article is written for, lowest tier first.
 *
 * This is a **visibility ladder, not an auth role list**, and the distinction
 * is the whole point. `help_article.min_role` used to hold role names ranked
 * against each other, which meant the set of readable tiers was derived from
 * a closed table of roles — so a user holding a role that table had never
 * heard of scored below `member` and lost every article, including the ones
 * everybody can read. Positions (see docs/architecture/overview.md#roles) are
 * unranked and open-ended, so they can never be ranked here again.
 *
 * `resolveHelpAudience` maps a person onto exactly one of these; a reader sees
 * their own tier and every tier below it. The column keeps its `min_role`
 * name — renaming it is a migration that buys nothing.
 *
 * `public` has no anonymous route yet: the help centre is behind a login. It
 * is reserved so a public FAQ has somewhere to land, and costs nothing.
 */
export const helpAudiences = ['public', 'member', 'sustaining', 'staff'] as const;
export type HelpAudience = (typeof helpAudiences)[number];

export const helpAudienceLabels: Record<HelpAudience, string> = {
	public: 'Anyone',
	member: 'Members',
	sustaining: 'Sustaining members',
	staff: 'Staff'
};

// ---------------------------------------------------------------------------
// Venue access (#2717)
// ---------------------------------------------------------------------------

/** A room's answer to one access question. `unknown` is not `no`: nobody has checked. */
export const accessAnswers = ['yes', 'no', 'unknown'] as const;
export type AccessAnswer = (typeof accessAnswers)[number];

/** The fixed set of questions, in display order. Each is a `venue` column. */
export const venueAccessFields = ['stepFreeEntry', 'accessibleRestroom', 'seating'] as const;
export type VenueAccessField = (typeof venueAccessFields)[number];
