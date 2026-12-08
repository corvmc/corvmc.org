import { domainEvents } from './event-bus';

// ---------------------------------------------------------------------------
// Listener registration
// ---------------------------------------------------------------------------
// Called once at server startup (from hooks.server.ts). Registers all
// domain event listeners — checkout fulfillment, notification dispatch, etc.
//
// Each listener module exports a setup function that subscribes to the
// events it cares about. Import order doesn't matter since emittery
// supports multiple listeners per event.
// ---------------------------------------------------------------------------

/** Each group imports its listener module lazily, then subscribes. */
export const listenerGroups: ReadonlyArray<() => Promise<void>> = [
	registerCheckoutListeners,
	registerInKindListeners,
	registerMembershipEntryListeners,
	registerAudioEntryListeners,
	registerEquipmentEntryListeners,
	registerNotificationListeners,
	registerInboxListeners,
	registerWaitlistListeners,
	registerOrientationGroup,
	registerLockListeners,
	registerAuditGroup,
	registerLocalResourceGroup,
	registerMarketGroup
];

let registered: Promise<void> | undefined;

/** Idempotent. Callers need not await it; the promise settles once every group has subscribed. */
export function registerListeners(): Promise<void> {
	registered ??= Promise.all(listenerGroups.map((group) => group())).then(() => undefined);
	return registered;
}

async function registerMarketGroup(): Promise<void> {
	const { registerMarketListeners } = await import('#lib/server/market/market-listeners.js');
	registerMarketListeners();
}

async function registerLocalResourceGroup(): Promise<void> {
	const { registerLocalResourceListeners } =
		await import('#lib/server/local-resource/local-resource-listener.js');
	registerLocalResourceListeners();
}

async function registerAuditGroup(): Promise<void> {
	const { registerAuditListeners } = await import('#lib/server/audit/audit-listeners.js');
	registerAuditListeners();
}

/**
 * After the response: a U-tec add is three calls and a 3 s settle, which held every booking
 * ~9 s (#3141). Neither throws, and the daily lock job backs both up.
 */
async function registerLockListeners(): Promise<void> {
	const { provisionOnConfirm, revokeAccessFor } = await import('#lib/server/lock/lock-service.js');
	const { afterResponse } = await import('#lib/server/after-response.js');

	domainEvents.on('reservation.confirmed', ({ data: event }) =>
		afterResponse(() => provisionOnConfirm(event.reservationId), {
			listener: 'lock.provisionOnConfirm',
			reservationId: event.reservationId
		})
	);

	domainEvents.on('reservation.cancelled', ({ data: event }) =>
		afterResponse(() => revokeAccessFor(event.reservationId), {
			listener: 'lock.revokeAccessFor',
			reservationId: event.reservationId
		})
	);
}

/**
 * Orientation lives in its own module rather than inline here, because both of
 * its listeners are the same feature seen from two ends — a booking raises the
 * shift, a cancellation stands it down — and splitting them across files is how
 * the second one gets forgotten.
 */
async function registerOrientationGroup(): Promise<void> {
	const { registerOrientationListeners } =
		await import('#lib/server/volunteer/orientation-listener.js');
	registerOrientationListeners();
}

// ---------------------------------------------------------------------------
// Checkout fulfillment listeners
// ---------------------------------------------------------------------------
// These replace the old onCheckoutComplete() callback registry.
// Each module checks session metadata to decide whether to act.
// ---------------------------------------------------------------------------

/**
 * An approved volunteer hour is a contributed service when the skill is one
 * the collective would otherwise have bought. See `in-kind-listener.ts` for
 * why a door shift writes nothing.
 */
async function registerInKindListeners(): Promise<void> {
	const { handleApprovedHours, handleReturnedHours } =
		await import('#lib/server/finance/in-kind-listener.js');

	domainEvents.on('volunteer.hours_approved', async ({ data: event }) => {
		await handleApprovedHours(event.logId);
	});
	domainEvents.on('volunteer.hours_rejected', async ({ data: event }) => {
		await handleReturnedHours(event.logId);
	});
}

/**
 * A paid contribution invoice is revenue, and nothing recorded it — the
 * backfill wrote `membership` rows and no live path replaced it (#1172).
 * Both events carry the same shape; only the copy a receipt uses differs.
 */
async function registerMembershipEntryListeners(): Promise<void> {
	const { recordMembershipInvoice } = await import('#lib/server/finance/membership-entries.js');

	for (const name of ['membership.started', 'membership.renewed'] as const) {
		domainEvents.on(name, async ({ data: event }) => {
			await recordMembershipInvoice(event);
		});
	}
}

/**
 * A music sale is the collective's application fee on a Connect charge, and
 * nothing recorded it (#1175). On `audio.purchased` rather than in the
 * checkout listener, so the free-download path — which never reaches a
 * checkout — is covered by the same writer.
 */
async function registerAudioEntryListeners(): Promise<void> {
	const { recordAudioSale } = await import('#lib/server/finance/audio-entries.js');

	domainEvents.on('audio.purchased', async ({ data: event }) => {
		await recordAudioSale(event);
	});
}

/**
 * A loan's charge is settled at return, part credit and part cash, and
 * neither half reached an entry (#1174). `equipment` was written only on the
 * spend side, so the report showed what gear cost and not what it earned.
 */
async function registerEquipmentEntryListeners(): Promise<void> {
	const { recordEquipmentLoanCharge } = await import('#lib/server/finance/equipment-entries.js');

	domainEvents.on('equipment.returned', async ({ data: event }) => {
		await recordEquipmentLoanCharge(event);
	});
}

async function registerCheckoutListeners(): Promise<void> {
	const { handleReservationCheckout } =
		await import('#lib/server/reservation/checkout-listener.js');
	const { handleTicketCheckout } = await import('#lib/server/ticket/checkout-listener.js');
	const { handleBandPremiumCheckout } = await import('#lib/server/band/band-checkout-listener.js');
	const { handleAudioCheckout } = await import('#lib/server/audio/checkout-listener.js');
	const { recordVendorFeePaid } = await import('#lib/server/market/vendor-fee-service.js');
	const { handleCheckoutCache } = await import('#lib/server/finance/checkout-cache-listener.js');
	const { handleCheckoutEntries } =
		await import('#lib/server/finance/checkout-entries-listener.js');
	const { fulfillMembershipGift } = await import('#lib/server/finance/membership-gift-service.js');

	domainEvents.on('checkout.completed', async ({ data: event }) => {
		await handleReservationCheckout(event.stripeSession);
	});

	domainEvents.on('checkout.completed', async ({ data: event }) => {
		await handleTicketCheckout(event.stripeSession);
	});

	domainEvents.on('checkout.completed', async ({ data: event }) => {
		await handleBandPremiumCheckout(event.stripeSession);
	});

	domainEvents.on('checkout.completed', async ({ data: event }) => {
		await handleAudioCheckout(event.stripeSession);
	});

	domainEvents.on('checkout.completed', async ({ data: event }) => {
		await recordVendorFeePaid(event.stripeSession);
	});

	// Books its own ledger rows, so `handleCheckoutEntries` has no branch for it.
	domainEvents.on('checkout.completed', async ({ data: event }) => {
		await fulfillMembershipGift(event.stripeSession);
	});

	// Last, and best-effort inside: the domain handlers above have already given
	// the member what they paid for, and a cache write must not undo that.
	domainEvents.on('checkout.completed', async ({ data: event }) => {
		await handleCheckoutCache(event.stripeSession);
	});

	domainEvents.on('checkout.completed', async ({ data: event }) => {
		await handleCheckoutEntries(event.stripeSession);
	});
}

// ---------------------------------------------------------------------------
// Notification listeners
// ---------------------------------------------------------------------------
// Imported from the notification module. Wires domain events to the
// notification dispatcher which handles preference checks and channel routing.
// ---------------------------------------------------------------------------

async function registerNotificationListeners(): Promise<void> {
	const { registerAllNotificationListeners } =
		await import('#lib/server/notification/notification-listeners.js');
	registerAllNotificationListeners();
}

// ---------------------------------------------------------------------------
// Inbox listeners
// ---------------------------------------------------------------------------
// Inbound messages notify staff. Outbound messages on the portal channel notify
// the member who is waiting on them — every other channel delivers the reply
// itself (email, SMS, Meta), so there is nothing to tell them about.
// ---------------------------------------------------------------------------

async function registerInboxListeners(): Promise<void> {
	const { dispatch } = await import('#lib/server/notification/dispatcher.js');
	const { listUsersWithCapability } = await import('#lib/server/authorization.js');

	domainEvents.on('inbox.message_received', async ({ data: event }) => {
		// A band's booking enquiry goes to the act, not to us. Same handler because
		// it is the same signal — and this is the one path that covers both ways a
		// message arrives, the form and the booker's reply routed back in by
		// Postmark.
		if (event.channel === 'band') {
			await notifyBandOfEnquiry(event);
			return;
		}

		// Member↔member conversations are not staff's business, and this event
		// carries `preview` — the first 200 characters of the message. Without
		// this line, every private message would put its opening words in every
		// staff member's notification bell. The same is true of a band thread
		// above, for the same reason and a different owner.
		if (event.channel === 'direct') return;

		// Whoever can read the inbox — the people for whom a new message is work.
		const staffUsers = await listUsersWithCapability('inbox.read');
		const contactLabel = event.contactName ?? 'Someone';

		for (const staff of staffUsers) {
			try {
				await dispatch({
					type: 'inbox_message_received',
					userId: staff.id,
					userEmail: staff.email,
					title: `New message from ${contactLabel}`,
					body: event.preview,
					href: `/staff/inbox/${event.threadId}`
				});
			} catch (err) {
				console.error(`[inbox] Failed to notify staff ${staff.email}:`, err);
			}
		}
	});

	/**
	 * Tell a band's owner and admins that somebody wrote to them.
	 *
	 * The enquiry itself is *not* delivered by email any more — it lives on the
	 * thread, and the notification is a pointer to it. That is what makes a
	 * reply possible at all: an emailed enquiry could only ever be answered from
	 * a personal mailbox, off the record and with the act's own address on it.
	 *
	 * `preview` is carried here, unlike on the direct channel, because these
	 * recipients are the intended readers rather than an audience the message was
	 * never addressed to.
	 */
	async function notifyBandOfEnquiry(event: {
		threadId: string;
		contactName: string | null;
		preview: string;
	}): Promise<void> {
		const { bandOfThread } = await import('#lib/server/inbox/band-service.js');
		const { getById, listBandAdmins } = await import('#lib/server/band/band-service.js');

		const groupId = await bandOfThread(event.threadId);
		if (!groupId) return;

		const [band, admins] = await Promise.all([getById(groupId), listBandAdmins(groupId)]);
		if (!band || admins.length === 0) return;

		const href = `/band/${band.slug}/messages/${event.threadId}`;
		const from = event.contactName ?? 'Someone';

		for (const admin of admins) {
			try {
				await dispatch({
					type: 'band_enquiry_received',
					userId: admin.userId,
					userEmail: admin.userEmail,
					title: `${from} contacted ${band.name}`,
					body: event.preview,
					href,
					email: {
						recipientName: admin.userName,
						subject: `New booking enquiry — ${band.name}`,
						heading: 'New enquiry',
						paragraphs: [{ text: `${from} used the booking form on ${band.name}'s public page.` }],
						quote: event.preview,
						cta: { label: 'Read and reply' },
						footnote:
							'Reply on the site — it reaches them by email, and neither of you sees the other’s address.'
					}
				});
			} catch (err) {
				console.error(`[inbox] Failed to notify band admin ${admin.userEmail}:`, err);
			}
		}
	}

	domainEvents.on('inbox.message_sent', async ({ data: event }) => {
		if (event.channel !== 'portal') return;

		// The event carries only ids. Everything the notification needs — the
		// subject, and the preview that addOutboundMessage just set to this
		// reply's opening line — is on the thread row.
		const { findThreadById } = await import('#lib/server/inbox/thread-service.js');
		const { listThreadParticipants } = await import('#lib/server/inbox/portal-service.js');
		const { db } = await import('#lib/server/db/index.js');
		const { user } = await import('#lib/server/db/schema/authentication.js');
		const { inArray } = await import('drizzle-orm');

		const thread = await findThreadById(event.threadId);
		if (!thread) return;

		const participants = await listThreadParticipants(event.threadId);
		const recipientIds = participants.map((p) => p.userId);
		if (recipientIds.length === 0) return;

		const recipients = await db
			.select({ id: user.id, name: user.name, email: user.email })
			.from(user)
			.where(inArray(user.id, recipientIds));

		const subject = thread.subject ?? 'your message';

		for (const recipient of recipients) {
			try {
				await dispatch({
					type: 'portal_message_reply',
					userId: recipient.id,
					userEmail: recipient.email,
					title: `CorvMC replied to "${subject}"`,
					body: thread.preview ?? undefined,
					href: `/member/messages/${event.threadId}`,
					email: {
						recipientName: recipient.name,
						subject: `Re: ${subject}`,
						preview_text: thread.preview ?? 'You have a new reply.',
						heading: 'New reply',
						paragraphs: [{ text: 'A staff member replied to your conversation with CorvMC.' }],
						// Raw — the dispatcher escapes it and preserves the line breaks.
						quote: thread.preview ?? '',
						cta: { label: 'View conversation' }
					}
				});
			} catch (err) {
				console.error(`[inbox] Failed to notify member ${recipient.email}:`, err);
			}
		}
	});
}

// ---------------------------------------------------------------------------
// Waitlist listeners
// ---------------------------------------------------------------------------
// When a reservation is cancelled, check if any waitlisted reservations
// can be promoted to fill the freed slot.
// ---------------------------------------------------------------------------

async function registerWaitlistListeners(): Promise<void> {
	const { promoteNextWaitlisted } = await import('#lib/server/reservation/waitlist-service.js');

	domainEvents.on('reservation.cancelled', async ({ data: event }) => {
		// `expireWaitlisted()` promotes the next member itself, before it emits
		// this — it returns the count. Promoting again here would not find that
		// member (they now have `waitlistNotifiedAt`) but the one behind them,
		// and hand the same slot to two people.
		if (event.cause === 'waitlist_expired') return;

		// Parse the original reservation's time range to find waitlisted candidates
		// We need the raw Date objects — reconstruct from the formatted strings
		// by looking up the cancelled reservation directly
		const { db } = await import('#lib/server/db/index.js');
		const { reservation } = await import('#lib/server/db/schema/reservation.js');
		const { eq } = await import('drizzle-orm');

		const [row] = await db
			.select({ startsAt: reservation.startsAt, endsAt: reservation.endsAt })
			.from(reservation)
			.where(eq(reservation.id, event.reservationId))
			.limit(1);

		if (row) {
			await promoteNextWaitlisted(row.startsAt, row.endsAt);
		}
	});
}
