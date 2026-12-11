import { z } from 'zod';
import {
	LONG_TEXT_MAX,
	SHORT_TEXT_MAX,
	bookingLeadHorizon,
	creditCompCeiling,
	creditsToHours,
	hoursToCredits,
	isJob,
	surfaces
} from '#lib/config.js';
import { mapDomainError } from '#lib/server/errors.js';
import { error, invalid } from '@sveltejs/kit';
import { query, getRequestEvent } from '$app/server';
import { form } from './_remote';
import { getUserTotals } from '#lib/server/user/user-totals-service.js';
import {
	listAllStaffUsers,
	listStaffUsers,
	userRosterFilters
} from '#lib/server/user/user-roster.js';
import { rosterEmails } from '#lib/server/roster/roster.js';

import { requireCapability, can, requireUser } from '#lib/server/authorization.js';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { directoryEntry } from '#lib/server/db/schema/directory.js';
import { role, modelHasRole } from '#lib/server/db/schema/authorization.js';
import { reservation } from '#lib/server/db/schema/reservation.js';
import { groupMember } from '#lib/server/db/schema/group.js';
import { listPendingInvites } from '#lib/server/band/band-service.js';
import { listBandsJoinedByInvite } from '#lib/server/group/group-invite-service.js';
import { group } from '#lib/server/db/schema/group.js';
import { eq, or, gte, lte, ne, inArray, isNull, and } from 'drizzle-orm';
import { getUserRoles } from '#lib/server/authorization.js';
import { positionChangeRefusal } from '#lib/server/access/position-service.js';
import { toEventRef, toGenericRef } from '#lib/server/entity/refs.js';
import { jsonArrayField } from '#lib/utils/zod-json.js';
import { auditFeedItem } from '#lib/utils/audit-display.js';
import { FEED_MAX, feedLimit, type FeedPage } from '#lib/types/activity.js';
import { listByUser, list as listPayments } from '#lib/server/finance/payment-cache-service.js';
import {
	getAllBalances,
	getHourSummary,
	getBalance,
	getUsageSinceLastAllocation,
	addCredits,
	deductCredits,
	grantHours,
	spendHours,
	currentPeriodEnd,
	listTransactions,
	InsufficientCreditsError
} from '#lib/server/finance/credit-service.js';
import {
	getMemberSubscription,
	mapDbSubscription
} from '#lib/server/finance/subscription-service.js';
import { listUpcoming } from '#lib/server/event/event-service.js';
import { getUserOverview as getUserOverviewService } from '#lib/server/user/user-overview-service.js';
import { listNeedsYou } from '#lib/server/user/needs-you-service.js';
import {
	coveredByFreeHours,
	freeHoursResetAt
} from '#lib/server/reservation/reservation-credit-service.js';
import { getReservationConfig } from '#lib/server/reservation/config.js';
import { firstBookingSlots, hasBooked } from '#lib/server/reservation/first-booking-slots.js';
import { owesMoneySql } from '#lib/server/reservation/payment-due.js';
import { listForMember as listReservationsForMember } from '#lib/server/reservation/reservation-service.js';
import { listActiveSessions, getLastLoginAt } from '#lib/server/user/user-service.js';
import { getOpenRemoval, listRemovals } from '#lib/server/moderation/removal-service.js';
import { config } from '#lib/server/site-config/site-config-service.js';
import {
	inviteMember,
	listInviteGroups,
	listMemberInvites,
	memberInviteStatusFilters,
	resendMemberInvite,
	revokeMemberInvite
} from '#lib/server/user/member-invite-service.js';
import {
	deactivateUser as deactivateUserService,
	deactivateUsers as deactivateUsersService,
	reactivateUser as reactivateUserService,
	purgeUser as purgeUserService,
	banUser as banUserService,
	unbanUser as unbanUserService,
	suspendUser as suspendUserService,
	liftSuspension as liftSuspensionService,
	resendRemovalNotice as resendRemovalNoticeService
} from '#lib/server/user/user-service.js';
import { resolveImageUrl } from '#lib/server/storage.js';
import { recordAuditEntry, listAuditEntriesForSubject } from '#lib/server/audit/audit-service.js';
import type { AuditProfileField } from '#lib/types/audit.js';
import { findMatchesFor, isProfileComplete } from '#lib/server/directory/directory-service.js';
import { listPostsMatching } from '#lib/server/classified/classified-service.js';
import { startOfWeek, endOfWeek } from 'date-fns';
import type { CreditOrigin, CreditType } from '#lib/server/db/schema/finance.js';
import type { BatchItem } from 'drizzle-orm/batch';
import { parseBirthDateInput } from '#lib/utils/age.js';
import { writesAudit } from '#lib/server/audit/declared.js';

// ---------------------------------------------------------------------------
// Staff list queries
// ---------------------------------------------------------------------------

/** The totals strip above the staff Users table; org-wide, so it takes no filters. */
export const getStaffUserTotals = query(async () => {
	await requireCapability('user.list');
	return getUserTotals();
});

const yesNoFilter = z.boolean().optional();
const staffUsersFilters = z.object({
	search: z.string().optional(),
	status: z.enum(['active', 'deactivated', 'all']).optional(),
	sustaining: yesNoFilter,
	inBand: yesNoFilter,
	staff: yesNoFilter,
	instructor: yesNoFilter,
	page: z.number().optional()
});

export const getStaffUsers = query(staffUsersFilters, async ({ page, ...filters }) => {
	await requireCapability('user.list');
	return listStaffUsers(filters, { page });
});

/** Every address the All view's filters match, not just this page's. */
export const getStaffUserEmails = query(userRosterFilters, async (f) => {
	await requireCapability('user.list');
	return rosterEmails(await listAllStaffUsers(f));
});

const staffPaymentsFilters = z.object({
	search: z.string().optional(),
	method: z.string().optional(),
	status: z.string().optional(),
	from: z.string().optional(),
	to: z.string().optional(),
	page: z.number().optional()
});

export const getStaffPayments = query(staffPaymentsFilters, async (filters) => {
	await requireCapability('finance.read');
	return listPayments(
		{
			search: filters.search || undefined,
			method: filters.method || undefined,
			status: filters.status || undefined,
			from: filters.from || undefined,
			to: filters.to || undefined
		},
		{ page: filters.page ?? 1, pageSize: 50 }
	);
});

const staffCreditsFilters = z.object({
	search: z.string().optional(),
	creditType: z.string().optional(),
	source: z.string().optional(),
	from: z.string().optional(),
	to: z.string().optional(),
	page: z.number().optional()
});

export const getStaffCredits = query(staffCreditsFilters, async (filters) => {
	await requireCapability('credit.read');
	return listTransactions(
		{
			search: filters.search || undefined,
			creditType: (filters.creditType || undefined) as CreditType | undefined,
			source: (filters.source ||
				undefined) as import('#lib/server/finance/credit-service.js').CreditTransactionFilters['source'],
			from: filters.from || undefined,
			to: filters.to || undefined
		},
		{ page: filters.page ?? 1, pageSize: 50 }
	);
});

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const getUser = query(z.string(), async (id) => {
	await requireCapability('user.read');
	const [found] = await db
		.select({
			id: user.id,
			name: user.name,
			email: user.email,
			emailVerified: user.emailVerified,
			pronouns: user.pronouns,
			phone: user.phone,
			dateOfBirth: user.dateOfBirth,
			image: user.image,
			memberNumber: user.memberNumber,
			directoryVisibility: directoryEntry.visibility,
			stripeId: user.stripeId,
			subscription: user.subscription,
			createdAt: user.createdAt,
			deletedAt: user.deletedAt,
			bannedAt: user.bannedAt,
			bannedById: user.bannedById,
			banReason: user.banReason
		})
		.from(user)
		// LEFT: staff must be able to open any account, including one whose
		// listing is missing. `?? 'members'` below matches the default a new entry
		// is created with.
		.leftJoin(directoryEntry, eq(directoryEntry.userId, user.id))
		.where(eq(user.id, id))
		.limit(1);

	if (!found) error(404, 'User not found');

	const roles = await getUserRoles(id);

	// Not an FK, so the staffer may since have been purged; the name is then null.
	const [[bannedBy], openRemoval, suspensionDefaultDays] = await Promise.all([
		found.bannedById
			? db.select({ name: user.name }).from(user).where(eq(user.id, found.bannedById))
			: Promise.resolve([]),
		getOpenRemoval(id),
		config<number>('moderation.suspensionDefaultDays')
	]);

	// `subscription` is a stored JSON blob that only staff-side code reads for
	// its presence. It is reduced to a boolean here rather than shipped: the
	// blob carries a Stripe subscription id, and the identity header only ever
	// asks "are they sustaining?".
	const { subscription, image, directoryVisibility, ...rest } = found;

	return {
		...rest,
		bannedByName: bannedBy?.name ?? null,
		suspendedUntil: openRemoval?.kind === 'suspension' ? openRemoval.endsAt : null,
		hasOpenRemoval: openRemoval !== null,
		suspensionDefaultDays,
		// Matches the default `ensureUserEntry` creates an entry with, so a staff
		// page never renders a blank where a visibility should be.
		directoryVisibility: directoryVisibility ?? 'members',
		avatarUrl: resolveImageUrl(image),
		sustaining: subscription != null,
		roles
	};
});

/**
 * The role catalogue, plus whether this caller may actually assign one.
 *
 * Guarded on `user.update` rather than `user.setRole` so the panel still
 * renders for someone who may edit a profile but not its roles — throwing 403
 * here would take the whole Account tab down with it. The boolean is what the
 * UI hides the picker on; the real guard is in `updateUser`, which rejects a
 * changed role set from a caller without `user.setRole`. Hiding a control is
 * not a guard, it just stops someone walking into a 403.
 */
export const getRoleCatalog = query(async () => {
	await requireCapability('user.update');
	const canSetRole = await can('user.setRole');
	if (!canSetRole) return { canSetRole, roles: [] as { id: number; name: string }[] };
	// Jobs are Operations seats, set on the Access page (#2992), not role rows.
	const rows = await db.select({ id: role.id, name: role.name }).from(role);
	return { canSetRole, roles: rows.filter((r) => !isJob(r.name)) };
});

export const getUserPayments = query(z.string(), async (userId) => {
	await requireCapability('finance.read');
	return listByUser(userId);
});

export const getUserCredits = query(z.string(), async (userId) => {
	await requireCapability('credit.read');
	const [credits, hours] = await Promise.all([getAllBalances(userId), getHourSummary(userId)]);
	return { ...credits, hours };
});

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

const updateUserSchema = z.object({
	// The target is an explicit, validated field rather than `params.id`: for a
	// remote call SvelteKit derives params from the caller-supplied
	// `x-sveltekit-pathname` header, so params are request input, not a
	// trustworthy identifier. Matches deactivateUser/reactivateUser/purgeUser.
	id: z.string().min(1),
	name: z.string().trim().min(1).max(SHORT_TEXT_MAX),
	pronouns: z.string().trim().max(50),
	phone: z.string().trim().max(30),
	// `YYYY-MM-DD`, or empty to clear. Unlike the member's own form this is not
	// write-once: staff are who a member asks when the date is wrong, and this is
	// the only place it can be put right.
	dateOfBirth: z.string().trim().max(10).optional().default(''),
	// `.optional()`, not `.default([])`, and still no `.catch([])`. Once the role
	// picker is hidden from a caller without `user.setRole`, an absent field
	// means "not submitted" — which is not the same as `[]`, "remove every
	// role". Conflating them is how a profile edit silently strips somebody's
	// access, which is the same hazard the missing `.catch` guards against.
	roles: jsonArrayField(
		z.string().regex(/^\d+$/, 'Invalid role ID'),
		'Invalid role selection'
	).optional()
});

export const updateUser = form(updateUserSchema, async (rawData) => {
	const data = rawData as z.infer<typeof updateUserSchema>;
	// The broad guard stays at the top so a caller who may edit a profile can
	// edit ANY profile, including an admin's — fixing a phone number is not a
	// privileged act. Only a change to the role set is, and that is checked
	// below, once we know whether one was actually submitted.
	const actor = await requireCapability('user.update');
	const id = data.id;

	const targetHeld = await getUserRoles(id);
	// The picker edits role rows only; jobs are Operations seats (#2992).
	const targetCurrentRoles = targetHeld.filter((n) => !isJob(n));
	const targetJobs = targetHeld.filter(isJob);
	// `undefined` means the form did not carry the field at all — the caller
	// cannot edit roles, so leave them alone. An empty array is a real request
	// to remove every role and is handled as one.
	let roleIds: number[] | null = null;
	let roleChange: { added: string[]; removed: string[] } | null = null;

	if (data.roles !== undefined) {
		const namesById = new Map(
			(await db.select({ id: role.id, name: role.name }).from(role)).map((r) => [r.id, r.name])
		);
		const submitted = data.roles
			.map(Number)
			.filter((rid) => namesById.has(rid) && !isJob(namesById.get(rid)!));
		const nextRoleNames = submitted.map((rid) => namesById.get(rid)!);

		const unchanged =
			nextRoleNames.length === targetCurrentRoles.length &&
			nextRoleNames.every((n) => targetCurrentRoles.includes(n));

		if (!unchanged) {
			if (!(await can('user.setRole'))) {
				error(403, 'You cannot change roles.');
			}

			// Self-demotion and the last admin are refused here and on the Settings Access tab.
			const refusal = await positionChangeRefusal({
				actorId: actor.id,
				targetId: id,
				current: targetHeld,
				next: [...nextRoleNames, ...targetJobs]
			});
			if (refusal) error(refusal.httpStatus, refusal.message);

			roleIds = submitted;
			roleChange = {
				added: nextRoleNames.filter((n) => !targetCurrentRoles.includes(n)),
				removed: targetCurrentRoles.filter((n) => !nextRoleNames.includes(n))
			};
		}
	}

	// Read before the write so the audit entry can name which fields changed.
	const [before] = await db
		.select({
			name: user.name,
			pronouns: user.pronouns,
			phone: user.phone,
			dateOfBirth: user.dateOfBirth
		})
		.from(user)
		.where(eq(user.id, id))
		.limit(1);
	const next = {
		name: data.name,
		pronouns: data.pronouns || null,
		phone: data.phone || null,
		dateOfBirth: parseBirthDateInput(data.dateOfBirth)
	};

	// D1 has no interactive transactions; these writes are independent, so batch
	// them for atomicity (db.batch runs in a single implicit transaction).
	const ops: BatchItem<'sqlite'>[] = [
		db
			.update(user)
			.set({ ...next, updatedAt: new Date() })
			.where(eq(user.id, id))
	];

	// Only when the set actually changed. A profile-only edit used to delete and
	// re-insert every role row on every save, which is churn the audit trail
	// does not need and a window in which the rows do not exist.
	if (roleIds !== null) {
		ops.push(db.delete(modelHasRole).where(eq(modelHasRole.userId, id)));
		if (roleIds.length > 0) {
			ops.push(
				db.insert(modelHasRole).values(roleIds.map((roleId: number) => ({ roleId, userId: id })))
			);
		}
	}

	await db.batch(ops as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]]);

	const subject = { type: 'user' as const, id, label: data.name };
	if (roleChange) {
		await recordAuditEntry({ action: 'user.roles_changed', subject, details: roleChange });
	}
	const fields = before
		? (Object.keys(next) as AuditProfileField[]).filter(
				(f) => String(before[f] ?? '') !== String(next[f] ?? '')
			)
		: [];
	if (fields.length > 0) {
		await recordAuditEntry({ action: 'user.profile_updated', subject, details: { fields } });
	}

	void getUserPage(id).refresh();

	return { success: true };
});

/**
 * The one message for "you asked to deduct more than they have", used both by
 * the pre-check and by the race that slips past it.
 *
 * Deliberately not `InsufficientCreditsError.message`, which reads
 * "Insufficient free_hours: requested 300, available 200" — that leaks the raw
 * enum into something a staff member reads.
 */
/** The word a staffer reads for each credit type. */
const CREDIT_WORDS: Record<CreditType, string> = {
	free_hours: 'Credits',
	equipment_credits: 'Equipment credits'
};

function overdrawn(type: CreditType, available: number, requested: number): string {
	const show = (credits: number) =>
		type === 'free_hours' ? `${creditsToHours(credits)} hrs` : `${credits}`;
	return `${CREDIT_WORDS[type]} balance is ${show(available)} — cannot deduct ${show(requested)}.`;
}

/** What a comp-only staffer reads when an adjustment is beyond them. */
function compRefusal(type: CreditType, ceiling: number): string {
	if (ceiling === 0) return `An admin adjusts ${CREDIT_WORDS[type].toLowerCase()}.`;
	const limit = type === 'free_hours' ? `${creditsToHours(ceiling)} hrs` : `${ceiling}`;
	return `Up to ${limit} of ${CREDIT_WORDS[type].toLowerCase()} can be added here. An admin can do more, or deduct.`;
}

export const adjustCredits = form(
	z.object({
		userId: z.string(),
		creditType: z.enum(['free_hours', 'equipment_credits']),
		amount: z.string(),
		// Free hours only. Left out, staff with `credit.adjust` add subscription hours as before
		// and a comp-only staffer adds a gift.
		origin: z.enum(['subscription', 'gift']).optional(),
		description: z.string().min(1)
	}),
	writesAudit('credits.adjusted', async (data, issue) => {
		// `credit.comp` alone is bounded by `creditCompCeiling`; see below.
		const unbounded = await can('credit.adjust');
		if (!unbounded) await requireCapability('credit.comp');

		const userId = data.userId as string;
		const type = data.creditType as CreditType;
		const entered = Number(data.amount);
		const description = data.description as string;

		// Everything a staffer can get wrong here is a field they can see and fix,
		// so all of it resolves to an issue on `amount` rather than a thrown
		// status. A thrown error tears the modal down through the error boundary
		// and takes the description they already typed with it.
		if (!Number.isFinite(entered)) invalid(issue.amount('Enter a number.'));
		if (entered === 0) invalid(issue.amount('Enter an amount above or below zero.'));

		// Free hours are entered in hours, as the panel shows them, and stored as
		// 30-minute credits; a fraction that does not convert exactly is refused.
		const amount = type === 'free_hours' ? hoursToCredits(entered) : entered;
		if (type === 'free_hours' && creditsToHours(amount) !== entered) {
			invalid(issue.amount('Enter hours in half-hour steps.'));
		}

		// A reason is the record of why hours were added or taken, so blank text is not one.
		if (!description.trim()) invalid(issue.description('Enter a reason.'));

		// A gift never expires and works for any member. Subscription hours lapse with the
		// member's current period, so a member with no subscription has nothing to add them to.
		const origin: CreditOrigin = data.origin ?? (unbounded ? 'subscription' : 'gift');
		const isHours = type === 'free_hours';
		if (isHours && amount > 0 && !unbounded && origin !== 'gift') {
			invalid(issue.origin('Staff comps are gifts. An admin adds subscription hours.'));
		}
		const periodEnd = isHours && origin === 'subscription' ? await currentPeriodEnd(userId) : null;
		if (isHours && amount > 0 && origin === 'subscription' && !periodEnd) {
			invalid(issue.amount('This member has no active subscription for hours to belong to.'));
		}

		const add = (source: 'staff_comp' | 'admin_adjustment' | 'gift') =>
			isHours
				? grantHours(userId, amount, { origin, expiresAt: periodEnd }, { source, description })
				: addCredits(
						userId,
						type,
						amount,
						source as 'staff_comp' | 'admin_adjustment',
						undefined,
						description
					);

		let balanceAfter: number;
		if (!unbounded) {
			const ceiling = creditCompCeiling[type];
			if (amount < 0 || amount > ceiling) invalid(issue.amount(compRefusal(type, ceiling)));
			balanceAfter = await add('staff_comp');
		} else if (amount > 0) {
			balanceAfter = await add(isHours && origin === 'gift' ? 'gift' : 'admin_adjustment');
		} else {
			const units = Math.abs(amount);

			// Checked before deducting so the staffer gets the balance under the
			// field. The write still guards itself — this read only exists to
			// produce a better message than "the request failed".
			const available = await getBalance(userId, type);
			if (units > available) invalid(issue.amount(overdrawn(type, available, units)));

			try {
				balanceAfter =
					type === 'free_hours'
						? await spendHours(userId, units, { source: 'admin_adjustment', description })
						: await deductCredits(userId, type, units, 'admin_adjustment', undefined, description);
			} catch (e) {
				// Someone spent between the read above and this write. Same message,
				// re-read so the number in it is the one that actually applies.
				if (e instanceof InsufficientCreditsError) {
					invalid(issue.amount(overdrawn(type, await getBalance(userId, type), units)));
				}
				throw e;
			}
		}

		await recordAuditEntry({
			action: 'credits.adjusted',
			subject: { type: 'user', id: userId },
			details: {
				creditType: type,
				delta: amount,
				balanceAfter,
				description,
				...(isHours && amount > 0 ? { origin } : {})
			}
		});

		void getUserCredits(userId).refresh();
		return { success: true };
	})
);

export const deactivateUser = form(
	z.object({
		id: z.string().min(1)
	}),
	async (data) => {
		await requireCapability('user.deactivate');
		try {
			await deactivateUserService(data.id, { actor: 'staff' });
		} catch (err) {
			mapDomainError(err);
		}
		void getUserPage(data.id).refresh();
		return { success: true };
	}
);

const bulkDeactivateSchema = z.object({
	ids: jsonArrayField(z.string().min(1), 'Invalid selection').pipe(
		z.array(z.string().min(1)).min(1).max(100)
	)
});

export const bulkDeactivateUsers = form(bulkDeactivateSchema, async (rawData) => {
	await requireCapability('user.deactivate');
	const data = rawData as z.infer<typeof bulkDeactivateSchema>;
	const me = requireUser();
	return deactivateUsersService(data.ids, { skipUserId: me.id });
});

export const reactivateUser = form(
	z.object({
		id: z.string().min(1)
	}),
	async (data) => {
		await requireCapability('user.deactivate');
		let subscription: 'resumed' | 'active' | 'lapsed' | 'none' = 'none';
		try {
			({ subscription } = await reactivateUserService(data.id));
		} catch (err) {
			mapDomainError(err);
		}
		void getUserPage(data.id).refresh();
		// `lapsed` is the one outcome staff have to act on: the membership needs a
		// fresh checkout rather than the resume the other cases got.
		return { success: true, subscription };
	}
);

/** The actor is the caller, never a field: the ban record is attribution. */
export const banUser = form(
	z.object({
		id: z.string().min(1),
		reason: z.string().trim().min(1, 'Say why, for the record').max(LONG_TEXT_MAX)
	}),
	async (data) => {
		const me = await requireCapability('user.ban');
		try {
			await banUserService(data.id, { actorId: me.id, reason: data.reason });
		} catch (err) {
			mapDomainError(err);
		}
		void getUserPage(data.id).refresh();
		void getUserRemovals(data.id).refresh();
		return { success: true };
	}
);

export const unbanUser = form(
	z.object({
		id: z.string().min(1)
	}),
	async (data) => {
		const me = await requireCapability('user.ban');
		let subscription: 'resumed' | 'active' | 'lapsed' | 'none' = 'none';
		try {
			({ subscription } = await unbanUserService(data.id, { actorId: me.id }));
		} catch (err) {
			mapDomainError(err);
		}
		void getUserPage(data.id).refresh();
		void getUserRemovals(data.id).refresh();
		return { success: true, subscription };
	}
);

/** The term is a whole number of days; the service checks it against the configured ceiling. */
export const suspendUser = form(
	z.object({
		id: z.string().min(1),
		reason: z.string().trim().min(1, 'Say why, for the record').max(LONG_TEXT_MAX),
		days: z.number().int().min(1)
	}),
	async (data) => {
		const me = await requireCapability('user.ban');
		try {
			await suspendUserService(data.id, { actorId: me.id, reason: data.reason, days: data.days });
		} catch (err) {
			mapDomainError(err);
		}
		void getUserPage(data.id).refresh();
		void getUserRemovals(data.id).refresh();
		return { success: true };
	}
);

export const liftSuspension = form(
	z.object({
		id: z.string().min(1)
	}),
	async (data) => {
		const me = await requireCapability('user.ban');
		let subscription: 'resumed' | 'active' | 'lapsed' | 'none' = 'none';
		try {
			({ subscription } = await liftSuspensionService(data.id, {
				actorId: me.id,
				liftReason: 'staff_lifted'
			}));
		} catch (err) {
			mapDomainError(err);
		}
		void getUserPage(data.id).refresh();
		void getUserRemovals(data.id).refresh();
		return { success: true, subscription };
	}
);

/** A fresh appeal link for a removed member whose last one expired or went astray. */
export const resendRemovalNotice = form(z.object({ id: z.string().min(1) }), async (data) => {
	await requireCapability('user.ban');
	try {
		await resendRemovalNoticeService(data.id);
	} catch (err) {
		mapDomainError(err);
	}
	return { success: true };
});

export const purgeUser = form(
	z.object({
		id: z.string().min(1)
	}),
	writesAudit('user.purged', async (data) => {
		await requireCapability('user.purge');
		try {
			await purgeUserService(data.id);
		} catch (err) {
			// Every refusal purgeUser can raise carries its own status now, including
			// the published-listings guard that a hand-written ladder here once
			// omitted (and so returned 500). See errors.spec.ts.
			mapDomainError(err);
		}
		return { success: true };
	})
);

export const getLocalUser = query(async () => {
	const { locals } = await getRequestEvent();

	return locals.user;
});

// ---------------------------------------------------------------------------
// Member dashboard
// ---------------------------------------------------------------------------

export const getMemberDashboard = query(async () => {
	const currentUser = requireUser();

	const nowDate = new Date();
	const weekStart = startOfWeek(nowDate, { weekStartsOn: 1 });
	const weekEnd = endOfWeek(nowDate, { weekStartsOn: 1 });

	const userBands = await db
		.select({ bandId: groupMember.groupId, bandName: group.name })
		.from(groupMember)
		.innerJoin(group, eq(group.id, groupMember.groupId))
		.where(and(eq(groupMember.userId, currentUser.id), eq(groupMember.status, 'active')));

	const activeBandIds = userBands.map((b) => b.bandId);
	const bandNameMap = Object.fromEntries(userBands.map((b) => [b.bandId, b.bandName]));

	const pendingInvites = await listPendingInvites(currentUser.id);
	const pendingInviteCount = pendingInvites.length;

	const [
		weekReservations,
		bandWeekReservations,
		upcomingEvents,
		credits,
		dbSubscription,
		profileComplete,
		matches,
		owing,
		classifiedMatches,
		joinedBands,
		verifiedRow,
		booked
	] = await Promise.all([
		db
			.select()
			.from(reservation)
			.where(
				and(
					eq(reservation.createdByUserId, currentUser.id),
					eq(reservation.bookerType, 'user'),
					// A tour is listed with its booking, not as a week item of its own.
					isNull(reservation.tourForReservationId),
					gte(reservation.startsAt, weekStart),
					lte(reservation.startsAt, weekEnd),
					ne(reservation.status, 'cancelled')
				)
			)
			.orderBy(reservation.startsAt),
		activeBandIds.length > 0
			? db
					.select()
					.from(reservation)
					.where(
						and(
							eq(reservation.bookerType, 'group'),
							inArray(reservation.bookerId, activeBandIds),
							gte(reservation.startsAt, weekStart),
							lte(reservation.startsAt, weekEnd),
							ne(reservation.status, 'cancelled')
						)
					)
					.orderBy(reservation.startsAt)
			: Promise.resolve([]),
		listUpcoming(4),
		getAllBalances(currentUser.id),
		getMemberSubscription(currentUser.id),
		isProfileComplete(currentUser.id),
		// Into the existing Promise.all rather than a query of its own. The page
		// is on one load-bearing query (`custom/no-concurrent-remote-queries`),
		// and a card that fanned out a second one would not render past kit 2.64.
		findMatchesFor(currentUser.id),
		// Confirmed bookings starting soon with a balance owed, whatever week they
		// fall in (#964). Bounded in SQL so later rows cannot use up the five (#2107).
		db
			.select()
			.from(reservation)
			.where(
				and(
					owesMoneySql(),
					gte(reservation.startsAt, nowDate),
					lte(reservation.startsAt, bookingLeadHorizon(nowDate)),
					or(
						and(
							eq(reservation.createdByUserId, currentUser.id),
							eq(reservation.bookerType, 'user')
						),
						activeBandIds.length > 0
							? and(
									eq(reservation.bookerType, 'group'),
									inArray(reservation.bookerId, activeBandIds)
								)
							: undefined
					)
				)
			)
			.orderBy(reservation.startsAt)
			.limit(5),
		surfaces.classifieds ? listPostsMatching(currentUser.id) : Promise.resolve([]),
		listBandsJoinedByInvite(currentUser.id, currentUser.email, nowDate),
		// From the row, not the session: the session cookie is trusted for 60s, so a
		// member who just confirmed would still see the prompt.
		db
			.select({ emailVerified: user.emailVerified })
			.from(user)
			.where(eq(user.id, currentUser.id))
			.limit(1),
		hasBooked(currentUser.id)
	]);

	// After the fan-out, and only for a member with no booking: a booked member
	// costs nothing extra. Same query as the rest of the page, so the card adds
	// no second remote call.
	const firstBooking = booked ? null : { slots: await firstBookingSlots(currentUser.id) };

	const subscription = mapDbSubscription(dbSubscription);

	// Only read when there is a booking to price; the figure is live, never held.
	const reservationConfig = owing.length > 0 ? await getReservationConfig() : null;
	const freeHoursWallet = {
		balance: credits.free_hours ?? 0,
		resetAt: freeHoursResetAt(dbSubscription)
	};

	// After the fan-out above rather than inside it: it needs three of its
	// results. Its own five reads are parallel, so this is one extra round of
	// work on the server, not five.
	const needsYou = await listNeedsYou({
		userId: currentUser.id,
		reservations: owing.map((r) => ({
			id: r.id,
			startsAt: r.startsAt,
			status: r.status,
			bookerType: r.bookerType,
			paidAt: r.paidAt,
			refundedAt: r.refundedAt,
			cashDueCents: r.cashDueCents,
			bandName: r.bookerType === 'group' ? (bandNameMap[r.bookerId] ?? null) : null,
			coveredByFreeHours:
				r.createdByUserId === currentUser.id &&
				reservationConfig != null &&
				coveredByFreeHours(r, freeHoursWallet, reservationConfig)
		})),
		pendingInvites,
		profileComplete,
		now: nowDate
	});

	const allReservations = [...weekReservations, ...bandWeekReservations].sort(
		(a, b) => a.startsAt.getTime() - b.startsAt.getTime()
	);

	// Allocation/usage tracked in credits (30-min blocks); the UI converts to
	// hours. Usage comes from the ledger (see getMemberMembership) with the
	// balance shortcut as fallback when no allocation has ever run.
	const allocatedThisMonth = dbSubscription?.hoursPerReset ?? 0;
	const ledgerUsage = await getUsageSinceLastAllocation(currentUser.id, 'free_hours');
	const usedThisMonth = ledgerUsage ?? Math.max(0, allocatedThisMonth - (credits.free_hours ?? 0));

	return {
		/**
		 * What the member has to act on, soonest deadline first. The page leads
		 * with it; everything below is the calm half (#1245).
		 */
		needsYou,
		/** False while the address is unconfirmed; the dashboard then shows the resend line. */
		emailVerified: verifiedRow[0]?.emailVerified ?? true,
		/** Open sessions offered until the first booking; null once the member has one (#3410). */
		firstBooking,
		/** Bands joined at signup through an emailed invitation, which the member never answered (#3051). */
		joinedBands: joinedBands.map((b) => ({
			id: b.id,
			name: b.name,
			slug: b.slug,
			invitedByName: b.invitedByName
		})),
		weekReservations: allReservations.map((r) => ({
			id: r.id,
			bookerType: r.bookerType,
			bookerId: r.bookerId,
			bandName: r.bookerType === 'group' ? (bandNameMap[r.bookerId] ?? null) : null,
			status: r.status,
			startsAt: r.startsAt,
			endsAt: r.endsAt,
			notes: r.notes
		})),
		upcomingEvents: upcomingEvents.map((e) => ({
			id: e.id,
			title: e.title,
			startsAt: e.startsAt,
			endsAt: e.endsAt,
			doorsAt: e.doorsAt ? e.doorsAt : null,
			posterUrl: resolveImageUrl(e.posterKey),
			/** For `EntityCard`, which keeps the tile portrait with no artwork (#1047). */
			ref: toEventRef(e)
		})),
		credits,
		subscription,
		allocatedThisMonth,
		usedThisMonth,
		pendingInviteCount,
		profileComplete,
		matches,
		/** Classified posts sharing a tag with this member's profile; empty while the surface is off. */
		classifiedMatches: classifiedMatches.map((p) => ({
			id: p.id,
			kind: p.kind,
			category: p.category,
			ref: toGenericRef('classified', { id: p.id, title: p.title }),
			sharedTags: p.sharedTags.map((t) => t.value)
		}))
	};
});

// ---------------------------------------------------------------------------
// Staff user record — the cross-section behind /staff/members/[id]
// ---------------------------------------------------------------------------
//
// The page is tabbed and each tab fetches its own data on first open, so these
// are read one tab at a time rather than all at once. `getUserOverview` is the
// exception: it backs the header, the scoreboard and every tab badge, all of
// which have to be right before anyone clicks anything.
//
// Every query below takes the target as a validated argument. `params.id` is
// derived from a caller-supplied header on a remote call and is not a
// trustworthy identifier — the same rule updateUser/deactivateUser follow.
// ---------------------------------------------------------------------------

export const getUserOverview = query(z.string(), async (userId) => {
	await requireCapability('user.read');
	return getUserOverviewService(userId);
});

/**
 * The staff member page's one load-bearing query.
 *
 * Both halves are first paint: `getUser` backs the identity header, and the
 * overview backs the scoreboard, every tab badge and the whole Overview tab.
 * Reading them as two queries from the component made the page wait on the
 * slower of two round trips; assembled here they are one request and two
 * local reads. See `custom/no-concurrent-remote-queries`.
 */
export const getUserPage = query(z.string(), async (id) => {
	await requireCapability('user.read');

	const [member, overview] = await Promise.all([getUser(id), getUserOverview(id)]);

	return { member, overview };
});

export const getUserReservations = query(z.string(), async (userId) => {
	await requireCapability('reservation.read');
	return listReservationsForMember(userId);
});

export const getUserMembership = query(z.string(), async (userId) => {
	await requireCapability('user.read');

	const dbSubscription = await getMemberSubscription(userId);
	const subscription = mapDbSubscription(dbSubscription);

	// Usage comes from the ledger, falling back to the balance shortcut when no
	// allocation has ever run — the same derivation getMemberDashboard uses, so
	// the two pages cannot disagree about how many hours someone has spent.
	const allocated = dbSubscription?.hoursPerReset ?? 0;
	const balances = await getAllBalances(userId);
	const ledgerUsage = await getUsageSinceLastAllocation(userId, 'free_hours');
	const used = ledgerUsage ?? Math.max(0, allocated - (balances.free_hours ?? 0));

	return {
		sustaining: dbSubscription != null,
		subscription,
		coveringFees: dbSubscription?.coveringFees ?? false,
		startedAt: dbSubscription?.startedAt ?? null,
		allocated,
		used
	};
});

/**
 * A member's credit ledger as feed rows. The ledger stores no actor; a staff
 * adjustment's actor is on the `credits.adjusted` entry in their History.
 */
export const getUserCreditHistory = query(
	z.object({ userId: z.string(), limit: z.number().int().min(1).max(FEED_MAX).optional() }),
	async ({ userId, limit }) => {
		await requireCapability('credit.read');
		const size = feedLimit(limit);
		const { rows, pagination } = await listTransactions({ userId }, { page: 1, pageSize: size });
		return {
			items: rows.map((t) => ({
				id: `credit:${t.id}`,
				at: new Date(t.createdAt),
				actorId: null,
				actorName: null,
				summary: t.description,
				source: t.source,
				creditType: t.creditType,
				amount: t.amount,
				balanceAfter: t.balanceAfter,
				origin: t.origin,
				expiresAt: t.expiresAt
			})),
			hasMore: pagination.total > size
		};
	}
);

/** Who changed this member's account, newest first. Staff-only, like the rest of the record. */
/** Every suspension or ban of this member, open or lifted. */
export const getUserRemovals = query(z.string(), async (userId) => {
	await requireCapability('user.read');
	return listRemovals(userId);
});

export const getUserHistory = query(
	z.object({ userId: z.string(), limit: z.number().int().min(1).max(FEED_MAX).optional() }),
	async ({ userId, limit }): Promise<FeedPage> => {
		await requireCapability('user.read');
		const { entries, hasMore } = await listAuditEntriesForSubject(
			{ type: 'user', id: userId },
			{ limit }
		);
		return { items: entries.map(auditFeedItem), hasMore };
	}
);

export const getUserSessions = query(z.string(), async (userId) => {
	await requireCapability('user.read');
	const [sessions, lastLoginAt] = await Promise.all([
		listActiveSessions(userId),
		getLastLoginAt(userId)
	]);
	return { sessions, lastLoginAt };
});

/**
 * The clubs and committees the Invite member modal offers, or null for a
 * caller who may not invite, so the action knows from one query to hide.
 */
export const getMemberInviteGroups = query(async () => {
	requireUser();
	if (!(await can('user.invite'))) return null;
	return listInviteGroups();
});

/**
 * Invite somebody to join CMC (#1830). An address that already has an account
 * is answered with that account rather than an email.
 */
export const inviteMemberForm = form(
	z.object({
		email: z.string().trim().email('Enter an email address'),
		name: z.string().trim().max(SHORT_TEXT_MAX).optional(),
		groupIds: z.array(z.string().min(1)).max(50).optional().default([])
	}),
	async (data) => {
		const actor = await requireCapability('user.invite');
		try {
			return await inviteMember({
				email: data.email,
				name: data.name || null,
				groupIds: data.groupIds,
				invitedBy: { id: actor.id, name: actor.name }
			});
		} catch (err) {
			mapDomainError(err);
		}
	}
);

/**
 * Any signed-in member inviting somebody to CMC. No groups: a club or
 * committee invites through its own roster. Without `user.invite` the caller
 * is held to the daily cap, since each invite is mail sent as CMC.
 * An address with an account or a live invite gets no email.
 */
export const inviteFriendForm = form(
	z.object({
		email: z.string().trim().email('Enter an email address'),
		name: z.string().trim().max(SHORT_TEXT_MAX).optional()
	}),
	async (data) => {
		const actor = requireUser();
		try {
			await inviteMember({
				email: data.email,
				name: data.name || null,
				invitedBy: { id: actor.id, name: actor.name },
				limited: !(await can('user.invite'))
			});
			// One answer whatever happened, so the form cannot probe who has an account.
			return { email: data.email.toLowerCase() };
		} catch (err) {
			mapDomainError(err);
		}
	}
);

/** The staff list of invitations to join CMC, filterable by status. */
export const getMemberInvites = query(
	z.object({
		status: z.enum(memberInviteStatusFilters).optional(),
		page: z.number().int().min(1).default(1)
	}),
	async (filters) => {
		await requireCapability('user.invite');
		return listMemberInvites(filters);
	}
);

export const resendMemberInviteForm = form(z.object({ id: z.string().min(1) }), async (data) => {
	const actor = await requireCapability('user.invite');
	try {
		await resendMemberInvite(data.id, { id: actor.id, name: actor.name });
		return { success: true };
	} catch (err) {
		mapDomainError(err);
	}
});

export const revokeMemberInviteForm = form(z.object({ id: z.string().min(1) }), async (data) => {
	const actor = await requireCapability('user.invite');
	try {
		await revokeMemberInvite(data.id, actor.id);
		return { success: true };
	} catch (err) {
		mapDomainError(err);
	}
});
