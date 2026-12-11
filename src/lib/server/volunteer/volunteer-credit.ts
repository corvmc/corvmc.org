import { db } from '#lib/server/db/index.js';
import { volunteerHourLog } from '#lib/server/db/schema/volunteer.js';
import type { VolunteerHourLog } from '#lib/server/db/schema/volunteer.js';
import { gte } from 'drizzle-orm';
import { MINUTES_PER_CREDIT, DEFAULT_TIMEZONE } from '#lib/config.js';
import { syncVolunteerHours } from '#lib/server/finance/credit-service.js';
import { recordAuditEntry } from '#lib/server/audit/audit-service.js';
import { captureException } from '#lib/server/sentry.js';
import { formatDateInTz } from '#lib/server/reservation/timezone.js';

type EarningLog = Pick<
	VolunteerHourLog,
	'id' | 'userId' | 'status' | 'reviewedByUserId' | 'minutes' | 'workedOn'
>;

const RECONCILE_DAYS = 7;

/**
 * Only a log a staff member approved earns practice hours (#3512). A log that counts on
 * entry is `approved` with nobody on `reviewedByUserId`, and earns nothing until staff
 * approve it. Staff entering a log is the approval, so those carry their name.
 */
export function earnsPracticeCredit(
	log: Pick<VolunteerHourLog, 'status' | 'reviewedByUserId'>
): boolean {
	return log.status === 'approved' && log.reviewedByUserId !== null;
}

/** One credit per 30 minutes, rounded down: never more than the time worked. */
export function creditsFor(minutes: number): number {
	return Math.floor(minutes / MINUTES_PER_CREDIT);
}

/**
 * Brings a log's practice hours in line with what it is now: granted on approval, adjusted
 * by an edit, taken back by a return or a withdrawal. Compares with the ledger, so any
 * number of calls leave the same result. Hours the member already spent are not taken back.
 *
 * Never throws: the review it follows is written. A failure goes to Sentry and the daily
 * sweep (`reconcileRecentVolunteerCredit`) writes what was missed.
 */
export async function syncVolunteerCredit(
	log: EarningLog,
	opts: { earns?: boolean; audit?: boolean } = {}
): Promise<void> {
	try {
		const earns = opts.earns ?? earnsPracticeCredit(log);
		const target = earns ? creditsFor(log.minutes) : 0;
		const day = formatDateInTz(log.workedOn, DEFAULT_TIMEZONE);
		const { shortfall } = await syncVolunteerHours(log.userId, log.id, target, (credits) =>
			credits > 0 ? `Volunteer hours from ${day}` : `Volunteer hours from ${day} taken back`
		);
		if (shortfall > 0 && opts.audit !== false) {
			await recordAuditEntry({
				action: 'volunteer_hours.credit_shortfall',
				subject: { type: 'user', id: log.userId },
				details: { logId: log.id, workedOn: day, credits: shortfall }
			});
		}
	} catch (err) {
		captureException(err, { event: 'volunteer.credit-sync', logId: log.id });
	}
}

/**
 * Syncs every log touched in the last week, which catches a grant whose write failed
 * after its status write. Bounded per run; a log already in step costs one read.
 */
export async function reconcileRecentVolunteerCredit(
	now = new Date(),
	limit = 200
): Promise<{ checked: number }> {
	const from = new Date(now.getTime() - RECONCILE_DAYS * 86_400_000);
	const logs = await db
		.select()
		.from(volunteerHourLog)
		.where(gte(volunteerHourLog.updatedAt, from))
		.limit(limit);
	for (const log of logs) await syncVolunteerCredit(log, { audit: false });
	return { checked: logs.length };
}
