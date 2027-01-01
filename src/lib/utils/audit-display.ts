import { auditSubjectTypes } from '#lib/types/audit.js';
import type {
	AuditAction,
	AuditSubjectType,
	AuditEntry,
	AuditFieldChange,
	AuditProfileField,
	EventEditField,
	ProjectField,
	WorkOrderAssignmentMode,
	WorkOrderField
} from '#lib/types/audit.js';
import {
	assetStatusLabels,
	contractorJobStatusLabels,
	financialCategoryLabels,
	formatVolunteerHours,
	orderStatusLabels,
	positionLabels,
	projectStatusLabels,
	type FinancialCategory
} from '#lib/config.js';
import {
	clubInstant,
	formatCents,
	formatDate,
	formatDateShort,
	formatDateShortYear,
	formatTime
} from '#lib/utils/format.js';
import type { FeedItem } from '#lib/types/activity.js';

type Area =
	| 'Members'
	| 'Reservations'
	| 'Events and shows'
	| 'Tasks'
	| 'Projects'
	| 'Equipment'
	| 'Money'
	| 'Programs and access'
	| 'Records and settings';

const AREAS: Area[] = [
	'Members',
	'Reservations',
	'Events and shows',
	'Tasks',
	'Projects',
	'Equipment',
	'Money',
	'Programs and access',
	'Records and settings'
];

/** Each action's area and its name in the log's filter. Typed, so a new action needs both. */
const ACTIONS: Record<AuditAction, [Area, string]> = {
	'user.roles_changed': ['Members', 'Positions changed'],
	'user.profile_updated': ['Members', 'Profile edited'],
	'user.deactivated': ['Members', 'Account deactivated'],
	'user.reactivated': ['Members', 'Account reactivated'],
	'user.purged': ['Members', 'Account permanently deleted'],
	'user.banned': ['Members', 'Member banned'],
	'user.unbanned': ['Members', 'Ban lifted'],
	'user.suspended': ['Members', 'Member suspended'],
	'user.suspension_lifted': ['Members', 'Suspension lifted'],
	'user.email_change_requested': ['Members', 'Email change requested'],
	'user.email_changed': ['Members', 'Login email changed'],
	'user.impersonation_started': ['Members', 'Viewing as member'],
	'user.impersonation_stopped': ['Members', 'Stopped viewing as member'],
	'user.impersonated_write': ['Members', 'Change as member'],
	'credits.adjusted': ['Members', 'Credits adjusted'],
	'blocklist.added': ['Members', 'Address blocked'],
	'blocklist.removed': ['Members', 'Address unblocked'],
	'clearance.granted': ['Members', 'Clearance granted'],
	'clearance.revoked': ['Members', 'Clearance revoked'],
	'orientation.waived': ['Members', 'Orientation waived'],
	'ballot.elector_overridden': ['Members', 'Ballot roll changed'],
	'reservation.cancelled_by_staff': ['Reservations', 'Reservation cancelled by staff'],
	'reservation.comped': ['Reservations', 'Reservation comped'],
	'reservation.conflict_overridden': ['Reservations', 'Reservation booked over conflict'],
	'reservation.refunded': ['Reservations', 'Reservation refunded'],
	'reservation.payment_reminder': ['Reservations', 'Payment reminder'],
	'reservation.cleared_through_band': ['Reservations', 'Cleared through a band'],
	'reservation.door_code_assigned': ['Reservations', 'Door code assigned'],
	'reservation.door_code_cleared': ['Reservations', 'Door code cleared'],
	'reservation.door_code_failed': ['Reservations', 'Door code failed'],
	'event.visibility_changed': ['Events and shows', 'Event visibility changed'],
	'event.published_over_warnings': ['Events and shows', 'Event published over warnings'],
	'event.emailed_beyond_visibility': ['Events and shows', 'Event emailed past its visibility'],
	'event.edited_while_cancelled': ['Events and shows', 'Cancelled event edited'],
	'production.status_changed': ['Events and shows', 'Show moved'],
	'production.override': ['Events and shows', 'Show moved over warnings'],
	'production.reopened': ['Events and shows', 'Show reopened'],
	'production.payout_recorded': ['Events and shows', 'Payout recorded'],
	'production.payout_undone': ['Events and shows', 'Payout undone'],
	'production.door_recounted': ['Events and shows', 'Door counted again'],
	'production.till_count_removed': ['Events and shows', 'Till count removed'],
	'work_order.created': ['Tasks', 'Task added'],
	'work_order.assigned': ['Tasks', 'Task assignment changed'],
	'work_order.member_assigned': ['Tasks', 'Member assigned'],
	'work_order.assigned_over_warnings': ['Tasks', 'Member assigned over warnings'],
	'work_order.member_unassigned': ['Tasks', 'Member unassigned'],
	'work_order.rescheduled': ['Tasks', 'Task rescheduled'],
	'work_order.resolved': ['Tasks', 'Task marked done'],
	'work_order.reopened': ['Tasks', 'Task reopened'],
	'work_order.cancelled': ['Tasks', 'Task called off'],
	'work_order.moved': ['Tasks', 'Task moved'],
	'work_order.edited': ['Tasks', 'Task edited'],
	'work_order.member_invited': ['Tasks', 'Member invited'],
	'work_order.dependency_added': ['Tasks', 'Task dependency added'],
	'work_order.dependency_removed': ['Tasks', 'Task dependency removed'],
	'contractor_job.status_changed': ['Tasks', 'Contractor job moved'],
	'contractor_job.invoice_recorded': ['Tasks', 'Contractor invoice recorded'],
	'contractor_job.reopened': ['Tasks', 'Contractor job reopened'],
	'volunteer_hours.approved_over_return': ['Tasks', 'Returned hours approved'],
	'volunteer_hours.credit_shortfall': ['Tasks', 'Practice hours kept'],
	'project.edited': ['Projects', 'Project edited'],
	'project.status_changed': ['Projects', 'Project moved'],
	'project.duty_list_applied': ['Projects', 'Template applied'],
	'project.section_created': ['Projects', 'Section added'],
	'project.section_renamed': ['Projects', 'Section renamed'],
	'project.section_deleted': ['Projects', 'Section deleted'],
	'purchase_order.reopened': ['Equipment', 'Purchase order reopened'],
	'inventory_asset.reopened': ['Equipment', 'Equipment back in service'],
	'equipment_loan.checked_out_unscheduled': ['Equipment', 'Loan checked out unscheduled'],
	'equipment_loan.requested_without_clearance': ['Equipment', 'Loan requested without clearance'],
	'kit_loan.checked_out_incomplete': ['Equipment', 'Kit checked out incomplete'],
	'kit_loan.returned_incomplete': ['Equipment', 'Kit checked in incomplete'],
	'band.deactivated': ['Programs and access', 'Band deactivated'],
	'band.reactivated': ['Programs and access', 'Band reactivated'],
	'group.roster_imported': ['Programs and access', 'Roster imported'],
	'group.role_changed': ['Programs and access', 'Chair changed'],
	'capability.grants_changed': ['Programs and access', 'Permissions changed'],
	'settings.changed': ['Records and settings', 'Settings changed'],
	'contact.deleted': ['Records and settings', 'Person deleted'],
	'contact.merged': ['Records and settings', 'People merged'],
	'organization.deleted': ['Records and settings', 'Organization deleted'],
	'organization.merged': ['Records and settings', 'Organizations merged'],
	'incident.deleted': ['Records and settings', 'Incident deleted'],
	'incident.reopened': ['Records and settings', 'Incident reopened'],
	'incident.retention_changed': ['Records and settings', 'Incident retention changed'],
	'event.tickets_comped': ['Events and shows', 'Tickets comped'],
	'event.door_cash_sale': ['Events and shows', 'Door cash sale'],
	'music_purchase.refunded': ['Programs and access', 'Music purchase refunded'],
	'membership_gift.refunded': ['Programs and access', 'Membership gift refunded'],
	'production.expense_removed': ['Events and shows', 'Show expense removed'],
	'production.expense_reimbursed': ['Money', 'Show expense reimbursed'],
	'classified.visibility_changed': ['Records and settings', 'Classified visibility changed'],
	'suggestion.visibility_changed': ['Projects', 'Suggestion visibility changed'],
	'group.visibility_changed': ['Programs and access', 'Program visibility changed'],
	'grant.deleted': ['Records and settings', 'Grant deleted'],
	'sponsorship.deleted': ['Records and settings', 'Sponsorship deleted'],
	'suggestion.merged': ['Projects', 'Suggestions merged'],
	'role.deleted': ['Tasks', 'Volunteer role deleted'],
	'clearance.deleted': ['Members', 'Clearance deleted'],
	'venue.deleted': ['Events and shows', 'Venue deleted'],
	'closure.deleted': ['Reservations', 'Closure deleted'],
	'audience.subscriber_removed': ['Members', 'Removed from audience'],
	'band.member_removed': ['Programs and access', 'Band member removed'],
	'gift.recorded': ['Records and settings', 'Gift recorded'],
	'media.restored': ['Records and settings', 'File restored'],
	'media.removed': ['Records and settings', 'File removed'],
	'expense.recorded': ['Money', 'Expense recorded'],
	'expense.changed': ['Money', 'Expense changed'],
	'expense.removed': ['Money', 'Expense removed'],
	'expense.reimbursed': ['Money', 'Expense reimbursed'],
	'bill.added': ['Money', 'Bill added'],
	'bill.changed': ['Money', 'Bill changed'],
	'bill.ended': ['Money', 'Bill ended']
};

/** What the log's action filter calls an action. */
export function auditActionLabel(action: AuditAction): string {
	return ACTIONS[action][1];
}

/** The action filter's options: grouped by area, alphabetical within one. */
export const auditActionGroups = AREAS.map((area) => ({
	label: area,
	options: (Object.entries(ACTIONS) as [AuditAction, [Area, string]][])
		.filter(([, [a]]) => a === area)
		.map(([value, [, label]]) => ({ value, label }))
		.sort((x, y) => x.label.localeCompare(y.label))
}));

/**
 * What each kind of record is called in the log's record-type filter. A show's
 * rows file under its event, so `production` is not offered on its own.
 */
const SUBJECT_LABELS: Record<Exclude<AuditSubjectType, 'production'>, string> = {
	user: 'Member',
	band: 'Band',
	group: 'Group',
	event: 'Event',
	project: 'Project',
	work_order: 'Task',
	role: 'Volunteer role',
	incident: 'Incident',
	organization: 'Organization',
	contact: 'Contact',
	inventory_asset: 'Equipment',
	purchase_order: 'Purchase order',
	email_blocklist: 'Blocked address',
	setting: 'Setting',
	classified: 'Classified',
	suggestion: 'Suggestion',
	clearance: 'Clearance',
	venue: 'Venue',
	membership_gift: 'Membership gift',
	expense: 'Expense',
	bill: 'Bill'
};

/** The record types the log can filter by, labelled. */
export const auditSubjectOptions = auditSubjectTypes.flatMap((value) =>
	value === 'production' ? [] : [{ value, label: SUBJECT_LABELS[value] }]
);

const FIELD_LABELS: Record<AuditProfileField, string> = {
	name: 'name',
	pronouns: 'pronouns',
	phone: 'phone',
	dateOfBirth: 'date of birth'
};

const MODE_LABELS: Record<WorkOrderAssignmentMode, string> = {
	contractor: 'a contractor',
	open: 'open to volunteers',
	members: 'assigned members',
	unassigned: 'nobody'
};

const WORK_ORDER_FIELDS: Record<WorkOrderField, string> = {
	role: 'role',
	title: 'title',
	capacity: 'places',
	notes: 'briefing',
	event: 'event',
	equipment: 'equipment',
	position: 'position'
};

const PROJECT_FIELDS: Record<ProjectField, string> = {
	name: 'name',
	description: 'description',
	committee: 'owning committee',
	suggestion: 'linked suggestion',
	budget: 'budget',
	parent: 'parent project',
	dates: 'dates'
};

const EVENT_FIELDS: Record<EventEditField, string> = {
	title: 'title',
	description: 'description',
	kind: 'kind',
	visibility: 'visibility',
	tags: 'tags',
	location: 'venue name',
	address: 'address',
	externalTicketUrl: 'ticket link',
	venue: 'venue',
	times: 'times',
	poster: 'poster'
};

const statusWord = (s: string) =>
	(projectStatusLabels as Record<string, string>)[s]?.toLowerCase() ?? s;

/** Each credit type's unit, singular and plural; `plural()` picks by the count. */
export const CREDIT_UNITS = {
	free_hours: ['credit', 'credits'],
	equipment_credits: ['equipment credit', 'equipment credits']
} as const;

/**
 * Each setting key as a settings entry names it. Every registered key has one
 * (`setting-labels.spec.ts` walks the registry); a key since removed reads as stored.
 */
export const SETTING_LABELS: Record<string, string> = {
	'reservation.operatingHoursStart': 'opening time',
	'reservation.operatingHoursEnd': 'closing time',
	'reservation.minDurationHours': 'minimum duration (hours)',
	'reservation.maxDurationHours': 'maximum duration (hours)',
	'reservation.timeSlotMinutes': 'time slot (minutes)',
	'reservation.bufferMinutes': 'buffer between reservations (minutes)',
	'reservation.maxAdvanceDaysOneoff': 'max advance booking, one-off (days)',
	'reservation.maxAdvanceDaysRecurring': 'max advance booking, recurring (days)',
	'reservation.minAdvanceMinutes': 'min advance booking (minutes)',
	'reservation.newMemberMinAdvanceMinutes': 'first booking notice (minutes)',
	'reservation.hourlyRateCents': 'hourly rate',
	'reservation.teachingRateCents': 'teaching hourly rate',
	'reservation.teachingMinDurationHours': 'teaching minimum duration (hours)',
	'reservation.teachingMaxAdvanceDaysOneoff': 'teaching max advance booking, one-off (days)',
	'reservation.teachingMaxAdvanceDaysRecurring': 'teaching max advance booking, recurring (days)',
	'reservation.feeGateFrom': 'outstanding fees count from',
	'moderation.suspensionDefaultDays': 'default suspension (days)',
	'moderation.suspensionMaxDays': 'maximum suspension (days)',
	'volunteer.hourValueCents': 'volunteer hour value',
	'volunteer.hourValueSource': 'volunteer hour value source',
	'volunteer.orientationRoleId': 'orientation role',
	'volunteer.orientationMinutes': 'orientation length (minutes)',
	'volunteer.orientationLeadMinutes': 'orientation start before the booking (minutes)',
	'volunteer.orientationTasks': 'orientation checklist',
	'volunteer.firstVisitNotes': 'first-visit notes',
	'inventory.repairPositionId': 'repair position',
	'inventory.restockPositionId': 'restock position',
	'inventory.lateOrderPositionId': 'late order position',
	'inventory.form8282PositionId': 'Form 8282 position',
	'contractor.insurancePositionId': 'insurance position',
	'finance.doorPaymentPositionId': 'door payment position',
	'venue.consoleChannels': 'console channels',
	'ballot.memberOfRecordDays': 'account age for a ballot roll (days)',
	'org.addressStreet': 'street address',
	'org.addressCity': 'city',
	'org.addressState': 'state',
	'org.addressZip': 'ZIP',
	'org.contactEmail': 'contact email',
	'org.socialFacebook': 'Facebook URL',
	'org.socialInstagram': 'Instagram URL',
	'integration.utec.clientId': 'U-tec client ID',
	'integration.utec.clientSecret': 'U-tec client secret',
	'integration.utec.deviceId': 'U-tec device ID',
	'lock.poolSize': 'Spare door codes',
	'integration.utec.refreshToken': 'U-tec refresh token'
};

/** The fields a product edit records, as `product.<key>.<field>`. */
const PRODUCT_FIELDS: Record<string, string> = {
	name: 'name',
	description: 'description',
	unitAmountCents: 'price'
};

/** A setting key in words; a product key names its product's field. */
export function settingLabel(key: string): string {
	if (SETTING_LABELS[key]) return SETTING_LABELS[key];
	const product = /^product\.([a-z_]+)\.(\w+)$/.exec(key);
	if (product && PRODUCT_FIELDS[product[2]]) {
		return `${product[1].replace(/_/g, ' ')} product ${PRODUCT_FIELDS[product[2]]}`;
	}
	return key;
}

const MONEY_FIELDS: Record<string, string> = {
	paidTo: 'payee',
	category: 'category',
	amountCents: 'amount',
	paidAt: 'date',
	paidBy: 'paid by',
	paidByUserId: 'payer',
	notes: 'notes',
	dueDay: 'due day'
};

const PAYERS: Record<string, string> = {
	cmc: 'CMC',
	owed: 'a person to reimburse',
	gift: 'a person, as a gift'
};

const payerNote = (paidBy: string) => (paidBy === 'cmc' ? '' : `, paid by ${PAYERS[paidBy]}`);

/** One changed field of an expense or a bill. The payer is an id and the notes free text, so neither shows its value. */
function moneyChange({ key, from, to }: AuditFieldChange): string {
	const label = MONEY_FIELDS[key] ?? key;
	if (key === 'paidByUserId' || key === 'notes') return label;
	const word = (v: AuditFieldChange['from']) => {
		if (key === 'amountCents') return v === null ? 'varies' : formatCents(Number(v));
		if (key === 'paidAt') return day(String(v));
		if (key === 'paidBy') return PAYERS[String(v)] ?? String(v);
		if (key === 'category')
			return financialCategoryLabels[v as FinancialCategory]?.toLowerCase() ?? String(v);
		return String(v);
	};
	return `${label} from ${word(from)} to ${word(to)}`;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^\d{2}:\d{2}$/;

/** A club date (`YYYY-MM-DD`) as "May 13, 2026"; anything else as stored. */
function day(value: string): string {
	return ISO_DAY.test(value) ? formatDateShortYear(clubInstant(value, '12:00')) : value;
}

/** An ISO timestamp's club date, as "May 13, 2026". */
const dayOf = (iso: string) => formatDateShortYear(new Date(iso));

/**
 * A booking's slot as "Tue, Nov 17, 1:30 PM–3:30 PM". Rows store the club date
 * and 24-hour clock; older rows stored display text, which passes through.
 */
function slot(d: { date: string; startTime: string; endTime: string }): string {
	if (!ISO_DAY.test(d.date) || !CLOCK.test(d.startTime) || !CLOCK.test(d.endTime)) {
		return `${d.date} ${d.startTime}–${d.endTime}`;
	}
	const at = (time: string) => formatTime(clubInstant(d.date, time));
	return `${formatDate(clubInstant(d.date, d.startTime))}, ${at(d.startTime)}–${at(d.endTime)}`;
}

/** A stored status key as its lower-case label, or as stored when it has none. */
const word = (labels: Record<string, string>, key: string) => labels[key]?.toLowerCase() ?? key;

/** A position key as its title; a key no longer offered as stored. */
const position = (key: string) => (positionLabels as Record<string, string>)[key] ?? key;

/**
 * A setting's value as the settings form shows it: a date, a clock time, money
 * for a `…Cents` key, on or off. An empty string reads as a word, so a cleared
 * setting is visible.
 */
function settingValue(key: string, v: string | number | boolean | undefined): string {
	if (v === undefined || v === '') return 'empty';
	if (typeof v === 'boolean') return v ? 'on' : 'off';
	if (typeof v === 'number' && key.endsWith('Cents')) return formatCents(v);
	if (typeof v === 'string' && ISO_DAY.test(v)) return day(v);
	if (typeof v === 'string' && CLOCK.test(v)) return formatTime(clubInstant('2026-01-01', v));
	return String(v);
}

function plural(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}

/** Why a payment reminder sent no email, as the log reads it. */
const PAYMENT_REMINDER_REASONS: Record<string, string> = {
	undeliverable: 'account removed'
};

/** The one line a staffer reads for an audit entry. The actor and time render beside it. */
export function summarizeAuditEntry(entry: AuditEntry): string {
	switch (entry.action) {
		case 'reservation.cancelled_by_staff': {
			const d = entry.details;
			const head = `Cancelled the ${slot(d)} reservation`;
			return d.reason ? `${head}: “${d.reason}”` : head;
		}
		case 'reservation.comped': {
			const d = entry.details;
			return `Comped the ${slot(d)} reservation, waiving ${formatCents(d.waivedCents)}`;
		}
		case 'reservation.conflict_overridden': {
			const d = entry.details;
			const verb = d.kind === 'retime' ? 'Moved' : 'Booked';
			const over: string[] = [];
			if (d.conflictingReservationIds.length > 0) {
				over.push(plural(d.conflictingReservationIds.length, 'reservation'));
			}
			if (d.closureCount > 0) over.push(plural(d.closureCount, 'closure'));
			return `${verb} the ${slot(d)} reservation over ${over.join(' and ')}`;
		}
		case 'reservation.refunded': {
			const d = entry.details;
			const head = `Refunded the ${slot(d)} reservation`;
			const line = d.cancelled ? `${head} and cancelled it` : head;
			return d.reason ? `${line}: “${d.reason}”` : line;
		}
		case 'reservation.payment_reminder': {
			const d = entry.details;
			const head = `Day ${d.daysAfter} payment reminder for the ${slot(d)} reservation`;
			if (d.outcome === 'sent') return `${head}: sent`;
			const why = d.reason ? ` (${PAYMENT_REMINDER_REASONS[d.reason] ?? d.reason})` : '';
			return `${head}: ${d.outcome}${why}`;
		}
		case 'reservation.cleared_through_band': {
			const d = entry.details;
			return `Booked ${slot(d)}, cleared through ${d.groupName}: ${d.bandmateName} holds the clearance`;
		}
		case 'reservation.door_code_assigned':
			return `Door code assigned for the ${slot(entry.details)} reservation`;
		case 'reservation.door_code_cleared': {
			const why = entry.details.reason === 'ended' ? 'booking ended' : 'booking cancelled';
			return `Door code cleared for the ${slot(entry.details)} reservation: ${why}`;
		}
		case 'reservation.door_code_failed': {
			const what = entry.details.stage === 'issue' ? 'issue' : 'remove';
			return `The lock refused to ${what} the door code for the ${slot(entry.details)} reservation`;
		}
		case 'clearance.granted': {
			const d = entry.details;
			const until = d.expiresOn ? `, valid to ${day(d.expiresOn)}` : '';
			return `Granted ${d.certificationName} from ${day(d.grantedOn)}${until}`;
		}
		case 'clearance.revoked':
			return `Revoked ${entry.details.certificationName}: “${entry.details.reason}”`;
		case 'orientation.waived':
			return `Waived orientation: “${entry.details.reason}”`;
		case 'settings.changed': {
			const d = entry.details;
			const shown = d.changes.map((c) =>
				c.from === undefined && c.to === undefined
					? settingLabel(c.key)
					: `${settingLabel(c.key)} from ${settingValue(c.key, c.from)} to ${settingValue(c.key, c.to)}`
			);
			const redacted = (d.redacted ?? []).map(settingLabel);
			return `Changed ${[...shown, ...redacted].join('; ') || 'nothing'}`;
		}
		case 'event.visibility_changed':
			return `Changed visibility from ${entry.details.from} to ${entry.details.to}`;
		case 'contact.deleted':
			return 'Deleted the person';
		case 'organization.deleted':
			return 'Deleted the organization';
		case 'band.deactivated':
			return `Deactivated ${entry.details.bandName}`;
		case 'band.reactivated':
			return `Reactivated ${entry.details.bandName}`;
		case 'user.roles_changed': {
			const parts: string[] = [];
			const { added, removed } = entry.details;
			if (added.length) parts.push(`granted ${added.map(position).join(', ')}`);
			if (removed.length) parts.push(`removed ${removed.map(position).join(', ')}`);
			const line = parts.join('; ') || 'changed positions';
			return line.charAt(0).toUpperCase() + line.slice(1);
		}
		case 'user.profile_updated':
			return `Edited ${entry.details.fields.map((f) => FIELD_LABELS[f] ?? f).join(', ')}`;
		case 'user.deactivated': {
			const d = entry.details;
			const head = `Deactivated the account${d.bulk ? ' (bulk)' : ''}`;
			const took: string[] = [];
			if (d.reservationsCancelled > 0) took.push(plural(d.reservationsCancelled, 'reservation'));
			if (d.subscriptionCancelled) took.push('the membership');
			return took.length ? `${head} — cancelled ${took.join(' and ')}` : head;
		}
		case 'user.reactivated':
			return entry.details.subscription === 'lapsed'
				? 'Reactivated the account — membership had lapsed'
				: 'Reactivated the account';
		case 'user.purged':
			return entry.details.name === undefined
				? 'Permanently deleted an account (name and email removed after 24 months)'
				: `Permanently deleted ${entry.details.name} (${entry.details.email})`;
		case 'user.banned':
			return `Banned the account: “${entry.details.reason}”`;
		case 'user.unbanned':
			return 'Lifted the ban';
		case 'user.suspended':
			return `Suspended the account until ${dayOf(entry.details.endsAt)}: “${entry.details.reason}”`;
		case 'user.suspension_lifted':
			return entry.details.liftReason === 'term_lapsed'
				? 'Suspension ended at the end of its term'
				: entry.details.liftReason === 'appeal_granted'
					? 'Lifted the suspension on appeal'
					: 'Lifted the suspension';
		case 'blocklist.added':
			return 'Blocked the address from sign-up';
		case 'blocklist.removed':
			return 'Unblocked the address';
		case 'user.email_change_requested':
			return `Asked to change the login email to ${entry.details.email}`;
		case 'user.email_changed':
			return `Changed the login email from ${entry.details.previousEmail} to ${entry.details.newEmail}`;
		case 'user.impersonation_started':
			return 'Started viewing the app as this member';
		case 'user.impersonation_stopped':
			return 'Stopped viewing the app as this member';
		case 'user.impersonated_write':
			return `As this member: ${entry.details.method} ${entry.details.path} (${entry.details.status})`;
		case 'credits.adjusted': {
			const d = entry.details;
			const verb = d.delta < 0 ? 'Deducted' : 'Added';
			const [one, many] = CREDIT_UNITS[d.creditType];
			return `${verb} ${plural(Math.abs(d.delta), one, many)} (balance ${d.balanceAfter}): “${d.description}”`;
		}
		case 'capability.grants_changed': {
			const parts: string[] = [];
			if (entry.details.added.length) parts.push(`granted ${entry.details.added.join(', ')}`);
			if (entry.details.removed.length) parts.push(`removed ${entry.details.removed.join(', ')}`);
			if (entry.details.leadDays) {
				const { from, to } = entry.details.leadDays;
				parts.push(`days before the event ${from} → ${to}`);
			}
			const line = parts.join('; ') || 'saved grants unchanged';
			return line.charAt(0).toUpperCase() + line.slice(1);
		}
		case 'organization.merged':
			return `Merged ${entry.details.mergedName} into it`;
		case 'contact.merged':
			return entry.details.mergedName
				? `Merged ${entry.details.mergedName} into them`
				: 'Merged a duplicate person into them';
		case 'incident.deleted':
			return `Deleted after ${plural(entry.details.retentionYears, 'year')} (occurred ${dayOf(entry.details.occurredAt)})`;
		case 'incident.reopened':
			return entry.details.previousResolution
				? `Reopened it, setting aside “${entry.details.previousResolution}”`
				: 'Reopened it';
		case 'incident.retention_changed':
			return entry.details.retain
				? `Marked retain: “${entry.details.reason}”`
				: `Released the retention hold: “${entry.details.reason}”`;
		case 'ballot.elector_overridden': {
			const d = entry.details;
			const verb = d.include ? 'Added to' : 'Removed from';
			return `${verb} the roll for “${d.ballotTitle}”: “${d.reason}”`;
		}
		case 'group.roster_imported': {
			const d = entry.details;
			return `Imported a roster list: ${plural(d.added, 'member')} added, ${plural(d.invited, 'invitation')} sent`;
		}
		case 'production.status_changed':
			return `Moved the show from ${entry.details.from} to ${entry.details.to}`;
		case 'production.override':
			return `Moved the show from ${entry.details.from} to ${entry.details.to} over ${plural(entry.details.warnings.length, 'warning')}: “${entry.details.reason}”`;
		case 'production.reopened':
			return `Reopened the show from ${entry.details.from} to ${entry.details.to}: “${entry.details.reason}”`;
		case 'production.payout_recorded':
			return `Recorded a ${formatCents(entry.details.amountCents)} payout to ${entry.details.actName}`;
		case 'production.payout_undone':
			return `Undid the ${formatCents(entry.details.amountCents)} payout to ${entry.details.actName}`;
		case 'production.door_recounted': {
			const d = entry.details;
			return d.firstCents === d.secondCents
				? `Counted the door a second time: ${formatCents(d.secondCents)}, matching`
				: `Counted the door a second time: ${formatCents(d.secondCents)} against ${formatCents(d.firstCents)}`;
		}
		case 'production.till_count_removed': {
			const d = entry.details;
			return `Removed a ${formatCents(d.cashCents)} till count${d.counterName ? ` made by ${d.counterName}` : ''}`;
		}
		case 'event.emailed_beyond_visibility': {
			const d = entry.details;
			const verb = d.scheduled ? 'Scheduled' : 'Sent';
			return `${verb} “${d.subject}” to ${d.audiences.join(', ')}, beyond its ${d.visibility === 'group' ? 'group' : 'members'} visibility`;
		}
		case 'event.published_over_warnings':
			return `Published the event over ${plural(entry.details.warnings.length, 'warning')}: “${entry.details.reason}”`;
		case 'volunteer_hours.approved_over_return':
			return `Approved ${formatVolunteerHours(entry.details.minutes)} from ${day(entry.details.workedOn)} that had been returned: “${entry.details.reason}”`;
		case 'volunteer_hours.credit_shortfall':
			return `Kept ${plural(entry.details.credits, 'practice credit')} the member had already spent from volunteer hours on ${day(entry.details.workedOn)}`;
		case 'event.edited_while_cancelled': {
			const fields = entry.details.fields.map((f) => EVENT_FIELDS[f] ?? f);
			return fields.length
				? `Edited its ${fields.join(', ')} while cancelled`
				: 'Saved it while cancelled, changing nothing';
		}
		case 'work_order.created':
			return `Added the task “${entry.details.title}”`;
		case 'work_order.assigned': {
			const d = entry.details;
			const head = `Changed who answers it from ${MODE_LABELS[d.from]} to ${MODE_LABELS[d.to]}`;
			const off = d.calledOff ? `${head}, calling off ${d.calledOff}` : head;
			return d.cancelledSignups > 0
				? `${off}, taking ${plural(d.cancelledSignups, 'person', 'people')} off it`
				: off;
		}
		case 'work_order.member_assigned':
			return `Assigned ${entry.details.memberName}`;
		case 'work_order.assigned_over_warnings':
			return `Assigned ${entry.details.memberName} over ${plural(entry.details.warnings.length, 'warning')}: ${entry.details.warnings.join(' ')}`;
		case 'work_order.member_unassigned':
			return `Took ${entry.details.memberName} off it`;
		case 'work_order.rescheduled':
			return 'Changed when it happens or is due';
		case 'work_order.resolved': {
			const done = entry.details.override
				? `Marked done by hand: “${entry.details.reason ?? ''}”`
				: 'Marked done';
			const open = entry.details.openBlockers ?? 0;
			if (open === 0) return done;
			return open === 1
				? `${done}, while a task it waits on was open`
				: `${done}, while ${plural(open, 'task')} it waits on were open`;
		}
		case 'work_order.dependency_added':
			return `Set it to wait on ${entry.details.dependsOnLabel}`;
		case 'work_order.dependency_removed':
			return `Stopped it waiting on ${entry.details.dependsOnLabel}`;
		case 'work_order.reopened':
			return 'Reopened it';
		case 'work_order.cancelled':
			return 'Called it off';
		case 'work_order.moved':
			return 'Moved it to another section';
		case 'work_order.edited':
			return `Edited its ${entry.details.fields.map((f) => WORK_ORDER_FIELDS[f] ?? f).join(', ')}`;
		case 'work_order.member_invited':
			return `Asked ${entry.details.memberName} to do it`;
		case 'contractor_job.status_changed':
			return engagementLine(entry.details);
		case 'contractor_job.invoice_recorded': {
			const d = entry.details;
			const amount = d.costCents === null ? 'an invoice' : `a ${formatCents(d.costCents)} invoice`;
			return `Recorded ${amount} from ${d.contractorName}${d.invoiceRef ? ` (${d.invoiceRef})` : ''}`;
		}
		case 'contractor_job.reopened':
			return `Reopened ${entry.details.contractorName}'s engagement from ${contractorJobStatusLabels[entry.details.from].toLowerCase()}: “${entry.details.reason}”`;
		case 'purchase_order.reopened':
			return `Reopened the order from ${word(orderStatusLabels, entry.details.from)} to ${word(orderStatusLabels, entry.details.to)}: “${entry.details.reason}”`;
		case 'inventory_asset.reopened':
			return `Put the unit back in service from ${word(assetStatusLabels, entry.details.from)}: “${entry.details.reason}”`;
		case 'equipment_loan.checked_out_unscheduled':
			return `Checked out ${entry.details.equipmentName ?? 'a loan'} without scheduling it: “${entry.details.reason}”`;
		case 'equipment_loan.requested_without_clearance':
			return `Requested ${entry.details.equipmentName ?? 'a loan'}: ${entry.details.warnings.join(' ')}`;
		case 'kit_loan.checked_out_incomplete':
			return `Checked out ${entry.details.locationName} without ${entry.details.leftBehind.join(', ')}`;
		case 'kit_loan.returned_incomplete':
			return `Checked in ${entry.details.locationName} without ${entry.details.missing.join(', ')}`;
		case 'project.edited':
			return `Edited the project's ${entry.details.fields.map((f) => PROJECT_FIELDS[f] ?? f).join(', ')}`;
		case 'project.status_changed': {
			const d = entry.details;
			const head = `Moved the project from ${statusWord(d.from)} to ${statusWord(d.to)}`;
			return d.suggestionMoved ? `${head}, and its suggestion with it` : head;
		}
		case 'project.duty_list_applied': {
			const head = `Applied the template “${entry.details.dutyListName}”: ${plural(entry.details.tasks, 'task')} added`;
			const again = entry.details.reappliedReason;
			return again ? `${head}, again (${again})` : head;
		}
		case 'project.section_created':
			return `Added the section “${entry.details.name}”`;
		case 'project.section_renamed':
			return `Renamed the section “${entry.details.from}” to “${entry.details.to}”`;
		case 'project.section_deleted': {
			const d = entry.details;
			const head = `Deleted the section “${d.name}”`;
			return d.tasks > 0 ? `${head}, keeping its ${plural(d.tasks, 'task')}` : head;
		}
		case 'event.tickets_comped':
			return `Comped ${plural(entry.details.quantity, 'ticket')} for ${entry.details.attendeeName}`;
		case 'event.door_cash_sale':
			return `Took ${formatCents(entry.details.amountCents)} cash for ${plural(entry.details.quantity, 'ticket')}`;
		case 'music_purchase.refunded':
			return `Refunded a ${formatCents(entry.details.amountCents)} purchase of “${entry.details.releaseTitle}”`;
		case 'membership_gift.refunded':
			return `Refunded a ${formatCents(entry.details.amountCents)} membership gift from ${entry.details.gifterName}`;
		case 'expense.recorded':
			return `Recorded ${formatCents(entry.details.amountCents)} to ${entry.details.paidTo}${payerNote(entry.details.paidBy)}`;
		case 'expense.removed':
			return `Removed ${formatCents(entry.details.amountCents)} to ${entry.details.paidTo}${payerNote(entry.details.paidBy)}`;
		case 'expense.reimbursed':
			return `Recorded the ${formatCents(entry.details.amountCents)} for ${entry.details.paidTo} as reimbursed`;
		case 'expense.changed':
		case 'bill.changed':
			return `Changed ${entry.details.paidTo}: ${entry.details.changes.map(moneyChange).join('; ')}`;
		case 'bill.added':
			return `Added a monthly bill from ${entry.details.paidTo}${entry.details.amountCents === null ? '' : `, ${formatCents(entry.details.amountCents)}`}`;
		case 'bill.ended':
			return `Ended the monthly bill from ${entry.details.paidTo}`;
		case 'production.expense_reimbursed':
			return `Marked the ${formatCents(entry.details.amountCents)} expense “${entry.details.label}” reimbursed`;
		case 'production.expense_removed':
			return `Removed the ${formatCents(entry.details.amountCents)} expense “${entry.details.label}”`;
		case 'classified.visibility_changed':
		case 'suggestion.visibility_changed':
		case 'group.visibility_changed':
			return `Changed visibility from ${entry.details.from} to ${entry.details.to}`;
		case 'grant.deleted':
			return `Deleted the grant “${entry.details.title}”`;
		case 'sponsorship.deleted':
			return `Deleted the sponsorship “${entry.details.title}”`;
		case 'suggestion.merged': {
			const d = entry.details;
			return `Merged “${d.mergedTitle}” into it, moving ${plural(d.votesMoved, 'vote')}`;
		}
		case 'role.deleted':
			return 'Deleted the volunteer role';
		case 'clearance.deleted':
			return 'Deleted the clearance';
		case 'venue.deleted':
			return 'Deleted the venue';
		case 'closure.deleted': {
			const d = entry.details;
			return `Deleted the ${formatDateShort(new Date(d.startsAt))} closure: “${d.reason}”`;
		}
		case 'audience.subscriber_removed':
			return `Removed from the audience “${entry.details.audienceName}”`;
		case 'band.member_removed':
			return `Removed ${entry.details.memberName} from the band`;
		case 'gift.recorded': {
			const d = entry.details;
			return `Recorded a ${formatCents(d.valueCents)} gift given ${day(d.occurredOn)}: “${d.description}”`;
		}
		case 'media.restored': {
			const d = entry.details;
			const label = entry.subjectLabel ?? 'a deleted record';
			return d.replacedMediaId
				? `Restored a ${d.slot.replace('_', ' ')} on ${label}, replacing the current one`
				: `Restored a ${d.slot.replace('_', ' ')} on ${label}`;
		}
		case 'media.removed':
			return `Removed a ${entry.details.slot.replace('_', ' ')} from ${entry.subjectLabel ?? 'a deleted record'}`;
		case 'group.role_changed': {
			const d = entry.details;
			if (d.role === 'member') return `Removed ${d.memberName} as a chair`;
			return d.added
				? `Added ${d.memberName} to the roster as a chair`
				: `Made ${d.memberName} a chair`;
		}
	}
}

type EngagementMove = Extract<AuditEntry, { action: 'contractor_job.status_changed' }>['details'];

/** One engagement's step: asked, booked (or rebooked), and each way it can end. */
function engagementLine(d: EngagementMove): string {
	const who = d.contractorName;
	const when = d.scheduledFor ? ` for ${formatDateShort(new Date(d.scheduledFor))}` : '';
	if (d.from === null) return `Asked ${who} to do it`;
	switch (d.to) {
		case 'booked':
			return d.from === 'booked' ? `Rebooked ${who}${when}` : `Booked ${who}${when}`;
		case 'completed':
			return `${who} finished the work`;
		case 'cancelled':
			return `Cancelled ${who}'s engagement`;
		case 'declined':
			return `${who} declined`;
		case 'no_show':
			return `${who} did not show`;
		default:
			return `${who}: ${contractorJobStatusLabels[d.to].toLowerCase()}`;
	}
}

/** An audit entry as one row of a history feed. */
export function auditFeedItem(entry: AuditEntry): FeedItem {
	return {
		id: `audit:${entry.id}`,
		at: entry.createdAt,
		actorId: entry.actorUserId,
		actorName: entry.actorName,
		summary: summarizeAuditEntry(entry)
	};
}
