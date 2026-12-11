import { db } from '#lib/server/db/index.js';
import { containsLiteral } from '#lib/server/db/like.js';
import { volunteerHourLog, volunteerRole } from '#lib/server/db/schema/volunteer.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { group, groupMember } from '#lib/server/db/schema/group.js';
import { eq, and, or, inArray, isNull, desc, count, sql, type SQL } from 'drizzle-orm';
import { paginate, type PaginationInput, type PaginatedResult } from '#lib/server/db/paginate.js';
import { memberRefColumns, toMemberRef, type MemberRefRow } from '#lib/server/entity/refs.js';
import type { MemberRef } from '#lib/types/entity.js';
import { buildDateInTz, formatDateInTz } from '#lib/server/reservation/timezone.js';
import { rangeCondition } from '#lib/server/report/range.js';
import { domainEvents } from '#lib/server/event-bus/event-bus.js';
import { captureException } from '#lib/server/sentry.js';
import { recordAuditEntry } from '#lib/server/audit/audit-service.js';
import { DomainError } from '#lib/server/errors.js';
import {
	DEFAULT_TIMEZONE,
	VOLUNTEER_BACKDATE_LIMIT_DAYS,
	VOLUNTEER_DESCRIPTION_MAX,
	VOLUNTEER_MAX_MINUTES_PER_LOG,
	VOLUNTEER_BULK_REVIEW_MAX,
	VOLUNTEER_REVIEW_NOTES_MAX,
	VOLUNTEER_REVIEW_MINUTES_OVER,
	volunteerHourStatusLabels,
	type HourLogException
} from '#lib/config.js';
import { getActiveVolunteerRoleById } from './volunteer-role-service';
import { VolunteerRoleNotFoundError } from './volunteer-role-service';
import { requireActiveVolunteer } from './volunteer-profile-service';
import { flagUnclearedLogs } from './member-certification-service';
import { chunk } from '#lib/server/utils/chunk.js';
import { earnsPracticeCredit, syncVolunteerCredit } from './volunteer-credit';
import type { VolunteerHourLog, VolunteerHourStatus } from '#lib/server/db/schema/volunteer.js';

const TZ = DEFAULT_TIMEZONE;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class HourLogNotFoundError extends DomainError {
	readonly httpStatus = 404;
	constructor() {
		super('Hour log not found');
	}
}

export class TooManyHourLogsError extends DomainError {
	readonly httpStatus = 422;
	constructor() {
		super(`Approve at most ${VOLUNTEER_BULK_REVIEW_MAX} entries at a time`);
	}
}

export class HourLogAlreadyReviewedError extends DomainError {
	readonly httpStatus = 409;
	constructor(status: string) {
		// The stored `rejected` reads as "returned" everywhere anyone sees it. The
		// non-enum `'reviewed'` this is also thrown with falls through unchanged.
		const label =
			status in volunteerHourStatusLabels
				? volunteerHourStatusLabels[status as VolunteerHourStatus].toLowerCase()
				: status;
		super(`This log was already ${label}. Ask the member to submit a corrected one.`);
	}
}

export class HourLogNotEditableError extends DomainError {
	readonly httpStatus = 422;
	constructor() {
		super('This log can no longer be changed. Ask staff to return it if something is wrong.');
	}
}

export class HourLogValidationError extends DomainError {
	readonly httpStatus = 400;
	constructor(message: string) {
		super(message);
	}
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface SubmitHoursData {
	volunteerRoleId: string;
	/** The committee or club this time was given to. Null for CMC at large. */
	groupId?: string | null;
	/** YYYY-MM-DD in club time. */
	workedOn: string;
	minutes: number;
	description: string;
	/** The completed shift this log pre-filled from, when it did. */
	shiftId?: string | null;
	/**
	 * The task the time went to, for work logged after the fact (#2518). A log
	 * names a shift, a task, or neither: a shift already says its task.
	 */
	workOrderId?: string | null;
}

/**
 * A calendar date anchored at NOON club time, so the report's UTC-based
 * `strftime('%Y-%m', ...)` always agrees with the local date. Midnight local
 * would also work for the Americas, but not for a UTC-ahead zone, where it is
 * the previous UTC day. See the note on `volunteerHourLog.workedOn`.
 */
function toWorkedOn(dateStr: string, allowOlder = false): Date {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
		throw new HourLogValidationError('Date must be a calendar date');
	}

	const workedOn = buildDateInTz(dateStr, '12:00', TZ);
	if (Number.isNaN(workedOn.getTime())) {
		throw new HourLogValidationError('Date must be a calendar date');
	}

	// Compare calendar dates in club time, NOT the anchored instant against now.
	// workedOn is pinned to noon, so comparing instants rejected today's date all
	// morning: at 10am club time, noon today is still two hours away and every
	// same-day submission came back as "a future date".
	const now = new Date();
	const today = formatDateInTz(now, TZ);
	if (dateStr > today) {
		throw new HourLogValidationError('You cannot log hours for a future date');
	}

	// The backdate window is a member rule, not a data rule: it exists so the
	// queue stays about recent work, and its error message tells the member to
	// "ask staff to add anything older". Staff entering the log on their behalf
	// ARE that path, so it does not apply to them. The future check does — a date
	// that has not happened is wrong no matter who types it.
	if (!allowOlder) {
		const earliest = formatDateInTz(
			new Date(now.getTime() - VOLUNTEER_BACKDATE_LIMIT_DAYS * 24 * 60 * 60 * 1000),
			TZ
		);
		if (dateStr < earliest) {
			throw new HourLogValidationError(
				`Hours must be logged within ${VOLUNTEER_BACKDATE_LIMIT_DAYS} days. ` +
					`Ask staff to add anything older.`
			);
		}
	}

	return workedOn;
}

function validateMinutes(minutes: number): number {
	if (!Number.isInteger(minutes) || minutes < 1) {
		throw new HourLogValidationError('Enter how long you worked');
	}
	if (minutes > VOLUNTEER_MAX_MINUTES_PER_LOG) {
		throw new HourLogValidationError(
			`A single log cannot exceed ${VOLUNTEER_MAX_MINUTES_PER_LOG / 60} hours. ` +
				`Split a longer stretch across days.`
		);
	}
	return minutes;
}

function validateDescription(description: string): string {
	const trimmed = description.trim();
	if (!trimmed) throw new HourLogValidationError('Describe what you worked on');
	if (trimmed.length > VOLUNTEER_DESCRIPTION_MAX) {
		throw new HourLogValidationError(
			`Description must be ${VOLUNTEER_DESCRIPTION_MAX} characters or fewer`
		);
	}
	return trimmed;
}

function validateReviewNotes(notes: string | undefined, required: boolean): string | null {
	const trimmed = notes?.trim() ?? '';
	if (required && !trimmed) {
		throw new HourLogValidationError('Give the member a reason so they can correct it');
	}
	if (trimmed.length > VOLUNTEER_REVIEW_NOTES_MAX) {
		throw new HourLogValidationError(
			`Note must be ${VOLUNTEER_REVIEW_NOTES_MAX} characters or fewer`
		);
	}
	return trimmed || null;
}

/**
 * The program this time was given to, or null.
 *
 * A committee or a club the member actually holds an active row on — not a
 * band, which is its own members' business rather than volunteering for CMC,
 * and not a program they have never joined.
 */
async function requireOwnProgram(groupId: string, userId: string): Promise<string> {
	const [row] = await db
		.select({ id: group.id })
		.from(group)
		.innerJoin(groupMember, eq(groupMember.groupId, group.id))
		.where(
			and(
				eq(group.id, groupId),
				isNull(group.deletedAt),
				inArray(group.kind, ['club', 'committee']),
				eq(groupMember.userId, userId),
				eq(groupMember.status, 'active')
			)
		)
		.limit(1);
	if (!row) throw new HourLogValidationError('Pick a committee or club you are a member of.');
	return row.id;
}

/**
 * Submission may only target a live role. Review deliberately does NOT check
 * this — archiving a role while logs sit in the queue must not strand them.
 */
async function requireActiveRole(volunteerRoleId: string) {
	const role = await getActiveVolunteerRoleById(volunteerRoleId);
	if (!role) throw new VolunteerRoleNotFoundError();
	return role;
}

// ---------------------------------------------------------------------------
// Exceptions
// ---------------------------------------------------------------------------

export interface ExceptionCandidate {
	id: string;
	userId: string;
	volunteerRoleId: string;
	workedOn: Date;
	minutes: number;
	roleIsSpecialized: boolean;
}

/**
 * Why each log needs a staff look, keyed by id; a log with none counts on entry.
 * Specialized skill is here because approving one writes an in-kind ledger entry.
 */
export async function flagHourLogExceptions(
	logs: ExceptionCandidate[]
): Promise<Map<string, HourLogException[]>> {
	const uncleared = await flagUnclearedLogs(logs);
	const out = new Map<string, HourLogException[]>();
	for (const log of logs) {
		const reasons: HourLogException[] = [];
		if (uncleared.has(log.id)) reasons.push('uncleared');
		if (log.roleIsSpecialized) reasons.push('specialized');
		if (log.minutes > VOLUNTEER_REVIEW_MINUTES_OVER) reasons.push('long');
		out.set(log.id, reasons);
	}
	return out;
}

async function exceptionsFor(log: Omit<ExceptionCandidate, 'id'>): Promise<HourLogException[]> {
	return (await flagHourLogExceptions([{ ...log, id: 'candidate' }])).get('candidate') ?? [];
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/**
 * Record hours for `userId`.
 *
 * A member's log lands `approved` unless `flagHourLogExceptions` names a reason
 * to look first; only those land `pending` and notify staff. `enteredByUserId`
 * is a staffer typing it in: the backdate limit lifts and it is always
 * approved, stamped with the staffer, because the staffer typing it IS the review.
 */
export async function submitHours(
	userId: string,
	data: SubmitHoursData,
	options: { enteredByUserId?: string } = {}
): Promise<VolunteerHourLog> {
	const enteredByStaff = Boolean(options.enteredByUserId);

	// Checked in the service, not just on the route: the remote function is a
	// directly callable endpoint and the route gate is only a redirect.
	await requireActiveVolunteer(userId);

	const role = await requireActiveRole(data.volunteerRoleId);
	const groupId = data.groupId ? await requireOwnProgram(data.groupId, userId) : null;
	const workedOn = toWorkedOn(data.workedOn, enteredByStaff);
	const minutes = validateMinutes(data.minutes);
	const description = validateDescription(data.description);

	const reasons = enteredByStaff
		? []
		: await exceptionsFor({
				userId,
				volunteerRoleId: role.id,
				workedOn,
				minutes,
				roleIsSpecialized: role.isSpecializedSkill
			});
	const status = reasons.length > 0 ? 'pending' : 'approved';
	const reviewedAt = enteredByStaff ? new Date() : null;

	const [log] = await db
		.insert(volunteerHourLog)
		.values({
			userId,
			volunteerRoleId: role.id,
			groupId,
			shiftId: data.shiftId ?? null,
			workOrderId: data.shiftId ? null : (data.workOrderId ?? null),
			workedOn,
			minutes,
			description,
			status,
			reviewedByUserId: options.enteredByUserId ?? null,
			reviewedAt
		})
		.returning();

	if (status === 'pending') await announceSubmitted(log, role.name, reasons);
	if (earnsPracticeCredit(log)) await syncVolunteerCredit(log);
	return log;
}

async function announceSubmitted(
	log: VolunteerHourLog,
	roleName: string,
	reasons: HourLogException[]
): Promise<void> {
	const { userId } = log;
	const [member] = await db
		.select({ name: user.name, email: user.email })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);

	Promise.resolve().then(async () => {
		try {
			await domainEvents.emit('volunteer.hours_submitted', {
				logId: log.id,
				userId,
				userName: member?.name ?? 'Unknown',
				userEmail: member?.email ?? '',
				roleName,
				hours: log.minutes / 60,
				workedOn: log.workedOn.toISOString(),
				description: log.description,
				reasons
			});
		} catch (err) {
			captureException(err, { event: 'volunteer.hours_submitted', logId: log.id });
		}
	});
}

export async function updateHourLog(
	logId: string,
	userId: string,
	data: Partial<SubmitHoursData>
): Promise<VolunteerHourLog> {
	await requireActiveVolunteer(userId);

	const existing = await requireOwnEditableLog(logId, userId);

	// Review never checks the role is live; an edit is a fresh entry and does.
	const role = await requireActiveRole(data.volunteerRoleId ?? existing.volunteerRoleId);
	const workedOn = data.workedOn !== undefined ? toWorkedOn(data.workedOn) : existing.workedOn;
	const minutes = data.minutes !== undefined ? validateMinutes(data.minutes) : existing.minutes;
	const description =
		data.description !== undefined ? validateDescription(data.description) : existing.description;

	// Classified again, and any earlier review cleared.
	const reasons = await exceptionsFor({
		userId,
		volunteerRoleId: role.id,
		workedOn,
		minutes,
		roleIsSpecialized: role.isSpecializedSkill
	});
	const status = reasons.length > 0 ? 'pending' : 'approved';

	const [row] = await db
		.update(volunteerHourLog)
		.set({
			volunteerRoleId: role.id,
			workedOn,
			minutes,
			description,
			status,
			reviewedByUserId: null,
			reviewedAt: null,
			reviewNotes: null,
			updatedAt: new Date()
		})
		.where(and(eq(volunteerHourLog.id, existing.id), eq(volunteerHourLog.status, existing.status)))
		.returning();

	if (!row) throw new HourLogNotEditableError();
	if (status === 'pending' && existing.status !== 'pending') {
		await announceSubmitted(row, role.name, reasons);
	}
	if (earnsPracticeCredit(existing)) await syncVolunteerCredit(row);
	return row;
}

/**
 * Withdrawal is a hard delete, not a fourth status. Nothing downstream
 * references an hour log, so there is no audit trail to preserve, and a
 * `withdrawn` status would be a value no report ever selects.
 */
export async function withdrawHourLog(logId: string, userId: string): Promise<void> {
	const existing = await requireOwnEditableLog(logId, userId);
	if (earnsPracticeCredit(existing)) await syncVolunteerCredit(existing, { earns: false });

	const [row] = await db
		.delete(volunteerHourLog)
		.where(
			and(
				eq(volunteerHourLog.id, logId),
				eq(volunteerHourLog.userId, userId),
				eq(volunteerHourLog.status, existing.status)
			)
		)
		.returning();

	if (!row) throw new HourLogNotEditableError();
}

/** Why approving a returned log needs a reason (docs/development/conventions.md#workflow-gates). */
export const RETURNED_LOG_WARNING = 'These hours were returned to the member.';

/**
 * Approve a log. A returned one is approved only with `reason`, which goes to
 * the audit log; without one it is refused as already reviewed.
 */
export async function approveHourLog(
	logId: string,
	staffId: string,
	notes?: string,
	opts: { reason?: string | null } = {}
): Promise<VolunteerHourLog> {
	const reason = opts.reason?.trim() || null;
	return review(logId, staffId, 'approved', validateReviewNotes(notes, false), reason);
}

export async function rejectHourLog(
	logId: string,
	staffId: string,
	notes: string
): Promise<VolunteerHourLog> {
	return review(logId, staffId, 'rejected', validateReviewNotes(notes, true), null);
}

/**
 * A staff approval earns the member practice hours, 1 for 1 (#3512); a return, edit or
 * withdrawal takes them back. A log that counts on entry earns nothing until staff
 * approve it here. Approval takes a pending log, an unreviewed approved one, or a
 * returned one over a reason; a return also takes any approved one.
 */
async function review(
	logId: string,
	staffId: string,
	status: Extract<VolunteerHourStatus, 'approved' | 'rejected'>,
	reviewNotes: string | null,
	overrideReason: string | null
): Promise<VolunteerHourLog> {
	const existing = await getRawLog(logId);
	if (!existing) throw new HourLogNotFoundError();
	const overReturn = status === 'approved' && existing.status === 'rejected' && !!overrideReason;
	const countsOnEntry = existing.status === 'approved' && existing.reviewedByUserId === null;
	const reviewable: VolunteerHourStatus[] =
		status === 'rejected' ? ['pending', 'approved'] : ['pending'];
	if (
		!reviewable.includes(existing.status) &&
		!overReturn &&
		!(countsOnEntry && status === 'approved')
	) {
		throw new HourLogAlreadyReviewedError(existing.status);
	}

	const reviewedAt = new Date();

	// Re-assert the status read in the WHERE so two staff clicking at once can't
	// both win — the loser gets the already-reviewed error rather than overwriting.
	const [row] = await db
		.update(volunteerHourLog)
		.set({ status, reviewedByUserId: staffId, reviewedAt, reviewNotes, updatedAt: reviewedAt })
		.where(
			and(
				eq(volunteerHourLog.id, logId),
				eq(volunteerHourLog.status, existing.status),
				countsOnEntry && status === 'approved'
					? isNull(volunteerHourLog.reviewedByUserId)
					: undefined
			)
		)
		.returning();

	if (!row) throw new HourLogAlreadyReviewedError('reviewed');
	await syncVolunteerCredit(row);

	if (overReturn) {
		await recordAuditEntry({
			action: 'volunteer_hours.approved_over_return',
			subject: { type: 'user', id: row.userId },
			details: {
				logId: row.id,
				workedOn: formatDateInTz(row.workedOn, TZ),
				minutes: row.minutes,
				warnings: [RETURNED_LOG_WARNING],
				reason: overrideReason!
			}
		});
	}
	await announceReviewed([row], staffId, status, reviewNotes);

	return row;
}

/**
 * Tell each volunteer their hours were reviewed.
 *
 * Takes a list so one approval and a bulk approval cost the same two context
 * reads. Detached, and per-row: a notification that throws must not undo a
 * review that is already written.
 */
async function announceReviewed(
	rows: VolunteerHourLog[],
	staffId: string,
	status: Extract<VolunteerHourStatus, 'approved' | 'rejected'>,
	reviewNotes: string | null
): Promise<void> {
	if (rows.length === 0) return;

	// Archived roles still resolve here — the work happened either way.
	const contexts = (
		await Promise.all(
			chunk(
				rows.map((r) => r.id),
				100
			).map((ids) =>
				db
					.select({
						logId: volunteerHourLog.id,
						userName: user.name,
						userEmail: user.email,
						roleName: volunteerRole.name
					})
					.from(volunteerHourLog)
					.innerJoin(user, eq(volunteerHourLog.userId, user.id))
					.innerJoin(volunteerRole, eq(volunteerHourLog.volunteerRoleId, volunteerRole.id))
					.where(inArray(volunteerHourLog.id, ids))
			)
		)
	).flat();
	const contextFor = new Map(contexts.map((c) => [c.logId, c]));

	const [reviewer] = await db
		.select({ name: user.name })
		.from(user)
		.where(eq(user.id, staffId))
		.limit(1);

	const event = status === 'approved' ? 'volunteer.hours_approved' : 'volunteer.hours_rejected';

	for (const row of rows) {
		const context = contextFor.get(row.id);
		Promise.resolve().then(async () => {
			try {
				await domainEvents.emit(event, {
					logId: row.id,
					userId: row.userId,
					userName: context?.userName ?? 'Unknown',
					userEmail: context?.userEmail ?? '',
					roleName: context?.roleName ?? 'Volunteering',
					hours: row.minutes / 60,
					workedOn: row.workedOn.toISOString(),
					reviewNotes,
					reviewedByName: reviewer?.name ?? 'Staff'
				});
			} catch (err) {
				captureException(err, { event, logId: row.id });
			}
		});
	}
}

/** What a bulk approval did, per the rows it actually moved. */
export interface BulkApprovalResult {
	approved: number;
	/** Selected but no longer pending — reviewed by somebody else, or gone. */
	skipped: number;
	/** Whose logs moved, so their balances can be refreshed. */
	userIds: string[];
}

/**
 * Approve a selection: pending logs, and ones that counted on entry. One conditional
 * UPDATE per chunk, not a loop of `approveHourLog` (thirty ticks would be a hundred and
 * twenty statements). The status stays in the WHERE, so a row another staffer reviewed
 * meanwhile is skipped and counted. Each approved log then earns its hours.
 */
export async function approveHourLogs(
	logIds: string[],
	staffId: string,
	notes?: string
): Promise<BulkApprovalResult> {
	const reviewNotes = validateReviewNotes(notes, false);
	const ids = [...new Set(logIds)].filter(Boolean);
	if (ids.length === 0) return { approved: 0, skipped: 0, userIds: [] };
	if (ids.length > VOLUNTEER_BULK_REVIEW_MAX) throw new TooManyHourLogsError();

	const reviewedAt = new Date();
	const rows: VolunteerHourLog[] = [];

	// Five bound parameters before the ids, so 90 leaves room to spare under
	// D1's 100-parameter ceiling.
	for (const batch of chunk(ids, 90)) {
		const updated = await db
			.update(volunteerHourLog)
			.set({
				status: 'approved',
				reviewedByUserId: staffId,
				reviewedAt,
				reviewNotes,
				updatedAt: reviewedAt
			})
			.where(
				and(
					inArray(volunteerHourLog.id, batch),
					or(
						eq(volunteerHourLog.status, 'pending'),
						and(eq(volunteerHourLog.status, 'approved'), isNull(volunteerHourLog.reviewedByUserId))
					)
				)
			)
			.returning();
		rows.push(...updated);
	}

	for (const row of rows) await syncVolunteerCredit(row);
	await announceReviewed(rows, staffId, 'approved', reviewNotes);

	return {
		approved: rows.length,
		skipped: ids.length - rows.length,
		userIds: [...new Set(rows.map((r) => r.userId))]
	};
}

async function getRawLog(logId: string) {
	const [row] = await db
		.select()
		.from(volunteerHourLog)
		.where(eq(volunteerHourLog.id, logId))
		.limit(1);
	return row ?? null;
}

/** A member may change their own log until staff have approved it. */
function isMemberEditable(log: { status: VolunteerHourStatus; reviewedAt: Date | null }): boolean {
	return log.status !== 'approved' || log.reviewedAt === null;
}

async function requireOwnEditableLog(logId: string, userId: string) {
	const existing = await getRawLog(logId);
	if (!existing) throw new HourLogNotFoundError();
	if (existing.userId !== userId || !isMemberEditable(existing)) {
		throw new HourLogNotEditableError();
	}
	return existing;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export interface HourLogFilters {
	status?: VolunteerHourStatus;
	userId?: string;
	volunteerRoleId?: string;
	/** One shift's hours. */
	shiftId?: string;
	/** One task's hours: logs naming the task or one of its shifts. */
	workOrderId?: string;
	/** YYYY-MM-DD, club time. */
	from?: string;
	to?: string;
	/** Member name or email. */
	search?: string;
}

export interface HourLogRow {
	id: string;
	userId: string;
	/** Who logged the hours. The `user` join is already here for the search. */
	member: MemberRef;
	volunteerRoleId: string;
	roleName: string;
	roleIsActive: boolean;
	roleIsSpecialized: boolean;
	/** The committee or club this was given to, if it named one. */
	groupId: string | null;
	groupName: string | null;
	workedOn: Date;
	minutes: number;
	description: string;
	/** Set when the log pre-filled from a completed shift — staff scheduled it. */
	shiftId: string | null;
	/** Set when the log names a task rather than a shift. */
	workOrderId: string | null;
	status: VolunteerHourStatus;
	reviewedByName: string | null;
	reviewedAt: Date | null;
	reviewNotes: string | null;
	/** The member can still edit or withdraw it: staff have not approved it. */
	memberEditable: boolean;
	createdAt: Date;
}

function buildFilters(filters: HourLogFilters): SQL[] {
	const conditions: SQL[] = [];

	if (filters.status) conditions.push(eq(volunteerHourLog.status, filters.status));
	if (filters.userId) conditions.push(eq(volunteerHourLog.userId, filters.userId));
	if (filters.volunteerRoleId) {
		conditions.push(eq(volunteerHourLog.volunteerRoleId, filters.volunteerRoleId));
	}
	if (filters.shiftId) conditions.push(eq(volunteerHourLog.shiftId, filters.shiftId));
	if (filters.workOrderId) {
		conditions.push(
			or(
				eq(volunteerHourLog.workOrderId, filters.workOrderId),
				sql`${volunteerHourLog.shiftId} in (
					select s."id" from "volunteer_shift" s where s."work_order_id" = ${filters.workOrderId}
				)`
			)!
		);
	}
	const dates = rangeCondition(volunteerHourLog.workedOn, filters, TZ);
	if (dates) conditions.push(dates);
	if (filters.search) {
		conditions.push(
			or(containsLiteral(user.name, filters.search), containsLiteral(user.email, filters.search))!
		);
	}

	return conditions;
}

// A function, not a module-level const: `memberRefColumns()` builds correlated
// subqueries, and evaluating them at import time makes merely importing this
// module do work — which broke every spec that partially mocks `authorization`.
function hourLogSelect() {
	return {
		log: volunteerHourLog,
		member: memberRefColumns(),
		roleName: volunteerRole.name,
		roleIsActive: volunteerRole.isActive,
		roleIsSpecialized: volunteerRole.isSpecializedSkill,
		// Correlated subquery rather than a second join on `user`, which would
		// need an alias and complicate the count query that shares this WHERE.
		reviewedByName: sql<
			string | null
		>`(select name from "user" where "user".id = ${volunteerHourLog.reviewedByUserId})`,
		// Subquery, not a join: the group is nullable and a left join here would
		// need an alias in the count query that shares this WHERE.
		groupName: sql<
			string | null
		>`(select name from "group" where "group".id = ${volunteerHourLog.groupId})`
	};
}

type HourLogSelectRow = {
	log: VolunteerHourLog;
	member: MemberRefRow;
	roleName: string;
	roleIsActive: boolean;
	roleIsSpecialized: boolean;
	reviewedByName: string | null;
	groupName: string | null;
};

function toHourLogRow(row: HourLogSelectRow): HourLogRow {
	return {
		id: row.log.id,
		userId: row.log.userId,
		member: toMemberRef(row.member),
		volunteerRoleId: row.log.volunteerRoleId,
		roleName: row.roleName,
		roleIsActive: row.roleIsActive,
		roleIsSpecialized: row.roleIsSpecialized,
		groupId: row.log.groupId,
		groupName: row.groupName,
		workedOn: row.log.workedOn,
		minutes: row.log.minutes,
		description: row.log.description,
		shiftId: row.log.shiftId,
		workOrderId: row.log.workOrderId,
		status: row.log.status,
		reviewedByName: row.reviewedByName,
		reviewedAt: row.log.reviewedAt,
		reviewNotes: row.log.reviewNotes,
		memberEditable: isMemberEditable(row.log),
		createdAt: row.log.createdAt
	};
}

export async function listHourLogs(
	filters: HourLogFilters = {},
	pagination: PaginationInput = {}
): Promise<PaginatedResult<HourLogRow>> {
	const conditions = buildFilters(filters);
	const where = conditions.length > 0 ? and(...conditions) : undefined;

	const dataQ = db
		.select(hourLogSelect())
		.from(volunteerHourLog)
		.innerJoin(user, eq(volunteerHourLog.userId, user.id))
		.innerJoin(volunteerRole, eq(volunteerHourLog.volunteerRoleId, volunteerRole.id))
		.where(where)
		.orderBy(
			desc(volunteerHourLog.workedOn),
			desc(volunteerHourLog.createdAt),
			desc(volunteerHourLog.id)
		)
		.$dynamic();

	const countQ = db
		.select({ count: count() })
		.from(volunteerHourLog)
		.innerJoin(user, eq(volunteerHourLog.userId, user.id))
		.innerJoin(volunteerRole, eq(volunteerHourLog.volunteerRoleId, volunteerRole.id))
		.where(where);

	const result = await paginate(dataQ, countQ, pagination);

	return { ...result, rows: result.rows.map(toHourLogRow) };
}

export async function getHourLog(id: string): Promise<HourLogRow | null> {
	const [row] = await db
		.select(hourLogSelect())
		.from(volunteerHourLog)
		.innerJoin(user, eq(volunteerHourLog.userId, user.id))
		.innerJoin(volunteerRole, eq(volunteerHourLog.volunteerRoleId, volunteerRole.id))
		.where(eq(volunteerHourLog.id, id))
		.limit(1);

	return row ? toHourLogRow(row) : null;
}

export async function listUserHourLogs(userId: string): Promise<HourLogRow[]> {
	const { rows } = await listHourLogs({ userId }, { page: 1, pageSize: 200 });
	return rows;
}

export async function getStatusCounts(): Promise<Record<VolunteerHourStatus | 'all', number>> {
	const rows = await db
		.select({ status: volunteerHourLog.status, count: count() })
		.from(volunteerHourLog)
		.groupBy(volunteerHourLog.status);

	const counts = { pending: 0, approved: 0, rejected: 0, all: 0 };
	for (const row of rows) {
		counts[row.status] = row.count;
		counts.all += row.count;
	}
	return counts;
}

export interface UserHourSummary {
	approvedMinutes: number;
	pendingMinutes: number;
	approvedMinutesThisYear: number;
	logCount: number;
}

export async function getUserHourSummary(userId: string): Promise<UserHourSummary> {
	// Unix seconds, not the Date. This boundary goes into a raw `sql` fragment,
	// where drizzle binds whatever it is handed — there is no column in scope for
	// it to read `mode: 'timestamp'` off, so a Date reaches the driver as an
	// object and D1 rejects the statement with D1_TYPE_ERROR, taking the whole
	// member volunteering page with it. The column stores seconds; match it.
	const yearStart = Math.floor(
		buildDateInTz(`${new Date().getFullYear()}-01-01`, '00:00', TZ).getTime() / 1000
	);

	const [row] = await db
		.select({
			approvedMinutes: sql<number>`coalesce(sum(case when ${volunteerHourLog.status} = 'approved' then ${volunteerHourLog.minutes} else 0 end), 0)`,
			pendingMinutes: sql<number>`coalesce(sum(case when ${volunteerHourLog.status} = 'pending' then ${volunteerHourLog.minutes} else 0 end), 0)`,
			approvedMinutesThisYear: sql<number>`coalesce(sum(case when ${volunteerHourLog.status} = 'approved' and ${volunteerHourLog.workedOn} >= ${yearStart} then ${volunteerHourLog.minutes} else 0 end), 0)`,
			logCount: count()
		})
		.from(volunteerHourLog)
		.where(eq(volunteerHourLog.userId, userId));

	return {
		approvedMinutes: Number(row?.approvedMinutes ?? 0),
		pendingMinutes: Number(row?.pendingMinutes ?? 0),
		approvedMinutesThisYear: Number(row?.approvedMinutesThisYear ?? 0),
		logCount: Number(row?.logCount ?? 0)
	};
}
