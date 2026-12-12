import { describe, it, expect, vi, beforeEach } from 'vitest';
import { INVITE_EXPIRY_DAYS } from '#lib/config.js';
import { forEachTimeZone } from '#lib/test/clock-edges.js';
import { clubInstant, formatTime } from '#lib/utils/format.js';
import { doorCodeWindow } from '#lib/utils/door-code-window.js';
import { buildNotificationEmail } from './email/build-model';
import { normalizeNotificationModel } from './email/normalize-model';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockDispatch = vi.fn().mockResolvedValue(undefined);
const mockDispatchEmailOnly = vi.fn().mockResolvedValue(undefined);
const mockDispatchEmailOnlyBatch = vi.fn().mockResolvedValue(undefined);
const mockDispatchBatch = vi.fn().mockResolvedValue(undefined);

vi.mock('./dispatcher', () => ({
	dispatch: (...args: unknown[]) => mockDispatch(...args),
	dispatchEmailOnly: (...args: unknown[]) => mockDispatchEmailOnly(...args),
	dispatchEmailOnlyBatch: (...args: unknown[]) => mockDispatchEmailOnlyBatch(...args),
	dispatchBatch: (...args: unknown[]) => mockDispatchBatch(...args)
}));

vi.mock('#lib/server/sentry.js', () => ({ captureException: vi.fn() }));

const mockHasAccountForEmail = vi.fn(async (_email: string) => false);
vi.mock('#lib/server/user/verified-email-claims.js', () => ({
	hasAccountForEmail: (email: string) => mockHasAccountForEmail(email)
}));

const mockRoomBookedBefore = vi.fn(async (_rows: unknown) => new Map<string, Date>());
vi.mock('#lib/server/reservation/room-booked-before.js', () => ({
	roomBookedBefore: (rows: unknown) => mockRoomBookedBefore(rows)
}));

const mockStaffUsers = vi.fn(async (_cap?: string) => [
	{ id: 'staff-1', name: 'Ada', email: 'ada@test.com' },
	{ id: 'staff-2', name: 'Bo', email: 'bo@test.com' }
]);
vi.mock('#lib/server/authorization.js', () => ({
	listUsersWithCapability: (cap: string) => mockStaffUsers(cap)
}));

// A task's notice goes to its position, else its committee, else every holder
// (#2990). Unrouted by default, so it falls through to `mockStaffUsers`.
const mockTaskAudience = vi.fn(
	async (
		_workOrderId: string
	): Promise<{ userId: string; userName: string; userEmail: string }[] | null> => null
);
vi.mock('#lib/server/task/task-audience.js', () => ({
	taskNoticeRecipients: async (workOrderId: string, cap: string) =>
		(await mockTaskAudience(workOrderId)) ??
		(await mockStaffUsers(cap)).map((u) => ({ userId: u.id, userName: u.name, userEmail: u.email }))
}));

// Returns null when INBOX_REPLY_ADDRESS is unconfigured, which is a supported
// production state — both branches are exercised below.
const mockBuildReplyToAddress = vi.fn((threadId: string) => `reply+${threadId}.sig@replies.test`);
vi.mock('#lib/server/inbox/reply-address.js', () => ({
	buildReplyToAddress: (threadId: string) => mockBuildReplyToAddress(threadId)
}));

vi.mock('$app/env/private', async () =>
	(await import('#lib/testing/env-mock.js')).envMock({ STAFF_CONTACT_EMAIL: 'staff@test.com' })
);
vi.mock('$app/env/public', async () =>
	(await import('#lib/testing/env-mock.js')).envMock({ PUBLIC_SITE_URL: 'https://test.corvmc.com' })
);

// Capture event handlers.
//
// A LIST per event, not one slot: emittery allows several listeners on one
// event and this file registers two on `volunteer.signup_confirmed` — the
// roster email to the volunteer, and the orientation email to the member they
// are meeting. A single slot would silently keep only whichever registered last
// and quietly test the wrong one.
const handlers: Record<string, ((...args: any[]) => any)[]> = {};
vi.mock('#lib/server/event-bus/event-bus.js', () => ({
	domainEvents: {
		on: (event: string, handler: (...args: any[]) => any) => {
			(handlers[event] ??= []).push(handler);
		},
		emit: vi.fn()
	}
}));

// The orientation listener reads the member behind an orientation shift, and
// looks up their name and address. Null by default: most shifts are not
// orientations, and that branch returns before it dispatches anything.
const mockOrientationOwnerOf = vi.fn(
	async (_shiftId: string): Promise<{ userId: string; name: string; email: string } | null> => null
);
vi.mock('#lib/server/volunteer/orientation-service.js', () => ({
	orientationOwnerOf: (id: string) => mockOrientationOwnerOf(id)
}));

const mockApplicationNotice = vi.fn(async (_groupId: string, _applicantUserId: string) => ({
	groupName: 'Booking Committee',
	applicantName: 'Ada',
	reviewers: [
		{ id: 'chair-1', name: 'Cy', email: 'cy@test.com', href: '/member/groups/booking' },
		{ id: 'chair-2', name: 'Di', email: 'di@test.com', href: '/member/groups/booking' }
	]
}));
vi.mock('#lib/server/group/application-reviewers.js', () => ({
	applicationNotice: (g: string, u: string) => mockApplicationNotice(g, u)
}));

const mockMembersAddedNotice = vi.fn(async (_groupId: string, _addedById: string) => ({
	groupName: 'Real Book Club',
	groupSlug: 'real-book-club',
	groupKind: 'club' as const,
	addedByName: 'Sam'
}));
vi.mock('#lib/server/group/roster-import-service.js', () => ({
	membersAddedNotice: (g: string, a: string) => mockMembersAddedNotice(g, a)
}));

const { registerAllNotificationListeners } = await import('./notification-listeners');

// Emittery wraps emitted payloads as `{ name, data }` before invoking
// listeners. Calling handlers directly in tests must mirror that envelope.
function emit(event: string, payload: unknown): Promise<unknown> {
	return Promise.all((handlers[event] ?? []).map((h) => h({ data: payload })));
}

function paragraphText(model: { paragraphs?: { text: string }[] }): string {
	return (model.paragraphs ?? []).map((p) => p.text).join('\n');
}

interface Detail {
	label: string;
	value: string;
}

/** The details-card rows as "Label: value" lines, for substring assertions. */
function detailText(model: { details?: Detail[] }): string {
	return (model.details ?? []).map((d) => `${d.label}: ${d.value}`).join('\n');
}

function detailLabels(model: { details?: Detail[] }): string[] {
	return (model.details ?? []).map((d) => d.label);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
	vi.clearAllMocks();
	// The registry holds a list per event now, and almost every describe
	// re-registers in its own `beforeEach` — so without this the lists grow and
	// one emit fans out to every copy registered so far.
	for (const key of Object.keys(handlers)) delete handlers[key];
});

// All transactional emails (except ticket-confirmation + inbox-reply) render
// through the single generic `notification` template.

const volunteerPayload = {
	logId: 'log-1',
	userId: 'user-1',
	userName: 'Bob',
	userEmail: 'u@test.com',
	roleName: 'Front Desk',
	hours: 2,
	workedOn: '2026-05-21T19:00:00.000Z',
	reviewNotes: null as string | null,
	reviewedByName: 'Ada'
};

describe('registerAllNotificationListeners', () => {
	it('registers handlers for all expected events', () => {
		registerAllNotificationListeners();

		for (const event of [
			'ticket.purchased',
			'event.cancelled',
			'reservation.reminder_due',
			'reservation.payment_due',
			'reservation.confirmed',
			'reservation.cancelled',
			'band.invitation_sent',
			'band.invitation_accepted',
			'group_invite.created',
			'group_invite.bulk_created',
			'group.members_added',
			'announcement.published',
			'reservation.recurring_skipped',
			'reservation.recurring_waitlisted',
			'reservation.recurring_rescheduled',
			'reservation.waitlist_slot_available',
			'reservation.waitlist_expired',
			'equipment.loan_scheduled',
			'equipment.loan_requested',
			'equipment.checked_out',
			'equipment.loan_due',
			'equipment.returned',
			'equipment.report_resolved',
			'contact.form_submitted',
			'volunteer.hours_submitted',
			'volunteer.hours_approved',
			'volunteer.hours_rejected',
			'membership.started',
			'membership.renewed',
			'membership.gift_received',
			'membership.gift_paid',
			'membership.gift_held',
			'membership.gift_reminder',
			'membership.payment_failed',
			'membership.cancellation_scheduled',
			'membership.ended'
		]) {
			expect(handlers[event], event).toBeDefined();
		}
	});
});

/**
 * Regression for #1160. Every shift notification read `roleName`, so a member
 * who claimed "Spring Deep Clean" was told about "Work Parties" — and the
 * notification is where that ambiguity bites hardest, arriving with no date
 * column beside it to tell two Saturday work parties apart.
 */
describe('what a shift notification calls the shift', () => {
	beforeEach(() => registerAllNotificationListeners());

	const shift = {
		signupId: 'sg-9',
		shiftId: 'wo-9',
		userId: 'vol-9',
		userName: 'Sam',
		userEmail: 'sam@test.com',
		roleName: 'Work Parties',
		title: null as string | null,
		eventTitle: null as string | null,
		startsAt: '2026-09-06T00:45:00.000Z',
		endsAt: '2026-09-06T01:30:00.000Z'
	};

	const dispatchedTitle = (type: string) =>
		(
			mockDispatch.mock.calls.find(([a]) => (a as { type: string }).type === type)?.[0] as {
				title: string;
			}
		).title;

	it("uses the shift's own name when it has one", async () => {
		await emit('volunteer.signup_confirmed', { ...shift, title: 'Spring Deep Clean' });

		expect(dispatchedTitle('volunteer_shift_confirmed')).toContain('Spring Deep Clean');
		expect(dispatchedTitle('volunteer_shift_confirmed')).not.toContain('Work Parties');
	});

	it('falls back to the show it staffs', async () => {
		await emit('volunteer.signup_confirmed', { ...shift, eventTitle: 'The Velvet Sound' });

		expect(dispatchedTitle('volunteer_shift_confirmed')).toContain('The Velvet Sound');
	});

	it('falls back to the role when it is all there is', async () => {
		// The pre-#1159 shape, and still the common one: a shift with no name and
		// no event has only its role to go on.
		await emit('volunteer.signup_confirmed', shift);

		expect(dispatchedTitle('volunteer_shift_confirmed')).toContain('Work Parties');
	});

	it('names the shift on the reminder too, not just the confirmation', async () => {
		await emit('volunteer.shift_reminder_due', { ...shift, title: 'Spring Deep Clean' });

		expect(dispatchedTitle('volunteer_shift_reminder')).toContain('Spring Deep Clean');
	});
});

/**
 * A place reopening is the task's news (#2990): it goes to the position the task
 * waits on, else its committee, and to every coordinator only when neither has
 * anybody. A claim still goes to coordinators: confirming it needs the roster
 * grant, which no committee carries.
 */
describe('shift notices route to the task first', () => {
	beforeEach(() => {
		registerAllNotificationListeners();
		mockDispatch.mockClear();
		mockTaskAudience.mockReset().mockResolvedValue(null);
	});

	const signup = {
		signupId: 'sg-1',
		shiftId: 'sh-1',
		workOrderId: 'wo-1',
		userId: 'vol-1',
		userName: 'Sam',
		userEmail: 'sam@test.com',
		roleName: 'Door',
		title: null,
		eventTitle: null,
		startsAt: '2026-09-06T00:45:00.000Z',
		endsAt: '2026-09-06T01:30:00.000Z'
	};
	const recipientsOf = (type: string) =>
		mockDispatch.mock.calls
			.map(([a]) => a as { type: string; userId: string })
			.filter((a) => a.type === type)
			.map((a) => a.userId);

	for (const [event, type] of [
		['volunteer.signup_declined', 'volunteer_shift_declined'],
		['volunteer.signup_cancelled', 'volunteer_shift_dropped']
	] as const) {
		it(`sends ${type} to the task's position holder and nobody else`, async () => {
			mockTaskAudience.mockResolvedValue([
				{ userId: 'holder', userName: 'Hol', userEmail: 'hol@test.com' }
			]);
			await emit(event, signup);
			expect(mockTaskAudience).toHaveBeenCalledWith('wo-1');
			expect(recipientsOf(type)).toEqual(['holder']);
		});

		it(`sends ${type} to every coordinator when the task routes nowhere`, async () => {
			await emit(event, signup);
			expect(recipientsOf(type)).toEqual(['staff-1', 'staff-2']);
		});
	}

	it('still sends a claim to every coordinator', async () => {
		mockTaskAudience.mockResolvedValue([
			{ userId: 'holder', userName: 'Hol', userEmail: 'hol@test.com' }
		]);
		await emit('volunteer.signup_claimed', signup);
		expect(recipientsOf('volunteer_shift_claimed')).toEqual(['staff-1', 'staff-2']);
	});
});

/**
 * The member being shown around is told who is meeting them.
 *
 * Two listeners sit on `volunteer.signup_confirmed`: the roster email to the
 * volunteer, and this one. It has to reach the member behind the booking, not
 * the volunteer in the payload, and it has to stay silent for the ordinary
 * shifts that make up almost all of that event's traffic.
 */
describe('orientation_confirmed handler', () => {
	beforeEach(() => registerAllNotificationListeners());

	const signup = {
		signupId: 'sg-1',
		shiftId: 'wo-1',
		userId: 'vol-1',
		userName: 'Sam',
		userEmail: 'sam@test.com',
		roleName: 'Rehearsal Orientation',
		title: null,
		eventTitle: null,
		startsAt: '2026-09-06T00:45:00.000Z',
		endsAt: '2026-09-06T01:30:00.000Z'
	};

	it('writes to the member being met, not the volunteer doing the meeting', async () => {
		mockOrientationOwnerOf.mockResolvedValueOnce({
			userId: 'member-1',
			name: 'Wren',
			email: 'wren@test.com'
		});

		await emit('volunteer.signup_confirmed', signup);

		const call = mockDispatch.mock.calls.find(
			([a]) => (a as { type: string }).type === 'orientation_confirmed'
		);
		expect(call).toBeDefined();

		const arg = call![0] as {
			userId: string;
			userEmail: string;
			title: string;
			email: { paragraphs?: { text: string }[] };
		};
		expect(arg.userId).toBe('member-1');
		expect(arg.userEmail).toBe('wren@test.com');
		// The volunteer's name is the useful part of the message — "somebody" is
		// not what makes this worth sending.
		expect(arg.title).toContain('Sam');
		expect(arg.email).toBeDefined();
		expect(paragraphText(arg.email)).toContain('Sam');
	});

	it('says nothing for an ordinary shift', async () => {
		// The default: `orientationOwnerOf` returns null for anything that is not
		// an orientation, which is almost every confirmed signup there is.
		await emit('volunteer.signup_confirmed', signup);

		expect(
			mockDispatch.mock.calls.filter(
				([a]) => (a as { type: string }).type === 'orientation_confirmed'
			)
		).toHaveLength(0);
	});

	it('still sends the volunteer their own roster email', async () => {
		mockOrientationOwnerOf.mockResolvedValueOnce({
			userId: 'member-1',
			name: 'Wren',
			email: 'wren@test.com'
		});

		await emit('volunteer.signup_confirmed', signup);

		const roster = mockDispatch.mock.calls.find(
			([a]) => (a as { type: string }).type === 'volunteer_shift_confirmed'
		);
		expect(roster).toBeDefined();
		expect((roster![0] as { userId: string }).userId).toBe('vol-1');
	});
});

describe('ticket.purchased handler (dedicated template)', () => {
	beforeEach(() => registerAllNotificationListeners());

	/** A paid two-ticket purchase with the buyer covering fees. */
	const purchase = {
		purchaseId: 'a1b2c3d4-5678-90ab-cdef-000000000000',
		eventId: 'event-1',
		attendeeName: 'Alice',
		attendeeEmail: 'alice@test.com',
		eventTitle: 'Jazz Night',
		eventDate: 'May 20',
		eventTime: '8:00 PM',
		ticketCodes: ['ABC123', 'DEF456'],
		quantity: 2,
		guestPurchase: false,
		unitPriceCents: 2000,
		subtotalCents: 4000,
		feesCents: 120,
		totalCents: 4120
	};

	/** The model handed to the ticket-confirmation template. */
	function ticketModel(): Record<string, unknown> {
		return mockDispatchEmailOnly.mock.calls[0][0].model;
	}

	it('sends email-only notification with the ticket-confirmation template', async () => {
		await emit('ticket.purchased', purchase);

		expect(mockDispatchEmailOnly).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'ticket_confirmation',
				toEmail: 'alice@test.com',
				templateAlias: 'ticket-confirmation',
				model: expect.objectContaining({
					multiple: true,
					ticketCodes: [{ code: 'ABC123' }, { code: 'DEF456' }]
				})
			})
		);
	});

	it('includes the receipt amounts, order id, and a link back to the tickets', async () => {
		await emit('ticket.purchased', purchase);

		expect(ticketModel()).toMatchObject({
			unitPrice: '$20.00',
			subtotal: '$40.00',
			feesCovered: true,
			fees: '$1.20',
			total: '$41.20',
			orderId: 'A1B2C3D4',
			ticketsUrl:
				'https://test.corvmc.com/events/event-1/tickets/success?purchase_id=a1b2c3d4-5678-90ab-cdef-000000000000'
		});
	});

	describe('account offer', () => {
		const guest = { ...purchase, guestPurchase: true };

		beforeEach(() => mockHasAccountForEmail.mockReset().mockResolvedValue(false));

		it('is offered to a guest purchase with no account under the address', async () => {
			await emit('ticket.purchased', guest);

			expect(mockHasAccountForEmail).toHaveBeenCalledWith('alice@test.com');
			const model = ticketModel();
			expect(model.accountOffered).toBe(true);
			const url = new URL(model.signupUrl as string);
			expect(url.origin).toBe('https://test.corvmc.com');
			expect(url.pathname).toBe('/login');
			expect(url.searchParams.get('email')).toBe('alice@test.com');
		});

		it('is withheld when an account holds the address', async () => {
			mockHasAccountForEmail.mockResolvedValue(true);
			await emit('ticket.purchased', guest);

			expect(ticketModel()).toMatchObject({ accountOffered: false, signupUrl: '' });
		});

		it('is withheld, without a lookup, when the purchase belongs to a member', async () => {
			await emit('ticket.purchased', { ...purchase, guestPurchase: false });

			expect(mockHasAccountForEmail).not.toHaveBeenCalled();
			expect(ticketModel().accountOffered).toBe(false);
		});

		it('still sends the receipt, without the offer, when the lookup throws', async () => {
			mockHasAccountForEmail.mockRejectedValueOnce(new Error('d1 down'));
			await emit('ticket.purchased', guest);

			expect(mockDispatchEmailOnly).toHaveBeenCalledTimes(1);
			expect(ticketModel().accountOffered).toBe(false);
		});
	});

	it('flags fees as not covered when none were charged', async () => {
		await emit('ticket.purchased', { ...purchase, feesCents: 0, totalCents: 4000 });

		expect(ticketModel()).toMatchObject({ feesCovered: false, total: '$40.00' });
	});
});

describe('door code ready', () => {
	beforeEach(() => registerAllNotificationListeners());

	it('tells the member the code, now that the lock has it', async () => {
		await emit('reservation.door_code_ready', {
			reservationId: 'res-1',
			code: '482913',
			userId: 'user-1',
			userEmail: 'user@test.com',
			userName: 'Bob',
			date: '2026-05-21',
			startTime: '10:00',
			endTime: '11:00'
		});

		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('door_code_ready');
		expect(params.userId).toBe('user-1');
		expect(detailText(params.email)).toContain('Door code: 482913');
		expect(params.href).toBe('/member/reservations');
	});

	it('states when the code starts working, from the window the lock is given', async () => {
		await emit('reservation.door_code_ready', {
			reservationId: 'res-1',
			code: '482913',
			userId: 'user-1',
			userEmail: 'user@test.com',
			userName: 'Bob',
			date: '2026-05-21',
			startTime: '19:00',
			endTime: '21:00'
		});

		const { opensAt } = doorCodeWindow({
			startsAt: clubInstant('2026-05-21', '19:00'),
			endsAt: clubInstant('2026-05-21', '21:00')
		});
		const values = mockDispatch.mock.calls[0][0].email.details.map(
			(d: { value: string }) => d.value
		);
		expect(values).toContain(formatTime(opensAt));
	});

	const ready = {
		reservationId: 'res-1',
		code: '482913',
		userId: 'user-1',
		userEmail: 'user@test.com',
		userName: 'Bob',
		date: '2026-05-21',
		startTime: '19:00',
		endTime: '21:00'
	} as const;
	const paragraphs = () =>
		mockDispatch.mock.calls[0][0].email.paragraphs.map((p: { text: string }) => p.text).join('\n');

	it('states when a booking before runs into the early-open minutes', async () => {
		const bookedUntil = new Date(clubInstant('2026-05-21', '19:00').getTime() - 3 * 60_000);
		mockRoomBookedBefore.mockResolvedValueOnce(new Map([['res-1', bookedUntil]]));

		await emit('reservation.door_code_ready', ready);

		expect(paragraphs()).toContain(formatTime(bookedUntil));
	});

	it('adds nothing when no booking overlaps', async () => {
		const count = () => {
			const { calls } = mockDispatch.mock;
			return calls[calls.length - 1][0].email.paragraphs.length;
		};
		await emit('reservation.door_code_ready', ready);
		const without = count();
		mockRoomBookedBefore.mockResolvedValueOnce(
			new Map([['res-1', clubInstant('2026-05-21', '18:55')]])
		);
		await emit('reservation.door_code_ready', ready);

		expect(count()).toBe(without + 1);
	});
});

describe('classified post expiring', () => {
	beforeEach(() => registerAllNotificationListeners());

	it('writes to the author and links to the post they can renew', async () => {
		await emit('classified.expiring', {
			postId: 'post-1',
			title: 'Drummer wanted',
			expiresOn: 'Wednesday, June 17, 2026',
			userId: 'user-1',
			userName: 'Bob',
			userEmail: 'user@test.com'
		});

		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('classified_expiring');
		expect(params.userId).toBe('user-1');
		expect(params.href).toBe('/member/classifieds/post-1');
	});
});

describe('classified post moderated', () => {
	beforeEach(() => registerAllNotificationListeners());

	const decision = {
		postId: 'post-1',
		title: 'Drummer wanted',
		note: 'Say what the band plays',
		authorUserId: 'user-1',
		authorName: 'Bob',
		authorEmail: 'user@test.com'
	};

	it('passes a takedown note to the author, linked to the post they can edit', async () => {
		await emit('classified.moderated', { ...decision, visibility: 'hidden' });

		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('classified_moderated');
		expect(params.userId).toBe('user-1');
		expect(params.href).toBe('/member/classifieds/post-1');
		expect(params.email.quote).toBe(decision.note);
	});

	it('words an approval differently from a takedown', async () => {
		await emit('classified.moderated', { ...decision, visibility: 'hidden' });
		await emit('classified.moderated', { ...decision, visibility: 'visible', note: null });

		const [down, up] = mockDispatch.mock.calls.map(([p]) => p);
		expect(up.title).not.toBe(down.title);
		expect(up.email.quote).toBeUndefined();
	});
});

describe('collapsed listeners use the generic template', () => {
	beforeEach(() => registerAllNotificationListeners());

	it('reservation.reminder_due → notification alias with subject/heading/cta', async () => {
		await emit('reservation.reminder_due', {
			userId: 'user-1',
			userEmail: 'user@test.com',
			userName: 'Bob',
			date: '2026-05-21',
			startTime: '10:00',
			endTime: '11:00'
		});

		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('reservation_reminder');
		expect(params.email).toBeDefined();
		expect(params.email.subject).toContain('May 21');
		expect(params.email.details.map((d: { value: string }) => d.value)).toEqual([
			'Thursday, May 21',
			'10:00 AM – 11:00 AM'
		]);
		// The button carries a label only; it follows the notification's own href,
		// and build-model.spec.ts owns turning that into an absolute URL.
		expect(params.email.cta).toEqual({ label: 'View my reservations' });
		expect(params.href).toBe('/member/reservations');
	});

	it('band.invitation_sent → notification alias', async () => {
		await emit('band.invitation_sent', {
			invitedUserId: 'user-2',
			invitedUserEmail: 'invited@test.com',
			invitedUserName: 'Bob',
			bandName: 'The Strokes',
			invitedByName: 'Alice'
		});

		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('band_invitation');
		expect(params.email).toBeDefined();
		expect(params.email.subject).toContain('Alice');
		expect(params.email.subject).toContain('The Strokes');
	});

	it('group_invite.created → email-only notification alias with signup link', async () => {
		await emit('group_invite.created', {
			email: 'new@test.com',
			token: 'tok-xyz',
			groupId: 'band-1',
			groupName: 'The Strokes',
			groupKind: 'band',
			role: 'member',
			invitedByName: 'Alice'
		});

		const params = mockDispatchEmailOnly.mock.calls[0][0];
		expect(params.type).toBe('group_invitation');
		expect(params.email).toBeDefined();
		expect(params.email.cta.url).toBe('/login?invite=tok-xyz');
		expect(params.email.footnote).toContain(String(INVITE_EXPIRY_DAYS));
	});

	/**
	 * The recipient has no account and no page open, so the copy is the only
	 * thing telling them what they are joining. While the table was
	 * `platform_invite` every row was a band and the email said so in its heading.
	 */
	it('group_invite.created → calls a club a club, not a band', async () => {
		await emit('group_invite.created', {
			email: 'new@test.com',
			token: 'tok-xyz',
			groupId: 'club-1',
			groupName: 'Real Book Club',
			groupKind: 'club',
			role: 'member',
			invitedByName: 'Alice'
		});

		const params = mockDispatchEmailOnly.mock.calls[0][0];
		expect(params.email.paragraphs[0].text).toContain('Real Book Club');
		// A club must never be described as a band — the vocabulary follows groupKind.
		expect(params.email.paragraphs[0].text).not.toContain('band');
		expect(params.email.heading).toContain('Real Book Club');
	});

	// Staff inviting somebody to CMC itself (#1830).
	it('member_invite.created → a sign-up link when no group was chosen', async () => {
		await emit('member_invite.created', {
			email: 'new@test.com',
			name: 'Nia',
			invitedByName: 'Alice',
			groups: [],
			token: null
		});

		const params = mockDispatchEmailOnly.mock.calls[0][0];
		expect(params.type).toBe('member_invitation');
		expect(params.toEmail).toBe('new@test.com');
		expect(params.email.recipientName).toBe('Nia');
		expect(params.email.subject).toContain('Alice');
		expect(params.email.cta.url).toBe('/login?register');
	});

	it('member_invite.created → names each group and links through its invite', async () => {
		await emit('member_invite.created', {
			email: 'new@test.com',
			name: null,
			invitedByName: 'Alice',
			groups: [
				{ name: 'Real Book Club', kind: 'club' },
				{ name: 'Booking', kind: 'committee' }
			],
			token: 'tok-club'
		});

		const params = mockDispatchEmailOnly.mock.calls[0][0];
		expect(params.email.recipientName).toBeUndefined();
		expect(params.email.cta.url).toBe('/login?invite=tok-club');
		const text = params.email.paragraphs.map((p: { text: string }) => p.text).join(' ');
		expect(text).toContain('club Real Book Club');
		expect(text).toContain('committee Booking');
	});

	// A staff roster import: one batch, each address carrying its own link.
	it('group_invite.bulk_created → one batched send with a link per address', async () => {
		await emit('group_invite.bulk_created', {
			groupId: 'club-1',
			groupName: 'Real Book Club',
			groupKind: 'club',
			role: 'member',
			invitedByName: 'Alice',
			invites: [
				{ email: 'a@test.com', token: 'tok-a' },
				{ email: 'b@test.com', token: 'tok-b' }
			]
		});

		expect(mockDispatchEmailOnly).not.toHaveBeenCalled();
		const [type, messages] = mockDispatchEmailOnlyBatch.mock.calls[0];
		expect(type).toBe('group_invitation');
		expect(messages.map((m: { toEmail: string }) => m.toEmail)).toEqual([
			'a@test.com',
			'b@test.com'
		]);
		expect(messages[1].email.cta.url).toBe('/login?invite=tok-b');
		expect(messages[0].email.paragraphs[0].text).toContain('club Real Book Club');
	});

	// Added by staff with nothing to accept, so the member hears it from us.
	it('group.members_added → one batched dispatch to every added member', async () => {
		await emit('group.members_added', {
			groupId: 'club-1',
			userIds: ['u-1', 'u-2'],
			addedById: 'staff-1'
		});

		expect(mockMembersAddedNotice).toHaveBeenCalledWith('club-1', 'staff-1');
		expect(mockDispatchBatch).toHaveBeenCalledTimes(1);
		expect(mockDispatch).not.toHaveBeenCalled();
		const params = mockDispatchBatch.mock.calls[0][0];
		expect(params.type).toBe('group_member_added');
		expect(params.userIds).toEqual(['u-1', 'u-2']);
		expect(params.title).toBe("You've been added to Real Book Club");
		expect(params.href).toBe('/member/groups/real-book-club');
		expect(params.email.subject).toContain('Real Book Club');
		expect(params.email.paragraphs[0].text).toContain('Sam added you to the club Real Book Club');
	});

	it('group.members_added → nothing when the group is gone', async () => {
		mockMembersAddedNotice.mockResolvedValueOnce(null as never);
		await emit('group.members_added', { groupId: 'x', userIds: ['u-1'], addedById: 's' });
		expect(mockDispatchBatch).not.toHaveBeenCalled();
	});

	it('audio.purchased → absolute download and release links', async () => {
		await emit('audio.purchased', {
			purchaseId: 'p-1',
			downloadToken: 'tok-1',
			buyerEmail: 'buyer@test.com',
			releaseTitle: 'Album',
			releaseSlug: 'album',
			bandName: 'Band',
			bandSlug: 'band',
			amountPaidCents: 0,
			platformFeeCents: 0,
			bandNetCents: 0
		});

		const { email } = mockDispatchEmailOnly.mock.calls[0][0];
		expect(email.cta.url).toBe('https://test.corvmc.com/music/download/tok-1');
		expect(email.footnote).toContain('https://test.corvmc.com/music/band/album');
	});

	const contactFormEvent = {
		threadId: 'thread-9',
		name: 'Charlie',
		email: 'charlie@test.com',
		subject: 'General Inquiry',
		message: 'Hello, I have a question'
	};

	it('contact.form_submitted → plaintext contact-alert template to staff', async () => {
		await emit('contact.form_submitted', contactFormEvent);

		const params = mockDispatchEmailOnly.mock.calls[0][0];
		expect(params.type).toBe('contact_form');
		expect(params.toEmail).toBe('staff@test.com');
		// Not the generic template: staff can reply to this one, so it is
		// plaintext with no layout.
		expect(params.templateAlias).toBe('contact-alert');
		expect(params.model.subject).toContain('General Inquiry');
		expect(params.model.contactName).toBe('Charlie');
		expect(params.model.contactEmail).toBe('charlie@test.com');
		expect(params.model.formSubject).toBe('General Inquiry');
		// `>`-quoted before it reaches the template, so it survives into the
		// staffer's reply as a quote rather than as literal fence text.
		expect(params.model.message).toBe('> Hello, I have a question');
		expect(params.model.threadUrl).toBe('https://test.corvmc.com/staff/inbox/thread-9');
	});

	it('contact.form_submitted → a performance inquiry goes to booking, with the thread Reply-To', async () => {
		await emit('contact.form_submitted', { ...contactFormEvent, subject: 'Performance Inquiry' });

		const params = mockDispatchEmailOnly.mock.calls[0][0];
		expect(params.toEmail).toBe('booking@corvmc.org');
		expect(params.replyTo).toBe('reply+thread-9.sig@replies.test');
	});

	it('contact.form_submitted → replies route back through the thread address', async () => {
		await emit('contact.form_submitted', contactFormEvent);

		const params = mockDispatchEmailOnly.mock.calls[0][0];
		expect(params.replyTo).toBe('reply+thread-9.sig@replies.test');
	});

	it('contact.form_submitted → falls back to the sender when no reply address is configured', async () => {
		mockBuildReplyToAddress.mockReturnValueOnce(null as unknown as string);

		await emit('contact.form_submitted', contactFormEvent);

		// An unlogged reply that arrives beats a logged one that never sends.
		const params = mockDispatchEmailOnly.mock.calls[0][0];
		expect(params.replyTo).toBe('charlie@test.com');
	});

	it('loan_requested → notification alias, omits notes line when none', async () => {
		await emit('equipment.loan_requested', {
			userName: 'Bob',
			equipmentName: 'SM58',
			memberNotes: null,
			requestedPickupDate: '2026-06-01',
			loanId: 'loan-1'
		});

		const params = mockDispatchEmailOnly.mock.calls[0][0];
		expect(params.email).toBeDefined();
		expect(detailLabels(params.email)).not.toContain('Notes');
		expect(params.email.cta.url).toBe('/staff/inventory/loans/loan-1');
	});
});

describe('event.cancelled handler', () => {
	beforeEach(() => registerAllNotificationListeners());

	it('uses dispatch (generic alias) for holders with a userId', async () => {
		await emit('event.cancelled', {
			eventTitle: 'Jazz Night',
			eventDate: 'May 20',
			refundNote: 'Full refund within 5 days',
			ticketHolders: [{ attendeeName: 'Alice', attendeeEmail: 'alice@test.com', userId: 'user-1' }]
		});

		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('event_cancellation');
		expect(params.email).toBeDefined();
		expect(params.email.subject).toContain('Jazz Night');
	});

	it('uses dispatchEmailOnly (generic alias) for holders without a userId', async () => {
		await emit('event.cancelled', {
			eventTitle: 'Jazz Night',
			eventDate: 'May 20',
			refundNote: 'Full refund within 5 days',
			ticketHolders: [{ attendeeName: 'Bob', attendeeEmail: 'bob@test.com', userId: null }]
		});

		expect(mockDispatchEmailOnly).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'event_cancellation',
				email: expect.objectContaining({ heading: 'Event cancelled' })
			})
		);
	});

	it('continues notifying remaining holders if one fails', async () => {
		mockDispatch.mockRejectedValueOnce(new Error('fail'));

		await emit('event.cancelled', {
			eventTitle: 'Jazz Night',
			eventDate: 'May 20',
			refundNote: 'Refund pending',
			ticketHolders: [
				{ attendeeName: 'Alice', attendeeEmail: 'alice@test.com', userId: 'user-1' },
				{ attendeeName: 'Bob', attendeeEmail: 'bob@test.com', userId: 'user-2' }
			]
		});

		expect(mockDispatch).toHaveBeenCalledTimes(2);
	});
});

describe('band.invitation_accepted handler', () => {
	beforeEach(() => registerAllNotificationListeners());

	it('notifies each band admin via the generic alias', async () => {
		await emit('band.invitation_accepted', {
			acceptedByName: 'Charlie',
			bandName: 'The Strokes',
			bandId: 'band-1',
			bandAdmins: [
				{ userId: 'admin-1', userEmail: 'admin1@test.com', userName: 'Alice' },
				{ userId: 'admin-2', userEmail: 'admin2@test.com', userName: 'Dave' }
			]
		});

		expect(mockDispatch).toHaveBeenCalledTimes(2);
		const first = mockDispatch.mock.calls[0][0];
		expect(first.type).toBe('band_invitation_accepted');
		expect(first.email).toBeDefined();
		expect(first.email.subject).toContain('Charlie');
		expect(first.email.subject).toContain('The Strokes');
	});

	it('continues notifying remaining admins if one fails', async () => {
		mockDispatch.mockRejectedValueOnce(new Error('fail'));

		await emit('band.invitation_accepted', {
			acceptedByName: 'Charlie',
			bandName: 'The Strokes',
			bandId: 'band-1',
			bandAdmins: [
				{ userId: 'admin-1', userEmail: 'admin1@test.com', userName: 'Alice' },
				{ userId: 'admin-2', userEmail: 'admin2@test.com', userName: 'Dave' }
			]
		});

		expect(mockDispatch).toHaveBeenCalledTimes(2);
	});
});

// ---------------------------------------------------------------------------
// Gap listeners (new)
// ---------------------------------------------------------------------------

describe('equipment.checked_out handler', () => {
	beforeEach(() => registerAllNotificationListeners());

	it('emails the member a checkout confirmation', async () => {
		await emit('equipment.checked_out', {
			loanId: 'l1',
			userId: 'user-1',
			userName: 'Bob',
			userEmail: 'user@test.com',
			equipmentName: 'SM58'
		});

		expect(mockDispatch).toHaveBeenCalledTimes(1);
		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('equipment_checked_out');
		expect(params.userEmail).toBe('user@test.com');
		expect(params.email).toBeDefined();
		expect(params.email.subject).toContain('SM58');
	});
});

describe('equipment.returned handler', () => {
	beforeEach(() => registerAllNotificationListeners());

	it('emails a return summary with charge breakdown when charged', async () => {
		await emit('equipment.returned', {
			loanId: 'l1',
			userId: 'user-1',
			userName: 'Bob',
			userEmail: 'user@test.com',
			equipmentName: 'SM58',
			totalChargeCents: 1500,
			creditsCents: 500,
			cashCents: 1000,
			daysBorrowed: 3
		});

		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('equipment_returned');
		expect(params.email).toBeDefined();
		const text = detailText(params.email);
		expect(text).toContain('3 days');
		expect(text).toContain('$15.00');
		expect(text).toContain('credits $5.00, cash $10.00');
	});

	it('omits the charge line when there is no charge', async () => {
		await emit('equipment.returned', {
			loanId: 'l1',
			userId: 'user-1',
			userName: 'Bob',
			userEmail: 'user@test.com',
			equipmentName: 'SM58',
			totalChargeCents: 0,
			creditsCents: 0,
			cashCents: 0,
			daysBorrowed: 1
		});

		const model = mockDispatch.mock.calls[0][0].email;
		expect(detailLabels(model)).not.toContain('Total charge');
		expect(detailText(model)).toContain('1 day');
	});
});

describe('equipment.report_resolved handler', () => {
	beforeEach(() => registerAllNotificationListeners());

	it('tells the reporter the unit is fixed and links back to it', async () => {
		await emit('equipment.report_resolved', {
			workOrderId: 'wo-1',
			assetId: 'as-1',
			userId: 'user-1',
			userName: 'Bob',
			userEmail: 'user@test.com',
			equipmentName: 'Fender Twin (AMP-3)'
		});

		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('equipment_report_resolved');
		expect(params.userId).toBe('user-1');
		expect(params.title).toContain('Fender Twin (AMP-3)');
		expect(params.href).toBe('/member/equipment/assets/as-1');
		expect(params.email.recipientName).toBe('Bob');
		expect(paragraphText(params.email)).toContain('report');
	});

	it('sends a building problem back to the dashboard it was reported from', async () => {
		await emit('equipment.report_resolved', {
			workOrderId: 'wo-2',
			assetId: null,
			userId: 'user-2',
			userName: 'Cy',
			userEmail: 'cy@test.com',
			equipmentName: 'Downstairs bathroom'
		});

		const params = mockDispatch.mock.calls[0][0];
		expect(params.href).toBe('/member');
		expect(paragraphText(params.email)).toContain('in Downstairs bathroom');
	});
});

describe('equipment.loan_due handler', () => {
	beforeEach(() => registerAllNotificationListeners());

	const loan = {
		loanId: 'l1',
		userId: 'user-1',
		userName: 'Bob',
		userEmail: 'user@test.com',
		equipmentName: 'SM58',
		dueDate: 'June 16'
	};

	it('asks nicely the day before', async () => {
		await emit('equipment.loan_due', { ...loan, stage: 'due_tomorrow', daysLate: 0 });

		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('equipment_loan_due');
		expect(params.title).toBe('SM58 is due back tomorrow');
		expect(params.email.paragraphs[0].text).not.toMatch(/overdue|late/i);
	});

	it('says how late it is once it is late, and pluralizes the day', async () => {
		await emit('equipment.loan_due', { ...loan, stage: 'overdue', daysLate: 1 });
		expect(mockDispatch.mock.calls[0][0].title).toBe('SM58 is 1 day overdue');

		mockDispatch.mockClear();
		await emit('equipment.loan_due', { ...loan, stage: 'overdue', daysLate: 3 });
		expect(mockDispatch.mock.calls[0][0].title).toBe('SM58 is 3 days overdue');
	});

	it('still names something when the loan is a free-form request', async () => {
		// `inventory_loan.item_id` is nullable and `listLoansDueBetween` left-joins
		// it, so a title of "null is 3 days overdue" is one row away.
		await emit('equipment.loan_due', {
			...loan,
			equipmentName: null,
			stage: 'overdue',
			daysLate: 3
		});
		expect(mockDispatch.mock.calls[0][0].title).toBe('Borrowed equipment is 3 days overdue');
	});

	it('uses one type for every stage, so silencing it silences all four', async () => {
		await emit('equipment.loan_due', { ...loan, stage: 'due_tomorrow', daysLate: 0 });
		await emit('equipment.loan_due', { ...loan, stage: 'overdue', daysLate: 7 });
		const types = mockDispatch.mock.calls.map((c) => c[0].type);
		expect(new Set(types)).toEqual(new Set(['equipment_loan_due']));
	});
});

// `confirmReservation` assembled an email-shaped payload — userEmail, date,
// startTime, endTime — wrapped the emit in a try/catch on the grounds that a
// listener must not fail a booking after the money moved, and had no listener.
// A member who booked and paid for a room was never told. #817.
describe('reservation.confirmed handler', () => {
	beforeEach(() => registerAllNotificationListeners());

	it('sends the member their confirmation', async () => {
		await emit('reservation.confirmed', {
			reservationId: 'r1',
			userId: 'user-1',
			userName: 'Bob',
			userEmail: 'user@test.com',
			date: '2026-05-21',
			startTime: '10:00',
			endTime: '11:00'
		});

		expect(mockDispatch).toHaveBeenCalledTimes(1);
		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('reservation_confirmed');
		expect(params.userEmail).toBe('user@test.com');
		expect(params.email.subject).toContain('May 21');
		expect(params.email.details).toEqual([
			{ label: 'Date', value: 'Thursday, May 21' },
			{ label: 'Time', value: '10:00 AM – 11:00 AM' }
		]);
	});
});

describe('reservation.cancelled handler', () => {
	beforeEach(() => registerAllNotificationListeners());

	const base = {
		reservationId: 'r1',
		userId: 'user-1',
		userName: 'Bob',
		userEmail: 'user@test.com',
		date: '2026-05-21',
		startTime: '10:00',
		endTime: '11:00'
	};

	it('emails the member when cancelled by staff', async () => {
		await emit('reservation.cancelled', { ...base, cancelledBy: 'staff' });

		expect(mockDispatch).toHaveBeenCalledTimes(1);
		const params = mockDispatch.mock.calls[0][0];
		expect(params.type).toBe('reservation_cancelled');
		expect(params.email).toBeDefined();
		expect(params.email.subject).toContain('May 21');
	});

	it('does NOT email when the member cancelled their own reservation', async () => {
		await emit('reservation.cancelled', { ...base, cancelledBy: 'member' });

		expect(mockDispatch).not.toHaveBeenCalled();
	});

	it('does NOT email a second time when a waitlist entry ran out of time', async () => {
		// The expiry path emits both events: `waitlist_expired`, which explains
		// what happened in the words that fit it, and `reservation.cancelled`, for
		// the listeners that act on a released slot. Only the first is a letter to
		// the member.
		await emit('reservation.cancelled', {
			...base,
			cancelledBy: 'system',
			cause: 'waitlist_expired'
		});

		expect(mockDispatch).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// Blanket guards across every generic-alias email
// ---------------------------------------------------------------------------
// These two defects each shipped in ~19 emails at once because nothing checked
// the whole set. Assert over every model any listener produces, so a new
// listener can't reintroduce them.

describe('volunteer hour-log handlers', () => {
	beforeEach(() => registerAllNotificationListeners());

	// Fans out per-staffer rather than to one STAFF_CONTACT_EMAIL, so the queue
	// gets an in-app badge and each staffer's own preference is honored.
	it('dispatches a submission to every staff member in-app', async () => {
		await emit('volunteer.hours_submitted', {
			logId: 'log-1',
			userId: 'user-1',
			userName: 'Bob',
			userEmail: 'u@test.com',
			roleName: 'Front Desk',
			hours: 2,
			workedOn: '2026-05-21T19:00:00.000Z',
			description: 'Covered the door',
			reasons: ['long']
		});

		expect(mockDispatch).toHaveBeenCalledTimes(2);
		expect(mockDispatchEmailOnly).not.toHaveBeenCalled();
		expect(mockDispatch.mock.calls.map((c) => c[0].userId)).toEqual(['staff-1', 'staff-2']);
	});

	it('carries no email template on the staff submission notice', async () => {
		await emit('volunteer.hours_submitted', {
			logId: 'log-1',
			userId: 'user-1',
			userName: 'Bob',
			userEmail: 'u@test.com',
			roleName: 'Front Desk',
			hours: 2,
			workedOn: '2026-05-21T19:00:00.000Z',
			description: 'Covered the door',
			reasons: ['long']
		});

		expect(mockDispatch.mock.calls[0][0].email).toBeUndefined();
		expect(mockDispatch.mock.calls[0][0].href).toBe('/staff/volunteering/hours');
		// Only exceptions are announced, so the notice says which one.
		expect(mockDispatch.mock.calls[0][0].body).toContain('Long entry');
	});

	// One staffer with a bad address must not swallow the rest of the fan-out.
	it('keeps notifying staff after one dispatch throws', async () => {
		mockDispatch.mockRejectedValueOnce(new Error('bad address'));

		await emit('volunteer.hours_submitted', {
			logId: 'log-1',
			userId: 'user-1',
			userName: 'Bob',
			userEmail: 'u@test.com',
			roleName: 'Front Desk',
			hours: 2,
			workedOn: '2026-05-21T19:00:00.000Z',
			description: 'Covered the door',
			reasons: ['long']
		});

		expect(mockDispatch).toHaveBeenCalledTimes(2);
	});

	it('emails the member on approval with date, role, and hours', async () => {
		await emit('volunteer.hours_approved', { ...volunteerPayload });

		const call = mockDispatch.mock.calls[0][0];
		expect(call.userId).toBe('user-1');
		expect(call.email).toBeDefined();
		expect(detailLabels(call.email)).toEqual(['Date', 'Role', 'Hours']);
		expect(detailText(call.email)).toContain('Front Desk');
	});

	// The reason is the point of the rejection email — without it the member
	// can't correct and resubmit, which is why the service demands one.
	it('carries the reason on a rejection', async () => {
		await emit('volunteer.hours_rejected', {
			...volunteerPayload,
			reviewNotes: 'Looks like a duplicate'
		});

		const call = mockDispatch.mock.calls[0][0];
		expect(call.body).toBe('Looks like a duplicate');
		expect(detailLabels(call.email)).toContain('Reason');
		expect(paragraphText(call.email)).toContain('Looks like a duplicate');
	});

	it('pluralizes hours correctly', async () => {
		await emit('volunteer.hours_approved', { ...volunteerPayload, hours: 1 });
		expect(mockDispatch.mock.calls[0][0].title).toContain('1 hour of');

		mockDispatch.mockClear();
		await emit('volunteer.hours_approved', { ...volunteerPayload, hours: 1.5 });
		expect(mockDispatch.mock.calls[0][0].title).toContain('1.5 hours');
	});
});

describe('every notification-alias model', () => {
	beforeEach(() => registerAllNotificationListeners());

	/** Fire one representative event per listener and collect the email models. */
	async function collectModels(): Promise<Record<string, unknown>[]> {
		const when = { date: '2026-05-21', startTime: '10:00', endTime: '11:00' };
		const member = { userId: 'user-1', userEmail: 'u@test.com', userName: 'Bob' };

		await emit('reservation.reminder_due', { ...member, ...when });
		await emit('reservation.confirmed', { ...member, ...when });
		await emit('reservation.cancelled', { ...member, ...when, cancelledBy: 'staff' });
		await emit('reservation.recurring_waitlisted', { ...member, ...when });
		await emit('reservation.recurring_rescheduled', { ...member, ...when, keptCount: 1 });
		await emit('reservation.waitlist_expired', { ...member, ...when });
		await emit('reservation.waitlist_slot_available', {
			...member,
			...when,
			reservationId: 'r1',
			confirmUrl: 'https://test.corvmc.com/confirm'
		});
		await emit('reservation.recurring_skipped', {
			...member,
			skippedDate: '2026-05-21',
			startTime: when.startTime,
			endTime: when.endTime,
			reason: 'Space closed'
		});
		await emit('event.recurring_reservation_skipped', {
			...member,
			...when,
			eventId: 'e1',
			eventTitle: 'Open Jam',
			reason: 'Conflict'
		});
		await emit('event.cancelled', {
			eventTitle: 'Jazz Night',
			eventDate: 'May 20',
			refundNote: 'Full refund',
			ticketHolders: [{ userId: 'user-1', attendeeName: 'Ada', attendeeEmail: 'a@test.com' }]
		});
		await emit('band.invitation_sent', {
			invitedUserId: 'user-2',
			invitedUserEmail: 'i@test.com',
			invitedUserName: 'Ada',
			invitedByName: 'Bob',
			bandName: 'Indigo Kiss'
		});
		await emit('band.invitation_accepted', {
			bandId: 'b1',
			bandName: 'Indigo Kiss',
			acceptedByName: 'Ada',
			bandAdmins: [{ userId: 'user-1', userEmail: 'u@test.com', userName: 'Bob' }]
		});
		await emit('group_invite.created', {
			email: 'new@test.com',
			token: 'tok',
			role: 'member',
			groupName: 'Indigo Kiss',
			groupKind: 'band',
			invitedByName: 'Bob'
		});
		await emit('equipment.loan_scheduled', {
			...member,
			equipmentName: 'SM58',
			scheduledPickupDate: '2026-06-01'
		});
		await emit('equipment.loan_requested', {
			userName: 'Bob',
			equipmentName: 'SM58',
			memberNotes: 'Ships Friday',
			requestedPickupDate: '2026-06-01',
			loanId: 'loan-1'
		});
		await emit('equipment.checked_out', { ...member, equipmentName: 'SM58' });
		await emit('equipment.loan_due', {
			...member,
			stage: 'overdue',
			daysLate: 3,
			loanId: 'l1',
			equipmentName: 'SM58',
			dueDate: 'June 16'
		});
		await emit('equipment.returned', {
			...member,
			loanId: 'l1',
			equipmentName: 'SM58',
			totalChargeCents: 1500,
			creditsCents: 500,
			cashCents: 1000,
			daysBorrowed: 3
		});
		await emit('contact.form_submitted', {
			threadId: 't9',
			name: 'Charlie',
			email: 'c@test.com',
			subject: 'Hi',
			message: 'Hello'
		});
		await emit('event.unpublished_by_staff', {
			bandId: 'b1',
			bandName: 'Indigo Kiss',
			eventTitle: 'Show',
			notes: 'Reported',
			bandAdmins: [{ userId: 'user-1', userEmail: 'u@test.com', userName: 'Bob' }]
		});
		await emit('volunteer.hours_approved', { ...volunteerPayload });
		await emit('volunteer.hours_rejected', {
			...volunteerPayload,
			reviewNotes: 'Looks like a duplicate'
		});

		return [
			...mockDispatch.mock.calls.filter((c) => c[0].email).map((c) => c[0].email),
			...mockDispatchEmailOnly.mock.calls.filter((c) => c[0].email).map((c) => c[0].email)
		];
	}

	it('never smuggles HTML into paragraphs or details', async () => {
		const models = await collectModels();
		expect(models.length).toBeGreaterThan(15);

		for (const model of models) {
			// The template escapes these fields, so any markup here would render
			// literally as "<strong>Date:</strong>" in the member's inbox.
			for (const p of (model.paragraphs ?? []) as { text: string }[]) {
				expect(p.text).not.toMatch(/<[a-z/]/i);
			}
			for (const d of (model.details ?? []) as Detail[]) {
				expect(`${d.label}${d.value}`).not.toMatch(/<[a-z/]/i);
			}
		}
	});

	it('produces a non-empty preheader for every email', async () => {
		const models = await collectModels();

		for (const model of models) {
			// Either written deliberately, or derived by the dispatcher's normalizer.
			const preview = normalizeNotificationModel(buildNotificationEmail(model as never) as never)
				.preview_text as string;
			expect(preview?.trim()).toBeTruthy();
		}
	});
});

// ---------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------
describe('membership notifications', () => {
	const paid = {
		userId: 'user-1',
		userName: 'Ada',
		userEmail: 'ada@test.com',
		amountCents: 2500,
		contributionCents: 2500,
		fromBalanceCents: 0,
		freeHoursPerMonth: 5,
		periodEnd: '2026-07-01T00:00:00.000Z',
		invoiceId: 'inv_1',
		coveringFees: false
	};

	beforeEach(() => {
		registerAllNotificationListeners();
	});

	it('states the contribution, and the gift credit that paid it, on a receipt at $0.00', async () => {
		await emit('membership.renewed', { ...paid, amountCents: 0, fromBalanceCents: 2500 });

		const call = callFor('membership_renewal_receipt');
		expect(detailText(call.email)).toContain('$25.00 / month');
		expect(detailLabels(call.email)).toContain('Paid from gift credit');
		expect(call.title).not.toContain('$0.00');
	});

	it('names the gifter to the recipient, and leaves the receipt to the paid event', async () => {
		await emit('membership.gift_received', {
			giftId: 'g1',
			recipientUserId: 'user-1',
			recipientName: 'Ada',
			recipientEmail: 'ada@test.com',
			gifterName: 'Pat Parent',
			gifterEmail: 'pat@test.com',
			amountCents: 6000,
			giftKind: 'membership',
			hours: null,
			monthlyCents: 1000,
			monthsCovered: 6,
			startsMembership: true,
			coversUntil: '2027-06-08T12:00:00.000Z'
		});

		const call = callFor('membership_gift_received');
		expect(call.userId).toBe('user-1');
		expect(call.email.details).toContainEqual({ label: 'From', value: 'Pat Parent' });
		expect(mockDispatchEmailOnly).not.toHaveBeenCalled();
	});

	it('tells the recipient of an hours gift the hours and that they do not expire', async () => {
		await emit('membership.gift_received', {
			giftId: 'g1',
			recipientUserId: 'user-1',
			recipientName: 'Ada',
			recipientEmail: 'ada@test.com',
			gifterName: 'Pat Parent',
			gifterEmail: 'pat@test.com',
			amountCents: 1500,
			giftKind: 'hours',
			hours: 1,
			monthlyCents: 0,
			monthsCovered: 0,
			startsMembership: false,
			coversUntil: null
		});

		const call = callFor('membership_gift_received');
		expect(call.email.details).toContainEqual({ label: 'Hours', value: '1 hour' });
		expect(JSON.stringify(call.email)).not.toMatch(/month|membership/i);
		expect(call.email.paragraphs[0].text).toContain('do not expire');
	});

	it('words a gift under one month of contribution without a months line', async () => {
		await emit('membership.gift_received', {
			giftId: 'g1',
			recipientUserId: 'user-1',
			recipientName: 'Ada',
			recipientEmail: 'ada@test.com',
			gifterName: 'Pat Parent',
			gifterEmail: 'pat@test.com',
			amountCents: 500,
			giftKind: 'membership',
			hours: null,
			monthlyCents: 2500,
			monthsCovered: 0,
			startsMembership: false,
			coversUntil: null
		});

		const call = callFor('membership_gift_received');
		expect(detailLabels(call.email)).not.toContain('Covers');
		expect(call.body).not.toContain('month');
	});

	describe('a gift addressed by email', () => {
		const paidEvent = {
			giftId: 'g1',
			gifterName: 'Pat Parent',
			gifterEmail: 'pat@test.com',
			recipientEmail: 'ada@test.com',
			amountCents: 6000,
			giftKind: 'membership',
			hours: null,
			resendToken: 'tok123'
		};
		const heldEvent = {
			giftId: 'g1',
			gifterName: 'Pat Parent',
			recipientEmail: 'ada@test.com',
			amountCents: 6000,
			giftKind: 'membership',
			hours: null
		};
		const sent = () => mockDispatchEmailOnly.mock.calls[0][0];

		it('sends the gifter a receipt that names the address and links to the resend page', async () => {
			await emit('membership.gift_paid', paidEvent);

			expect(sent()).toMatchObject({ type: 'membership_gift_receipt', toEmail: 'pat@test.com' });
			expect(detailText(sent().email)).toContain('ada@test.com');
			expect(sent().email.cta.url).toBe('/gift/resend/tok123');
		});

		it('words the receipt the same whether or not the address belongs to a member', async () => {
			mockHasAccountForEmail.mockResolvedValue(true);
			await emit('membership.gift_paid', paidEvent);
			const withAccount = sent();
			vi.clearAllMocks();
			mockHasAccountForEmail.mockResolvedValue(false);
			await emit('membership.gift_paid', paidEvent);

			expect(sent()).toEqual(withAccount);
			expect(mockHasAccountForEmail).not.toHaveBeenCalled();
		});

		it('leaves the correction link off a receipt with no token', async () => {
			await emit('membership.gift_paid', { ...paidEvent, resendToken: null });
			expect(sent().email.cta).toBeUndefined();
		});

		it('invites an address with no account to create one, returning to the membership page', async () => {
			mockHasAccountForEmail.mockResolvedValue(false);
			await emit('membership.gift_held', heldEvent);

			expect(sent()).toMatchObject({ type: 'membership_gift_invite', toEmail: 'ada@test.com' });
			const url = new URL(sent().email.cta.url, 'https://x.test');
			expect(url.pathname).toBe('/login');
			expect(url.searchParams.get('email')).toBe('ada@test.com');
			expect(url.searchParams.has('register')).toBe(true);
			expect(url.searchParams.get('redirect')).toBe('/member/membership');
		});

		it('asks an address with an account to verify it instead', async () => {
			mockHasAccountForEmail.mockResolvedValue(true);
			await emit('membership.gift_held', heldEvent);

			expect(sent().email.cta.url).toBe('/member/account');
		});

		it('still sends the invitation when the account lookup fails', async () => {
			mockHasAccountForEmail.mockRejectedValue(new Error('d1 down'));
			await emit('membership.gift_held', heldEvent);

			expect(sent()).toMatchObject({ type: 'membership_gift_invite' });
		});

		it('words an hours gift in hours, with no months, membership or expiry date', async () => {
			mockHasAccountForEmail.mockResolvedValue(false);
			const hoursEvent = { giftKind: 'hours', hours: 3, amountCents: 4500 };
			await emit('membership.gift_paid', { ...paidEvent, ...hoursEvent });
			const receipt = sent();
			vi.clearAllMocks();
			await emit('membership.gift_held', { ...heldEvent, ...hoursEvent });
			const invite = sent();

			expect(detailText(receipt.email)).toContain('Hours: 3 hours');
			expect(detailText(invite.email)).toContain('Hours: 3 hours');
			const words = JSON.stringify(
				[receipt.email, invite.email].map((email) => ({ ...email, cta: null })) // links are not wording
			);
			expect(words).not.toMatch(/month|membership|donat|tax/i);
		});

		it('sends a reminder under its own type to the address', async () => {
			mockHasAccountForEmail.mockResolvedValue(false);
			await emit('membership.gift_reminder', { ...heldEvent, kind: 'day_7' });

			expect(sent()).toMatchObject({ type: 'membership_gift_reminder', toEmail: 'ada@test.com' });
		});
	});

	function callFor(type: string) {
		return mockDispatch.mock.calls.find(([p]) => p.type === type)?.[0];
	}

	it('sends a receipt when a contribution starts', async () => {
		await emit('membership.started', paid);

		const call = callFor('membership_receipt');
		expect(call).toBeDefined();
		expect(call.userEmail).toBe('ada@test.com');
		expect(call.email).toBeDefined();
		expect(detailText(call.email)).toContain('$25.00 / month');
	});

	it('states the hours in hours, not in credits', async () => {
		// hoursPerReset is stored in 30-minute credits; a receipt that read them
		// straight would promise double the rehearsal time actually granted.
		await emit('membership.started', paid);

		expect(detailText(callFor('membership_receipt').email)).toContain('5 hours / month');
	});

	it('names the fee coverage only when the member opted into it', async () => {
		await emit('membership.started', paid);
		expect(detailLabels(callFor('membership_receipt').email)).not.toContain('Processing fees');

		vi.clearAllMocks();
		await emit('membership.started', { ...paid, coveringFees: true });
		expect(detailLabels(callFor('membership_receipt').email)).toContain('Processing fees');
	});

	it('sends the renewal receipt under its own, muteable type', async () => {
		await emit('membership.renewed', paid);

		// A separate type from the first receipt so a member can silence the
		// monthly one without losing the record of signing up.
		expect(callFor('membership_renewal_receipt')).toBeDefined();
		expect(callFor('membership_receipt')).toBeUndefined();
	});

	it('points a failed payment at the invoice the member can actually pay', async () => {
		await emit('membership.payment_failed', {
			userId: 'user-1',
			userName: 'Ada',
			userEmail: 'ada@test.com',
			amountCents: 2500,
			invoiceId: 'inv_2',
			hostedInvoiceUrl: 'https://stripe.test/pay',
			nextAttemptAt: '2026-07-05T00:00:00.000Z'
		});

		const call = callFor('membership_payment_failed');
		expect(call.email.cta.url).toBe('https://stripe.test/pay');
		expect(detailLabels(call.email)).toContain('Next attempt');
	});

	it('falls back to the membership page when Stripe gave no pay link', async () => {
		await emit('membership.payment_failed', {
			userId: 'user-1',
			userName: 'Ada',
			userEmail: 'ada@test.com',
			amountCents: 2500,
			invoiceId: 'inv_2',
			hostedInvoiceUrl: null,
			nextAttemptAt: null
		});

		const call = callFor('membership_payment_failed');
		// No URL of its own, so the button follows the notification to the
		// membership page — which is the fallback this test is named for.
		expect(call.email.cta).toEqual({ label: 'View my membership' });
		expect(call.href).toBe('/member/membership');
		expect(detailLabels(call.email)).not.toContain('Next attempt');
	});

	it('tells a cancelling member the date their benefits actually stop', async () => {
		await emit('membership.cancellation_scheduled', {
			userId: 'user-1',
			userName: 'Ada',
			userEmail: 'ada@test.com',
			endsAt: '2026-07-01T00:00:00.000Z'
		});

		const model = callFor('membership_cancellation_scheduled').email;
		expect(detailLabels(model)).toContain('Benefits run through');
		expect(paragraphText(model)).toContain('not be charged again');
	});

	it('says what happened to the recurring bookings when a membership ends', async () => {
		await emit('membership.ended', {
			userId: 'user-1',
			userName: 'Ada',
			userEmail: 'ada@test.com',
			endsAt: null
		});

		const call = callFor('membership_ended');
		expect(call.email.footnote).toContain('recurring bookings');
	});
});

describe('appeal decided', () => {
	beforeEach(() => {
		registerAllNotificationListeners();
	});

	it('states the verdict only, so a staff reason on the payload never reaches the member', async () => {
		await emit('moderation.appeal_decided', {
			flagId: 'f1',
			appellantUserId: 'm1',
			appellantName: 'Sam',
			appellantEmail: 'sam@example.com',
			verdict: 'denied',
			notes: 'Internal: repeat poster',
			href: '/member/suggestions'
		});

		const call = mockDispatch.mock.calls.find(([p]) => p.type === 'moderation_appeal_decided')?.[0];
		expect(call.email.subject).toBe('Your appeal was not granted');
		expect(call.email.quote).toBeUndefined();
		expect(JSON.stringify(call)).not.toContain('Internal: repeat poster');
	});
});

describe('development deadline due (#1477)', () => {
	beforeEach(() => {
		registerAllNotificationListeners();
	});

	const grantApply = {
		stage: '14d',
		module: 'grant',
		kind: 'apply',
		on: '2026-10-01',
		title: 'Apply by',
		parentId: 'g1',
		parentTitle: '2027 operating support',
		counterparty: 'Oregon Arts Commission'
	};

	it('tells every grant manager, linking to the application', async () => {
		await emit('development.deadline_due', grantApply);

		expect(mockStaffUsers).toHaveBeenCalledWith('grant.manage');
		const calls = mockDispatch.mock.calls
			.map(([p]) => p)
			.filter((p) => p.type === 'development_deadline');
		expect(new Set(calls.map((c) => c.userId))).toEqual(new Set(['staff-1', 'staff-2']));
		expect(calls[0].href).toBe('/staff/grants/g1');
		expect(calls[0].title).toContain('Apply by');
		expect(calls[0].email.subject).toContain('Oregon Arts Commission');
	});

	it("tells sponsor managers about a term's end, linking to the sponsor", async () => {
		await emit('development.deadline_due', {
			...grantApply,
			stage: '3d',
			module: 'sponsor',
			kind: 'end',
			title: 'Sponsorship ends',
			parentId: 's1',
			parentTitle: 'Season sponsor',
			counterparty: 'Troubadour Music'
		});

		expect(mockStaffUsers).toHaveBeenCalledWith('sponsor.manage');
		const call = mockDispatch.mock.calls.find(([p]) => p.type === 'development_deadline')?.[0];
		expect(call.href).toBe('/staff/contacts/s1#sponsorships');
	});
});

describe('radio attestation due (#1516)', () => {
	beforeEach(() => {
		registerAllNotificationListeners();
	});

	const due = {
		stage: '30d',
		releaseId: 'rel-1',
		releaseTitle: 'Night Swim',
		bandName: 'The Tidepools',
		bandSlug: 'tidepools',
		expiresOn: '2026-10-20',
		bandAdmins: [
			{ userId: 'u1', userName: 'Ada', userEmail: 'ada@test.com' },
			{ userId: 'u2', userName: 'Bo', userEmail: 'bo@test.com' }
		]
	};

	it("tells each of the band's admins, linking to the release", async () => {
		await emit('audio.radio_attestation_due', due);

		const calls = mockDispatch.mock.calls
			.map(([p]) => p)
			.filter((p) => p.type === 'radio_attestation_expiring');
		expect(calls.map((c) => c.userId)).toEqual(['u1', 'u2']);
		expect(calls[0].href).toBe('/band/tidepools/music/rel-1');
		expect(calls[0].title).toContain('Night Swim');
		expect(calls[0].email.subject).toContain('Night Swim');
		expect(paragraphText(calls[0].email)).toContain('off the air');
	});
});

describe('show cancelled, to each committee with open items (#1709)', () => {
	beforeEach(() => {
		registerAllNotificationListeners();
	});

	const member = (userId: string, userName: string) => ({
		userId,
		userName,
		userEmail: `${userId}@test.com`,
		committeeSlug: 'production-committee',
		items: ['Advance with the acts', 'Crew shifts filled']
	});
	const cancelled = {
		productionId: 'prod-1',
		eventId: 'evt-1',
		eventTitle: 'Friday Night Fuzz',
		startsAt: '2026-10-09T03:00:00.000Z',
		cancelledByName: 'Ada Booker',
		recipients: [member('u1', 'Cy'), member('u2', 'Di')]
	};

	const calls = () =>
		mockDispatch.mock.calls.map(([p]) => p).filter((p) => p.type === 'production_cancelled');

	it('tells each member which show, who cancelled it, and what was called off', async () => {
		await emit('production.cancelled', cancelled);

		const sent = calls();
		expect(sent.map((c) => c.userId)).toEqual(['u1', 'u2']);
		expect(sent[0].href).toBe('/member/groups/production-committee');
		expect(sent[0].title).toContain('Friday Night Fuzz');
		expect(sent[0].body).toContain('Ada Booker');
		expect(sent[0].email.subject).toContain('Friday Night Fuzz');
		expect(paragraphText(sent[0].email)).toContain('Ada Booker');
		expect(detailText(sent[0].email)).toContain('Cancelled by: Ada Booker');
		expect(sent[0].body).toContain('Advance with the acts, Crew shifts filled');
		expect(paragraphText(sent[0].email)).toContain('items on it are called off');
	});

	it('still reads as a cancellation when nobody is named', async () => {
		await emit('production.cancelled', { ...cancelled, cancelledByName: null });

		const [first] = calls();
		expect(first.body).not.toContain('null');
		expect(detailLabels(first.email)).not.toContain('Cancelled by');
		expect(paragraphText(first.email)).toContain('cancelled');
	});

	it('carries on to the next member when one dispatch fails', async () => {
		mockDispatch.mockRejectedValueOnce(new Error('fail'));
		await emit('production.cancelled', cancelled);

		expect(mockDispatch).toHaveBeenCalledTimes(2);
	});
});

describe('assigned a task (#2986)', () => {
	beforeEach(() => registerAllNotificationListeners());

	const assigned = {
		workOrderId: 'wo-1',
		title: 'Fix the PA',
		dueAt: '2026-10-09T03:00:00.000Z',
		recipient: { userId: 'u-nia', userName: 'Nia', userEmail: 'nia@test.com' },
		assignedByName: 'Ada Booker'
	};
	const calls = () =>
		mockDispatch.mock.calls.map(([p]) => p).filter((p) => p.type === 'task_assigned');

	it('tells the assignee the task, who assigned it and when it is due, linking their task page', async () => {
		await emit('volunteer.task_assigned', assigned);

		const [sent] = calls();
		expect(sent.userId).toBe('u-nia');
		expect(sent.href).toBe('/member/volunteer/tasks/wo-1');
		expect(sent.title).toContain('Fix the PA');
		expect(sent.body).toContain('Ada Booker');
		expect(detailLabels(sent.email)).toHaveLength(3);
	});

	it('names nobody and no date when neither is known', async () => {
		await emit('volunteer.task_assigned', { ...assigned, assignedByName: null, dueAt: null });

		const [sent] = calls();
		expect(sent.body).not.toContain('null');
		expect(detailLabels(sent.email)).toHaveLength(1);
	});
});

describe('committee show work due (#1709)', () => {
	beforeEach(() => registerAllNotificationListeners());

	const item = {
		stage: 'due_3d' as const,
		workOrderId: 'wo-1',
		title: 'Poster art made',
		eventTitle: 'Friday Night Fuzz',
		projectName: 'Friday Night Fuzz',
		dueAt: '2026-10-09T03:00:00.000Z',
		groupName: 'Art and Merchandise Committee',
		groupSlug: 'art-and-merchandise-committee'
	};
	const recipient = { userId: 'u1', userName: 'Cy', userEmail: 'u1@test.com' };
	const digest = (...items: object[]) => ({
		recipient,
		items
	});
	const calls = () =>
		mockDispatch.mock.calls.map(([p]) => p).filter((p) => p.type === 'deliverable_due');

	it('names the item and its show for a single item, linking to the Open items tab', async () => {
		await emit('volunteer.deliverable_due', digest(item));
		const [sent] = calls();
		expect(sent.userId).toBe('u1');
		expect(sent.href).toBe('/member/groups/art-and-merchandise-committee?tab=items');
		expect(sent.email.subject).toContain('Poster art made');
		expect(sent.email.subject).toContain('Friday Night Fuzz');
		expect(detailText(sent.email)).toContain('Committee: Art and Merchandise Committee');
	});

	// #2990: the show's lead is not on the committee, so their mail opens the show.
	it("links the event lead's digest to the show", async () => {
		mockDispatch.mockClear();
		await emit('volunteer.deliverable_due', digest({ ...item, eventId: 'evt-1', forLead: true }));
		expect(calls()[0].href).toBe('/staff/events/evt-1?tab=production');
	});

	it('names a grant item by its project, two weeks ahead', async () => {
		await emit(
			'volunteer.deliverable_due',
			digest({
				...item,
				stage: 'due_14d',
				title: 'Submit the interim report',
				eventTitle: null,
				projectName: 'Practice room soundproofing'
			})
		);
		const [sent] = calls();
		expect(sent.email.subject).toContain('Submit the interim report');
		expect(sent.email.subject).toContain('Practice room soundproofing');
		expect(detailText(sent.email)).toContain('Practice room soundproofing');
	});

	it('names the show in an overdue subject too, so two shows do not read as duplicates', async () => {
		await emit('volunteer.deliverable_due', digest({ ...item, stage: 'overdue' }));
		const [first] = calls();
		expect(first.email.subject).toContain('Poster art made');
		expect(first.email.subject).toContain('Friday Night Fuzz');
	});

	it('sends several items as one mail, late ones first, one row each', async () => {
		await emit(
			'volunteer.deliverable_due',
			digest(
				item,
				{ ...item, workOrderId: 'wo-2', eventTitle: 'Show B', stage: 'overdue' },
				{
					...item,
					workOrderId: 'wo-3',
					eventTitle: 'Show C',
					groupSlug: 'booking',
					groupName: 'Booking'
				}
			)
		);
		const sent = calls();
		expect(sent).toHaveLength(1);
		expect(sent[0].email.subject).toContain('3');
		expect(sent[0].email.details).toHaveLength(3);
		expect(sent[0].email.details[0].value).toContain('Show B');
		expect(sent[0].data).toEqual({ workOrderIds: ['wo-2', 'wo-1', 'wo-3'] });
		// Two committees: the link is the committees list, not one of them.
		expect(sent[0].href).toBe('/member/groups');
	});

	it('lets a failed dispatch throw, so the drain leaves the items owed', async () => {
		mockDispatch.mockRejectedValueOnce(new Error('down'));
		await expect(emit('volunteer.deliverable_due', digest(item))).rejects.toThrow('down');
	});
});

describe('first visit (#2569)', () => {
	beforeEach(() => registerAllNotificationListeners());

	const visit = {
		reservationId: 'res-1',
		userId: 'user-1',
		userEmail: 'nia@test.com',
		userName: 'Nia',
		date: '2026-07-14',
		startTime: '18:00',
		endTime: '19:00',
		tourTime: '5:50 PM',
		address: '6775 SW Philomath Blvd, Corvallis',
		notes: 'Park in the back lot.\nNo food in the room.'
	};
	const sent = () => mockDispatch.mock.calls.map(([p]) => p).find((p) => p.type === 'first_visit');
	const copy = (email: { paragraphs?: { text: string }[] }) =>
		(email.paragraphs ?? []).map((p) => p.text).join('\n');

	it('tells the member when to arrive, where, and carries the staff notes as plain text', async () => {
		await emit('reservation.first_visit_due', visit);
		const params = sent();
		expect(params.userId).toBe('user-1');
		expect(params.href).toBe('/member/reservations');
		expect(params.email.subject).toContain('Tuesday, July 14');
		expect(copy(params.email)).toContain('5:50 PM');
		expect(copy(params.email)).toContain(visit.address);
		expect(params.email.body_plain).toBe(visit.notes);
		expect(detailText(params.email)).toContain('5:50 PM');
	});

	it('leaves out the tour and the notes when there are none', async () => {
		await emit('reservation.first_visit_due', { ...visit, tourTime: null, notes: '' });
		const params = sent();
		expect(params.email.body_plain).toBeUndefined();
		expect(detailLabels(params.email)).toHaveLength(2);
	});
});

describe('unclaimed orientation (#2567)', () => {
	beforeEach(() => registerAllNotificationListeners());

	const item = {
		workOrderId: 'wo-1',
		memberName: 'Nia',
		startsAt: '2026-07-15T00:50:00.000Z',
		endsAt: '2026-07-15T01:20:00.000Z'
	};
	const recipient = { userId: 'staff-1', userName: 'Ada', userEmail: 'ada@test.com' };
	const calls = () =>
		mockDispatch.mock.calls.map(([p]) => p).filter((p) => p.type === 'orientation_unclaimed');

	it('names the member and links to the shift', async () => {
		await emit('volunteer.orientation_unclaimed', { recipient, items: [item] });
		const [params] = calls();
		expect(params.userId).toBe('staff-1');
		expect(params.title).toContain('Nia');
		expect(params.href).toBe('/staff/tasks/wo-1');
		expect(params.email.details).toHaveLength(1);
	});

	it('sends several as one mail, soonest first, linking to the short-staffed list', async () => {
		await emit('volunteer.orientation_unclaimed', {
			recipient,
			items: [{ ...item, workOrderId: 'wo-2', startsAt: '2026-07-15T03:00:00.000Z' }, item]
		});
		const sent = calls();
		expect(sent).toHaveLength(1);
		expect(sent[0].data).toEqual({ workOrderIds: ['wo-1', 'wo-2'] });
		expect(sent[0].href).toBe('/staff/volunteering?needs=short');
	});

	it('lets a failed dispatch throw, so the drain leaves the items owed', async () => {
		mockDispatch.mockRejectedValueOnce(new Error('down'));
		await expect(
			emit('volunteer.orientation_unclaimed', { recipient, items: [item] })
		).rejects.toThrow('down');
	});
});

describe('group application submitted (#1726)', () => {
	beforeEach(() => registerAllNotificationListeners());

	const submitted = { groupId: 'grp-1', applicantUserId: 'usr-ada' };

	it('tells each reviewer, linking to where they answer it', async () => {
		await emit('group.application_submitted', submitted);

		expect(mockApplicationNotice).toHaveBeenCalledWith('grp-1', 'usr-ada');
		const calls = mockDispatch.mock.calls
			.map(([p]) => p)
			.filter((p) => p.type === 'group_application_submitted');
		expect(calls.map((c) => c.userId)).toEqual(['chair-1', 'chair-2']);
		expect(calls[0].href).toBe('/member/groups/booking');
		expect(calls[0].title).toBe('Ada applied to join Booking Committee');
		expect(calls[0].email.subject).toContain('Booking Committee');
		expect(calls[0].email.recipientName).toBe('Cy');
	});

	it('keeps going past a reviewer whose dispatch fails', async () => {
		mockDispatch.mockRejectedValueOnce(new Error('down'));
		await emit('group.application_submitted', submitted);
		expect(mockDispatch).toHaveBeenCalledTimes(2);
	});

	it('sends nothing for a group that is gone', async () => {
		mockApplicationNotice.mockResolvedValueOnce(null as never);
		await emit('group.application_submitted', submitted);
		expect(mockDispatch).not.toHaveBeenCalled();
	});
});

describe('notification dates are the club day in any runtime zone (#2509)', () => {
	beforeEach(() => registerAllNotificationListeners());

	// 8 PM on Nov 10 in Corvallis is already Nov 11 in UTC, the Workers zone.
	const evening = '2026-11-11T04:00:00.000Z';
	const sentOf = (type: string) =>
		mockDispatch.mock.calls.map(([p]) => p).find((p) => p.type === type);

	forEachTimeZone('a cancelled show names its own day', async () => {
		await emit('production.cancelled', {
			productionId: 'prod-1',
			eventId: 'evt-1',
			eventTitle: 'Friday Night Fuzz',
			startsAt: evening,
			cancelledByName: null,
			recipients: [
				{ userId: 'u1', userName: 'Cy', userEmail: 'u1@test.com', committeeSlug: 'c', items: ['x'] }
			]
		});
		const sent = sentOf('production_cancelled');
		expect(detailText(sent.email)).toContain('November 10');
		expect(sent.body).not.toContain('November 11');
	});

	forEachTimeZone('a deliverable is due on the club day', async () => {
		await emit('volunteer.deliverable_due', {
			recipient: { userId: 'u1', userName: 'Cy', userEmail: 'u1@test.com' },
			items: [
				{
					stage: 'due_3d',
					workOrderId: 'wo-1',
					title: 'Poster art made',
					eventTitle: null,
					dueAt: evening,
					groupName: 'Art',
					groupSlug: 'art'
				}
			]
		});
		expect(sentOf('deliverable_due').title).toContain('November 10');
	});

	forEachTimeZone('a shift reads in club time', async () => {
		await emit('volunteer.shift_reminder_due', {
			signupId: 'sg-1',
			shiftId: 'wo-1',
			userId: 'vol-1',
			userName: 'Sam',
			userEmail: 'sam@test.com',
			roleName: 'Door',
			title: null,
			eventTitle: null,
			startsAt: evening,
			endsAt: '2026-11-11T06:00:00.000Z'
		});
		const sent = sentOf('volunteer_shift_reminder');
		expect(sent.body).toContain('November 10');
		expect(sent.body).toContain('8:00');
	});

	// #2538: a pickup date is stored as noon club time, like every date input.
	forEachTimeZone('a pickup is on the club day', async () => {
		await emit('equipment.loan_scheduled', {
			loanId: 'l1',
			userId: 'u1',
			userName: 'Cy',
			userEmail: 'u1@test.com',
			equipmentName: 'SM58',
			scheduledPickupDate: clubInstant('2026-06-01', '12:00').toISOString()
		});
		expect(sentOf('equipment_loan_scheduled').body).toContain('June 1');
	});
});

// Payloads carry the club wall clock as machine forms (`ClubDate`, `ClubTime`);
// every listener reading them formats before a member sees it (#2816).
describe('wall-clock payloads reach members formatted', () => {
	beforeEach(() => registerAllNotificationListeners());

	const wallClock = {
		date: '2026-11-14',
		skippedDate: '2026-11-14',
		startTime: '15:00',
		endTime: '16:30'
	};
	const payload = {
		...wallClock,
		reservationId: 'r1',
		seriesId: 's1',
		eventId: 'e1',
		eventTitle: 'Open mic',
		userId: 'user-1',
		userName: 'Bob',
		userEmail: 'user@test.com',
		cancelledBy: 'staff',
		reason: 'Room taken',
		code: '1234',
		tourTime: null,
		address: '1 Main St',
		notes: ''
	};
	const events = [
		'reservation.confirmed',
		'reservation.cancelled',
		'reservation.reminder_due',
		'reservation.first_visit_due',
		'reservation.door_code_ready',
		'reservation.recurring_skipped',
		'reservation.recurring_waitlisted',
		'reservation.recurring_rescheduled',
		'reservation.waitlist_slot_available',
		'reservation.waitlist_expired',
		'event.recurring_reservation_skipped'
	];

	it.each(events)('%s', async (event) => {
		await emit(event, payload);

		const sent = [
			mockDispatch,
			mockDispatchEmailOnly,
			mockDispatchBatch,
			mockDispatchEmailOnlyBatch
		]
			.flatMap((m) => m.mock.calls)
			// `happensAt` is the instant for the dispatcher, not text a member reads.
			.map((call) =>
				JSON.stringify(call, (key, value) => (key === 'happensAt' ? undefined : value))
			);
		expect(sent.length).toBeGreaterThan(0);
		for (const raw of Object.values(wallClock)) {
			expect(sent.join('\n')).not.toContain(raw);
		}
	});
});

// A digestIfLater notice is held only when its subject is a day or more away,
// so each kind of subject has to hand the dispatcher its start (#3409).
describe('happensAt on digestIfLater notices', () => {
	beforeEach(() => registerAllNotificationListeners());

	const happensAtOf = (type: string) =>
		(
			mockDispatch.mock.calls.find(([a]) => (a as { type: string }).type === type)?.[0] as {
				happensAt: Date | null;
			}
		).happensAt;

	it('gives a booking the instant its club date and time name', async () => {
		await emit('reservation.confirmed', {
			reservationId: 'r1',
			userId: 'user-1',
			userName: 'Bob',
			userEmail: 'user@test.com',
			date: '2026-11-14',
			startTime: '15:00',
			endTime: '16:30'
		});

		expect(happensAtOf('reservation_confirmed')).toEqual(clubInstant('2026-11-14', '15:00'));
	});

	it('gives a shift its start', async () => {
		await emit('volunteer.signup_confirmed', {
			signupId: 'sg-1',
			shiftId: 'wo-1',
			userId: 'vol-1',
			userName: 'Sam',
			userEmail: 'sam@test.com',
			roleName: 'Door',
			title: null,
			eventTitle: null,
			startsAt: '2026-09-06T00:45:00.000Z',
			endsAt: '2026-09-06T01:30:00.000Z'
		});

		expect(happensAtOf('volunteer_shift_confirmed')).toEqual(new Date('2026-09-06T00:45:00.000Z'));
	});

	it('gives a cancelled show its start', async () => {
		await emit('event.cancelled', {
			eventTitle: 'Jazz Night',
			eventDate: 'May 20',
			startsAt: '2026-05-21T03:00:00.000Z',
			refundNote: '',
			ticketHolders: [{ attendeeName: 'Alice', attendeeEmail: 'alice@test.com', userId: 'user-1' }]
		});

		expect(happensAtOf('event_cancellation')).toEqual(new Date('2026-05-21T03:00:00.000Z'));
	});

	it('says null for a shift with no time booked', async () => {
		await emit('volunteer.signup_confirmed', {
			signupId: 'sg-1',
			shiftId: 'wo-1',
			userId: 'vol-1',
			userName: 'Sam',
			userEmail: 'sam@test.com',
			roleName: 'Door',
			title: null,
			eventTitle: null,
			startsAt: null,
			endsAt: null
		});

		expect(happensAtOf('volunteer_shift_confirmed')).toBeNull();
	});
});
