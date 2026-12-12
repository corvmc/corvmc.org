import Emittery from 'emittery';
import type { ClubDate, ClubTime } from '#lib/server/reservation/timezone.js';
import type {
	BookerType,
	GroupKind,
	HourLogException,
	ReservationCanceller,
	ThreadNotifyPolicy
} from '#lib/config.js';

export interface VolunteerShiftEvent {
	signupId: string;
	shiftId: string;
	/** The shift's task (#2518): what an orientation or the checklist hangs off. */
	workOrderId: string;
	userId: string;
	userName: string;
	userEmail: string;
	roleName: string;
	/**
	 * What to call the shift, for `shiftLabel()` — its own name, then the show it
	 * staffs, then the role. Required rather than optional so a new emit site
	 * cannot fall back to the role the way every one of them used to (#1160).
	 */
	title: string | null;
	eventTitle: string | null;
	/** ISO strings, like every other date on this bus. A shift always has both. */
	startsAt: string;
	endsAt: string;
}

// ---------------------------------------------------------------------------
// Domain event bus
// ---------------------------------------------------------------------------
// Single emittery instance shared across the application. All domain events
// are typed here — services emit events, and listeners (notifications,
// side effects) subscribe to them.
//
// Listeners are registered at startup in register-listeners.ts.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Event payload types
// ---------------------------------------------------------------------------

export interface CheckoutCompletedEvent {
	sessionId: string;
	metadata: Record<string, string>;
	/** Raw Stripe session for listeners that need it */
	stripeSession: import('stripe').default.Checkout.Session;
}

/**
 * A booking is confirmed and the room is committed.
 *
 * Emitted once per booking from `reservation-service.announceConfirmed`, at
 * the moment the row becomes confirmed. Paying or settling it later does not
 * re-emit (#2502).
 */
export interface ReservationConfirmedEvent {
	reservationId: string;
	/** The owning member — `created_by_user_id`, even when staff typed it in. */
	userId: string;
	userName: string;
	userEmail: string;
	date: ClubDate;
	startTime: ClubTime;
	endTime: ClubTime;
}

/**
 * A booking was made and survived the post-insert race check.
 *
 * Emitted from the service rather than the remotes because there are five ways
 * to book — member, member-and-pay, instructor, band, and staff-on-behalf — and
 * a sixth would be forgotten. The remote is the security boundary; this is a
 * side effect, and side effects belong on the bus.
 *
 * `bookerType` rides along because it is the first thing every listener has to
 * check: a band's rehearsal hold or a staff-created event hold is not somebody's
 * first visit. Its type is imported rather than spelled out here — an inline
 * union went stale the first time the vocabulary was renamed, and the compiler
 * had nothing to catch it with. `startsAt`/`endsAt` are ISO alongside the
 * formatted trio so a listener that needs arithmetic need not re-read the row.
 */
export interface ReservationCreatedEvent {
	reservationId: string;
	/** The owning member — `created_by_user_id`, even when staff typed it in. */
	userId: string;
	userName: string;
	userEmail: string;
	date: ClubDate;
	startTime: ClubTime;
	endTime: ClubTime;
	bookerType: BookerType;
	startsAt: string;
	endsAt: string;
	createdByStaffId: string | null;
	recurringSeriesId: string | null;
}

/**
 * A booking was re-timed in place rather than cancelled and remade.
 *
 * Carries the window it replaced as well as the new one, because the listeners
 * that care are the ones holding something pinned to the old times — an
 * orientation shift moves by the delta rather than being recomputed, so a duty
 * list edited since the booking was made cannot silently re-time work somebody
 * has already claimed.
 */
export interface ReservationRescheduledEvent {
	reservationId: string;
	userId: string;
	previousStartsAt: string;
	previousEndsAt: string;
	startsAt: string;
	endsAt: string;
}

export interface ReservationCancelledEvent {
	reservationId: string;
	userId: string;
	userName: string;
	userEmail: string;
	date: ClubDate;
	startTime: ClubTime;
	endTime: ClubTime;
	cancelledBy: ReservationCanceller;
	/** The free-text reason `cancel()` was given, when there was one. */
	reason?: string;
	/**
	 * Why the cancellation happened, on the paths where the member has already
	 * been told about it by a more specific event. Today only the waitlist
	 * expiry sets it: that path emits `reservation.waitlist_expired` too, and
	 * promotes the next member inline so it can count the promotion. The two
	 * listeners that would otherwise repeat that work stand down on this field;
	 * every other listener — the orientation cascade, and whatever comes next —
	 * sees an ordinary cancellation, which is what it is.
	 */
	cause?: 'waitlist_expired';
}

export interface ReservationReminderDueEvent {
	reservationId: string;
	userId: string;
	userName: string;
	userEmail: string;
	date: ClubDate;
	startTime: ClubTime;
	endTime: ClubTime;
}

/** A session that ended still payment due, `daysAfter` days on (#2876). */
export interface ReservationPaymentDueEvent extends ReservationReminderDueEvent {
	daysAfter: number;
	/** Null when the booking was never priced; it is owed in full. */
	amountCents: number | null;
}

/** A member's booking before they hold the Practice space clearance (#2569). */
export interface FirstVisitDueEvent extends ReservationReminderDueEvent {
	/** When the orientation shift starts, club time; null with no live shift. */
	tourTime: string | null;
	/** The club's street address, from site config. */
	address: string;
	/** Staff-written arrival notes: parking, house rules. Plain text, may be empty. */
	notes: string;
}

/** One orientation shift a day out with nobody signed up for it (#2567). */
export interface OrientationUnclaimedItem {
	workOrderId: string;
	memberName: string;
	startsAt: string;
	endsAt: string;
}

/** One coordinator's digest of unclaimed orientations for a reminder pass. */
export interface OrientationUnclaimedEvent {
	recipient: { userId: string; userName: string; userEmail: string };
	items: OrientationUnclaimedItem[];
}

/** The lock has reported a booking's code as synced, so the member may be told it. */
export interface DoorCodeReadyEvent extends ReservationReminderDueEvent {
	code: string;
}

/**
 * A record was bought — free or paid, both arrive here.
 *
 * Carries the download token because the buyer's receipt is the ONLY copy an
 * anonymous purchaser has: there is no account to log back into, so an email
 * that omitted it would leave them owning something they cannot reach.
 */
export interface AudioPurchasedEvent {
	purchaseId: string;
	downloadToken: string;
	buyerEmail: string;
	releaseTitle: string;
	releaseSlug: string;
	bandName: string;
	bandSlug: string;
	amountPaidCents: number;
	platformFeeCents: number;
	bandNetCents: number;
}

export interface TicketPurchasedEvent {
	purchaseId: string;
	eventId: string;
	attendeeName: string;
	attendeeEmail: string;
	eventTitle: string;
	eventDate: string;
	eventTime: string;
	ticketCodes: string[];
	quantity: number;
	/** No ticket in the purchase belongs to an account. */
	guestPurchase: boolean;
	/** Price per ticket actually charged, after any member discount. */
	unitPriceCents: number;
	/** Tickets only: unitPriceCents × quantity. */
	subtotalCents: number;
	/** Optional gift the buyer added on top of the tickets; 0 when they didn't. */
	contributionCents: number;
	/** Fee-coverage line item; 0 when the buyer didn't cover fees. */
	feesCents: number;
	/** What the card was actually charged. */
	totalCents: number;
	/** The buyer's allocation to the bill. Recorded, not routed. */
	actsCents: number;
	/** The buyer's allocation to the collective. */
	collectiveCents: number;
}

export interface EventCancelledEvent {
	eventId: string;
	eventTitle: string;
	eventDate: string;
	/** ISO string, like every other date on this bus. */
	startsAt: string;
	/** Ticket holders to notify */
	ticketHolders: Array<{
		attendeeName: string;
		attendeeEmail: string;
		userId?: string;
	}>;
	refundNote: string;
}

export interface BandInvitationSentEvent {
	bandId: string;
	bandName: string;
	invitedUserId: string;
	invitedUserName: string;
	invitedUserEmail: string;
	invitedByName: string;
}

export interface BandInvitationAcceptedEvent {
	bandId: string;
	bandName: string;
	acceptedByUserId: string;
	acceptedByName: string;
	/** Band owner/admins to notify */
	bandAdmins: Array<{
		userId: string;
		userName: string;
		userEmail: string;
	}>;
}

export interface ContactFormSubmittedEvent {
	threadId: string;
	name: string;
	email: string;
	subject: string;
	message: string;
}

export interface RecurringSkippedEvent {
	seriesId: string;
	userId: string;
	userName: string;
	userEmail: string;
	/** The date that was skipped (YYYY-MM-DD in America/Los_Angeles) */
	skippedDate: ClubDate;
	startTime: ClubTime;
	endTime: ClubTime;
	/** Why it was skipped */
	reason: string;
}

export interface EventRecurringReservationSkippedEvent {
	seriesId: string;
	/** The generated draft event that could not reserve space */
	eventId: string;
	eventTitle: string;
	userId: string;
	userName: string;
	userEmail: string;
	/** The date that could not be reserved (YYYY-MM-DD in America/Los_Angeles) */
	date: ClubDate;
	startTime: ClubTime;
	endTime: ClubTime;
	reason: string;
}

export interface EquipmentLoanRequestedEvent {
	loanId: string;
	userId: string;
	userName: string;
	userEmail: string;
	equipmentName: string | null;
	memberNotes: string | null;
	requestedPickupDate: string;
}

export interface EquipmentLoanDueEvent {
	/**
	 * Which nag this is. `due_tomorrow` is a courtesy; `overdue` is the same
	 * event again with `daysLate` set, and the copy differs because "you are
	 * late" the day before the due date reads as a mistake.
	 */
	stage: 'due_tomorrow' | 'overdue';
	/** Whole days past the due date. Zero on `due_tomorrow`. */
	daysLate: number;
	loanId: string;
	userId: string;
	userName: string;
	userEmail: string;
	equipmentName: string | null;
	dueDate: string;
}

/** An author's post leaves the board soon unless renewed (#2549). */
export interface ClassifiedExpiringEvent {
	postId: string;
	title: string;
	/** Formatted in club time. */
	expiresOn: string;
	userId: string;
	userName: string;
	userEmail: string;
}

/** Staff put a classified post back on the board, or took it down (#2549). */
export interface ClassifiedModeratedEvent {
	postId: string;
	title: string;
	visibility: 'visible' | 'hidden';
	/** Staff's reason; set on a takedown. */
	note: string | null;
	authorUserId: string;
	authorName: string;
	authorEmail: string;
}

/** A grant or sponsorship deadline coming up (#1477), for whoever manages that module. */
export interface DevelopmentDeadlineDueEvent {
	stage: '14d' | '3d';
	module: 'grant' | 'sponsor';
	kind: 'apply' | 'end';
	/** `YYYY-MM-DD` */
	on: string;
	/** What is due: "Apply by", "Award ends", "Sponsorship ends". */
	title: string;
	/** The grant application or the sponsor, which is where the link goes. */
	parentId: string;
	parentTitle: string;
	/** The funder or the business. */
	counterparty: string;
}

export interface EquipmentLoanScheduledEvent {
	loanId: string;
	userId: string;
	userName: string;
	userEmail: string;
	equipmentName: string;
	scheduledPickupDate: string;
}

export interface EquipmentCheckedOutEvent {
	loanId: string;
	userId: string;
	userName: string;
	userEmail: string;
	equipmentName: string;
}

export interface EquipmentReturnedEvent {
	loanId: string;
	userId: string;
	userName: string;
	userEmail: string;
	equipmentName: string;
	totalChargeCents: number;
	creditsCents: number;
	cashCents: number;
	daysBorrowed: number;
}

/**
 * A report somebody filed against a unit was closed because the work that
 * answered it finished. One per reporter, however many times they reported it.
 */
export interface EquipmentReportResolvedEvent {
	workOrderId: string;
	/** Null for a building problem, which names a place instead of a unit. */
	assetId: string | null;
	userId: string;
	userName: string;
	userEmail: string;
	/** The unit's name, or the place the reporter named. */
	equipmentName: string;
}

export interface AnnouncementPublishedEvent {
	announcementId: string;
	groupId: string;
	groupName: string;
	groupSlug: string;
	groupKind: GroupKind;
	title: string;
	/** Markdown, as written. The listener renders the excerpt it needs. */
	body: string;
	authorId: string | null;
	authorName: string;
}

export interface GroupInviteCreatedEvent {
	email: string;
	token: string;
	groupId: string;
	groupName: string;
	/** The invitee has no account, so the email must say what they are joining. */
	groupKind: GroupKind;
	role: string;
	invitedByName: string;
}

/**
 * Many `group_invite.created` at once, from a staff roster import. One event so
 * the listener can send them as one Postmark batch instead of one call each.
 */
export interface GroupInvitesBulkCreatedEvent extends Omit<
	GroupInviteCreatedEvent,
	'email' | 'token'
> {
	invites: { email: string; token: string }[];
}

/**
 * Somebody with no account was invited to join CMC. `token` is one chosen
 * group's invite token, null when no group was chosen.
 */
export interface MemberInviteCreatedEvent {
	email: string;
	name: string | null;
	invitedByName: string;
	groups: { name: string; kind: GroupKind }[];
	token: string | null;
}

/**
 * Staff put these accounts on a club's or committee's roster directly, with no
 * acceptance step on their side, so each of them is told. One event per import.
 */
export interface GroupMembersAddedEvent {
	groupId: string;
	userIds: string[];
	addedById: string;
}

export interface RecurringWaitlistedEvent {
	seriesId: string;
	userId: string;
	userName: string;
	userEmail: string;
	date: ClubDate;
	startTime: ClubTime;
	endTime: ClubTime;
	reason: string;
}

export interface RecurringRescheduledEvent {
	/** The replacement series. */
	seriesId: string;
	userId: string;
	userName: string;
	userEmail: string;
	/** The first session of the new schedule, in club time. */
	date: ClubDate;
	startTime: ClubTime;
	endTime: ClubTime;
	/** Old-schedule bookings left in place for the booker to keep or cancel. */
	keptCount: number;
}

export interface WaitlistSlotAvailableEvent {
	reservationId: string;
	userId: string;
	userName: string;
	userEmail: string;
	date: ClubDate;
	startTime: ClubTime;
	endTime: ClubTime;
	expiresAt: string;
	confirmUrl: string;
}

export interface WaitlistExpiredEvent {
	reservationId: string;
	userId: string;
	userName: string;
	userEmail: string;
	date: ClubDate;
	startTime: ClubTime;
	endTime: ClubTime;
}

/**
 * A member wrote to another member. Carries the recipient explicitly rather
 * than leaving a listener to fan out over participants and remember to drop the
 * author — a two-party thread makes that mistake easy, and the mistake is
 * notifying someone about their own message.
 *
 * Deliberately carries no message text. The notification for a DM says who
 * wrote (or, for a request, not even that) and never what they said.
 */
export interface InboxDirectMessageEvent {
	threadId: string;
	messageId: string;
	senderId: string;
	senderName: string;
	recipientId: string;
	/** True when this is a first message awaiting acceptance. */
	isRequest: boolean;
}

/**
 * Somebody posted in a group's shared thread.
 *
 * Carries the roster minus the author rather than leaving a listener to fan
 * out and remember to skip them — the mistake that, on a two-person thread,
 * means notifying someone about their own message.
 */
export interface InboxGroupMessageEvent {
	threadId: string;
	messageId: string;
	groupId: string;
	groupName: string;
	senderId: string;
	senderName: string;
	recipientIds: string[];
	/**
	 * Which notification type the listener dispatches on. `in_app` is
	 * `group_chat_message`, which defaults to no email on purpose; `email` is
	 * `announcement`, which defaults to email. The two are opposite and that
	 * difference is the point of #1304, so it travels with the event.
	 */
	notifyPolicy: ThreadNotifyPolicy;
}

export interface InboxMessageReceivedEvent {
	threadId: string;
	messageId: string;
	channel: string;
	contactName: string | null;
	preview: string;
}

export interface InboxMessageSentEvent {
	threadId: string;
	messageId: string;
	channel: string;
	sentByUserId: string;
}

/** Staff set a status and/or wrote a public reply on a member's suggestion. */
export interface SuggestionRespondedEvent {
	suggestionId: string;
	title: string;
	authorUserId: string;
	authorName: string;
	authorEmail: string;
	status: string;
	statusLabel: string;
	responseBody: string | null;
}

/**
 * A member's suggestion moved on or off the board. Covers all four reasons —
 * withheld by a report, restored after a dismissal, approved out of review, and
 * hidden by staff — because to the author they are one question: where did my
 * suggestion go?
 */
export interface SuggestionModeratedEvent {
	suggestionId: string;
	title: string;
	authorUserId: string;
	authorName: string;
	authorEmail: string;
	visibility: string;
	note: string | null;
	/** Present when a report caused the move. */
	flagId?: string;
}

/** A member contested an upheld report. Staff answer it on the report's page. */
export interface ModerationAppealFiledEvent {
	flagId: string;
	appellantName: string;
}

/** Staff answered an appeal; `href` is where the member sees the decision. */
export interface ModerationAppealDecidedEvent {
	flagId: string;
	appellantUserId: string;
	appellantName: string;
	appellantEmail: string;
	verdict: 'granted' | 'partly_granted' | 'denied';
	href: string;
}

/** Staff approved or turned down a proposed edit to a member's suggestion. */
export interface SuggestionEditReviewedEvent {
	suggestionId: string;
	title: string;
	authorUserId: string;
	authorName: string;
	authorEmail: string;
	approved: boolean;
	notes: string | null;
}

export interface ContentFlaggedEvent {
	flagId: string;
	entityType: string;
	entityId: string;
	entityLabel: string;
	reason: string;
	/** Null for anonymous public reports (event listings). */
	reportedByUserId: string | null;
	reportedByName: string;
}

/**
 * A band was named on someone else's bill and hasn't answered yet. Carries
 * everything the listener needs so notification handlers stay DB-free, the
 * same shape `EventUnpublishedByStaffEvent` uses.
 */
export interface EventLineupInvitedEvent {
	eventId: string;
	eventTitle: string;
	/** ISO string — payload dates cross the bus serialized. */
	startsAt: string;
	invitedBandId: string;
	invitedBandName: string;
	invitedBandSlug: string;
	/** Null for a CMC-produced show, where staff booked the bill. */
	ownerBandName: string | null;
	/** Owner/admins of the invited band. */
	bandAdmins: Array<{
		userId: string;
		userName: string;
		userEmail: string;
	}>;
}

/** A show was cancelled, for the Production committee taking part in it (#1675). */
export interface ProductionCancelledEvent {
	productionId: string;
	eventId: string;
	eventTitle: string;
	/** ISO string — payload dates cross the bus serialized. */
	startsAt: string;
	/** Null when no person did it. */
	cancelledByName: string | null;
	/**
	 * Active seats on every committee that had an open item on the show, less
	 * whoever cancelled, one per person, each with the items it had (#1709).
	 */
	recipients: Array<{
		userId: string;
		userName: string;
		userEmail: string;
		committeeSlug: string;
		items: string[];
	}>;
}

/** A committee deliverable is due soon, or late (#1709). */
export interface DeliverableDueItem {
	/** `due_14d` is sent only for grant and sponsorship work. */
	stage: 'due_14d' | 'due_3d' | 'overdue';
	workOrderId: string;
	title: string;
	eventTitle: string | null;
	eventId?: string | null;
	/** The item's project: the show's, or the grant or sponsorship it is for. */
	projectName: string | null;
	/** ISO string — payload dates cross the bus serialized. */
	dueAt: string;
	groupName: string;
	groupSlug: string;
	/** Sent to the show's event lead rather than the committee (#2990). */
	forLead?: boolean;
}

/**
 * Every show item newly owed to one person in one reminder pass, both stages
 * together (#2507). Recipients are an item's live assignees, or the owning
 * committee's active members when nobody has it.
 */
export interface DeliverableDueEvent {
	recipient: { userId: string; userName: string; userEmail: string };
	items: DeliverableDueItem[];
}

/**
 * The last open task a task waits on was closed (#2625): one per assignee of
 * the task that is now ready to start.
 */
export interface TaskReadyEvent {
	workOrderId: string;
	title: string;
	/** The task whose closing freed it. */
	closedTitle: string;
	recipient: { userId: string; userName: string; userEmail: string };
}

export interface TaskAssignedEvent {
	workOrderId: string;
	title: string;
	/** ISO string, or null for a task with no deadline. */
	dueAt: string | null;
	recipient: { userId: string; userName: string; userEmail: string };
	/** Null when the account that did it is gone. */
	assignedByName: string | null;
}

export interface EventUnpublishedByStaffEvent {
	eventId: string;
	eventTitle: string;
	bandId: string;
	bandName: string;
	/** Staff resolution note, shared with the band so they can fix and republish. */
	notes: string | null;
	/** Band owner/admins to notify */
	bandAdmins: Array<{
		userId: string;
		userName: string;
		userEmail: string;
	}>;
}

/** A member's community listing entered the staff review queue. */
export interface CommunityEventSubmittedEvent {
	eventId: string;
	eventTitle: string;
	submitterUserId: string;
	submitterName: string;
	/** ISO string, like every other date on this bus. */
	startsAt: string;
}

/** Staff approved or turned down a community listing. */
export interface InstructorApplicationSubmittedEvent {
	instructorId: string;
	applicantUserId: string;
	applicantName: string;
	/** What they say they teach — enough for a staffer to triage without opening it. */
	headline: string | null;
}

/**
 * Somebody asked to join a group someone has to approve: a committee
 * application, or a request to a `by_application` group. Ids only; the listener
 * resolves the reviewers (`group/application-reviewers.ts`).
 */
export interface GroupApplicationSubmittedEvent {
	groupId: string;
	applicantUserId: string;
}

/** Staff paused or retired a teacher. The staff note is not carried: it is staff-only. */
export interface InstructorStatusEndedEvent {
	instructorId: string;
	userId: string;
	name: string;
	email: string;
	status: 'paused' | 'retired';
}

export interface InstructorApplicationReviewedEvent {
	instructorId: string;
	applicantUserId: string;
	applicantName: string;
	applicantEmail: string;
	approved: boolean;
	/**
	 * Required when it comes back. The note is the whole of a return state — a
	 * member who cannot see what was asked for cannot answer it.
	 */
	reviewNotes: string | null;
}

export interface CommunityEventReviewedEvent {
	eventId: string;
	eventTitle: string;
	submitterUserId: string;
	submitterName: string;
	submitterEmail: string;
	approved: boolean;
	/** Required on a rejection so the member can fix it and resubmit. */
	notes: string | null;
}

/** A public tip for the local resources directory, filed as pending (#1498). */
export interface LocalResourceSubmittedEvent {
	resourceId: string;
	name: string;
}

/** Staff published or returned a tipped listing whose submitter left an email. */
export interface LocalResourceReviewedEvent {
	resourceId: string;
	name: string;
	submitterEmail: string;
	published: boolean;
	staffNote: string | null;
}

/** Staff pulled a published community listing off the guide. */
export interface CommunityEventUnpublishedEvent {
	eventId: string;
	eventTitle: string;
	submitterUserId: string;
	submitterName: string;
	submitterEmail: string;
	notes: string | null;
}

export interface VolunteerHoursSubmittedEvent {
	logId: string;
	userId: string;
	userName: string;
	userEmail: string;
	roleName: string;
	/** Display hours, not stored minutes — email copy shouldn't do arithmetic. */
	hours: number;
	/** ISO string, like every other date on this bus. */
	workedOn: string;
	description: string;
	/** Why it waits for staff. Only a log with at least one is announced. */
	reasons: HourLogException[];
}

export interface VolunteerHoursReviewedEvent {
	logId: string;
	userId: string;
	userName: string;
	userEmail: string;
	roleName: string;
	hours: number;
	workedOn: string;
	reviewNotes: string | null;
	reviewedByName: string;
}

// ---------------------------------------------------------------------------
// Event map — keys are event names, values are payload types
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Membership (sustaining contribution) lifecycle
// ---------------------------------------------------------------------------
// Emitted from the Stripe webhook handlers rather than from a fifth
// `checkout.completed` listener. Two reasons: the money and the billing period
// are already in hand there, and `checkout.session.completed` and the first
// `invoice.paid` BOTH fire on a subscribe — a checkout listener would race the
// invoice one for who gets to send the receipt.
//
// Every payload carries the member's name and email so a listener need not
// re-read the row, which is the rule the rest of this file follows.
// ---------------------------------------------------------------------------

/**
 * A contribution invoice was paid — the first one (`membership.started`) or a
 * later cycle (`membership.renewed`). Same shape, because a receipt asks the
 * same questions either way; only the copy differs.
 *
 * The CTA points at /member/membership rather than Stripe's hosted invoice,
 * the way every other receipt in this repo points at our own page; the
 * itemised copy is one click further on, behind the billing-portal button.
 */
export interface MembershipPaymentEvent {
	userId: string;
	userName: string;
	userEmail: string;
	/** What the card was actually charged, for this invoice. The ledger reads this. */
	amountCents: number;
	/** The contribution line's amount: what the member gives each month, whoever paid it. */
	contributionCents: number;
	/** The part of this invoice a gift credit paid, so a receipt at $0.00 can say so. */
	fromBalanceCents: number;
	/**
	 * Free rehearsal HOURS this contribution buys per cycle.
	 *
	 * Converted at this boundary on purpose. `subscription.hoursPerReset` is
	 * stored in credits — 30-minute blocks, two to the hour — despite its name,
	 * and a listener writing "10 hours" for a five-hour benefit is the mistake
	 * that name invites. The credit unit stays inside the finance module, where
	 * it is documented.
	 */
	freeHoursPerMonth: number;
	/** End of the period this invoice covers — ISO, like every date here. */
	periodEnd: string;
	invoiceId: string;
	/** True when the member elected to cover the processing fee. */
	coveringFees: boolean;
}

/**
 * A gift reached its recipient's account (#3464). The recipient is told who
 * paid; the gifter's receipt is `MembershipGiftPaidEvent`. `startsMembership`
 * is true when the gift created the recipient's subscription, which then ends
 * at `coversUntil`.
 */
export interface MembershipGiftReceivedEvent {
	giftId: string;
	recipientUserId: string;
	recipientName: string;
	recipientEmail: string;
	gifterName: string;
	gifterEmail: string;
	amountCents: number;
	/** `hours` is set when this is an hours gift, which has no months. */
	giftKind: 'membership' | 'hours';
	hours: number | null;
	monthlyCents: number;
	monthsCovered: number;
	startsMembership: boolean;
	/** ISO; only when the gift created the subscription. */
	coversUntil: string | null;
}

/**
 * A gift was paid (#3514). The gifter's receipt names the address they typed,
 * in the same words whether or not it matched a member. `resendToken` is set
 * on gifts started by email: the receipt links to the page that corrects it.
 */
export interface MembershipGiftPaidEvent {
	giftId: string;
	gifterName: string;
	gifterEmail: string;
	recipientEmail: string;
	amountCents: number;
	giftKind: 'membership' | 'hours';
	hours: number | null;
	resendToken: string | null;
}

/** A paid gift has no verified account behind its address, so the address is invited. */
export interface MembershipGiftHeldEvent {
	giftId: string;
	recipientEmail: string;
	gifterName: string;
	amountCents: number;
	giftKind: 'membership' | 'hours';
	hours: number | null;
}

/** A held gift is still unclaimed 7 or 30 days after it was paid. */
export interface MembershipGiftReminderEvent extends MembershipGiftHeldEvent {
	kind: 'day_7' | 'day_30';
}

/**
 * A contribution invoice failed.
 *
 * Deliberately does NOT zero credits: Stripe retries on its own schedule, and
 * taking someone's rehearsal hours away on the first failed attempt would
 * punish a member whose card recovers on the second. The email is the whole
 * response — it asks them to fix the card before the retries run out.
 */
export interface MembershipPaymentFailedEvent {
	userId: string;
	userName: string;
	userEmail: string;
	amountCents: number;
	invoiceId: string;
	/** Stripe's own "pay this invoice" page, when it gave us one. */
	hostedInvoiceUrl: string | null;
	/** When Stripe will try the card again — ISO, null when it won't. */
	nextAttemptAt: string | null;
}

/**
 * The two ends of a membership finishing.
 *
 * `membership.cancellation_scheduled` fires when `cancelAtPeriodEnd` flips
 * false → true: the member cancelled in Stripe's billing portal, off-site,
 * and today comes back to the app to find nothing acknowledging it.
 * `endsAt` is the date their access actually stops, which is the one fact
 * that email exists to state.
 *
 * `membership.ended` fires when the subscription is gone and credits have been
 * zeroed. It is NOT redundant with the above: Stripe cancels a subscription on
 * its own once dunning is exhausted, and that path never sets
 * `cancelAtPeriodEnd`, so a failed-card lapse would otherwise end in silence.
 */
export interface MembershipLifecycleEvent {
	userId: string;
	userName: string;
	userEmail: string;
	/** Only on `cancellation_scheduled` — when the paid-through period runs out. */
	endsAt: string | null;
}

/** A release's yearly radio attestation is about to lapse (#1516). */
export interface RadioAttestationDueEvent {
	stage: '30d' | '7d';
	releaseId: string;
	releaseTitle: string;
	bandName: string;
	bandSlug: string;
	/** `YYYY-MM-DD` */
	expiresOn: string;
	bandAdmins: Array<{ userId: string; userName: string; userEmail: string }>;
}

export type DomainEvents = {
	'checkout.completed': CheckoutCompletedEvent;
	'reservation.created': ReservationCreatedEvent;
	'reservation.rescheduled': ReservationRescheduledEvent;
	'reservation.confirmed': ReservationConfirmedEvent;
	'reservation.cancelled': ReservationCancelledEvent;
	'reservation.reminder_due': ReservationReminderDueEvent;
	'reservation.door_code_ready': DoorCodeReadyEvent;
	'reservation.payment_due': ReservationPaymentDueEvent;
	'reservation.first_visit_due': FirstVisitDueEvent;
	'ticket.purchased': TicketPurchasedEvent;
	'audio.purchased': AudioPurchasedEvent;
	'audio.radio_attestation_due': RadioAttestationDueEvent;
	// The four moments a sustaining membership touches somebody's money. All
	// emitted from src/lib/server/finance/webhook-handlers.ts.
	'membership.started': MembershipPaymentEvent;
	'membership.renewed': MembershipPaymentEvent;
	'membership.gift_received': MembershipGiftReceivedEvent;
	'membership.gift_paid': MembershipGiftPaidEvent;
	'membership.gift_held': MembershipGiftHeldEvent;
	'membership.gift_reminder': MembershipGiftReminderEvent;
	'membership.payment_failed': MembershipPaymentFailedEvent;
	'membership.cancellation_scheduled': MembershipLifecycleEvent;
	'membership.ended': MembershipLifecycleEvent;
	'event.cancelled': EventCancelledEvent;
	'event.recurring_reservation_skipped': EventRecurringReservationSkippedEvent;
	'band.invitation_sent': BandInvitationSentEvent;
	'band.invitation_accepted': BandInvitationAcceptedEvent;
	'contact.form_submitted': ContactFormSubmittedEvent;
	'reservation.recurring_skipped': RecurringSkippedEvent;
	'reservation.recurring_waitlisted': RecurringWaitlistedEvent;
	'reservation.recurring_rescheduled': RecurringRescheduledEvent;
	'reservation.waitlist_slot_available': WaitlistSlotAvailableEvent;
	'reservation.waitlist_expired': WaitlistExpiredEvent;
	'equipment.loan_requested': EquipmentLoanRequestedEvent;
	'equipment.loan_scheduled': EquipmentLoanScheduledEvent;
	'equipment.loan_due': EquipmentLoanDueEvent;
	'classified.expiring': ClassifiedExpiringEvent;
	'development.deadline_due': DevelopmentDeadlineDueEvent;
	'equipment.checked_out': EquipmentCheckedOutEvent;
	'equipment.returned': EquipmentReturnedEvent;
	'equipment.report_resolved': EquipmentReportResolvedEvent;
	'group_invite.created': GroupInviteCreatedEvent;
	'group_invite.bulk_created': GroupInvitesBulkCreatedEvent;
	'member_invite.created': MemberInviteCreatedEvent;
	'group.members_added': GroupMembersAddedEvent;
	'announcement.published': AnnouncementPublishedEvent;
	'inbox.message_received': InboxMessageReceivedEvent;
	'inbox.message_sent': InboxMessageSentEvent;
	'inbox.direct_message': InboxDirectMessageEvent;
	'inbox.group_message': InboxGroupMessageEvent;
	'content.flagged': ContentFlaggedEvent;
	'suggestion.responded': SuggestionRespondedEvent;
	'suggestion.moderated': SuggestionModeratedEvent;
	'classified.moderated': ClassifiedModeratedEvent;
	'suggestion.edit_reviewed': SuggestionEditReviewedEvent;
	'moderation.appeal_filed': ModerationAppealFiledEvent;
	'moderation.appeal_decided': ModerationAppealDecidedEvent;
	'event.unpublished_by_staff': EventUnpublishedByStaffEvent;
	'community_event.submitted': CommunityEventSubmittedEvent;
	'community_event.reviewed': CommunityEventReviewedEvent;
	'local_resource.submitted': LocalResourceSubmittedEvent;
	'local_resource.reviewed': LocalResourceReviewedEvent;
	'instructor.application_submitted': InstructorApplicationSubmittedEvent;
	'instructor.application_reviewed': InstructorApplicationReviewedEvent;
	'instructor.status_ended': InstructorStatusEndedEvent;
	'group.application_submitted': GroupApplicationSubmittedEvent;
	'community_event.unpublished': CommunityEventUnpublishedEvent;
	'event.lineup_invited': EventLineupInvitedEvent;
	'production.cancelled': ProductionCancelledEvent;
	'volunteer.deliverable_due': DeliverableDueEvent;
	'volunteer.task_ready': TaskReadyEvent;
	'volunteer.task_assigned': TaskAssignedEvent;
	'volunteer.orientation_unclaimed': OrientationUnclaimedEvent;
	'volunteer.hours_submitted': VolunteerHoursSubmittedEvent;
	'volunteer.hours_approved': VolunteerHoursReviewedEvent;
	'volunteer.hours_rejected': VolunteerHoursReviewedEvent;
	// The moments a place on a shift changes hands. All carry VolunteerShiftEvent
	// because the answer to "who, which shift, when" is the same question in each
	// case; only the audience differs — a claim is news for staff, a confirmation
	// is news for the member, and a cancellation is news for staff again because
	// the place has reopened.
	//
	// An invitation and its refusal bracket the rest: the ask is news for the
	// member, the no is news for whoever asked. Neither moves a place.
	'volunteer.signup_invited': VolunteerShiftEvent;
	'volunteer.signup_declined': VolunteerShiftEvent;
	'volunteer.signup_claimed': VolunteerShiftEvent;
	'volunteer.signup_confirmed': VolunteerShiftEvent;
	'volunteer.signup_cancelled': VolunteerShiftEvent;
	// Raised per person still on a shift that was called off, when staff press
	// "Notify all" — not by the cancel itself. Calling a shift off and telling
	// people about it are two decisions, and the roster is the list in between.
	'volunteer.shift_cancelled': VolunteerShiftEvent;
	'volunteer.shift_reminder_due': VolunteerShiftEvent;
	'volunteer.shift_completed': VolunteerShiftEvent;
	'volunteer.shift_feedback_due': VolunteerShiftEvent;
	'ballot.opened': BallotEvent;
	'ballot.certified': BallotEvent;
};

/** A ballot opened (electors hear) or was certified (every member hears). */
export interface BallotEvent {
	ballotId: string;
	title: string;
}

// ---------------------------------------------------------------------------
// Singleton emitter
// ---------------------------------------------------------------------------

export const domainEvents = new Emittery<DomainEvents>();
