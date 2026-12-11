import { z } from 'zod';
import { historyArgs } from './_history';
import { listAuditFeed } from '#lib/server/audit/audit-feed.js';
import { listIncidentsFiledBy } from '#lib/server/incident/incident-service.js';
import {
	listAllArticles,
	listReadableArticles,
	resolveHelpReader
} from '#lib/server/help/help-service.js';
import { error, invalid, redirect } from '@sveltejs/kit';
import { query } from '$app/server';
import { command, form } from './_remote';
import { can, requireCapability, requireUser } from '#lib/server/authorization.js';
import {
	listRoleGrants,
	setRoleCapabilityGrants
} from '#lib/server/capability/capability-grant-service.js';
import { toEventRef } from '#lib/server/entity/refs.js';
import { getStaffLayout } from './layout.remote';
import { aboutWhere } from '#lib/server/task/related-tasks.js';
import { relatedSubjectTypes } from '#lib/utils/related-tasks.js';
import { requireProjectCommittee } from '#lib/server/group/group-context.js';
import {
	eventScope,
	shiftScope,
	signupScope,
	taskScope
} from '#lib/server/capability/record-scope.js';
import { getProjectById } from '#lib/server/project/project-service.js';
import { listSections } from '#lib/server/project/project-section-service.js';
import { moveTask, requireTaskInProject } from '#lib/server/project/project-task-service.js';
import {
	addDependency as addDependencyService,
	listDependencyOptions,
	listTaskDependencies,
	removeDependency as removeDependencyService
} from '#lib/server/volunteer/task-dependencies.js';
import { getProjectActivity } from './projects.remote';
import { getUserCredits } from './users.remote';
import { ACTIVITY_MAX, listActivity } from '#lib/server/project/project-activity.js';
import { loadWorkOrderView } from '#lib/server/volunteer/work-order-view.js';
import { practiceSpaceClearance } from '#lib/server/volunteer/practice-space-clearance.js';
import { getVolunteerProfile } from '#lib/server/volunteer/volunteer-profile-service.js';
import {
	listAllVolunteers,
	volunteerRosterFilters
} from '#lib/server/volunteer/volunteer-roster.js';
import { rosterEmails } from '#lib/server/roster/roster.js';
import { listInterestsForUser } from '#lib/server/volunteer/volunteer-interest-service.js';
import {
	getSignupForUser,
	listSignupsForUser
} from '#lib/server/volunteer/volunteer-signup-service.js';
import { mapDomainError } from '#lib/server/errors.js';
import { jsonArrayField } from '#lib/utils/zod-json.js';
import { suggestSkills } from '#lib/server/directory/directory-service.js';
import { listMyPrograms } from '#lib/server/group/group-service.js';
import { renderMarkdown } from '#lib/utils/markdown.js';
import {
	createVolunteerRole as createRoleService,
	updateVolunteerRole as updateRoleService,
	archiveVolunteerRole as archiveRoleService,
	restoreVolunteerRole as restoreRoleService,
	deleteVolunteerRole as deleteRoleService,
	listVolunteerRoles
} from '#lib/server/volunteer/volunteer-role-service.js';
import {
	submitHours,
	updateHourLog,
	withdrawHourLog,
	approveHourLog,
	approveHourLogs,
	rejectHourLog,
	listHourLogs,
	listUserHourLogs,
	getStatusCounts,
	getUserHourSummary,
	flagHourLogExceptions,
	type HourLogRow
} from '#lib/server/volunteer/hour-log-service.js';
import {
	getVolunteerTotals,
	getContributedValue,
	getHoursByMember,
	getHoursByGroup,
	getHoursByRole,
	getHoursByMonth
} from '#lib/server/volunteer/volunteer-report-service.js';
import {
	getInterestsForUser,
	setInterests,
	listInterestedMembers,
	countInterestsByRole
} from '#lib/server/volunteer/volunteer-interest-service.js';
import {
	completeVolunteerOnboarding,
	updateVolunteerProfile as updateProfileService,
	setAvailability,
	approveMinorVolunteer,
	getVolunteerOnboarding,
	listBlockedVolunteers,
	listVolunteers,
	stageOf,
	type OnboardingStage
} from '#lib/server/volunteer/volunteer-profile-service.js';
import {
	createCertification as createCertificationService,
	updateCertification as updateCertificationService,
	archiveCertification as archiveCertificationService,
	restoreCertification as restoreCertificationService,
	deleteCertification as deleteCertificationService,
	listCertifications,
	getRequirementsForRole,
	getRequirementsForRoles,
	setRoleRequirements
} from '#lib/server/volunteer/volunteer-certification-service.js';
import {
	listWorkTasks,
	setWorkTaskDoneAsAssignee
} from '#lib/server/volunteer/duty-list-service.js';
import { listTasksWithEndedShifts } from '#lib/server/volunteer/ended-shifts.js';
import {
	assignToTask as assignToTaskService,
	getTaskChecklist,
	handBackTask as handBackTaskService,
	listAssignedTasksForUser,
	markTaskDone,
	setTaskChecklistItemDone,
	takeTask as takeTaskService,
	unassignFromTask as unassignFromTaskService
} from '#lib/server/volunteer/assignee-service.js';
import { explainTaskAct, requireActOnTask, waitsOnTask } from '#lib/server/task/can-act.js';
import {
	setTaskPosition as setTaskPositionService,
	taskPositionChoices
} from '#lib/server/task/task-position.js';
import { getById } from '#lib/server/event/event-service.js';
import {
	checkIn as checkInTicketService,
	findOtherShowForCode,
	getEventTickets,
	getTicketById,
	getTicketsSold
} from '#lib/server/ticket/ticket-service.js';
import { doorListTickets } from '#lib/server/ticket/door-list.js';
import {
	createShift as createShiftService,
	copyShiftForward as copyShiftForwardService,
	editShift as editShiftService,
	editTask as editTaskService,
	cancelOneShift as cancelOneShiftService,
	cancelShift as cancelTaskService,
	listShifts,
	countUnfilledByRole,
	listOpenShiftsForMember,
	getShiftById,
	getShiftDetail,
	workOrderProjectId,
	createWorkOrder as createWorkOrderService,
	openShift as openShiftService,
	workOrderIdOfShift,
	getWorkOrderById,
	resolveWorkOrder as resolveWorkOrderService,
	listWorkOrders
} from '#lib/server/volunteer/work-order-service.js';
import { listContractors } from '#lib/server/contractor/contractor-service.js';
import {
	claimShift as claimShiftService,
	cancelSignup as cancelSignupService,
	releaseSignup as releaseSignupService,
	confirmSignup as confirmSignupService,
	markNoShow as markNoShowService,
	notifySignupsOfCancellation as notifySignupsOfCancellationService,
	markSignupNotified as markSignupNotifiedService,
	listShiftCandidates,
	inviteToShift as inviteToShiftService,
	acceptInvitation as acceptInvitationService,
	declineInvitation as declineInvitationService,
	listInvitationsForUser,
	availabilityConflictsWithDay,
	listClaimants,
	listOutstandingClaims,
	listUnloggedCompletions,
	SignupNotFoundError
} from '#lib/server/volunteer/volunteer-signup-service.js';
import {
	submitFeedback as submitFeedbackService,
	getFeedbackContext,
	summarizeFeedbackByRole
} from '#lib/server/volunteer/volunteer-feedback-service.js';
import {
	grantCertification as grantCertificationService,
	revokeCertification as revokeCertificationService,
	listForUser as listCertificationsForUser,
	clearancesToRenew,
	listHeldForGate,
	listHeldForGateMany,
	missingFrom,
	wasHeldOn,
	listLapsingBeforeRosteredShift
} from '#lib/server/volunteer/member-certification-service.js';
import {
	listCrewMates,
	listTrainingShifts,
	setSupervisingSignup
} from '#lib/server/volunteer/training-service.js';
import {
	volunteerHourStatuses,
	volunteerProfileStatuses,
	volunteerRoleGroups,
	DEFAULT_TIMEZONE,
	CERT_EXPIRY_WARNING_DAYS,
	CERT_DESCRIPTION_MAX,
	CERT_NAME_MAX,
	CERT_NOTES_MAX,
	CERT_REFERENCE_MAX,
	CERT_REVOKED_REASON_MAX,
	VOLUNTEER_SHIFT_NOTES_MAX,
	VOLUNTEER_SHIFT_TITLE_MAX,
	SHIFT_FEEDBACK_COMMENT_MAX,
	VOLUNTEER_AVAILABILITY_MAX,
	VOLUNTEER_DESCRIPTION_MAX,
	VOLUNTEER_MAX_INTERESTS,
	VOLUNTEER_NAME_MAX,
	VOLUNTEER_REVIEW_NOTES_MAX,
	VOLUNTEER_ROLE_DESCRIPTION_MAX,
	VOLUNTEER_ROLE_NAME_MAX,
	ROLE_GRANT_LEAD_DAYS_MAX,
	type Capability
} from '#lib/config.js';
import type { VolunteerHourStatus } from '#lib/server/db/schema/volunteer.js';
import { clubInstant } from '#lib/utils/format.js';
import { unaudited, writesAudit } from '#lib/server/audit/declared.js';
import { isMarketDay } from '#lib/server/market/market-service.js';

// Hours come off the form as a decimal (0.25 steps) and are stored as integer
// minutes. One place does the conversion so the two can't drift.
function hoursToMinutes(hours: string | number): number {
	const parsed = typeof hours === 'number' ? hours : parseFloat(hours);
	if (!Number.isFinite(parsed)) error(400, 'Enter how long you worked');
	return Math.round(parsed * 60);
}

function asStatus(raw: string | undefined): VolunteerHourStatus | undefined {
	return volunteerHourStatuses.includes(raw as VolunteerHourStatus)
		? (raw as VolunteerHourStatus)
		: undefined;
}

// ---------------------------------------------------------------------------
// Queries — Staff
// ---------------------------------------------------------------------------
// Staff functions guard with a volunteer.* capability and deliberately do NOT
// check the feature flag: flags gate the member, band and public surfaces only, so staff
// can set up roles and work the queue before volunteering is switched on for
// everyone — and keep administering it if it is switched back off (#171).
// The member functions below do check it.

const staffLogFilters = z.object({
	status: z.string().optional(),
	volunteerRoleId: z.string().optional(),
	search: z.string().optional(),
	from: z.string().optional(),
	to: z.string().optional(),
	page: z.number().optional()
});

export const getStaffVolunteerLogs = query(staffLogFilters, async (f) => {
	await requireCapability('volunteer.read');
	const result = await listHourLogs(
		{
			status: asStatus(f.status),
			volunteerRoleId: f.volunteerRoleId || undefined,
			search: f.search || undefined,
			from: f.from || undefined,
			to: f.to || undefined
		},
		{ page: f.page ?? 1, pageSize: 50 }
	);

	return { ...result, rows: await withExceptions(result.rows) };
});

/**
 * Each row with the reasons it needed (or would need) a staff look.
 *
 * Advisory: none of them blocks approval — refusing hours would not undo the
 * work, only lose the record. Flagged for the rows in view, so the cost is one
 * extra pair of queries per page load.
 */
async function withExceptions<T extends HourLogRow>(rows: T[]) {
	const flags = await flagHourLogExceptions(
		rows.map((r) => ({
			id: r.id,
			userId: r.userId,
			volunteerRoleId: r.volunteerRoleId,
			workedOn: r.workedOn,
			minutes: r.minutes,
			roleIsSpecialized: r.roleIsSpecialized
		}))
	);
	return rows.map((r) => ({ ...r, exceptions: flags.get(r.id) ?? [] }));
}

export const getVolunteerStatusCounts = query(async () => {
	await requireCapability('volunteer.read');
	return getStatusCounts();
});

/**
 * Staff view of the role list — includes archived roles, and each role's
 * required certifications, interest count, and count of upcoming shifts still
 * short of capacity, so the table can render them without a query per row.
 */
/**
 * The role list with its usage counts, as a plain function.
 *
 * Two queries want it — the argless one below, which the role dropdowns read
 * directly, and Setup's page query. A query calling another query is
 * composition, and `custom/refresh-the-composed-query` is right to refuse it:
 * every existing `getVolunteerRoles().refresh()` would then repaint nothing for
 * whoever reads the wrapper. Sharing the loader instead leaves both queries
 * independent, so each refreshes on its own terms.
 */
async function loadVolunteerRoles() {
	const roles = await listVolunteerRoles({ includeInactive: true });
	const [requirements, interestCounts, unfilled] = await Promise.all([
		getRequirementsForRoles(roles.map((r) => r.id)),
		countInterestsByRole(),
		countUnfilledByRole()
	]);

	const interested = new Map(interestCounts.map((c) => [c.roleId, c.interested]));

	return roles.map((r) => ({
		...r,
		requiredCertifications: requirements.get(r.id) ?? [],
		interested: interested.get(r.id) ?? 0,
		unfilled: unfilled.get(r.id) ?? 0
	}));
}

export const getVolunteerRoles = query(async () => {
	await requireCapability('volunteer.read');
	return loadVolunteerRoles();
});

/**
 * One role, for its detail page.
 *
 * Reuses the list rather than adding a per-role query: it is the only thing that
 * carries `logCount`, and a dozen rows is cheaper to filter than a second SQL
 * path is to maintain. Requirements stay out of here — the page reads them from
 * `getRoleRequirements`, which `setRoleCertifications` already refreshes.
 */
export const getVolunteerRoleDetail = query(z.string(), async (id) => {
	await requireCapability('volunteer.read');
	const role = (await listVolunteerRoles({ includeInactive: true })).find((r) => r.id === id);
	if (!role) error(404, 'Role not found');
	return role;
});

const interestFilters = z.object({
	volunteerRoleId: z.string().optional(),
	search: z.string().optional(),
	page: z.number().optional(),
	/**
	 * The date readiness is judged against, ISO. Omitted means today.
	 *
	 * A clearance covers a date, not a person: the spec is explicit that "a card that
	 * lapses next week does not cover a shift the week after", and `getOpenShifts` has
	 * always passed the shift's own date. This list did not, so a role page asked about a
	 * shift three weeks out was answering about today
	 * (docs/reports/volunteer-workflow-findings.md#a7). Callers with a shift in scope pass
	 * its start; the role page, which has no one shift in mind, does not.
	 */
	asOf: z.string().optional()
});

/**
 * Who has said they'd help, and with what.
 *
 * Filtered to one role, each member also carries what they'd still need before
 * they could claim a shift for it — the difference between twelve names and the
 * three a coordinator can actually roster. Two extra queries for the whole page
 * (the role's requirements, then everyone's certification rows) rather than the
 * two per member `missingRequirements` would cost; the same shape `getOpenShifts`
 * uses for the member shift board.
 */
export const getInterestedVolunteers = query(interestFilters, async (f) => {
	await requireCapability('volunteer.read');

	const roleId = f.volunteerRoleId || undefined;
	const result = await listInterestedMembers(
		{ roleId, search: f.search || undefined },
		{ page: f.page ?? 1, pageSize: 50 }
	);

	if (!roleId || result.rows.length === 0) {
		return { ...result, rows: result.rows.map((m) => ({ ...m, missing: [] })), gated: false };
	}

	const required = await getRequirementsForRole(roleId);
	if (required.length === 0) {
		// `gated: false` so the page can drop the readiness column outright — a role
		// that needs no clearance shouldn't grow a row of meaningless ticks.
		return { ...result, rows: result.rows.map((m) => ({ ...m, missing: [] })), gated: false };
	}

	const held = await listHeldForGateMany(result.rows.map((m) => m.userId));
	const at = f.asOf ? new Date(f.asOf) : new Date();

	return {
		...result,
		gated: true,
		rows: result.rows.map((m) => ({
			...m,
			missing: missingFrom(required, held.get(m.userId) ?? [], at)
		}))
	};
});

const WEEKDAYS: string[] = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * "Who to ask" — the candidate column beside a shift's roster.
 *
 * The list used to live on the role's own page, one navigation away from the
 * shift you were filling, and could only answer "who ticked this role" because
 * it was anchored on the interest table
 * (docs/reports/volunteer-workflow-findings.md#a5). Three scopes now, and the
 * flags are resolved here rather than in the component so the priority order is
 * one thing in one place.
 *
 * Every clearance judgement is made **as of the shift's date**, never today.
 */
export const getShiftCandidates = query(
	z.object({
		workOrderId: z.string().min(1),
		/** The shift people are asked onto; absent, Add assigns the task. */
		shiftId: z.string().optional(),
		scope: z.enum(['interested', 'worked', 'all']).default('interested'),
		search: z.string().optional()
	}),
	async (f) => {
		await requireCapability('volunteer.read');

		const task = await getShiftDetail(f.workOrderId);
		// No role, no candidates: nobody can be put on it until it has one.
		if (!task?.volunteerRoleId) return { gated: false, rows: [] };
		// A shift named by the client counts only when it is on this task.
		const target = f.shiftId ? await getShiftById(f.shiftId) : null;
		const shift =
			target && target.workOrderId === task.id
				? { ...task, shiftId: target.id, startsAt: target.startsAt }
				: { ...task, shiftId: null, startsAt: null };

		const [candidates, required] = await Promise.all([
			listShiftCandidates(
				{ workOrderId: task.id, shiftId: shift.shiftId },
				task.volunteerRoleId,
				f.scope,
				f.search || undefined
			),
			getRequirementsForRole(task.volunteerRoleId)
		]);

		const held = await listHeldForGateMany(candidates.map((c) => c.userId));

		// As of the shift when there is one, as of today when there is not — the
		// same fallback `claimShift` makes on the server. An unscheduled work order
		// has no window until somebody books one, and a clearance question still
		// has to have an answer.
		const at = shift.startsAt ?? new Date();

		// The shift's own weekday, in club time — a shift at 10pm Pacific is
		// already tomorrow in UTC, and asking somebody about the wrong day is
		// worse than not asking. `-1` for unscheduled work: no day to clash with,
		// so `availabilityConflictsWithDay` can never flag one.
		const shiftDay = shift.startsAt
			? WEEKDAYS.indexOf(
					new Intl.DateTimeFormat('en-US', {
						timeZone: DEFAULT_TIMEZONE,
						weekday: 'short'
					}).format(shift.startsAt)
				)
			: -1;

		// Valid on the day, but not for much longer after it. A clearance that has
		// already lapsed by the shift date is not "lapsing" — it is missing, and
		// the Blocked flag above says so.
		const lapseCutoff = new Date(at.getTime() + CERT_EXPIRY_WARNING_DAYS * 86_400_000);

		return {
			gated: required.length > 0,
			rows: candidates.map((c) => {
				const rows = held.get(c.userId) ?? [];
				const missing = missingFrom(required, rows, at);

				const live = required.filter((req) =>
					rows.some((h) => h.certificationId === req.id && wasHeldOn(h, at))
				);
				const lapsing = live.filter((req) =>
					rows.some(
						(h) =>
							h.certificationId === req.id &&
							wasHeldOn(h, at) &&
							h.expiresAt !== null &&
							h.expiresAt <= lapseCutoff
					)
				);

				return {
					...c,
					missing,
					lapsing: lapsing.map((r) => r.name),
					cleared: live.map((r) => r.name),
					dayMismatch: availabilityConflictsWithDay(c.availability, shiftDay)
				};
			})
		};
	}
);

/** "Copy emails" on the volunteers roster: every match, not just this page. */
export const getStaffVolunteerEmails = query(volunteerRosterFilters, async (f) => {
	await requireCapability('volunteer.read');
	return rosterEmails(await listAllVolunteers(f));
});

const volunteerListFilters = z.object({
	search: z.string().optional(),
	volunteerRoleId: z.string().optional(),
	status: z.enum(volunteerProfileStatuses).optional(),
	certificationId: z.string().optional(),
	/** Only people whose clearance lapses before a shift they are on. */
	lapsing: z.boolean().optional(),
	page: z.number().optional()
});

/**
 * The volunteers index — everyone who signed up, rather than everyone who
 * ticked a role.
 *
 * The people-side counterpart to `getInterestedVolunteers`, which answers "who
 * wants this role" for one role's detail page. This one answers "who are our
 * volunteers", so it is keyed on the profile and a member with no interests is
 * a row rather than an omission.
 */
export const getStaffVolunteers = query(volunteerListFilters, async (f) => {
	await requireCapability('volunteer.read');

	// `listVolunteers` answers "who are our volunteers". The row also has to
	// answer "and what, if anything, do I do about this one" — a claim of theirs
	// nobody has confirmed, or a clearance about to lapse. Both already exist as
	// whole-queue reads for the Today worklist, so this indexes those by member
	// rather than growing two more correlated subqueries onto a paginated list.
	//
	// One action per row, not three: a row offering Confirm, Chase and Log Hours
	// at once is a row that has not decided what it is for.
	// Read first when it narrows the roster; it is one query either way.
	const lapsing = await listLapsingBeforeRosteredShift();
	const [roster, claims, minors] = await Promise.all([
		listVolunteers(
			{
				roleId: f.volunteerRoleId || undefined,
				search: f.search || undefined,
				status: f.status,
				certificationId: f.certificationId || undefined,
				userIds: f.lapsing ? [...new Set(lapsing.map((l) => l.userId))] : undefined
			},
			{ page: f.page ?? 1, pageSize: 50 }
		),
		listOutstandingClaims(),
		// The "N awaiting sign-off" count, which has to read whatever the filters
		// say; a second query beside this one is the fan-out the lint rule refuses.
		listBlockedVolunteers()
	]);

	const claimByUser = new Map(claims.map((c) => [c.userId, c]));
	const lapseByUser = new Map(lapsing.map((l) => [l.userId, l]));

	return {
		...roster,
		minorsWaiting: minors.length,
		lapsingPeople: new Set(lapsing.map((l) => l.userId)).size,
		rows: roster.rows.map((r) => ({
			...r,
			claim: claimByUser.get(r.userId) ?? null,
			lapse: lapseByUser.get(r.userId) ?? null
		}))
	};
});

/** Staff clearing a minor to volunteer. Leaves `isAdult` alone — see the service. */
export const approveVolunteerSignup = form(
	z.object({ userId: z.string().min(1) }),
	async (data) => {
		const staff = await requireCapability('volunteer.manageRoster');

		try {
			await approveMinorVolunteer(data.userId, staff.id);
		} catch (err) {
			mapDomainError(err);
		}

		// The sidebar badge counts it. The roster is arg-keyed, so the people page
		// refreshes its own.
		await getStaffLayout().refresh();
		return { success: true };
	}
);

const reportRange = z.object({
	from: z.string().optional(),
	to: z.string().optional()
});

export const getVolunteerReport = query(reportRange, async (range) => {
	await requireCapability('volunteer.report');

	const [totals, contributed, byRole, byMonth] = await Promise.all([
		getVolunteerTotals(range),
		getContributedValue(range),
		getHoursByRole(range),
		getHoursByMonth(range)
	]);

	return { totals, contributed, byRole, byMonth };
});

export const getVolunteerReportByMember = query(
	reportRange.extend({ page: z.number().optional() }),
	async (r) => {
		await requireCapability('volunteer.report');
		return getHoursByMember({ from: r.from, to: r.to }, { page: r.page ?? 1, pageSize: 50 });
	}
);

// ---------------------------------------------------------------------------
// Queries — Member
// ---------------------------------------------------------------------------

/**
 * Member view of the role list — live roles only, with job descriptions.
 *
 * The description is authored as markdown and rendered here rather than in the
 * component: `sanitizeBio` only sanitizes HTML, so passing markdown through it
 * left `**bold**` on the page as literal asterisks. Rendering server-side also
 * keeps `marked` and `xss` out of the client bundle.
 */
export const getActiveVolunteerRoles = query(async () => {
	requireUser();
	const roles = await listVolunteerRoles();
	return roles.map((r) => ({
		id: r.id,
		name: r.name,
		group: r.group,
		descriptionHtml: r.description ? renderMarkdown(r.description) : null
	}));
});

/** Role ids the member has ticked, for rendering their own interest form. */
export const getMyVolunteerInterests = query(async () => {
	const currentUser = requireUser();
	return getInterestsForUser(currentUser.id);
});

export const getMyVolunteerHours = query(async () => {
	const currentUser = requireUser();
	return listUserHourLogs(currentUser.id);
});

export const getMyVolunteerSummary = query(async () => {
	const currentUser = requireUser();
	return getUserHourSummary(currentUser.id);
});

// ---------------------------------------------------------------------------
// Onboarding — queries and gates
// ---------------------------------------------------------------------------
// Before anybody claims a shift we need their name and, above all, whether they
// are 18 or older. The gate is three routes, and each one is guarded by its own
// query throwing a redirect — the pattern getMemberLayout uses, since this app
// has no +layout.server.ts anywhere.
//
// `getMyVolunteerOnboarding` is deliberately NOT one of them. Every gated route
// needs the same data, so if the shared query redirected, /member/volunteer/start
// would bounce itself in a loop. It stays pure; the gates wrap it.
// ---------------------------------------------------------------------------

/** Split a display name for prefill. A guess, and the fields are editable. */
function splitName(name: string): { firstName: string; lastName: string } {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return { firstName: '', lastName: '' };
	const [first, ...rest] = parts;
	return { firstName: first, lastName: rest.join(' ') };
}

async function loadOnboarding() {
	const currentUser = requireUser();
	let loaded: Awaited<ReturnType<typeof getVolunteerOnboarding>>;
	try {
		loaded = await getVolunteerOnboarding(currentUser.id);
	} catch (err) {
		mapDomainError(err);
	}
	const { profile, account } = loaded;
	const fallback = splitName(account.name);

	return {
		stage: stageOf(profile),
		firstName: profile?.firstName ?? fallback.firstName,
		lastName: profile?.lastName ?? fallback.lastName,
		availability: profile?.availability ?? '',
		// The login address. Shown so they can check it, changed elsewhere.
		email: account.email,
		pronouns: account.pronouns ?? '',
		phone: account.phone ?? ''
	};
}

export const getMyVolunteerOnboarding = query(loadOnboarding);

/**
 * Send a member to wherever they actually belong in the flow. `allow` is the set
 * of stages the calling route is for; anything else redirects.
 */
function gate(stage: OnboardingStage, allow: OnboardingStage[]): void {
	if (allow.includes(stage)) return;
	if (stage === 'none') redirect(302, '/member/volunteer/start');
	if (stage === 'blocked') redirect(302, '/member/volunteer/blocked');
	redirect(302, '/member/volunteer');
}

export const getVolunteerStartStep = query(async () => {
	const data = await loadOnboarding();
	gate(data.stage, ['none']);
	return data;
});

export const getVolunteerInterestsStep = query(async () => {
	const data = await loadOnboarding();
	gate(data.stage, ['active']);
	return data;
});

export const getVolunteerBlockedNotice = query(async () => {
	const data = await loadOnboarding();
	gate(data.stage, ['blocked']);
	return data;
});

/** The volunteering pages' gate, and the contact info the profile edits. */
export const getMyVolunteerAccess = query(async () => {
	const data = await loadOnboarding();
	gate(data.stage, ['active']);
	return data;
});

// ---------------------------------------------------------------------------
// Onboarding — forms
// ---------------------------------------------------------------------------

const profileFieldsSchema = z.object({
	firstName: z
		.string()
		.min(1, 'Enter your first name')
		.max(VOLUNTEER_NAME_MAX, `Keep this under ${VOLUNTEER_NAME_MAX} characters`),
	lastName: z
		.string()
		.min(1, 'Enter your last name')
		.max(VOLUNTEER_NAME_MAX, `Keep this under ${VOLUNTEER_NAME_MAX} characters`),
	pronouns: z.string().max(50, 'Keep pronouns under 50 characters').optional().default(''),
	phone: z.string().max(30, 'Keep this under 30 characters').optional().default('')
});

/**
 * The age answer is a two-value select, never a checkbox.
 *
 * FormField gives a checkbox a `b:` name prefix, and an unticked box submits
 * nothing at all — so "I am under 18" and "I did not answer" arrive identically.
 * Whichever way the default fell, it would either block every adult or unblock
 * every minor.
 */
const onboardingSchema = profileFieldsSchema.extend({
	// Required here and optional on the edit form, deliberately. Shift-day
	// contact is the reason the field exists, so signing up without one leaves a
	// coordinator with no way to reach somebody who is on tonight — but making
	// it required on the *edit* form would lock every existing member out of
	// their own profile until they supplied one.
	phone: z
		.string()
		.min(1, 'We need a number for shift-day contact')
		.max(30, 'Keep this under 30 characters'),
	isAdult: z.enum(['yes', 'no'], { message: 'Let us know whether you are 18 or older' })
});

export const startVolunteerOnboarding = form(onboardingSchema, async (data) => {
	const currentUser = requireUser();

	let status: string;
	try {
		const profile = await completeVolunteerOnboarding(currentUser.id, {
			firstName: data.firstName,
			lastName: data.lastName,
			isAdult: data.isAdult === 'yes',
			pronouns: data.pronouns,
			phone: data.phone
		});
		status = profile.status;
	} catch (err) {
		mapDomainError(err);
	}

	// Before the redirect, which throws.
	await getMyVolunteerOnboarding().refresh();

	redirect(303, status === 'blocked' ? '/member/volunteer/blocked' : '/member/volunteer/interests');
});

/** Profile's Contact info section. No `isAdult` — see updateVolunteerProfile in the service. */
export const updateVolunteerProfile = form(profileFieldsSchema, async (data) => {
	const currentUser = requireUser();

	try {
		await updateProfileService(currentUser.id, data);
	} catch (err) {
		mapDomainError(err);
	}

	await Promise.all([
		getMyVolunteerOnboarding().refresh(),
		getMemberVolunteerProfilePage().refresh()
	]);
	return { success: true };
});

// ---------------------------------------------------------------------------
// Forms — Hour logs (member)
// ---------------------------------------------------------------------------

// Messages are supplied on every user-facing rule: the field-level zod error is
// what the form renders, and the default reads "Too small: expected string to
// have >=1 characters".
const hoursFormSchema = z.object({
	volunteerRoleId: z.string().min(1, 'Pick what you helped with'),
	// Which committee or club, where the work was for one. Blank means CMC at
	// large, which is most volunteering.
	groupId: z.string().optional(),
	// Present when the log comes from a completed shift's pre-fill; staff see
	// those marked as scheduled in the queue and can approve with less scrutiny.
	shiftId: z.string().optional(),
	// The task the time went to, for work logged after the fact. Ignored beside a shift.
	workOrderId: z.string().optional(),
	workedOn: z.string().min(1, 'Pick the date you worked'),
	hours: z.string().min(1, 'Enter how long you worked'),
	description: z
		.string()
		.min(1, 'Describe what you worked on')
		.max(VOLUNTEER_DESCRIPTION_MAX, `Keep this under ${VOLUNTEER_DESCRIPTION_MAX} characters`)
});

export const submitVolunteerHours = form(hoursFormSchema, async (data) => {
	const currentUser = requireUser();

	try {
		await submitHours(currentUser.id, {
			volunteerRoleId: data.volunteerRoleId,
			groupId: data.groupId || null,
			workedOn: data.workedOn,
			minutes: hoursToMinutes(data.hours),
			description: data.description,
			shiftId: data.shiftId || null,
			workOrderId: data.workOrderId || null
		});
	} catch (err) {
		mapDomainError(err);
	}

	await refreshMemberViews();
	return { success: true };
});

/**
 * Save the member's whole interest set.
 *
 * The checkbox group posts nothing at all when every box is unchecked, so
 * `roleIds` defaults to an empty array rather than failing validation — clearing
 * the list is a legitimate thing to want, and a form that silently refused to
 * would be worse than one that never offered the boxes.
 */
export const saveVolunteerInterests = form(
	z.object({
		roleIds: z.array(z.string().min(1)).max(VOLUNTEER_MAX_INTERESTS).default([]),
		availability: z
			.string()
			.max(VOLUNTEER_AVAILABILITY_MAX, `Keep this under ${VOLUNTEER_AVAILABILITY_MAX} characters`)
			.optional()
			.default('')
	}),
	async (data) => {
		const currentUser = requireUser();

		try {
			await setInterests(currentUser.id, data.roleIds);
			// Availability lives on the profile, not the join table — it describes the
			// person, not the role. Same form, two services.
			await setAvailability(currentUser.id, data.availability || null);
		} catch (err) {
			mapDomainError(err);
		}

		// Every page that reads the interests: the dashboard orders by them, and the
		// onboarding step and the profile both render this form.
		await Promise.all([
			getMemberVolunteerPage().refresh(),
			getVolunteerInterestsPage().refresh(),
			getMemberVolunteerProfilePage().refresh()
		]);
		// No redirect: only the onboarding step navigates, and it does that itself.
		return { success: true };
	}
);

export const editVolunteerHours = form(
	hoursFormSchema.extend({ id: z.string().min(1) }),
	async (data) => {
		const currentUser = requireUser();

		try {
			await updateHourLog(data.id, currentUser.id, {
				volunteerRoleId: data.volunteerRoleId,
				workedOn: data.workedOn,
				minutes: hoursToMinutes(data.hours),
				description: data.description
			});
		} catch (err) {
			mapDomainError(err);
		}

		await refreshMemberViews();
		return { success: true };
	}
);

export const withdrawVolunteerHours = form(z.object({ id: z.string().min(1) }), async (data) => {
	const currentUser = requireUser();

	try {
		await withdrawHourLog(data.id, currentUser.id);
	} catch (err) {
		mapDomainError(err);
	}

	await refreshMemberViews();
	return { success: true };
});

// ---------------------------------------------------------------------------
// Forms — Review (staff)
// ---------------------------------------------------------------------------

export const approveVolunteerHours = form(
	z.object({
		id: z.string().min(1),
		notes: z.string().max(VOLUNTEER_REVIEW_NOTES_MAX).optional(),
		/** Approving a returned log: the override's reason, for the audit log only. */
		reason: z.string().trim().max(1000).optional(),
		/** The work order page it was approved from, to put back in sync. Not read by the service. */
		shiftId: z.string().min(1).optional()
	}),
	async (data) => {
		const staff = await requireCapability('volunteer.reviewHours');

		let memberId: string | undefined;
		try {
			memberId = (await approveHourLog(data.id, staff.id, data.notes, { reason: data.reason }))
				.userId;
		} catch (err) {
			mapDomainError(err);
		}

		await Promise.all([
			refreshStaffQueue(),
			// Approval earns the member practice hours: their balance on staff screens moved.
			...(memberId ? [getUserCredits(memberId).refresh()] : []),
			...(data.shiftId ? [refreshWorkOrderPage(data.shiftId)] : [])
		]);
		return { success: true };
	}
);

/**
 * Approve a whole selection at once.
 *
 * The ids travel as one JSON string and are parsed inside the handler: a
 * `.transform()` in a `form()` schema breaks the `fields` inference `<Form>`
 * relies on, so malformed input is a 422 here rather than a 500 there.
 *
 * The result carries `skipped` because a partial approval is the normal case —
 * a row somebody else reviewed between the page load and the click is not a
 * failure of the batch.
 */
export const approveVolunteerHoursBulk = form(
	z.object({
		ids: z.string().min(1),
		notes: z.string().max(VOLUNTEER_REVIEW_NOTES_MAX).optional()
	}),
	async (data) => {
		const staff = await requireCapability('volunteer.reviewHours');

		let ids: string[];
		try {
			const parsed: unknown = JSON.parse(data.ids);
			if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string')) throw new Error();
			ids = parsed;
		} catch {
			return { success: false, message: 'That selection could not be read.' };
		}

		try {
			const result = await approveHourLogs(ids, staff.id, data.notes);
			await Promise.all([
				refreshStaffQueue(),
				...result.userIds.map((id) => getUserCredits(id).refresh())
			]);
			return { success: true, ...result };
		} catch (err) {
			mapDomainError(err);
			throw err;
		}
	}
);

/**
 * Record hours on a member's behalf.
 *
 * The missing half of the loop (docs/reports/volunteer-workflow-findings.md#b1): the help
 * article and the service's own backdate error both tell members to "ask staff to add
 * anything older", and until now staff could not add anything at all. Every report figure
 * reads approved logs, so without this the hours the board is given are only the hours of
 * volunteers who use the web app.
 *
 * `enteredByUserId` is what changes the rules — the backdate window lifts and the row lands
 * approved, stamped with the staffer. See `submitHours` for why.
 */
export const logHoursForMember = form(
	hoursFormSchema.extend({ userId: z.string().min(1, 'Pick a member') }),
	async (data) => {
		const staff = await requireCapability('volunteer.reviewHours');

		try {
			await submitHours(
				data.userId,
				{
					volunteerRoleId: data.volunteerRoleId,
					workedOn: data.workedOn,
					minutes: hoursToMinutes(data.hours),
					description: data.description,
					shiftId: data.shiftId || null,
					workOrderId: data.workOrderId || null
				},
				{ enteredByUserId: staff.id }
			);
		} catch (err) {
			mapDomainError(err);
		}

		// Approved on entry, so the pending count does not move; the hours table and
		// the report can, and `refreshStaffQueue` covers them.
		await refreshStaffQueue();
		return { success: true };
	}
);

export const rejectVolunteerHours = form(
	z.object({
		id: z.string().min(1),
		notes: z
			.string()
			.min(1, 'Give the member a reason so they can correct and resubmit')
			.max(VOLUNTEER_REVIEW_NOTES_MAX, `Keep this under ${VOLUNTEER_REVIEW_NOTES_MAX} characters`)
	}),
	async (data) => {
		const staff = await requireCapability('volunteer.reviewHours');

		try {
			await rejectHourLog(data.id, staff.id, data.notes);
		} catch (err) {
			mapDomainError(err);
		}

		await refreshStaffQueue();
		return { success: true };
	}
);

// ---------------------------------------------------------------------------
// Forms — Roles (staff)
// ---------------------------------------------------------------------------

/**
 * A number field reaches here two ways. Registered through `field.as('number')`
 * — how the role detail page binds them — it posts a real number; posted by name
 * from the create modal it arrives as a string. Cleared, it is `''`, `null`, or
 * `NaN` depending on which path. So: `undefined` means the form didn't carry the
 * field, `null` means "cleared", and anything else is a number for the service to
 * range-check.
 */
const optionalNumber = z.union([z.string(), z.number()]).optional();

/**
 * `undefined` (field absent) and `null` (cleared) are different answers, so this
 * keeps them apart rather than collapsing both to a falsy number. Kept out of the
 * schema deliberately: a `.transform()` there makes the object a ZodEffects and
 * SvelteKit's `form()` stops inferring `fields`.
 */
function optionalCount(raw: string | number | null | undefined): number | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null || raw === '') return null;
	const n = Number(raw);
	return Number.isNaN(n) ? null : n;
}

const roleFormSchema = z.object({
	name: z
		.string()
		.min(1, 'Give the role a name')
		.max(VOLUNTEER_ROLE_NAME_MAX, `Keep the name under ${VOLUNTEER_ROLE_NAME_MAX} characters`),
	description: z
		.string()
		.max(
			VOLUNTEER_ROLE_DESCRIPTION_MAX,
			`Keep the description under ${VOLUNTEER_ROLE_DESCRIPTION_MAX} characters`
		)
		.optional(),
	group: z.enum(volunteerRoleGroups).optional(),
	displayOrder: optionalNumber,
	isActive: z.string().optional(),
	// Blank means "no default", not zero. Range-checked in the service.
	defaultDurationMinutes: optionalNumber,
	defaultCapacity: optionalNumber,
	// `.optional().default(false)`, never a bare `z.boolean()`: an unchecked box
	// submits nothing at all, and a *required* boolean fails validation outright
	// rather than arriving as false.
	isSpecializedSkill: z.boolean().optional().default(false),
	// Dollars in the form, cents in the column. Blank is "nobody has priced it",
	// which is a different claim from zero.
	marketRate: z.string().optional()
});

/** Dollars as typed to whole cents, or null for blank. */
function rateToCents(input: string | undefined): number | null {
	const trimmed = input?.trim();
	if (!trimmed) return null;
	const dollars = Number(trimmed);
	return Number.isFinite(dollars) ? Math.round(dollars * 100) : null;
}

export const createVolunteerRole = form(roleFormSchema, async (data) => {
	await requireCapability('volunteer.manageRoles');

	try {
		await createRoleService({
			name: data.name,
			description: data.description,
			group: data.group,
			displayOrder: optionalCount(data.displayOrder) ?? 0,
			isActive: data.isActive !== 'false',
			defaultDurationMinutes: optionalCount(data.defaultDurationMinutes),
			defaultCapacity: optionalCount(data.defaultCapacity),
			isSpecializedSkill: data.isSpecializedSkill,
			marketRateCents: rateToCents(data.marketRate)
		});
	} catch (err) {
		mapDomainError(err);
	}

	void getVolunteerRoles().refresh();
	void getStaffVolunteerSetupPage().refresh();
	void getMemberVolunteerPage().refresh();
	void getVolunteerInterestsPage().refresh();
	return { success: true };
});

export const updateVolunteerRole = form(
	roleFormSchema.extend({
		id: z.string().min(1),
		/** JSON, written by the tag input on the role page. Absent leaves the list alone. */
		skillMatches: jsonArrayField(z.string().max(50), 'Invalid skills').optional(),
		/** Blank clears the briefing; absent leaves it alone. */
		briefingArticleId: z.string().max(100).optional()
	}),
	async (data) => {
		await requireCapability('volunteer.manageRoles');

		try {
			await updateRoleService(data.id, {
				name: data.name,
				description: data.description ?? '',
				group: data.group,
				// A cleared display order falls back to 0 rather than being skipped —
				// the column is NOT NULL and "no order" has always meant first.
				displayOrder: optionalCount(data.displayOrder) ?? undefined,
				isActive: data.isActive !== 'false',
				defaultDurationMinutes: optionalCount(data.defaultDurationMinutes),
				defaultCapacity: optionalCount(data.defaultCapacity),
				isSpecializedSkill: data.isSpecializedSkill,
				marketRateCents: rateToCents(data.marketRate),
				skillMatches: data.skillMatches,
				briefingArticleId: data.briefingArticleId
			});
		} catch (err) {
			mapDomainError(err);
		}

		await refreshRoleViews(data.id);
		return { success: true };
	}
);

export const archiveVolunteerRole = form(z.object({ id: z.string().min(1) }), async (data) => {
	await requireCapability('volunteer.manageRoles');

	try {
		await archiveRoleService(data.id);
	} catch (err) {
		mapDomainError(err);
	}

	await refreshRoleViews(data.id);
	return { success: true };
});

export const restoreVolunteerRole = form(z.object({ id: z.string().min(1) }), async (data) => {
	await requireCapability('volunteer.manageRoles');

	try {
		await restoreRoleService(data.id);
	} catch (err) {
		mapDomainError(err);
	}

	await refreshRoleViews(data.id);
	return { success: true };
});

export const deleteVolunteerRole = form(
	z.object({ id: z.string().min(1) }),
	writesAudit('role.deleted', async (data) => {
		await requireCapability('volunteer.manageRoles');

		try {
			await deleteRoleService(data.id);
		} catch (err) {
			mapDomainError(err);
		}

		await refreshRoleViews();
		return { success: true };
	})
);

// ---------------------------------------------------------------------------
// Refresh helpers
// ---------------------------------------------------------------------------

async function refreshMemberViews() {
	// Both member pages compose the same constituents, so a mutation refreshes
	// both wrappers (see `custom/refresh-the-composed-query`).
	await Promise.all([
		getMemberVolunteerPage().refresh(),
		getMemberVolunteerProfilePage().refresh()
	]);
}

/**
 * Only the argless queries can be refreshed from here. `refresh()` is keyed by
 * argument, so `getStaffVolunteerLogs({})` refreshes the empty-filter instance
 * — never the `{ status: 'pending', page: 1 }` one the queue page actually
 * subscribes to. Arg-keyed queries are refreshed by the page, which is the only
 * place that knows its own filters; see the mount refresh on
 * /staff/reports/volunteering.
 */
async function refreshStaffQueue() {
	// The sidebar badge counts everything waiting on a coordinator now, so a review
	// moves it too — and a badge that only settles on the next full navigation is the
	// kind of stale number people learn to stop trusting. Same call `inbox.remote.ts`
	// and `community-events.remote.ts` make after their own queue writes.
	await Promise.all([getVolunteerStatusCounts().refresh(), getStaffLayout().refresh()]);
}

// Role edits change the member picker, the staff table (log counts included),
// and the report's role names all at once.
//
// `roleId` opts the detail page in. It is arg-keyed, so it can only be refreshed
// where the id is known — which is here, unlike the filter-keyed queue queries
// the comment above describes. Deleting a role leaves it out: refreshing a
// detail query for a row that no longer exists just fetches a 404 behind the
// redirect the page is already making.
async function refreshRoleViews(roleId?: string) {
	await Promise.all([
		getVolunteerRoles().refresh(),
		// Setup composes `getVolunteerRoles`, so refreshing only the inner query
		// leaves the screen you made the change on showing the old list.
		getStaffVolunteerSetupPage().refresh(),
		getMemberVolunteerPage().refresh(),
		// A renamed role is the label on every log row that used it.
		getMemberVolunteerProfilePage().refresh(),
		getVolunteerInterestsPage().refresh(),
		...(roleId ? [getStaffVolunteerRolePage(roleId).refresh()] : [])
	]);
}

// ---------------------------------------------------------------------------
// Certifications
// ---------------------------------------------------------------------------

/** Staff view of the catalog — includes archived entries. */
export const getCertifications = query(async () => {
	await requireCapability('volunteer.read');
	return listCertifications({ includeInactive: true });
});

/** Live catalog entries, for the grant form and the role requirements picker. */
export const getActiveCertifications = query(async () => {
	await requireCapability('volunteer.read');
	return listCertifications();
});

/** A member's completed supervised shifts, offered as evidence when granting. */
export const getTrainingShifts = query(z.string().min(1), async (userId) => {
	await requireCapability('volunteer.manageCertifications');
	return listTrainingShifts(userId);
});

/** What the member holds, and the band that clears them when they hold none (#3028). */
export const getMemberCertifications = query(z.string(), async (userId) => {
	await requireCapability('volunteer.read');
	const [records, cleared] = await Promise.all([
		listCertificationsForUser(userId),
		practiceSpaceClearance(userId)
	]);
	const clearedThrough =
		cleared?.via === 'band'
			? {
					groupId: cleared.groupId,
					groupName: cleared.groupName,
					bandmateName: cleared.bandmateName
				}
			: null;
	return { records, clearedThrough };
});

/** The member's own — what they hold, and what it unlocks. */
export const getMyCertifications = query(async () => {
	const currentUser = requireUser();
	return listCertificationsForUser(currentUser.id);
});

export const getRoleRequirements = query(z.string(), async (roleId) => {
	await requireCapability('volunteer.read');
	return getRequirementsForRole(roleId);
});

const certificationFormSchema = z.object({
	name: z
		.string()
		.min(1, 'Give the certification a name')
		.max(CERT_NAME_MAX, `Keep the name under ${CERT_NAME_MAX} characters`),
	description: z
		.string()
		.max(CERT_DESCRIPTION_MAX, `Keep the description under ${CERT_DESCRIPTION_MAX} characters`)
		.optional(),
	issuedBy: z.string().max(CERT_NAME_MAX).optional(),
	validityMonths: z.string().optional(),
	displayOrder: z.string().optional(),
	isActive: z.string().optional()
});

/** Blank means "never expires", which is the normal case for internal clearances. */
function parseValidityMonths(raw: string | undefined): number | null {
	if (!raw?.trim()) return null;
	const parsed = parseInt(raw, 10);
	if (!Number.isFinite(parsed)) error(400, 'Validity must be a whole number of months');
	return parsed;
}

export const createCertification = form(
	certificationFormSchema,
	unaudited(
		"The clearance catalog, not a member's clearance; grants and revocations are audited.",
		async (data) => {
			await requireCapability('volunteer.manageCertifications');

			try {
				await createCertificationService({
					name: data.name,
					description: data.description,
					issuedBy: data.issuedBy,
					validityMonths: parseValidityMonths(data.validityMonths),
					displayOrder: data.displayOrder ? parseInt(data.displayOrder, 10) : 0,
					isActive: data.isActive !== 'false'
				});
			} catch (err) {
				mapDomainError(err);
			}

			await refreshCertificationViews();
			return { success: true };
		}
	)
);

export const updateCertification = form(
	certificationFormSchema.extend({ id: z.string().min(1) }),
	unaudited(
		"The clearance catalog, not a member's clearance; grants and revocations are audited.",
		async (data) => {
			await requireCapability('volunteer.manageCertifications');

			try {
				await updateCertificationService(data.id, {
					name: data.name,
					description: data.description ?? '',
					issuedBy: data.issuedBy ?? '',
					validityMonths: parseValidityMonths(data.validityMonths),
					displayOrder: data.displayOrder ? parseInt(data.displayOrder, 10) : undefined,
					isActive: data.isActive !== 'false'
				});
			} catch (err) {
				mapDomainError(err);
			}

			await refreshCertificationViews();
			return { success: true };
		}
	)
);

export const archiveCertification = form(
	z.object({ id: z.string().min(1) }),
	unaudited(
		"The clearance catalog, not a member's clearance; grants and revocations are audited.",
		async (data) => {
			await requireCapability('volunteer.manageCertifications');
			try {
				await archiveCertificationService(data.id);
			} catch (err) {
				mapDomainError(err);
			}
			await refreshCertificationViews();
			return { success: true };
		}
	)
);

export const restoreCertification = form(
	z.object({ id: z.string().min(1) }),
	unaudited(
		"The clearance catalog, not a member's clearance; grants and revocations are audited.",
		async (data) => {
			await requireCapability('volunteer.manageCertifications');
			try {
				await restoreCertificationService(data.id);
			} catch (err) {
				mapDomainError(err);
			}
			await refreshCertificationViews();
			return { success: true };
		}
	)
);

export const deleteCertification = form(
	z.object({ id: z.string().min(1) }),
	writesAudit('clearance.deleted', async (data) => {
		await requireCapability('volunteer.manageCertifications');
		try {
			await deleteCertificationService(data.id);
		} catch (err) {
			mapDomainError(err);
		}
		await refreshCertificationViews();
		return { success: true };
	})
);

export const setRoleCertifications = form(
	z.object({
		roleId: z.string().min(1),
		// Clearing every requirement is legitimate, so this bottoms out empty.
		certificationIds: z.array(z.string().min(1)).max(20).default([])
	}),
	unaudited(
		"Which clearances a role requires: catalog configuration, not a member's clearance.",
		async (data) => {
			await requireCapability('volunteer.manageCertifications');
			try {
				await setRoleRequirements(data.roleId, data.certificationIds);
			} catch (err) {
				mapDomainError(err);
			}
			void getStaffVolunteerRolePage(data.roleId).refresh();
			// Setup renders each role's requirements as a "needs X" chip, and reads
			// them through its own composed query.
			void getVolunteerRoles().refresh();
			void getStaffVolunteerSetupPage().refresh();
			return { success: true };
		}
	)
);

/**
 * What a confirmed signup in this role may do for its shift's event. An editor
 * may add only capabilities their own position holds, so a grant never widens
 * what its author could already do.
 */
export const setVolunteerRoleGrants = form(
	z.object({
		roleId: z.string().min(1),
		capabilities: z.array(z.string().min(1)).max(20).default([]),
		/** Days before the event the grants start. The form always sends it, so a cleared box is 0. */
		grantLeadDays: z.number().int().min(0).max(ROLE_GRANT_LEAD_DAYS_MAX).optional()
	}),
	async (data) => {
		const user = await requireCapability('volunteer.manageRoles');
		try {
			await setRoleCapabilityGrants(data.roleId, data.capabilities, {
				editorId: user.id,
				leadDays: data.grantLeadDays ?? 0
			});
		} catch (err) {
			mapDomainError(err);
		}
		void getStaffVolunteerRolePage(data.roleId).refresh();
		void getVolunteerRoleHistory({ id: data.roleId }).refresh();
		return { success: true };
	}
);

export const grantCertification = form(
	z.object({
		userId: z.string().min(1),
		certificationId: z.string().min(1, 'Pick a certification'),
		grantedOn: z.string().min(1, 'Pick the date it was granted'),
		reference: z.string().max(CERT_REFERENCE_MAX).optional(),
		notes: z.string().max(CERT_NOTES_MAX).optional(),
		trainingSignupId: z.string().optional()
	}),
	writesAudit('clearance.granted', async (data) => {
		const staff = await requireCapability('volunteer.manageCertifications');

		try {
			await grantCertificationService({
				userId: data.userId,
				certificationId: data.certificationId,
				grantedOn: data.grantedOn,
				reference: data.reference,
				notes: data.notes,
				trainingSignupId: data.trainingSignupId || null,
				grantedByUserId: staff.id
			});
		} catch (err) {
			mapDomainError(err);
		}

		void getMemberCertifications(data.userId).refresh();
		return { success: true };
	})
);

export const revokeCertification = form(
	z.object({
		id: z.string().min(1),
		userId: z.string().min(1),
		reason: z
			.string()
			.min(1, 'Give a reason — the next staffer needs to know why they are off the list')
			.max(CERT_REVOKED_REASON_MAX)
	}),
	writesAudit('clearance.revoked', async (data) => {
		const staff = await requireCapability('volunteer.manageCertifications');

		try {
			await revokeCertificationService(data.id, staff.id, data.reason);
		} catch (err) {
			mapDomainError(err);
		}

		void getMemberCertifications(data.userId).refresh();
		return { success: true };
	})
);

async function refreshCertificationViews() {
	await Promise.all([
		getCertifications().refresh(),
		getActiveCertifications().refresh(),
		// Same reason as the roles above: Setup reads the composed query.
		getStaffVolunteerSetupPage().refresh()
	]);
}

// ---------------------------------------------------------------------------
// Shifts
// ---------------------------------------------------------------------------

/**
 * Everything argless that a change to one shift's roster invalidates. The Schedule
 * is arg-keyed, so it refreshes its own from the row's `onsuccess`.
 *
 * The shift detail page is arg-keyed but the id is known here, so it comes too — the same
 * opt-in `refreshRoleViews` makes.
 */
/** After a roster write: the badge, the member board, and the page of the shift's task. */
async function refreshShiftViews(shiftId?: string) {
	const workOrderId = shiftId ? await workOrderIdOfShift(shiftId) : undefined;
	await refreshTaskViews(workOrderId);
}

/** After a task write: the badge, the member board, and the task's page. */
async function refreshTaskViews(workOrderId?: string) {
	await Promise.all([
		getStaffLayout().refresh(),
		getMemberVolunteerPage().refresh(),
		...(workOrderId ? [refreshWorkOrderPage(workOrderId)] : [])
	]);
}

/** The task's page, and its history as that page reads it. */
async function refreshWorkOrderPage(id: string) {
	const projectId = await workOrderProjectId(id);
	if (!projectId) {
		void getWorkOrderActivity({ workOrderId: id }).refresh();
		void getTaskWhy(id).refresh();
		return getTaskPage(id).refresh();
	}
	// A project task's page is guarded as the project; a caller without it is not looking at it.
	if (await can('project.read')) {
		void getProjectActivity({ projectId, workOrderId: id }).refresh();
		void getTaskWhy(id).refresh();
		return getTaskPage(id).refresh();
	}
}

const shiftFilters = z.object({
	volunteerRoleId: z.string().optional(),
	eventId: z.string().optional(),
	from: z.string().optional(),
	to: z.string().optional(),
	includeCancelled: z.boolean().optional()
});

/**
 * Volunteering's one load-bearing query (#2625): the shifts in the window, by
 * date, called-off ones included as a notify list. `ended` is tasks whose
 * shifts are over, past any window; `lapsingPeople` is the clearances queue the
 * page links out to. Tasks with no shift, and contractor work, are Tasks'.
 */
export const getVolunteeringPage = query(
	shiftFilters.extend({
		about: z.object({ type: z.enum(relatedSubjectTypes), id: z.string().min(1) }).optional()
	}),
	async (f) => {
		await requireCapability('volunteer.read');
		const now = new Date();
		// `?about=` (#2630): a record's shifts, through the same relations as its card.
		const where = f.about ? aboutWhere(f.about) : undefined;
		const [shifts, ended, lapsing] = await Promise.all([
			listShifts({
				volunteerRoleId: f.volunteerRoleId || undefined,
				from: f.from ? new Date(f.from) : undefined,
				to: f.to ? new Date(f.to) : undefined,
				includeCancelled: f.includeCancelled,
				where
			}),
			listTasksWithEndedShifts(now, where),
			listLapsingBeforeRosteredShift(now)
		]);
		return {
			shifts,
			ended,
			lapsingPeople: new Set(lapsing.map((l) => l.userId)).size
		};
	}
);

/**
 * Open shifts for the member, with the reason they can't take one attached
 * rather than the shift hidden — "you need Sound Desk Cleared" is the useful
 * half of a refusal.
 */
export const getOpenShifts = query(async () => {
	const currentUser = requireUser();

	const shifts = await listOpenShiftsForMember(currentUser.id);
	if (shifts.length === 0) return [];

	// Two queries for the whole board, not two per shift: requirements for every
	// role at once, the member's certification rows once, then the gate evaluated
	// in JS against each shift's own date (which is what makes it per-shift).
	const [requirements, held] = await Promise.all([
		getRequirementsForRoles([...new Set(shifts.map((s) => s.volunteerRoleId))]),
		listHeldForGate(currentUser.id)
	]);

	return shifts.map((shift) => ({
		...shift,
		missingCertifications: shift.myStatus
			? []
			: missingFrom(requirements.get(shift.volunteerRoleId) ?? [], held, shift.startsAt)
	}));
});

/** Completed shifts with no hour log yet — the pre-fill offer. */
export const getUnloggedShifts = query(async () => {
	const currentUser = requireUser();
	return listUnloggedCompletions(currentUser.id);
});

const shiftFormSchema = z.object({
	volunteerRoleId: z.string().min(1, 'Pick a role'),
	eventId: z.string().optional(),
	assetId: z.string().optional(),
	title: z
		.string()
		.trim()
		.max(VOLUNTEER_SHIFT_TITLE_MAX, `Keep the name under ${VOLUNTEER_SHIFT_TITLE_MAX} characters`)
		.optional(),
	startsAt: z.string().min(1, 'Pick when it starts'),
	endsAt: z.string().min(1, 'Pick when it ends'),
	capacity: z.string().min(1, 'How many people do you need?'),
	notes: z
		.string()
		.max(VOLUNTEER_SHIFT_NOTES_MAX, `Keep the notes under ${VOLUNTEER_SHIFT_NOTES_MAX} characters`)
		.optional()
});

const notesSchema = z
	.string()
	.max(VOLUNTEER_SHIFT_NOTES_MAX, `Keep the notes under ${VOLUNTEER_SHIFT_NOTES_MAX} characters`)
	.optional();

/** Edit the task alone: role, show, unit, name and notes. A shift's times are `updateShift`. */
export const updateTask = form(
	z.object({
		id: z.string().min(1),
		volunteerRoleId: z.string().optional(),
		eventId: z.string().optional(),
		assetId: z.string().optional(),
		title: shiftFormSchema.shape.title,
		notes: notesSchema
	}),
	async (data) => {
		await requireCapability('volunteer.manageShifts', () => taskScope(data.id));

		try {
			await editTaskService(data.id, {
				volunteerRoleId: data.volunteerRoleId || undefined,
				eventId: data.eventId,
				assetId: data.assetId,
				title: data.title,
				notes: data.notes
			});
		} catch (err) {
			mapDomainError(err);
		}

		await refreshWorkOrderPage(data.id);
		return { success: true };
	}
);

/** Edit one shift: its times, places and briefing. */
export const updateShift = form(
	z.object({
		shiftId: z.string().min(1),
		startsAt: z.string().optional(),
		endsAt: z.string().optional(),
		capacity: z.string().optional(),
		notes: notesSchema
	}),
	async (data) => {
		await requireCapability('volunteer.manageShifts', () => shiftScope(data.shiftId));

		try {
			await editShiftService(data.shiftId, {
				startsAt: data.startsAt || undefined,
				endsAt: data.endsAt || undefined,
				capacity: data.capacity ? parseInt(data.capacity, 10) : undefined,
				notes: data.notes
			});
		} catch (err) {
			mapDomainError(err);
		}

		await refreshShiftViews(data.shiftId);
		return { success: true };
	}
);

/** Copy a shift forward onto the same task, N days later. */
export const duplicateShift = form(
	z.object({ shiftId: z.string().min(1), offsetDays: z.number().int() }),
	async (data) => {
		const staff = await requireCapability('volunteer.manageShifts', () => shiftScope(data.shiftId));

		try {
			const copy = await copyShiftForwardService(data.shiftId, data.offsetDays, staff.id);
			await refreshShiftViews(copy.id);
			return { success: true, id: copy.id };
		} catch (err) {
			mapDomainError(err);
		}
	}
);

/** Call off one shift; its task stays open. Calling off the task is `cancelTask`. */
export const cancelShift = form(z.object({ shiftId: z.string().min(1) }), async (data) => {
	const staff = await requireCapability('volunteer.manageShifts', () => shiftScope(data.shiftId));

	try {
		await cancelOneShiftService(data.shiftId, staff.id);
	} catch (err) {
		mapDomainError(err);
	}

	await refreshShiftViews(data.shiftId);
	return { success: true };
});

/** Call off a task and every live shift on it. */
export const cancelTask = form(z.object({ id: z.string().min(1) }), async (data) => {
	const staff = await requireCapability('volunteer.manageShifts', () => taskScope(data.id));

	try {
		await cancelTaskService(data.id, staff.id);
	} catch (err) {
		mapDomainError(err);
	}

	await refreshTaskViews(data.id);
	return { success: true };
});

/** Take somebody off a task they were assigned. Their sign-ups on its shifts stay. */
export const unassignFromTask = form(
	z.object({ workOrderId: z.string().min(1), userId: z.string().min(1) }),
	async (data) => {
		await requireCapability('volunteer.manageRoster', () => taskScope(data.workOrderId));

		const task = await requireTask(data.workOrderId);
		await unassignFromTaskService(task, data.userId);

		await refreshTaskViews(data.workOrderId);
		return { success: true };
	}
);

// ---------------------------------------------------------------------------
// Work orders — the unscheduled half
// ---------------------------------------------------------------------------
// Work that needs doing with nobody booked to do it. `createWorkOrder`,
// `openShift`, `resolveWorkOrder` and `listWorkOrders` were written,
// specced and then never exposed, so the rows `applyDutyList` stamps out from a
// `dueOffsetMinutes` item existed and appeared nowhere. Everything here is a
// thin pass through to a service that already exists.
// ---------------------------------------------------------------------------

/** The coordinator's queue, optionally scoped to one show or one project. */
export const getWorkOrders = query(
	z
		.object({
			volunteerRoleId: z.string().optional(),
			eventId: z.string().optional(),
			projectId: z.string().optional()
		})
		.optional(),
	async (filters) => {
		await requireCapability('volunteer.read');
		return listWorkOrders(filters ?? {});
	}
);

export const createWorkOrder = form(
	z.object({
		volunteerRoleId: z.string().min(1, 'Pick a role'),
		eventId: z.string().optional(),
		assetId: z.string().optional(),
		title: z
			.string()
			.trim()
			.max(VOLUNTEER_SHIFT_TITLE_MAX, `Keep the name under ${VOLUNTEER_SHIFT_TITLE_MAX} characters`)
			.optional(),
		// Off, the window fields are ignored and the order waits on Unscheduled Work Orders.
		timed: z.boolean().default(false),
		startsAt: z.string().optional(),
		endsAt: z.string().optional(),
		dueAt: z.string().optional(),
		capacity: z.string().optional(),
		notes: z
			.string()
			.max(
				VOLUNTEER_SHIFT_NOTES_MAX,
				`Keep the notes under ${VOLUNTEER_SHIFT_NOTES_MAX} characters`
			)
			.optional()
	}),
	async (data, issue) => {
		const staff = await requireCapability(
			'volunteer.manageShifts',
			data.eventId ? () => eventScope(data.eventId!) : undefined
		);
		const capacity = data.capacity ? parseInt(data.capacity, 10) : 1;

		if (data.timed) {
			if (!data.startsAt) invalid(issue.startsAt('Pick when it starts'));
			if (!data.endsAt) invalid(issue.endsAt('Pick when it ends'));
		}

		try {
			if (data.timed) {
				await createShiftService({
					volunteerRoleId: data.volunteerRoleId,
					eventId: data.eventId,
					assetId: data.assetId,
					title: data.title,
					startsAt: data.startsAt!,
					endsAt: data.endsAt!,
					capacity,
					notes: data.notes,
					createdByUserId: staff.id
				});
			} else {
				await createWorkOrderService({
					volunteerRoleId: data.volunteerRoleId,
					assetId: data.assetId,
					title: data.title,
					// A datetime-local value has no zone: it is club wall-clock time.
					dueAt: data.dueAt ? clubInstant(data.dueAt.slice(0, 10), data.dueAt.slice(11, 16)) : null,
					capacity,
					notes: data.notes,
					createdByUserId: staff.id
				});
			}
		} catch (err) {
			mapDomainError(err);
		}

		await refreshShiftViews();
		return { success: true };
	}
);

/** Open a shift on a task: a time volunteers can sign up for (#2518). `id` is the task's. */
export const openShift = form(
	z.object({
		id: z.string().min(1),
		startsAt: z.string().min(1, 'Pick when it starts'),
		endsAt: z.string().min(1, 'Pick when it ends'),
		capacity: z.string().optional(),
		notes: notesSchema
	}),
	async (data) => {
		const staff = await requireCapability('volunteer.manageShifts', () => taskScope(data.id));

		try {
			await openShiftService(data.id, {
				startsAt: data.startsAt,
				endsAt: data.endsAt,
				capacity: data.capacity ? parseInt(data.capacity, 10) : undefined,
				notes: data.notes,
				createdByUserId: staff.id
			});
		} catch (err) {
			mapDomainError(err);
		}

		await refreshTaskViews(data.id);
		return { success: true };
	}
);

/**
 * Mark a task done, which is not the same as anybody having turned up. Resolves
 * its equipment reports and stamps its assignees; sign-ups complete by the clock.
 */
export const resolveWorkOrder = form(
	z.object({ id: z.string().min(1), notes: z.string().max(500).optional() }),
	async (data) => {
		const { user: staff } = await requireActOnTask(data.id);

		try {
			await resolveWorkOrderService(data.id, {
				resolvedByUserId: staff.id,
				notes: data.notes
			});
		} catch (err) {
			mapDomainError(err);
		}

		await refreshTaskViews(data.id);
		return { success: true };
	}
);

/**
 * Tell everybody left on a called-off shift.
 *
 * Separate from `cancelShift` on purpose — see `notifySignupsOfCancellation`.
 * The roster of a cancelled shift is a notify list, and this is the button on
 * it; the count in the banner is what it clears.
 */
export const notifyCancelledShift = form(z.object({ shiftId: z.string().min(1) }), async (data) => {
	await requireCapability('volunteer.manageShifts', () => shiftScope(data.shiftId));

	const notified = await notifySignupsOfCancellationService(data.shiftId);

	await refreshShiftViews(data.shiftId);
	return { success: true, notified };
});

/** "I rang them." Marks one person off the notify list without sending anything. */
export const markSignupNotified = form(
	z.object({ signupId: z.string().min(1), shiftId: z.string().min(1) }),
	async (data) => {
		await requireCapability('volunteer.manageRoster', () => signupScope(data.signupId));

		await markSignupNotifiedService(data.signupId);

		await refreshShiftViews(data.shiftId);
		return { success: true };
	}
);

// ---------------------------------------------------------------------------
// Signups
// ---------------------------------------------------------------------------

export const claimShift = form(z.object({ shiftId: z.string().min(1) }), async (data) => {
	const currentUser = requireUser();

	try {
		await claimShiftService(data.shiftId, currentUser.id);
	} catch (err) {
		mapDomainError(err);
	}

	void getMemberVolunteerPage().refresh();
	return { success: true };
});

export const cancelMySignup = form(z.object({ signupId: z.string().min(1) }), async (data) => {
	const currentUser = requireUser();

	try {
		await cancelSignupService(data.signupId, currentUser.id);
	} catch (err) {
		mapDomainError(err);
	}

	void getMemberVolunteerPage().refresh();
	return { success: true };
});

/**
 * Put a member on a shift.
 *
 * The staff half of `claimShift`, and the reason it exists is in
 * docs/reports/volunteer-workflow-findings.md#a1: a volunteer who says "put me down for
 * Saturday" at the front desk could not be put down for Saturday, because the only door
 * into the service read the session user.
 *
 * The service takes the userId and carries every guard with it. For staff, no volunteer
 * profile and a missing clearance come back as `warnings` (and are audited) rather than
 * a refusal; a profile awaiting under-18 review is still refused.
 */
/**
 * Ask somebody, rather than book them.
 *
 * `volunteer.manageRoster`, the same as adding them: both are the coordinator
 * acting on a roster. A missing clearance comes back as a warning here rather
 * than a refusal, because inviting somebody is often how they end up cleared.
 */
export const inviteMemberToShift = form(
	z.object({
		shiftId: z.string().min(1),
		userId: z.string().min(1, 'Pick a member')
	}),
	async (data) => {
		const staff = await requireCapability('volunteer.manageRoster', () => shiftScope(data.shiftId));

		try {
			const result = await inviteToShiftService(data.shiftId, data.userId, staff.id);
			await refreshShiftViews(data.shiftId);
			return { success: true, missingCertifications: result.missingCertifications };
		} catch (err) {
			mapDomainError(err);
		}
	}
);

export const acceptShiftInvitation = form(
	z.object({ signupId: z.string().min(1) }),
	async (data) => {
		const currentUser = requireUser();
		try {
			await acceptInvitationService(data.signupId, currentUser.id);
		} catch (err) {
			mapDomainError(err);
		}
		await refreshMemberViews();
		return { success: true };
	}
);

export const declineShiftInvitation = form(
	z.object({ signupId: z.string().min(1) }),
	async (data) => {
		const currentUser = requireUser();
		try {
			await declineInvitationService(data.signupId, currentUser.id);
		} catch (err) {
			mapDomainError(err);
		}
		await refreshMemberViews();
		return { success: true };
	}
);

async function requireTask(id: string) {
	const task = await getWorkOrderById(id);
	if (!task) throw error(404, 'Task not found');
	return task;
}

/**
 * Put a member on a task's shift, or, on a task with no shift, assign them the
 * task (#2518). Either way staff go over a missing profile or clearance with a
 * recorded warning; a profile awaiting under-18 review is refused.
 */
export const assignShiftToMember = form(
	z.object({
		workOrderId: z.string().min(1),
		shiftId: z.string().optional(),
		userId: z.string().min(1, 'Pick a member')
	}),
	async (data) => {
		const staff = await requireCapability('volunteer.manageRoster', () =>
			data.shiftId ? shiftScope(data.shiftId) : taskScope(data.workOrderId)
		);

		let warnings: string[] = [];
		try {
			({ warnings } = data.shiftId
				? await claimShiftService(data.shiftId, data.userId, { assignedByStaff: true })
				: await assignToTaskService(await requireTask(data.workOrderId), data.userId, staff.id));
		} catch (err) {
			mapDomainError(err);
		}

		await refreshTaskViews(data.workOrderId);
		return { success: true, warnings };
	}
);

/**
 * Take somebody off a shift, on their behalf.
 *
 * Distinct from `markSignupNoShow`, and that distinction is the finding
 * (docs/reports/volunteer-workflow-findings.md#a2): before this, a coordinator told on
 * Thursday that somebody could not make Saturday had to either leave the shift looking
 * full or record a no-show that had not happened. A cancellation is notice; a no-show is
 * not.
 */
export const releaseSignup = form(
	z.object({ signupId: z.string().min(1), shiftId: z.string().min(1) }),
	async (data) => {
		await requireCapability('volunteer.manageRoster', () => signupScope(data.signupId));

		try {
			await releaseSignupService(data.signupId);
		} catch (err) {
			mapDomainError(err);
		}

		await refreshShiftViews(data.shiftId);
		return { success: true };
	}
);

export const confirmSignup = form(
	z.object({ signupId: z.string().min(1), shiftId: z.string().min(1) }),
	async (data) => {
		await requireCapability('volunteer.manageRoster', () => signupScope(data.signupId));

		try {
			await confirmSignupService(data.signupId);
		} catch (err) {
			mapDomainError(err);
		}

		await refreshShiftViews(data.shiftId);
		return { success: true };
	}
);

/**
 * Confirm every outstanding claim on one shift.
 *
 * A loop, not a bulk statement: `confirmSignup` is a conditional update guarded on
 * `status = 'claimed'`, so a signup somebody cancelled between the page rendering and the
 * button being pressed is skipped rather than resurrected. That guard is worth more than
 * the round trips it costs — a shift has a handful of claimants, not a thousand.
 *
 * A signup that has already moved on is not an error. The coordinator asked for "everyone
 * on this shift confirmed", and that is the state they end in.
 */
export const confirmSignups = form(
	z.object({ shiftId: z.string().min(1), signupIds: z.array(z.string().min(1)).min(1) }),
	async (data) => {
		await requireCapability('volunteer.manageRoster', () => shiftScope(data.shiftId));

		// The scope is the shift's, so a signup on any other shift is skipped.
		const onShift = new Set((await listClaimants(data.shiftId)).map((c) => c.signupId));
		let confirmed = 0;
		for (const signupId of data.signupIds.filter((id) => onShift.has(id))) {
			try {
				await confirmSignupService(signupId);
				confirmed++;
			} catch (err) {
				if (err instanceof SignupNotFoundError) continue;
				mapDomainError(err);
			}
		}

		await refreshShiftViews(data.shiftId);
		return { success: true, confirmed };
	}
);

/**
 * Confirm everybody with an outstanding claim on one shift.
 *
 * The id-carrying sibling of `confirmSignups`. Today's worklist already holds
 * the signup ids because it renders a row per person; Schedule holds counts, so
 * asking it to send ids would mean loading a roster per row to draw a button.
 * Same service loop, one less thing for the list to know.
 */
export const confirmShiftClaims = form(z.object({ shiftId: z.string().min(1) }), async (data) => {
	await requireCapability('volunteer.manageRoster', () => shiftScope(data.shiftId));

	const claimants = await listClaimants(data.shiftId);
	const outstanding = claimants.filter((c) => c.status === 'claimed');

	let confirmed = 0;
	for (const c of outstanding) {
		try {
			await confirmSignupService(c.signupId);
			confirmed++;
		} catch (err) {
			if (err instanceof SignupNotFoundError) continue;
			mapDomainError(err);
		}
	}

	await refreshShiftViews(data.shiftId);
	return { success: true, confirmed };
});

export const markSignupNoShow = form(
	z.object({ signupId: z.string().min(1), shiftId: z.string().min(1) }),
	async (data) => {
		await requireCapability('volunteer.manageRoster', () => signupScope(data.signupId));

		try {
			await markNoShowService(data.signupId);
		} catch (err) {
			mapDomainError(err);
		}

		await refreshShiftViews(data.shiftId);
		return { success: true };
	}
);

/** Staff: who on the shift this person trained under (#2720). Empty clears it. */
export const setTrainedUnder = form(
	z.object({
		signupId: z.string().min(1),
		shiftId: z.string().min(1),
		supervisingSignupId: z.string().optional()
	}),
	async (data) => {
		const staff = await requireCapability('volunteer.manageRoster', () =>
			signupScope(data.signupId)
		);

		try {
			await setSupervisingSignup({
				signupId: data.signupId,
				supervisingSignupId: data.supervisingSignupId || null,
				actorUserId: staff.id,
				actorIsStaff: true
			});
		} catch (err) {
			mapDomainError(err);
		}

		await refreshShiftViews(data.shiftId);
		return { success: true };
	}
);

// ---------------------------------------------------------------------------
// Post-shift feedback
// ---------------------------------------------------------------------------

/** What the form shows above the questions; null when it isn't theirs to answer. */
export const getShiftFeedbackContext = query(z.string(), async (signupId) => {
	const currentUser = requireUser();
	return getFeedbackContext(signupId, currentUser.id);
});

export const submitShiftFeedback = form(
	z.object({
		signupId: z.string().min(1),
		rating: z.string().min(1, 'Pick a rating'),
		// FormField's checkbox registers with SvelteKit's `b:` prefix, which
		// coerces to a real boolean before validation — absent means false, and
		// "no, I wasn't set up" is a real answer.
		wasSetUp: z.boolean().default(false),
		comment: z
			.string()
			.max(
				SHIFT_FEEDBACK_COMMENT_MAX,
				`Keep the comment under ${SHIFT_FEEDBACK_COMMENT_MAX} characters`
			)
			.optional()
	}),
	async (data) => {
		const currentUser = requireUser();

		try {
			await submitFeedbackService({
				signupId: data.signupId,
				userId: currentUser.id,
				rating: parseInt(data.rating, 10),
				wasSetUp: data.wasSetUp,
				comment: data.comment
			});
		} catch (err) {
			mapDomainError(err);
		}

		void getShiftFeedbackContext(data.signupId).refresh();
		// Handed back so the confirmation can answer what they actually said:
		// somebody who has just reported they were not set up should not be
		// thanked in the same words as somebody who was.
		return { success: true, wasSetUp: data.wasSetUp };
	}
);

/** Staff: the per-role rollup — the version that changes how shifts are briefed. */
export const getFeedbackByRole = query(async () => {
	await requireCapability('volunteer.read');
	return summarizeFeedbackByRole();
});

// ---------------------------------------------------------------------------
// Staff user record (/staff/members/[id])
// ---------------------------------------------------------------------------
// Read-only, staff-guarded, and scoped by an explicit userId argument rather
// than `params.id`, which on a remote call comes from a caller-supplied header.
// ---------------------------------------------------------------------------

export const getUserVolunteerProfile = query(z.string(), async (userId) => {
	await requireCapability('volunteer.read');
	const [profile, summary, interests] = await Promise.all([
		getVolunteerProfile(userId),
		getUserHourSummary(userId),
		listInterestsForUser(userId)
	]);
	return { profile, summary, interests };
});

export const getUserShifts = query(z.string(), async (userId) => {
	await requireCapability('volunteer.read');
	return listSignupsForUser(userId, { limit: 20 });
});

export const getUserHourLogs = query(z.string(), async (userId) => {
	await requireCapability('volunteer.read');
	return listUserHourLogs(userId);
});

/**
 * The member volunteering dashboard's one load-bearing query.
 *
 * Seven query promises used to leave this page at once — the access gate, the role catalogue, the
 * member's interests, open and unlogged shifts, their hour logs and their summary. Every one is
 * unparameterized, which is what makes this composable: each of the mutations that used to refresh
 * them individually can name this wrapper with no argument.
 *
 * `getMyVolunteerAccess` stays the gate. It redirects an un-onboarded member to
 * /member/volunteer/start and a blocked one to /blocked, server-side, and awaiting it here keeps
 * that redirect ahead of everything else rather than racing the other six.
 */
/**
 * The member's own shifts — claimed, booked or worked.
 *
 * The dashboard used to show a member every shift they could take and none of
 * the ones they had already taken: their commitments only appeared indirectly,
 * as an hour log after the fact. A claim that nobody confirms produces nothing
 * at all, which is precisely the state worth being able to see.
 */
export const getMyShifts = query(async () => {
	const currentUser = requireUser();
	const rows = await listSignupsForUser(currentUser.id, { limit: 20 });
	// Cancelled signups are the ones they dropped; a cancelled *shift* still
	// matters, because they were on it and it is off.
	return rows.filter((r) => r.status !== 'cancelled');
});

export const getMemberVolunteerPage = query(z.void(), async () => {
	const access = await getMyVolunteerAccess();

	const userId = requireUser().id;
	const [openShifts, unloggedShifts, myShifts, invitations, tasks] = await Promise.all([
		getOpenShifts(),
		getUnloggedShifts(),
		getMyShifts(),
		// Above the board on the page: an invitation is addressed to this
		// member, where the board is addressed to everybody.
		listInvitationsForUser(userId),
		listAssignedTasksForUser(userId)
	]);

	const assignedTasks = tasks.filter((t) => !t.resolvedAt);
	const unloggedTasks = tasks.filter((t) => t.resolvedAt);
	// The role picker, only for done work whose task names no role.
	const roles = unloggedTasks.some((t) => !t.volunteerRoleId)
		? (await getActiveVolunteerRoles()).map((r) => ({ id: r.id, name: r.name }))
		: [];

	return {
		access,
		openShifts,
		unloggedShifts,
		unloggedTasks,
		assignedTasks,
		roles,
		myShifts,
		invitations
	};
});

/**
 * Mark a task done, as anyone `canActOnTask` admits. Resolves its equipment
 * reports and stamps every assignee, which puts the task in their unlogged work.
 */
export const markMyTaskDone = form(
	// A task with a done condition takes a reason; `resolveWorkOrder` asks for it.
	z.object({ workOrderId: z.string().min(1), reason: z.string().max(500).optional() }),
	async (data) => {
		const { user } = await requireActOnTask(data.workOrderId);

		try {
			await markTaskDone(data.workOrderId, user.id, data.reason || undefined);
		} catch (err) {
			mapDomainError(err);
		}

		await Promise.all([refreshMemberViews(), getMyTask(data.workOrderId).refresh()]);
		return { success: true };
	}
);

/** Take a task yourself: an unassigned one in your committee, or any a grant covers. */
export const takeTask = form(z.object({ workOrderId: z.string().min(1) }), async (data) => {
	const { user } = await requireActOnTask(data.workOrderId);
	let warnings: string[] = [];
	try {
		({ warnings } = await takeTaskService(await requireTask(data.workOrderId), user.id));
	} catch (err) {
		mapDomainError(err);
	}
	await Promise.all([refreshTaskViews(data.workOrderId), getMyTask(data.workOrderId).refresh()]);
	return { success: true, warnings };
});

/** Hand a task back: the caller comes off it, and it waits on the committee again. */
export const handBackTask = form(z.object({ workOrderId: z.string().min(1) }), async (data) => {
	const { user } = await requireActOnTask(data.workOrderId);
	await handBackTaskService(await requireTask(data.workOrderId), user.id);
	await refreshTaskViews(data.workOrderId);
	return { success: true };
});

/**
 * A task's page for whoever may act on it (#2582, #2989): its notes, due date
 * and checklist, and which of take, hand back and mark done apply.
 */
export const getMyTask = query(z.string().min(1), async (workOrderId) => {
	const { user, reason } = await requireActOnTask(workOrderId);
	const [task, why] = await Promise.all([
		getTaskChecklist(workOrderId),
		explainTaskAct(user.id, workOrderId)
	]);
	if (!task) error(404, 'Task not found');
	const open = task.resolvedAt === null;
	return {
		...task,
		why,
		canMarkDone: open,
		canTake: open && reason !== 'assignee',
		canHandBack: open && reason === 'assignee'
	};
});

/** Tick or untick a checklist item on a task the caller may act on. */
export const setMyTaskItemDone = form(
	z.object({
		workOrderId: z.string().min(1),
		itemId: z.string().min(1),
		// An unchecked box is not submitted, so absence reads as false.
		done: z.boolean().optional().default(false)
	}),
	async (data) => {
		const { user } = await requireActOnTask(data.workOrderId);
		await setTaskChecklistItemDone(data.workOrderId, data.itemId, data.done, user.id);
		await Promise.all([getMyTask(data.workOrderId).refresh(), refreshMemberViews()]);
		return { success: true };
	}
);

/**
 * The volunteer profile: contact info, preferred roles and the hour history.
 *
 * The history is off the dashboard because a log filed in March is not a next
 * action. `roles` serves both the interest picker and the log modal's role picker.
 */
export const getMemberVolunteerProfilePage = query(z.void(), async () => {
	const access = await getMyVolunteerAccess();

	const [logs, roles, programs, interests, certifications] = await Promise.all([
		getMyVolunteerHours(),
		getActiveVolunteerRoles(),
		// The log modal's program picker — the committees and clubs this member is on.
		listMyPrograms(requireUser().id),
		getMyVolunteerInterests(),
		listCertificationsForUser(requireUser().id)
	]);

	const renew = clearancesToRenew(certifications);
	return { access, logs, roles, programs, interests, renew };
});

/**
 * The volunteering onboarding step's one load-bearing query.
 *
 * Shares constituents with `getMemberVolunteerPage` and `getMemberVolunteerProfilePage`, which
 * is why `saveVolunteerInterests` refreshes all three wrappers rather than the constituents.
 */
export const getVolunteerInterestsPage = query(z.void(), async () => {
	const [step, roles, interests] = await Promise.all([
		getVolunteerInterestsStep(),
		getActiveVolunteerRoles(),
		getMyVolunteerInterests()
	]);

	return { step, roles, interests };
});

/**
 * The staff volunteer role detail page's one load-bearing query.
 *
 * Keyed by the role id alone, deliberately: `setRoleCertifications` refreshes the requirements
 * with `data.roleId` and `refreshRoleViews` refreshes the detail with a bare `roleId`, so a
 * wrapper keyed by anything more — the interested-volunteer page number, the shift window — could
 * not be named from either. Those two lists own their queries in their own components instead.
 */
export const getStaffVolunteerRolePage = query(z.string(), async (id) => {
	await requireCapability('volunteer.read');
	const [role, requirements, feedback, skillSuggestions, grants, articles] = await Promise.all([
		getVolunteerRoleDetail(id),
		getRoleRequirements(id),
		getFeedbackByRole(),
		// Skill tags members already use, so the role's list is written in their words.
		suggestSkills(''),
		listRoleGrants(id),
		listAllArticles()
	]);

	// Drafts are offered too: a briefing is often written for the role it links to.
	const briefingOptions = articles
		.map((a) => ({ id: a.id, title: a.title, published: a.published }))
		.sort((a, b) => a.title.localeCompare(b.title));

	return { role, requirements, feedback, skillSuggestions, grants, briefingOptions };
});

/**
 * A task in no project is read by staff who see either list it is on: Tasks
 * (`project.read`) or the Schedule (`volunteer.read`).
 */
async function requireLooseTaskReader() {
	if (!(await can('project.read'))) await requireCapability('volunteer.read');
}

/** `project` when the task is in one; a task in a project is guarded as the project is. */
async function guardTaskPage(id: string): Promise<{ id: string; name: string } | null> {
	requireUser();
	const projectId = await workOrderProjectId(id);
	if (projectId === undefined) error(404, 'Task not found');
	if (!projectId) {
		await requireLooseTaskReader();
		return null;
	}
	try {
		if (!(await can('project.read'))) await requireProjectCommittee(projectId, 'project.manage');
		const project = await getProjectById(projectId);
		return { id: project.id, name: project.name };
	} catch (err) {
		mapDomainError(err);
	}
}

/**
 * Any task's page (#2625), in a project or not. Guarded before the view is
 * read, so no part of the bundle leans on another query's guard (#1907).
 */
export const getTaskPage = query(z.string(), async (id) => {
	const project = await guardTaskPage(id);
	const view = await loadWorkOrderView(id);
	if (!view) error(404, 'Task not found');
	// Neither guard says anything about contractor money (#2071).
	const engagements = (await can('contractor.read')) ? view.engagements : [];
	// Who can be engaged from this page; empty for a caller who cannot engage.
	const contractors = (await can('contractor.manage'))
		? (await listContractors()).map((c) => ({ id: c.id, name: c.name }))
		: [];
	// Within the task's own project, or among tasks in none, which the guard above covers.
	const [dependencies, dependencyOptions] = await Promise.all([
		listTaskDependencies(id),
		listDependencyOptions(id)
	]);
	// The project's sections, which the task's page names and moves it between.
	const sections = project
		? (await listSections(project.id)).map((sec) => ({ id: sec.id, name: sec.name }))
		: [];
	// The committee's positions the task may wait on (#2990).
	const position = await taskPositionChoices(id);
	return {
		project,
		...view,
		engagements,
		contractors,
		dependencies,
		dependencyOptions,
		sections,
		position
	};
});

/**
 * Who a task waits on, and why the caller can or cannot act on it (#2994),
 * behind the task page's own guard. Read from `waitingOn` and `canActOnTask`.
 */
export const getTaskWhy = query(z.string(), async (id) => {
	await guardTaskPage(id);
	const { id: userId } = requireUser();
	const [viewer, waitsOn] = await Promise.all([explainTaskAct(userId, id), waitsOnTask(id)]);
	if (!viewer) error(404, 'Task not found');
	return { viewer, waitsOn };
});

/** A task's write: its project's committee (or staff holding `project.manage`), else the coordinator's. */
async function guardTaskWrite(id: string) {
	const user = requireUser();
	const projectId = await workOrderProjectId(id);
	if (projectId === undefined) error(404, 'Task not found');
	if (!projectId) return requireCapability('volunteer.manageShifts', () => taskScope(id));
	try {
		await requireProjectCommittee(projectId, 'project.manage');
	} catch (err) {
		mapDomainError(err);
	}
	return user;
}

/** Move a project's task to a section, or to none; it goes to the end of that group. */
export const setTaskSection = form(
	z.object({ id: z.string().min(1), sectionId: z.string().optional() }),
	async (data) => {
		await guardTaskWrite(data.id);
		const projectId = await workOrderProjectId(data.id);
		if (!projectId) error(400, 'Only a task in a project has a section');
		const sectionId = data.sectionId || null;
		try {
			const task = await requireTaskInProject(projectId, data.id);
			if (task.sectionId === sectionId) return { success: true };
			await moveTask(projectId, data.id, { sectionId, index: Number.MAX_SAFE_INTEGER });
		} catch (err) {
			mapDomainError(err);
		}
		await refreshWorkOrderPage(data.id);
		return { success: true };
	}
);

/** Tag a task for one of its committee's positions, or clear it (#2990). */
export const setTaskPosition = form(
	z.object({ id: z.string().min(1), positionId: z.string().optional() }),
	async (data) => {
		await guardTaskWrite(data.id);
		try {
			await setTaskPositionService(data.id, data.positionId || null);
		} catch (err) {
			mapDomainError(err);
		}
		await refreshWorkOrderPage(data.id);
		return { success: true };
	}
);

const dependencyEdge = z.object({
	workOrderId: z.string().min(1),
	dependsOnId: z.string().min(1, 'Pick a task')
});

/** Make a task wait on another in its project (#2625). A loop is refused. */
export const addTaskDependency = form(dependencyEdge, async (data) => {
	const user = await guardTaskWrite(data.workOrderId);
	await addDependencyService({ ...data, byUserId: user.id });
	await Promise.all([refreshTaskViews(data.workOrderId), refreshWorkOrderPage(data.dependsOnId)]);
	return { success: true };
});

export const removeTaskDependency = form(
	dependencyEdge,
	writesAudit('work_order.dependency_removed', async (data) => {
		await guardTaskWrite(data.workOrderId);
		await removeDependencyService(data);
		await Promise.all([refreshTaskViews(data.workOrderId), refreshWorkOrderPage(data.dependsOnId)]);
		return { success: true };
	})
);

/** A task's history, for a task in no project: its audit entries and duty ticks, newest first. */
export const getWorkOrderActivity = query(
	z.object({
		workOrderId: z.string().min(1),
		limit: z.number().int().min(1).max(ACTIVITY_MAX).optional()
	}),
	async ({ workOrderId, limit }) => {
		await requireLooseTaskReader();
		return listActivity({ workOrderId }, { limit });
	}
);

/** A volunteer role's History card: its capability grant changes. */
export const getVolunteerRoleHistory = query(historyArgs, async ({ id, limit }) => {
	await requireCapability('volunteer.read');
	return listAuditFeed({ type: 'role', id }, { limit });
});

/**
 * Setup's one load-bearing query.
 *
 * Roles and certifications were two pages that only ever got visited together:
 * a role requires a clearance, and a clearance exists because some role
 * requires it. Reading them as one is what lets the screen say "needs Food
 * Handler" on the left and "required by 1 role" on the right without either
 * side going and asking again.
 *
 * The lapse count rides along for the link line, since it is the one thing on
 * this screen that is neither a role nor a clearance but a person.
 */
export const getStaffVolunteerSetupPage = query(async () => {
	await requireCapability('volunteer.read');

	const [roles, certifications, lapsing] = await Promise.all([
		loadVolunteerRoles(),
		listCertifications({ includeInactive: true }),
		listLapsingBeforeRosteredShift()
	]);

	// Grouped by certification so each card can say whether *its* holders are the
	// ones about to be caught short.
	const lapsingByCert = new Map<string, number>();
	for (const row of lapsing) {
		lapsingByCert.set(row.certificationId, (lapsingByCert.get(row.certificationId) ?? 0) + 1);
	}

	return {
		roles,
		certifications: certifications.map((c) => ({
			...c,
			lapsingBeforeShift: lapsingByCert.get(c.id) ?? 0
		}))
	};
});

/** The volunteer report page's one load-bearing query. None of the three has a refresh site. */
export const getVolunteerReportPage = query(
	z.object({ from: z.string().optional(), to: z.string().optional(), page: z.number().optional() }),
	async ({ from, to, page }) => {
		await requireCapability('volunteer.report');

		const [report, feedbackByRole, byMember, statusCounts, byGroup] = await Promise.all([
			getVolunteerReport({ from, to }),
			getFeedbackByRole(),
			getVolunteerReportByMember({ from, to, page }),
			// The fourth tile. Everything else here is approved-only by design, so
			// the report cannot say how much is still waiting to become a number —
			// and "the total is low" and "the queue is long" are different problems.
			getStatusCounts(),
			// Hours a committee or club can claim as its own — the question a chair
			// is asked at a board meeting, which by-role cannot answer.
			getHoursByGroup({ from, to })
		]);

		return { report, feedbackByRole, byMember, byGroup, stillInReview: statusCounts.pending };
	}
);

/**
 * Shifts inside an explicit window — the Schedule page's one query.
 *
 * `listShifts` has taken a `to` since it was written and no caller ever passed one
 * (docs/reports/volunteer-workflow-findings.md#a4), which is why "who is on tonight" meant
 * scrolling an unbounded list. Dates cross the wire as ISO strings, like every other date
 * on this layer.
 */

// ---------------------------------------------------------------------------
// The volunteer's own shift
// ---------------------------------------------------------------------------
// Everything below is authorised by assignment rather than by capability.
// `volunteer.manageShifts` administers the programme, so gating the day-of
// checklist on it meant the crew doing the work could only ever read it, and a
// door volunteer holding no staff position was redirected out of /staff before
// reaching a check-in screen at all (#934, #931).
//
// The signup id is the scope. It names one person and one work order together,
// so no caller can reach another member's shift by guessing.
// ---------------------------------------------------------------------------

export const getMyShift = query(z.string().min(1), async (signupId) => {
	const currentUser = requireUser();
	const shift = await getSignupForUser(signupId, currentUser.id);
	if (!shift) throw error(404, 'Shift not found');

	const grants = (cap: Capability) =>
		shift.eventId ? can(cap, { eventId: shift.eventId }) : Promise.resolve(false);
	// Hosting needs a market to host: the market page refuses any other event.
	const hostsMarket = async () =>
		(await grants('market.host')) && !!shift.eventId && isMarketDay(shift.eventId);
	const [tasks, event, crew, door, till, host, filedIncidents, briefing, crewMates] =
		await Promise.all([
			listWorkTasks(shift.workOrderId),
			shift.eventId ? getById(shift.eventId) : Promise.resolve(null),
			grants('incident.file'),
			grants('event.checkIn'),
			grants('finance.collect'),
			hostsMarket(),
			shift.eventId ? listIncidentsFiledBy(currentUser.id, shift.eventId) : Promise.resolve([]),
			shift.briefingArticleId
				? resolveHelpReader(currentUser.id).then((reader) =>
						listReadableArticles([shift.briefingArticleId!], reader)
					)
				: Promise.resolve([]),
			shift.cancelledAt || shift.shiftCancelledAt
				? Promise.resolve([])
				: listCrewMates(signupId, shift.shiftId)
		]);

	return {
		shift,
		tasks: tasks.map((t) => ({
			id: t.id,
			label: t.label,
			done: t.done,
			doneAt: t.doneAt
		})),
		// The night itself. The page had its *name* in a subtitle and no way to
		// reach it, though this query already holds the whole row.
		event: event ? toEventRef(event) : null,
		// Offered only where there is a list and the role grants it, which takes a
		// confirmed signup inside the shift window (#2794).
		checkIn:
			door && event && event.ticketingEnabled && !shift.cancelledAt && !shift.shiftCancelledAt
				? { eventId: event.id, eventTitle: event.title }
				: null,
		// Door payments for this show, while the role grants them (#2798).
		doorSales:
			till && event && !shift.cancelledAt && !shift.shiftCancelledAt ? { eventId: event.id } : null,
		// The market's vendors, while the role grants hosting it (#2993).
		vendorHost:
			host && event && !shift.cancelledAt && !shift.shiftCancelledAt ? { eventId: event.id } : null,
		// Crew of a show can file an incident for it, and see only what they filed.
		incidentEventId: crew ? shift.eventId : null,
		filedIncidents,
		// The role's briefing (#2728), unless it is a draft or above this reader.
		briefing: briefing[0] ?? null,
		// The others on this shift, so a supervisor can mark who trained (#2720).
		crewMates
	};
});

/**
 * The supervisor marks a crewmate as training under them, or stops. Only their
 * own signup can be named; the service refuses anything else.
 */
export const setMyTrainee = form(
	z.object({
		/** The supervisor's own signup: the page's scope. */
		mySignupId: z.string().min(1),
		signupId: z.string().min(1),
		trainee: z.boolean().optional().default(false)
	}),
	async (data) => {
		const currentUser = requireUser();
		const mine = await getSignupForUser(data.mySignupId, currentUser.id);
		if (!mine) throw error(404, 'Shift not found');

		try {
			await setSupervisingSignup({
				signupId: data.signupId,
				supervisingSignupId: data.trainee ? data.mySignupId : null,
				actorUserId: currentUser.id,
				actorIsStaff: false
			});
		} catch (err) {
			mapDomainError(err);
		}

		await getMyShift(data.mySignupId).refresh();
		return { success: true };
	}
);

export const setMyWorkTaskDone = form(
	z.object({
		id: z.string().min(1),
		/** Which of the member's shifts to put back in sync. Not read by the service. */
		signupId: z.string().min(1),
		// An unchecked box is not submitted, so absence has to read as false
		// rather than as a missing required field.
		done: z.boolean().optional().default(false)
	}),
	async (data) => {
		const currentUser = requireUser();
		try {
			await setWorkTaskDoneAsAssignee(data.id, data.done, currentUser.id);
			await getMyShift(data.signupId).refresh();
			return { success: true };
		} catch (err) {
			mapDomainError(err);
		}
	}
);

/**
 * The door list, for the person actually on the door.
 *
 * Narrower than the staff screen on purpose: a name and a code are what it
 * takes to find somebody at the door, and an email address is not. Cancelling
 * a ticket stays with staff.
 */
export const getMyShiftCheckIn = query(z.string().min(1), async (signupId) => {
	const eventId = await doorShiftEvent(signupId);

	const event = await getById(eventId);
	if (!event) throw error(404, 'Event not found');
	if (!event.ticketingEnabled) throw error(400, 'Ticketing not enabled for this event');

	const [tickets, sold, canCountTill] = await Promise.all([
		getEventTickets(event.id),
		getTicketsSold(event.id),
		can('finance.collect', { eventId: event.id })
	]);
	const listed = doorListTickets(tickets);

	return {
		signupId,
		canCountTill,
		event: { id: event.id, title: event.title, startsAt: event.startsAt },
		tickets: listed.map((t) => ({
			id: t.id,
			attendeeName: t.attendeeName,
			code: t.code,
			status: t.status,
			cancelledAt: t.cancelledAt
		})),
		stats: { sold, checkedIn: listed.filter((t) => t.status === 'checked_in').length }
	};
});

/**
 * The show this member's door shift is for, while the role grants check-in.
 * The scope comes from the signup, not from a ticket: the signup is already
 * this member's, and it names the one show they are working.
 */
async function doorShiftEvent(signupId: string): Promise<string> {
	const currentUser = requireUser();
	const shift = await getSignupForUser(signupId, currentUser.id);
	if (!shift?.eventId) throw error(404, 'Shift not found');
	if (shift.cancelledAt || shift.shiftCancelledAt) throw error(403, 'That shift is off');
	await requireCapability('event.checkIn', { eventId: shift.eventId });
	return shift.eventId;
}

/** Refuses a ticket from any show but the one the shift is for. */
async function ticketOnShow(ticketId: string, eventId: string) {
	const ticket = await getTicketById(ticketId);
	if (!ticket) throw error(404, 'Ticket not found');
	if (ticket.eventId !== eventId)
		throw error(403, 'That ticket is not for the show you are working');
}

/**
 * The scanner on the volunteer's door list (#2795): `scanTicketIn`'s answer,
 * scoped by the signup as `checkInAsVolunteer` is.
 */
export const scanTicketInAsVolunteer = command(
	z.object({ ticketId: z.string().min(1), signupId: z.string().min(1) }),
	async (data) => {
		const eventId = await doorShiftEvent(data.signupId);
		await ticketOnShow(data.ticketId, eventId);
		const currentUser = requireUser();
		try {
			const result = await checkInTicketService(data.ticketId, currentUser.id);
			await getMyShiftCheckIn(data.signupId).refresh();
			return result;
		} catch (err) {
			mapDomainError(err);
			throw err;
		}
	}
);

/** `identifyTicketCode`, for the volunteer's door list (#2797). */
export const identifyTicketCodeAsVolunteer = query(
	z.object({ code: z.string().min(1).max(64), signupId: z.string().min(1) }),
	async (data) => findOtherShowForCode(data.code, await doorShiftEvent(data.signupId))
);

export const checkInAsVolunteer = form(
	z.object({ ticketId: z.string().min(1), signupId: z.string().min(1) }),
	async (data) => {
		const currentUser = requireUser();
		// A volunteer rostered on Friday cannot reach Saturday's door by posting a
		// ticket id, because the ticket has to belong to Friday's show.
		await ticketOnShow(data.ticketId, await doorShiftEvent(data.signupId));

		try {
			// A repeat is reported, not refused, and the row warns on it (#3204).
			const result = await checkInTicketService(data.ticketId, currentUser.id);
			await getMyShiftCheckIn(data.signupId).refresh();
			return { success: true, ...result };
		} catch (err) {
			mapDomainError(err);
		}
	}
);
