import {
	domainEvents,
	type GroupInviteCreatedEvent,
	type MemberInviteCreatedEvent
} from '#lib/server/event-bus/event-bus.js';
import {
	CLASSIFIED_LIFETIME_DAYS,
	INVITE_EXPIRY_DAYS,
	PERFORMANCE_INQUIRY_SUBJECT,
	hourLogExceptionLabels
} from '#lib/config.js';
import {
	clubInstant,
	formatCents,
	formatDateLong,
	formatSlotTime,
	formatTime
} from '#lib/utils/format.js';
import {
	EARLY_OPEN_MINUTES,
	LOCK_GRACE_MINUTES,
	doorCodeWindow
} from '#lib/utils/door-code-window.js';
import { roomBookedBefore } from '#lib/server/reservation/room-booked-before.js';
import { groupKindLabels } from '#lib/terms.js';
import { fanOutAnnouncement } from '#lib/server/group/announcement-fanout.js';
import { fanOutBallotNotice } from '#lib/server/ballot/ballot-fanout.js';
import { dispatch, dispatchBatch, dispatchEmailOnly, dispatchEmailOnlyBatch } from './dispatcher';
import { membersAddedNotice } from '#lib/server/group/roster-import-service.js';
import { quoteForPlainText } from './email/normalize-model';
import { captureException } from '#lib/server/sentry.js';
import { hasAccountForEmail } from '#lib/server/user/verified-email-claims.js';
import { accountOfferPath } from '#lib/utils/account-offer.js';
import { sendPaymentReminder } from '#lib/server/reservation/payment-reminder.js';
import { listUsersWithCapability } from '#lib/server/authorization.js';
import { taskNoticeRecipients } from '#lib/server/task/task-audience.js';
import { applicationNotice } from '#lib/server/group/application-reviewers.js';
import { buildReplyToAddress } from '#lib/server/inbox/reply-address.js';
import * as env from '$app/env/private';
import * as publicEnv from '$app/env/public';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { eq, inArray } from 'drizzle-orm';
import { shiftLabel } from '#lib/utils/shift-label.js';
import { formatIsoDay } from '#lib/utils/deadline.js';
import { getBookingTerms } from '#lib/server/reservation/config.js';
import type { ClubDate, ClubTime } from '#lib/server/reservation/timezone.js';
import type {
	NotificationEmailCtaSpec,
	NotificationEmailDetail,
	StandaloneEmailContent
} from '#lib/types/notification-email.js';

// ---------------------------------------------------------------------------
// Notification listeners
// ---------------------------------------------------------------------------
// Subscribes to domain events and dispatches notifications through the
// appropriate channels. Each listener maps a domain event to one or more
// notification dispatches.
//
// A listener declares what happened — subject, heading, paragraphs, details,
// quote, and a button label — as the `email` content object. Which template,
// how the greeting reads, where the button points and what the inbox preview
// says are the email layer's, in `email/build-model.ts`.
//
// Three types keep a Postmark template of their own: `ticket-confirmation`
// (ticket-code list), and the conversational `inbox-reply` and `contact-alert`.
// An email the recipient can reply to is sent as plain text with no layout —
// brand chrome belongs to one-way mail, and on a message someone is meant to
// answer it buries the content and makes the reply feel like it goes to a robot.
// ---------------------------------------------------------------------------

/**
 * The recipient has no account and no page open, so the copy has to say what
 * they are being invited to. Shared by the single and the bulk invite.
 */
function groupInvitationEmail(
	event: Omit<GroupInviteCreatedEvent, 'email' | 'token'>,
	token: string
): StandaloneEmailContent {
	const kind = groupKindLabels[event.groupKind];
	return {
		subject: `${event.invitedByName} invited you to join ${event.groupName} on CorvMC`,
		preview_text: `${event.invitedByName} wants you in ${event.groupName}. Your invite link is good for 7 days.`,
		heading: `You've been invited to join ${event.groupName}`,
		paragraphs: [
			{
				text: `${event.invitedByName} has invited you to join the ${kind} ${event.groupName} as a ${event.role} on CorvMC.`
			},
			{
				text: 'CorvMC is a community music space where bands book rehearsals, manage equipment, and coordinate with their members.'
			}
		],
		cta: { url: `/login?invite=${token}`, label: 'Create your account & join' },
		footnote: `This invitation expires in ${INVITE_EXPIRY_DAYS} days.`
	};
}

const hoursText = (hours: number) => `${hours} ${hours === 1 ? 'hour' : 'hours'}`;

/**
 * The invitation to claim a held gift, sent to the address only. Whether an
 * account holds it picks the wording and the link, which reveals nothing to
 * the gifter. An unverified account is asked to verify; the gift attaches then.
 */
async function sendGiftInvitation(
	event: {
		giftId: string;
		recipientEmail: string;
		gifterName: string;
		amountCents: number;
		giftKind: 'membership' | 'hours';
		hours: number | null;
	},
	reminder?: 'day_7' | 'day_30'
): Promise<void> {
	let hasAccount = false;
	try {
		hasAccount = await hasAccountForEmail(event.recipientEmail);
	} catch (err) {
		captureException(err, { scope: 'membership.gift_invitation.account-lookup' });
	}
	const amount = formatCents(event.amountCents);
	const hours = event.giftKind === 'hours' ? hoursText(event.hours ?? 0) : null;
	await dispatchEmailOnly({
		type: reminder ? 'membership_gift_reminder' : 'membership_gift_invite',
		toEmail: event.recipientEmail,
		email: {
			subject: reminder
				? `Your CorvMC ${hours ? 'practice hours' : 'membership'} gift from ${event.gifterName} is waiting`
				: `${event.gifterName} gave you ${hours ? 'practice hours at' : 'a'} CorvMC${hours ? '' : ' membership gift'}`,
			heading: reminder
				? 'Your gift is waiting'
				: hours
					? 'A practice hours gift'
					: 'A membership gift',
			paragraphs: [
				{
					text: hours
						? `${event.gifterName} paid for ${hours} of practice time for you. The hours do not expire.`
						: `${event.gifterName} paid ${amount} toward your CorvMC membership.`
				},
				{
					text: hasAccount
						? `Verify your email address and the gift is added to your ${hours ? 'account' : 'membership'}.`
						: `Create an account with this email address and the gift is added to your ${hours ? 'account' : 'membership'}.`
				}
			],
			details: [
				{ label: 'From', value: event.gifterName },
				hours ? { label: 'Hours', value: hours } : { label: 'Amount', value: amount }
			],
			cta: {
				url: hasAccount
					? '/member/account'
					: accountOfferPath(event.recipientEmail, '/member/membership'),
				label: hasAccount ? 'Verify your email' : 'Create your account'
			}
		}
	});
}

/**
 * Staff inviting somebody to CMC itself (#1830). With a group, the link carries
 * its invite token so the sign-up page names it; `resolvePendingInvites` seats
 * them on every chosen group whichever way they sign up.
 */
function memberInvitationEmail(event: MemberInviteCreatedEvent): StandaloneEmailContent {
	const joining = event.groups.map((g) => `the ${groupKindLabels[g.kind]} ${g.name}`);
	return {
		...(event.name ? { recipientName: event.name } : {}),
		subject: `${event.invitedByName} invited you to join CorvMC`,
		heading: "You've been invited to join CorvMC",
		paragraphs: [
			{
				text: `${event.invitedByName} has invited you to join the Corvallis Music Collective on CorvMC.`
			},
			...(joining.length > 0
				? [{ text: `Once your account is set up you'll be in ${joining.join(', ')}.` }]
				: []),
			{
				text: 'CorvMC is a community music space where bands book rehearsals, manage equipment, and coordinate with their members.'
			}
		],
		cta: {
			url: event.token ? `/login?invite=${event.token}` : '/login?register',
			label: 'Create your account'
		}
	};
}

/** Display hours for email copy. 3 → "3 hours", 1.5 → "1.5 hours", 1 → "1 hour". */
function formatHours(hours: number): string {
	const rendered = Number.isInteger(hours) ? String(hours) : String(Number(hours.toFixed(2)));
	return `${rendered} ${hours === 1 ? 'hour' : 'hours'}`;
}

/** An instant as the club's calendar day: "Tuesday, November 10". */
function formatClubDay(value: string): string {
	return formatDateLong(new Date(value));
}

/** "Saturday, February 7, 6:00–10:00 PM" — one string for a shift's when. */
/**
 * When a shift is, in one phrase.
 *
 * Nullable since work orders landed: an unscheduled one is real work somebody
 * has taken on, with no window booked for it yet. Every caller drops this into a
 * sentence, so the fallback is written to read as one — "a time to be arranged"
 * survives both "on ${when}" and standing alone as a body line.
 */
function formatShiftWhen(startsAt: string | null, endsAt: string | null): string {
	if (!startsAt || !endsAt) return 'a time to be arranged';
	return `${formatClubDay(startsAt)}, ${formatTime(new Date(startsAt))}–${formatTime(new Date(endsAt))}`;
}

/**
 * A payload's club wall-clock day, `YYYY-MM-DD`, as "Saturday, November 14".
 * Noon UTC is the same calendar day in club time.
 */
function clubDay(iso: ClubDate): string {
	return formatDateLong(new Date(`${iso}T12:00:00Z`));
}

/**
 * A shift's start as the `happensAt` of its notice. A work order can be
 * unscheduled, and `null` is how a caller says there is no time to wait on.
 */
function instantOf(iso: string | null): Date | null {
	return iso ? new Date(iso) : null;
}

/** A payload's club wall-clock time, `HH:MM`, as "3:00 PM". */
const clubTime = (time: ClubTime): string => formatSlotTime(time);

/** Date + time range as rows for the details card. En-dash per the brand voice. */
function whenDetails(
	date: ClubDate,
	startTime: ClubTime,
	endTime: ClubTime
): NotificationEmailDetail[] {
	return [
		{ label: 'Date', value: clubDay(date) },
		{ label: 'Time', value: `${clubTime(startTime)} – ${clubTime(endTime)}` }
	];
}

export function registerAllNotificationListeners(): void {
	const siteUrl = publicEnv.PUBLIC_SITE_URL ?? 'https://corvmc.org';

	// --- Direct messages (member↔member) ---
	//
	// Both of these say a message is waiting and link to the site. Neither ever
	// carries the message text: email is the one channel where blocking and
	// reporting cannot reach, so a member's words stay where the controls are.
	// That is enforced in the email layer via `emailOmitsUserContent` on the
	// notification type, not by remembering it here — but there is nothing to
	// strip, because nothing below passes a quote.
	// In-app only by default — see the catalogue entry. A chat is the highest
	// frequency thing on the site, and the notification names the group and the
	// person, never what they wrote.
	domainEvents.on('inbox.group_message', async ({ data: event }) => {
		const readers = await db
			.select({ id: user.id, name: user.name, email: user.email })
			.from(user)
			.where(inArray(user.id, event.recipientIds.length > 0 ? event.recipientIds : ['']));

		for (const reader of readers) {
			await dispatch({
				type: 'group_chat_message',
				userId: reader.id,
				userEmail: reader.email,
				title: `${event.senderName} posted in ${event.groupName}`,
				href: `/member/messages/${event.threadId}`,
				email: {
					recipientName: reader.name,
					subject: `New message in ${event.groupName}`,
					preview_text: `${event.senderName} posted in ${event.groupName}.`,
					heading: `New message in ${event.groupName}`,
					paragraphs: [{ text: `${event.senderName} posted in ${event.groupName}.` }],
					cta: { label: 'Read it' }
				}
			});
		}
	});

	domainEvents.on('inbox.direct_message', async ({ data: event }) => {
		const [recipient] = await db
			.select({ id: user.id, name: user.name, email: user.email })
			.from(user)
			.where(eq(user.id, event.recipientId))
			.limit(1);
		if (!recipient) return;

		if (event.isRequest) {
			// A request names nobody. Until the recipient accepts, we do not put a
			// stranger's name in their inbox — the sender is shown on the site,
			// where Decline and Report are one click away.
			await dispatch({
				type: 'direct_message_request',
				userId: recipient.id,
				userEmail: recipient.email,
				title: 'New message request',
				href: `/member/messages/${event.threadId}`,
				email: {
					recipientName: recipient.name,
					subject: 'You have a new message request',
					preview_text: 'Someone would like to start a conversation with you.',
					heading: 'New message request',
					paragraphs: [
						{
							text: 'Another CorvMC member has asked to start a conversation with you. You can read it and decide whether to accept on the site.'
						}
					],
					cta: { label: 'View request' }
				}
			});
			return;
		}

		// An accepted conversation names the sender — you agreed to hear from
		// them — but still never quotes what they wrote.
		await dispatch({
			type: 'direct_message_received',
			userId: recipient.id,
			userEmail: recipient.email,
			title: `${event.senderName} sent you a message`,
			href: `/member/messages/${event.threadId}`,
			email: {
				recipientName: recipient.name,
				subject: `${event.senderName} sent you a message`,
				preview_text: 'You have a new message waiting on the CorvMC site.',
				heading: 'New message',
				paragraphs: [{ text: `${event.senderName} sent you a message.` }],
				cta: { label: 'Read it' }
			}
		});
	});

	// --- Music purchase: the download link, and for a guest the only copy of it ---
	domainEvents.on('audio.purchased', async ({ data: event }) => {
		const downloadUrl = `${siteUrl}/music/download/${event.downloadToken}`;
		const releaseUrl = `${siteUrl}/music/${event.bandSlug}/${event.releaseSlug}`;

		const paid = event.amountPaidCents > 0;
		const paragraphs: { text: string }[] = [
			{
				text: paid
					? `Thanks for buying ${event.releaseTitle} by ${event.bandName}. Your download is ready.`
					: `${event.releaseTitle} by ${event.bandName} is yours. Your download is ready.`
			},
			// The link is the entitlement for a buyer with no account, so the email
			// says so rather than assuming they will guess.
			{ text: 'Keep this email — the link below is how you get the files back later.' }
		];

		if (paid) {
			paragraphs.push({
				text: `${formatCents(event.bandNetCents)} of what you paid goes to the band${
					event.platformFeeCents > 0
						? `, and ${formatCents(event.platformFeeCents)} to the Corvallis Music Collective`
						: ''
				}.`
			});
		}

		// Email-only: buyers may have no account at all, and requiring one to
		// receive what you already paid for is the wrong trade.
		await dispatchEmailOnly({
			type: 'audio_purchase_receipt',
			toEmail: event.buyerEmail,
			email: {
				subject: `${event.releaseTitle} — your download`,
				preview_text: `${event.releaseTitle} by ${event.bandName}`,
				heading: 'Your download is ready',
				paragraphs,
				cta: { url: downloadUrl, label: 'Download' },
				// `footer_note` until the content type started checking this object,
				// so the release link had never once rendered.
				footnote: `Release page: ${releaseUrl}`
			}
		});
	});

	// --- Ticket purchase confirmation + receipt (dedicated template) ---
	domainEvents.on('ticket.purchased', async ({ data: event }) => {
		// The offer goes to the address that bought, so checking whether it
		// holds an account reveals nothing to anyone else. A failed lookup
		// sends the receipt without the offer.
		let accountOffered = false;
		if (event.guestPurchase) {
			try {
				accountOffered = !(await hasAccountForEmail(event.attendeeEmail));
			} catch (err) {
				captureException(err, { scope: 'ticket.purchased.account-offer' });
			}
		}
		// Ticket buyers may not have accounts — use email-only dispatch
		await dispatchEmailOnly({
			type: 'ticket_confirmation',
			toEmail: event.attendeeEmail,
			templateAlias: 'ticket-confirmation',
			model: {
				attendeeName: event.attendeeName,
				eventTitle: event.eventTitle,
				eventDate: event.eventDate,
				eventTime: event.eventTime,
				// A template of its own, so the generic normalizer does not run —
				// the preheader has to be set here.
				preview_text: `${event.eventTitle} · ${event.eventDate} at ${event.eventTime}`,
				quantity: event.quantity,
				multiple: event.quantity > 1,
				ticketCodes: event.ticketCodes.map((code) => ({ code })),
				// Receipt. A guest has no order history to fall back on, so this
				// email is their proof of purchase — and the success-page link is
				// how they get their codes back if they lose it. That page keys off
				// the purchase id alone (no session), which is what makes it work.
				orderId: event.purchaseId.slice(0, 8).toUpperCase(),
				unitPrice: formatCents(event.unitPriceCents),
				subtotal: formatCents(event.subtotalCents),
				contributionMade: event.contributionCents > 0,
				contribution: formatCents(event.contributionCents),
				feesCovered: event.feesCents > 0,
				fees: formatCents(event.feesCents),
				total: formatCents(event.totalCents),
				// Where the buyer sent it. Shown only when they were asked — a comp
				// and a free claim allocate nothing, and "$0.00 to the acts" on a
				// ticket nobody paid for reads as a mistake.
				splitShown: event.actsCents > 0 || event.collectiveCents > 0,
				toActs: formatCents(event.actsCents),
				toCollective: formatCents(event.collectiveCents),
				ticketsUrl: `${siteUrl}/events/${event.eventId}/tickets/success?purchase_id=${event.purchaseId}`,
				accountOffered,
				signupUrl: accountOffered ? `${siteUrl}${accountOfferPath(event.attendeeEmail)}` : ''
			}
		});
	});

	// --- Event cancellation to ticket holders ---
	domainEvents.on('event.cancelled', async ({ data: event }) => {
		for (const holder of event.ticketHolders) {
			try {
				// One content object for both arms: a ticket holder reads the same
				// cancellation whether or not they happen to have an account. It
				// carries no CTA, which is what lets the account-less arm take it.
				const email = {
					recipientName: holder.attendeeName,
					subject: `${event.eventTitle} has been cancelled`,
					heading: 'Event cancelled',
					paragraphs: [
						{ text: `Unfortunately this event has been cancelled.` },
						...(event.refundNote ? [{ text: event.refundNote }] : []),
						{ text: 'We apologize for the inconvenience.' }
					],
					details: [
						{ label: 'Event', value: event.eventTitle },
						{ label: 'Date', value: event.eventDate }
					]
				} satisfies StandaloneEmailContent;

				if (holder.userId) {
					await dispatch({
						type: 'event_cancellation',
						userId: holder.userId,
						userEmail: holder.attendeeEmail,
						happensAt: new Date(event.startsAt),
						title: `${event.eventTitle} has been cancelled`,
						body: event.refundNote,
						href: '/member/purchases',
						email
					});
				} else {
					await dispatchEmailOnly({
						type: 'event_cancellation',
						toEmail: holder.attendeeEmail,
						email
					});
				}
			} catch (err) {
				captureException(err, {
					event: 'notification.event_cancelled',
					to: holder.attendeeEmail
				});
			}
		}
	});

	// --- Reservation reminder ---
	domainEvents.on('reservation.reminder_due', async ({ data: event }) => {
		await dispatch({
			type: 'reservation_reminder',
			userId: event.userId,
			userEmail: event.userEmail,
			title: 'Upcoming reservation reminder',
			body: `${clubDay(event.date)} from ${clubTime(event.startTime)} to ${clubTime(event.endTime)}`,
			href: '/member/reservations',
			email: {
				recipientName: event.userName,
				subject: `Reservation reminder: ${clubDay(event.date)}`,
				preview_text: `${clubDay(event.date)}, ${clubTime(event.startTime)} – ${clubTime(event.endTime)}`,
				heading: 'Upcoming reservation',
				paragraphs: [{ text: 'You have a reservation coming up at the space.' }],
				details: whenDetails(event.date, event.startTime, event.endTime),
				cta: { label: 'View my reservations' }
			}
		});
	});

	// --- First visit, the day before (#2569) ---
	// Sent in place of the reservation reminder for that booking. The door code
	// opens at the reservation's start, so before then the volunteer lets them in.
	domainEvents.on('reservation.first_visit_due', async ({ data: event }) => {
		const arrive = event.tourTime
			? `Arrive by ${event.tourTime}. Someone will meet you at the door and show you around before your reservation starts at ${clubTime(event.startTime)}.`
			: `Arrive a few minutes before ${clubTime(event.startTime)}.`;
		await dispatch({
			type: 'first_visit',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `First visit: ${clubDay(event.date)}`,
			body: event.tourTime
				? `Arrive by ${event.tourTime}`
				: `${clubTime(event.startTime)} – ${clubTime(event.endTime)}`,
			href: '/member/reservations',
			email: {
				recipientName: event.userName,
				subject: `First visit: ${clubDay(event.date)}`,
				preview_text: event.tourTime
					? `Arrive by ${event.tourTime} on ${clubDay(event.date)}.`
					: `${clubDay(event.date)}, ${clubTime(event.startTime)} – ${clubTime(event.endTime)}`,
				heading: 'First visit',
				paragraphs: [
					{ text: arrive },
					...(event.address ? [{ text: `The space is at ${event.address}.` }] : []),
					{
						text: event.tourTime
							? `Your door code comes in a separate email. It works from ${EARLY_OPEN_MINUTES} minutes before your reservation; until then, the person showing you around lets you in.`
							: `Your door code comes in a separate email. It works from ${EARLY_OPEN_MINUTES} minutes before your reservation.`
					}
				],
				...(event.notes ? { body_plain: event.notes } : {}),
				details: [
					...(event.tourTime ? [{ label: 'Arrive by', value: event.tourTime }] : []),
					...whenDetails(event.date, event.startTime, event.endTime)
				],
				cta: { label: 'View my reservations' }
			}
		});
	});

	// --- Door code ready (the lock has confirmed it) ---
	domainEvents.on('reservation.door_code_ready', async ({ data: event }) => {
		const startsAt = clubInstant(event.date, event.startTime);
		const win = doorCodeWindow({ startsAt, endsAt: clubInstant(event.date, event.endTime) });
		// Read at send time, so a booking made since the code was issued counts (#3181).
		const bookedUntil = (await roomBookedBefore([{ id: event.reservationId, startsAt }])).get(
			event.reservationId
		);
		await dispatch({
			type: 'door_code_ready',
			userId: event.userId,
			userEmail: event.userEmail,
			title: 'Your door code is ready',
			body: `${clubDay(event.date)} from ${clubTime(event.startTime)} to ${clubTime(event.endTime)}`,
			href: '/member/reservations',
			email: {
				recipientName: event.userName,
				subject: `Your door code for ${clubDay(event.date)}`,
				preview_text: `The lock has your code for ${clubDay(event.date)}.`,
				heading: 'Your door code is ready',
				paragraphs: [
					{ text: 'The door lock has confirmed your code. Enter it on the keypad to get in.' },
					...(bookedUntil
						? [{ text: `The room is booked until ${formatTime(bookedUntil)} before you.` }]
						: [])
				],
				details: [
					{ label: 'Door code', value: event.code },
					{ label: 'Works from', value: formatTime(win.opensAt) },
					...whenDetails(event.date, event.startTime, event.endTime)
				],
				footnote: `It stops working ${LOCK_GRACE_MINUTES} minutes after your booking ends.`,
				cta: { label: 'View my reservations' }
			}
		});
	});

	// --- A session ended still payment due (#2876); audits every attempt ---
	domainEvents.on('reservation.payment_due', async ({ data: event }) => {
		await sendPaymentReminder(event);
	});

	// --- Band invitation sent ---
	domainEvents.on('band.invitation_sent', async ({ data: event }) => {
		await dispatch({
			type: 'band_invitation',
			userId: event.invitedUserId,
			userEmail: event.invitedUserEmail,
			title: `You've been invited to ${event.bandName}`,
			body: `${event.invitedByName} invited you to join their band`,
			href: '/member',
			email: {
				recipientName: event.invitedUserName,
				subject: `${event.invitedByName} invited you to ${event.bandName}`,
				heading: "You've been invited to a band!",
				paragraphs: [{ text: `${event.invitedByName} has invited you to join ${event.bandName}.` }],
				cta: { label: 'View invitation' }
			}
		});
	});

	// --- Band invitation accepted ---
	domainEvents.on('band.invitation_accepted', async ({ data: event }) => {
		for (const admin of event.bandAdmins) {
			try {
				await dispatch({
					type: 'band_invitation_accepted',
					userId: admin.userId,
					userEmail: admin.userEmail,
					title: `${event.acceptedByName} joined ${event.bandName}`,
					body: 'A new member has joined your band',
					// The acts list, not the band: a band page is addressed by slug and
					// this bus carries ids.
					href: '/member/bands',
					email: {
						recipientName: admin.userName,
						subject: `${event.acceptedByName} joined ${event.bandName}`,
						heading: 'New band member!',
						paragraphs: [
							{
								text: `${event.acceptedByName} has accepted the invitation to join ${event.bandName}.`
							}
						],
						cta: { label: 'View band' }
					}
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.band_invitation_accepted',
					to: admin.userEmail
				});
			}
		}
	});

	// --- Group announcement (fan-out) ---
	//
	// The only listener here that does not call `dispatch()`. One published post
	// goes to a whole roster, and a per-recipient dispatch is ~3 awaited
	// subrequests each against a Worker's 1000-subrequest ceiling — so this one
	// delegates to a module that batches. See `announcement-fanout.ts`.
	domainEvents.on('announcement.published', async ({ data: event }) => {
		await fanOutAnnouncement(event, siteUrl);
	});

	// --- Ballots (fan-out): the roll when one opens, everyone when one is certified ---
	domainEvents.on('ballot.opened', async ({ data: event }) => {
		await fanOutBallotNotice('ballot_opened', event, siteUrl);
	});
	domainEvents.on('ballot.certified', async ({ data: event }) => {
		await fanOutBallotNotice('ballot_result', event, siteUrl);
	});

	// --- Group invite (non-user) ---
	//
	// The recipient has no account and no page open, so the copy has to say what
	// they are being invited to. "Join a band" was true of every row while the
	// table was `platform_invite`; a club invitation is now the same code path.
	domainEvents.on('group_invite.created', async ({ data: event }) => {
		await dispatchEmailOnly({
			type: 'group_invitation',
			toEmail: event.email,
			email: groupInvitationEmail(event, event.token)
		});
	});

	domainEvents.on('member_invite.created', async ({ data: event }) => {
		await dispatchEmailOnly({
			type: 'member_invitation',
			toEmail: event.email,
			email: memberInvitationEmail(event)
		});
	});

	// A staff roster import: the same email to each address, as one batch.
	domainEvents.on('group_invite.bulk_created', async ({ data: event }) => {
		await dispatchEmailOnlyBatch(
			'group_invitation',
			event.invites.map((i) => ({ toEmail: i.email, email: groupInvitationEmail(event, i.token) }))
		);
	});

	// Staff put these members on a roster with nothing for them to accept, so
	// this is how they find out. One batched send for a whole import.
	domainEvents.on('group.members_added', async ({ data: event }) => {
		const notice = await membersAddedNotice(event.groupId, event.addedById);
		if (!notice) return;
		const kind = groupKindLabels[notice.groupKind];
		const title = `You've been added to ${notice.groupName}`;
		await dispatchBatch({
			type: 'group_member_added',
			userIds: event.userIds,
			title,
			body: `${notice.addedByName} added you to the ${kind} ${notice.groupName}`,
			href: `/member/groups/${notice.groupSlug}`,
			data: { groupId: event.groupId },
			email: {
				subject: title,
				heading: title,
				paragraphs: [
					{
						text: `${notice.addedByName} added you to the ${kind} ${notice.groupName} on CorvMC. You're a member now; there is nothing to accept.`
					}
				],
				cta: { label: `Open ${notice.groupName}` }
			}
		});
	});

	// --- Recurring reservation skipped ---
	domainEvents.on('reservation.recurring_skipped', async ({ data: event }) => {
		await dispatch({
			type: 'recurring_skipped',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: clubInstant(event.skippedDate, event.startTime),
			title: 'Recurring reservation skipped',
			body: `${clubDay(event.skippedDate)}, ${clubTime(event.startTime)}–${clubTime(event.endTime)}: ${event.reason}`,
			href: '/member/reservations',
			email: {
				recipientName: event.userName,
				subject: `Recurring reservation skipped: ${clubDay(event.skippedDate)}`,
				heading: 'Recurring reservation skipped',
				paragraphs: [
					{ text: 'One date in your recurring reservation was skipped.' },
					{ text: 'Your series will continue generating future reservations as normal.' }
				],
				details: [
					...whenDetails(event.skippedDate, event.startTime, event.endTime),
					{ label: 'Reason', value: event.reason }
				],
				cta: { label: 'View my reservations' }
			}
		});
	});

	// --- Recurring event could not reserve space (notify staff creator) ---
	domainEvents.on('event.recurring_reservation_skipped', async ({ data: event }) => {
		await dispatch({
			type: 'event_recurring_reservation_skipped',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: clubInstant(event.date, event.startTime),
			title: 'Recurring event could not reserve space',
			body: `${event.eventTitle} on ${clubDay(event.date)}, ${clubTime(event.startTime)}–${clubTime(event.endTime)}: ${event.reason}`,
			href: `/staff/events/${event.eventId}`,
			email: {
				recipientName: event.userName,
				subject: `Recurring event needs space: ${event.eventTitle} on ${clubDay(event.date)}`,
				heading: 'Recurring event could not reserve space',
				paragraphs: [
					{
						text: 'This event was created as a draft, but the practice space could not be reserved.'
					},
					{ text: 'Open the event to resolve the conflict or book the space manually.' }
				],
				details: [
					{ label: 'Event', value: event.eventTitle },
					...whenDetails(event.date, event.startTime, event.endTime),
					{ label: 'Reason', value: event.reason }
				],
				cta: { label: 'View the event' }
			}
		});
	});

	// --- Equipment loan scheduled (notify member) ---
	domainEvents.on('equipment.loan_scheduled', async ({ data: event }) => {
		await dispatch({
			type: 'equipment_loan_scheduled',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: new Date(event.scheduledPickupDate),
			title: `Equipment pickup confirmed: ${event.equipmentName}`,
			body: `Pickup on ${formatClubDay(event.scheduledPickupDate)}`,
			href: '/member/equipment/loans',
			email: {
				recipientName: event.userName,
				subject: `Equipment pickup confirmed: ${event.equipmentName}`,
				heading: 'Equipment pickup confirmed',
				paragraphs: [
					{ text: 'Your equipment loan has been confirmed.' },
					{ text: 'Please visit the space during open hours on the pickup date.' }
				],
				details: [
					{ label: 'Item', value: event.equipmentName },
					{ label: 'Pickup date', value: formatClubDay(event.scheduledPickupDate) }
				],
				cta: { label: 'View my loans' }
			}
		});
	});

	// --- Equipment loan requested (notify staff) ---
	domainEvents.on('equipment.loan_requested', async ({ data: event }) => {
		const staffEmail = env.STAFF_CONTACT_EMAIL ?? 'staff@corvmc.org';

		await dispatchEmailOnly({
			type: 'equipment_loan_requested',
			toEmail: staffEmail,
			email: {
				subject: `Equipment request from ${event.userName}`,
				heading: 'New equipment loan request',
				paragraphs: [{ text: `${event.userName} has requested to borrow equipment.` }],
				details: [
					{ label: 'Item', value: event.equipmentName ?? 'Free-form request' },
					{ label: 'Requested pickup', value: formatClubDay(event.requestedPickupDate) },
					...(event.memberNotes ? [{ label: 'Notes', value: event.memberNotes }] : [])
				],
				cta: { url: `/staff/inventory/loans/${event.loanId}`, label: 'Review request' }
			}
		});
	});

	// --- Equipment checked out (notify member) ---
	domainEvents.on('equipment.checked_out', async ({ data: event }) => {
		await dispatch({
			type: 'equipment_checked_out',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `Equipment checked out: ${event.equipmentName}`,
			body: 'Your equipment is checked out',
			href: '/member/equipment/loans',
			email: {
				recipientName: event.userName,
				subject: `Equipment checked out: ${event.equipmentName}`,
				heading: 'Equipment checked out',
				paragraphs: [
					{
						text: `You've checked out ${event.equipmentName}. Please return it on time so others can use it.`
					}
				],
				cta: { label: 'View my loans' }
			}
		});
	});

	// --- A report the member filed was closed by finished work ---
	// Staff resolution notes stay out: they are written for the next staffer.
	domainEvents.on('equipment.report_resolved', async ({ data: event }) => {
		const unit = event.assetId !== null;
		await dispatch({
			type: 'equipment_report_resolved',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `Fixed: ${event.equipmentName}`,
			body: 'The problem you reported has been seen to.',
			href: unit ? `/member/equipment/assets/${event.assetId}` : '/member',
			email: {
				recipientName: event.userName,
				subject: `Fixed: ${event.equipmentName}`,
				heading: 'Thanks for the report',
				paragraphs: [
					{
						text: unit
							? `The problem you reported with ${event.equipmentName} has been seen to. If it is still not right, report it again from the same page.`
							: `The problem you reported in ${event.equipmentName} has been seen to. If it is still not right, report it again from your dashboard.`
					}
				],
				cta: { label: unit ? 'View the equipment' : 'Go to your dashboard' }
			}
		});
	});

	// --- Equipment due back, then late ---
	// One notification type across all four stages: a member who silenced the
	// courtesy silenced the nags, which is the same rule the confirmation
	// reminder states.
	domainEvents.on('equipment.loan_due', async ({ data: event }) => {
		const item = event.equipmentName ?? 'Borrowed equipment';
		const late = event.stage === 'overdue';
		const days = `${event.daysLate} day${event.daysLate === 1 ? '' : 's'}`;
		const title = late ? `${item} is ${days} overdue` : `${item} is due back tomorrow`;

		await dispatch({
			type: 'equipment_loan_due',
			userId: event.userId,
			userEmail: event.userEmail,
			title,
			body: `Due ${event.dueDate}`,
			href: '/member/equipment/loans',
			email: {
				recipientName: event.userName,
				subject: title,
				preview_text: `Due ${event.dueDate}`,
				heading: title,
				paragraphs: [
					{
						text: late
							? `${item} was due back on ${event.dueDate}. Please bring it in — somebody else is waiting on it.`
							: `${item} is due back on ${event.dueDate}. Let us know if you need longer.`
					}
				],
				details: [
					{ label: 'Item', value: item },
					{ label: 'Due', value: event.dueDate }
				],
				cta: { label: 'View my loans' }
			}
		});
	});

	// --- A classified post leaves the board soon (#2549) ---
	domainEvents.on('classified.expiring', async ({ data: event }) => {
		const title = `"${event.title}" expires ${event.expiresOn}`;
		await dispatch({
			type: 'classified_expiring',
			userId: event.userId,
			userEmail: event.userEmail,
			title,
			body: 'Renew it to keep it on the board',
			href: `/member/classifieds/${event.postId}`,
			email: {
				recipientName: event.userName,
				subject: title,
				preview_text: 'Renew it to keep it on the board',
				heading: 'Post expiring',
				paragraphs: [
					{
						text: `"${event.title}" leaves the classifieds board on ${event.expiresOn}. Renew it to keep it up for another ${CLASSIFIED_LIFETIME_DAYS} days, or close it if you are done.`
					}
				],
				cta: { label: 'View post' }
			}
		});
	});

	// Development deadlines (#1477). Fanned out over whoever manages the module
	// the deadline belongs to; a committee-scoped recipient waits on #607.
	domainEvents.on('development.deadline_due', async ({ data: event }) => {
		const grant = event.module === 'grant';
		const staff = await listUsersWithCapability(grant ? 'grant.manage' : 'sponsor.manage');
		const date = formatIsoDay(event.on);
		const soon = event.stage === '3d' ? 'in three days or less' : 'in the next two weeks';
		const title = `${event.title}: ${event.parentTitle}`;
		for (const member of staff) {
			try {
				await dispatch({
					type: 'development_deadline',
					userId: member.id,
					userEmail: member.email,
					title,
					body: `${event.counterparty} · ${date}`,
					href: grant
						? `/staff/grants/${event.parentId}`
						: `/staff/contacts/${event.parentId}#sponsorships`,
					email: {
						recipientName: member.name,
						subject: `${event.counterparty}: ${event.title}, ${date}`,
						preview_text: `${event.title} ${soon}`,
						heading: title,
						paragraphs: [
							{
								text: `${event.title} for ${event.parentTitle} (${event.counterparty}) falls on ${date}, ${soon}.`
							}
						],
						details: [
							{ label: grant ? 'Funder' : 'Sponsor', value: event.counterparty },
							{ label: 'Date', value: date }
						],
						cta: { label: grant ? 'Open the grant' : 'Open the sponsor' }
					}
				});
			} catch (err) {
				captureException(err, { event: 'notification.development_deadline', to: member.email });
			}
		}
	});

	// --- Equipment returned (notify member) ---
	domainEvents.on('equipment.returned', async ({ data: event }) => {
		const details: NotificationEmailDetail[] = [
			{ label: 'Item', value: event.equipmentName },
			{
				label: 'Borrowed for',
				value: `${event.daysBorrowed} day${event.daysBorrowed === 1 ? '' : 's'}`
			}
		];
		if (event.totalChargeCents > 0) {
			const breakdown =
				event.creditsCents > 0
					? ` (credits ${formatCents(event.creditsCents)}, cash ${formatCents(event.cashCents)})`
					: '';
			details.push({
				label: 'Total charge',
				value: `${formatCents(event.totalChargeCents)}${breakdown}`
			});
		}

		await dispatch({
			type: 'equipment_returned',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `Equipment returned: ${event.equipmentName}`,
			body: 'Your equipment return is recorded',
			href: '/member/equipment/loans',
			email: {
				recipientName: event.userName,
				subject: `Equipment returned: ${event.equipmentName}`,
				heading: 'Equipment returned',
				paragraphs: [{ text: `Thanks for returning ${event.equipmentName}.` }],
				details,
				cta: { label: 'View my loans' }
			}
		});
	});

	// --- Membership: the four moments a contribution touches somebody's money ---
	// Before these existed a sustaining member's only record was whatever the
	// Stripe dashboard happened to be configured to send — outside the repo,
	// outside review, and outside this preference system. All four render
	// through the generic template; a contribution receipt is a heading, a few
	// detail rows and a link, which is exactly what that template is.

	function contributionDetails(event: {
		contributionCents: number;
		fromBalanceCents: number;
		freeHoursPerMonth: number;
		periodEnd: string;
		coveringFees: boolean;
	}): NotificationEmailDetail[] {
		const details: NotificationEmailDetail[] = [
			{ label: 'Contribution', value: `${formatCents(event.contributionCents)} / month` },
			{ label: 'Free rehearsal hours', value: `${formatHours(event.freeHoursPerMonth)} / month` },
			{ label: 'Next renewal', value: formatClubDay(event.periodEnd) }
		];
		if (event.fromBalanceCents > 0) {
			details.push({ label: 'Paid from gift credit', value: formatCents(event.fromBalanceCents) });
		}
		if (event.coveringFees) {
			details.push({ label: 'Processing fees', value: 'Covered by you — thank you' });
		}
		return details;
	}

	domainEvents.on('membership.started', async ({ data: event }) => {
		await dispatch({
			type: 'membership_receipt',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `Thanks for becoming a sustaining member`,
			body: `${formatCents(event.contributionCents)} per month`,
			href: '/member/membership',
			email: {
				recipientName: event.userName,
				subject: 'Your CorvMC sustaining membership',
				heading: 'Thank you',
				paragraphs: [
					{
						text: 'Your sustaining contribution is set up. It keeps the rehearsal space open and the rates low for everyone who uses it.'
					},
					{
						text: 'This email is your receipt. Itemised invoices for every contribution live in the billing portal, linked from your membership page.'
					}
				],
				details: contributionDetails(event),
				cta: { label: 'View my membership' }
			}
		});
	});

	domainEvents.on('membership.renewed', async ({ data: event }) => {
		await dispatch({
			type: 'membership_renewal_receipt',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `Contribution received — ${formatCents(event.contributionCents)}`,
			body: 'Your monthly contribution renewed',
			href: '/member/membership',
			email: {
				recipientName: event.userName,
				subject: `Your contribution receipt — ${formatCents(event.contributionCents)}`,
				heading: 'Contribution received',
				paragraphs: [
					{
						text: 'Your monthly contribution renewed today. Thank you for keeping this place running.'
					}
				],
				details: contributionDetails(event),
				cta: { label: 'View my membership' }
			}
		});
	});

	// A gift is payment for a service, so none of these emails carries donation or
	// tax wording (#3464). The recipient's names the gifter; the gifter's is the receipt.
	domainEvents.on('membership.gift_received', async ({ data: event }) => {
		if (event.giftKind === 'hours') {
			const hours = hoursText(event.hours ?? 0);
			await dispatch({
				type: 'membership_gift_received',
				userId: event.recipientUserId,
				userEmail: event.recipientEmail,
				title: `${event.gifterName} gave you practice hours`,
				body: `${hours}, no expiry`,
				href: '/member/membership',
				email: {
					recipientName: event.recipientName,
					subject: `${event.gifterName} gave you practice hours at CorvMC`,
					heading: 'A practice hours gift',
					paragraphs: [
						{
							text: `${event.gifterName} paid for ${hours} of practice time. They are in your account now and do not expire.`
						}
					],
					details: [
						{ label: 'From', value: event.gifterName },
						{ label: 'Hours', value: hours }
					],
					cta: { label: 'View my hours' }
				}
			});
			return;
		}
		const months = `${event.monthsCovered} ${event.monthsCovered === 1 ? 'month' : 'months'}`;
		const details: NotificationEmailDetail[] = [
			{ label: 'From', value: event.gifterName },
			{ label: 'Amount', value: formatCents(event.amountCents) }
		];
		// A gift smaller than the member's contribution covers no whole month.
		if (event.monthsCovered > 0) {
			details.push({
				label: 'Covers',
				value: `${months} at ${formatCents(event.monthlyCents)} a month`
			});
		}
		if (event.coversUntil) {
			details.push({ label: 'Runs until', value: formatClubDay(event.coversUntil) });
		}
		await dispatch({
			type: 'membership_gift_received',
			userId: event.recipientUserId,
			userEmail: event.recipientEmail,
			title: `${event.gifterName} gave you a membership gift`,
			body:
				event.monthsCovered > 0
					? `${formatCents(event.amountCents)}, covering ${months}`
					: formatCents(event.amountCents),
			href: '/member/membership',
			email: {
				recipientName: event.recipientName,
				subject: `${event.gifterName} paid for your CorvMC membership`,
				heading: 'A membership gift',
				paragraphs: [
					{
						text:
							event.monthsCovered > 0
								? `${event.gifterName} paid ${formatCents(event.amountCents)} toward your membership. It covers ${months} of your monthly contribution.`
								: `${event.gifterName} paid ${formatCents(event.amountCents)} toward your membership. It is less than one month of your contribution, so it is applied to your next invoice.`
					},
					{
						text: event.startsMembership
							? 'Your sustaining membership has started, with its free rehearsal hours. It ends when the gift runs out, unless you add a card.'
							: 'It is applied to your next contribution invoices, before your card is charged.'
					}
				],
				details,
				cta: { label: 'View my membership' }
			}
		});
	});

	// The receipt is the same words whether or not the address matched a member.
	domainEvents.on('membership.gift_paid', async ({ data: event }) => {
		const hours = event.giftKind === 'hours' ? hoursText(event.hours ?? 0) : null;
		await dispatchEmailOnly({
			type: 'membership_gift_receipt',
			toEmail: event.gifterEmail,
			email: {
				subject: hours ? 'Your CorvMC practice hours gift' : 'Your CorvMC membership gift',
				heading: 'Your gift has been received',
				paragraphs: [
					{
						text: `Your payment of ${formatCents(event.amountCents)} for ${event.recipientEmail} went through. We are emailing them now to say it came from you.`
					},
					...(event.resendToken
						? [{ text: 'If you typed the wrong address, you can correct it and send it again.' }]
						: [])
				],
				details: [
					{ label: 'Amount', value: formatCents(event.amountCents) },
					...(hours ? [{ label: 'Hours', value: hours }] : []),
					{ label: 'For', value: event.recipientEmail }
				],
				...(event.resendToken
					? { cta: { url: `/gift/resend/${event.resendToken}`, label: 'Correct the address' } }
					: {})
			}
		});
	});

	domainEvents.on('membership.gift_held', async ({ data: event }) => {
		await sendGiftInvitation(event);
	});

	domainEvents.on('membership.gift_reminder', async ({ data: event }) => {
		await sendGiftInvitation(event, event.kind);
	});

	domainEvents.on('membership.payment_failed', async ({ data: event }) => {
		const details: NotificationEmailDetail[] = [
			{ label: 'Amount due', value: formatCents(event.amountCents) }
		];
		if (event.nextAttemptAt) {
			details.push({ label: 'Next attempt', value: formatClubDay(event.nextAttemptAt) });
		}

		// Stripe's hosted invoice is a card form the member can complete without
		// signing in anywhere; our membership page can only send them onward to
		// the billing portal. On the one email that asks for an action, the
		// shorter path wins.
		const cta: NotificationEmailCtaSpec = event.hostedInvoiceUrl
			? { url: event.hostedInvoiceUrl, label: 'Update payment method' }
			: { label: 'View my membership' };

		await dispatch({
			type: 'membership_payment_failed',
			userId: event.userId,
			userEmail: event.userEmail,
			title: 'Your contribution payment did not go through',
			body: `${formatCents(event.amountCents)} could not be charged`,
			href: '/member/membership',
			email: {
				recipientName: event.userName,
				subject: 'Your CorvMC contribution needs attention',
				heading: 'Payment did not go through',
				paragraphs: [
					{ text: 'We could not charge the card on file for your sustaining contribution.' },
					{
						text: event.nextAttemptAt
							? 'We will try again automatically. Updating your card now saves the retry.'
							: 'Please update your card to keep your membership active.'
					}
				],
				details,
				cta,
				footnote:
					'Your member benefits are unchanged for now. If the card keeps declining, the membership will end and your credits will reset.'
			}
		});
	});

	domainEvents.on('membership.cancellation_scheduled', async ({ data: event }) => {
		const details: NotificationEmailDetail[] = event.endsAt
			? [{ label: 'Benefits run through', value: formatClubDay(event.endsAt) }]
			: [];

		await dispatch({
			type: 'membership_cancellation_scheduled',
			userId: event.userId,
			userEmail: event.userEmail,
			title: 'Your membership is set to end',
			body: event.endsAt ? `Benefits run through ${formatClubDay(event.endsAt)}` : undefined,
			href: '/member/membership',
			email: {
				recipientName: event.userName,
				subject: 'Your CorvMC membership is set to end',
				heading: 'Cancellation scheduled',
				paragraphs: [
					{
						text: 'Your sustaining contribution is scheduled to stop. You will not be charged again.'
					},
					{
						text: 'Nothing changes until then, and you can start it back up any time from your membership page.'
					}
				],
				details,
				cta: { label: 'View my membership' },
				footnote: 'Thank you for the time you did support us — it mattered.'
			}
		});
	});

	domainEvents.on('membership.ended', async ({ data: event }) => {
		await dispatch({
			type: 'membership_ended',
			userId: event.userId,
			userEmail: event.userEmail,
			title: 'Your sustaining membership has ended',
			body: 'Your member credits have reset',
			href: '/member/membership',
			email: {
				recipientName: event.userName,
				subject: 'Your CorvMC membership has ended',
				heading: 'Membership ended',
				paragraphs: [
					{
						text: 'Your sustaining contribution has ended and your free rehearsal hours have reset.'
					},
					{
						text: 'You are still a member — the space, the calendar and your bookings are all still yours at the standard rate.'
					}
				],
				cta: { label: 'Start contributing again' },
				footnote:
					'Any recurring bookings tied to your member hours have been cancelled. You can rebook them at any time.'
			}
		});
	});

	// --- Reservation confirmed ---
	//
	// The payload was assembled for exactly this and had no consumer: the service
	// loads the owner's row purely to fill in `userEmail`, `date`, `startTime`
	// and `endTime`, and wraps the emit in a try/catch because a listener that
	// throws would fail a booking after the money had moved. Until now nothing
	// listened, so a member who booked and paid for a room was never told.
	domainEvents.on('reservation.confirmed', async ({ data: event }) => {
		await dispatch({
			type: 'reservation_confirmed',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: clubInstant(event.date, event.startTime),
			title: 'Reservation confirmed',
			body: `${clubDay(event.date)} from ${clubTime(event.startTime)} to ${clubTime(event.endTime)}`,
			href: '/member/reservations',
			email: {
				recipientName: event.userName,
				subject: `Reservation confirmed: ${clubDay(event.date)}`,
				preview_text: `${clubDay(event.date)}, ${clubTime(event.startTime)} – ${clubTime(event.endTime)}`,
				heading: 'Reservation confirmed',
				paragraphs: [{ text: 'The practice room is yours for this slot.' }],
				details: whenDetails(event.date, event.startTime, event.endTime),
				footnote: 'Cancel from your reservations page if your plans change.',
				cta: { label: 'View my reservations' }
			}
		});
	});

	// --- Reservation cancelled (notify member; skip self-cancels) ---
	domainEvents.on('reservation.cancelled', async ({ data: event }) => {
		// Members who cancel their own reservation don't need an email about it.
		if (event.cancelledBy === 'member') return;

		// A waitlist entry that ran out of time is cancelled, and the member has
		// already had `waitlist_expired` about it — wording that explains why,
		// against a preference of their own. The generic "cancelled
		// automatically" note on top of it would be the same news twice.
		if (event.cause === 'waitlist_expired') return;

		// A literal table, so a new `cancelledBy` value fails the type rather than
		// falling through to "cancelled automatically" — which is how a band
		// deletion came to be reported as a staff decision. `member` never lands
		// here; the self-cancel returns above.
		const reasonLine = {
			staff: 'This was done by CMC staff. Reach out if you have any questions.',
			owner: 'The band it was booked for was removed, so its sessions were released.',
			system: 'This reservation was cancelled automatically.',
			member: 'This reservation was cancelled automatically.'
		}[event.cancelledBy];

		await dispatch({
			type: 'reservation_cancelled',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: clubInstant(event.date, event.startTime),
			title: 'Reservation cancelled',
			body: `${clubDay(event.date)}, ${clubTime(event.startTime)}–${clubTime(event.endTime)}`,
			href: '/member/reservations',
			email: {
				recipientName: event.userName,
				subject: `Reservation cancelled: ${clubDay(event.date)}`,
				heading: 'Reservation cancelled',
				paragraphs: [{ text: 'Your reservation has been cancelled.' }, { text: reasonLine }],
				details: whenDetails(event.date, event.startTime, event.endTime),
				cta: { label: 'View my reservations' }
			}
		});
	});

	// --- Recurring reservation waitlisted ---
	domainEvents.on('reservation.recurring_waitlisted', async ({ data: event }) => {
		await dispatch({
			type: 'recurring_waitlisted',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: clubInstant(event.date, event.startTime),
			title: 'Recurring reservation waitlisted',
			body: `${clubDay(event.date)}, ${clubTime(event.startTime)}–${clubTime(event.endTime)}: waiting for slot`,
			href: '/member/reservations',
			email: {
				recipientName: event.userName,
				subject: `Recurring reservation waitlisted: ${clubDay(event.date)}`,
				heading: 'Recurring reservation waitlisted',
				paragraphs: [
					{
						text: 'This date is on the waitlist because the time slot is currently booked.'
					},
					{ text: "You'll be notified automatically if the slot opens up." }
				],
				details: whenDetails(event.date, event.startTime, event.endTime),
				cta: { label: 'View my reservations' }
			}
		});
	});

	// --- Recurring reservation rescheduled by staff ---
	domainEvents.on('reservation.recurring_rescheduled', async ({ data: event }) => {
		const kept =
			event.keptCount > 0
				? [
						{
							text: 'Some bookings on the old schedule stay booked. Cancel any you no longer need.'
						}
					]
				: [];
		await dispatch({
			type: 'recurring_rescheduled',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: clubInstant(event.date, event.startTime),
			title: 'Recurring reservation changed',
			body: `New schedule from ${clubDay(event.date)}, ${clubTime(event.startTime)}–${clubTime(event.endTime)}`,
			href: '/member/reservations',
			email: {
				recipientName: event.userName,
				subject: `Recurring reservation changed: from ${clubDay(event.date)}`,
				heading: 'Recurring reservation changed',
				paragraphs: [
					{ text: 'Staff changed the schedule of your recurring reservation.' },
					...kept
				],
				details: whenDetails(event.date, event.startTime, event.endTime),
				cta: { label: 'View my reservations' }
			}
		});
	});

	// --- Waitlist slot available ---
	domainEvents.on('reservation.waitlist_slot_available', async ({ data: event }) => {
		await dispatch({
			type: 'waitlist_slot_available',
			userId: event.userId,
			userEmail: event.userEmail,
			title: 'A slot has opened up!',
			body: `${clubDay(event.date)}, ${clubTime(event.startTime)}–${clubTime(event.endTime)} is available — confirm within 24 hours`,
			href: `/member/reservations?confirm=${event.reservationId}`,
			email: {
				recipientName: event.userName,
				subject: `Slot available: ${clubDay(event.date)}, ${clubTime(event.startTime)}`,
				preview_text: `${clubDay(event.date)}, ${clubTime(event.startTime)} – confirm within 24 hours or it goes to the next member.`,
				heading: 'A slot has opened up',
				paragraphs: [{ text: 'The time slot you were waiting on is now available.' }],
				details: whenDetails(event.date, event.startTime, event.endTime),
				footnote: 'You have 24 hours to confirm your reservation before it expires.',
				cta: { url: event.confirmUrl, label: 'Confirm reservation' }
			}
		});
	});

	// --- Waitlist expired ---
	domainEvents.on('reservation.waitlist_expired', async ({ data: event }) => {
		await dispatch({
			type: 'waitlist_expired',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: clubInstant(event.date, event.startTime),
			title: 'Waitlisted reservation expired',
			body: `${clubDay(event.date)}, ${clubTime(event.startTime)}–${clubTime(event.endTime)} was not confirmed in time`,
			href: '/member/reservations',
			email: {
				recipientName: event.userName,
				subject: `Waitlisted reservation expired: ${clubDay(event.date)}`,
				heading: 'Waitlisted reservation expired',
				paragraphs: [
					{
						text: 'Your waitlisted reservation expired because it was not confirmed within 24 hours.'
					}
				],
				details: whenDetails(event.date, event.startTime, event.endTime),
				cta: { label: 'View my reservations' }
			}
		});
	});

	// --- Contact form submission ---
	// Plain text, and replyable: staff answer this from whatever mail client
	// they already have open instead of clicking through to the inbox.
	domainEvents.on('contact.form_submitted', async ({ data: event }) => {
		// Only the recipient differs by subject; the thread and its Reply-To do not.
		const staffEmail =
			event.subject === PERFORMANCE_INQUIRY_SUBJECT
				? (env.BOOKING_CONTACT_EMAIL ?? 'booking@corvmc.org')
				: (env.STAFF_CONTACT_EMAIL ?? 'staff@corvmc.org');

		// The signed thread address routes a staff reply back through the inbox,
		// which relays it to the sender and records it on the conversation. With
		// no inbound address configured we fall back to the sender's own address:
		// an unlogged reply that arrives beats a logged one that never sends.
		// Deliberately not STAFF_CONTACT_EMAIL — that returns the reply to this
		// same alias carrying no thread hash, where it is dropped or opens a new
		// thread whose "contact" is the staff member.
		const threadReplyTo = buildReplyToAddress(event.threadId);
		const replyNote = threadReplyTo
			? `Reply to this email to answer ${event.name}. Your reply is sent from CMC and saved on the conversation in the staff inbox.`
			: `Reply to this email to answer ${event.name} directly. Note: with no inbox reply address configured, your reply goes straight to them and is NOT saved to the staff inbox — post it there yourself if it should be on the record.`;

		await dispatchEmailOnly({
			type: 'contact_form',
			toEmail: staffEmail,
			templateAlias: 'contact-alert',
			replyTo: threadReplyTo ?? event.email,
			model: {
				subject: `Contact form: ${event.subject}`,
				contactName: event.name,
				// Body text only, never a To/Cc header — that keeps Reply All
				// equivalent to Reply, so the sender can't get a direct copy
				// alongside the relayed one.
				contactEmail: event.email,
				formSubject: event.subject,
				replyNote,
				// `>`-quoted here, not in the template: Mustachio cannot prefix
				// per line, and the marker has to survive into the staffer's reply
				// as a quote rather than as literal fence text.
				message: quoteForPlainText(event.message),
				threadUrl: `${siteUrl}/staff/inbox/${event.threadId}`
			}
		});
	});

	// --- Content flagged (notify all staff, in-app) ---
	domainEvents.on('content.flagged', async ({ data: event }) => {
		const staff = await listUsersWithCapability('moderation.reviewFlags');
		for (const member of staff) {
			try {
				await dispatch({
					type: 'content_flagged',
					userId: member.id,
					userEmail: member.email,
					title: 'Content flagged for review',
					body: `${event.reportedByName} reported ${event.entityLabel}: ${event.reason}`,
					href: `/staff/flags/${event.flagId}`
				});
			} catch (err) {
				captureException(err, { event: 'notification.content_flagged', to: member.email });
			}
		}
	});

	// --- Event unpublished by staff (notify band admins) ---
	// --- Added to another band's bill (notify the invited band's admins) ---
	// Only fires for a `pending` slot: an unlinked free-text credit names nobody
	// with an account, so there is nobody to ask and nothing to notify.
	domainEvents.on('event.lineup_invited', async ({ data: event }) => {
		const href = `/band/${event.invitedBandSlug}/events`;
		const host = event.ownerBandName ?? 'CMC staff';

		for (const admin of event.bandAdmins) {
			try {
				await dispatch({
					type: 'band_lineup_invited',
					userId: admin.userId,
					userEmail: admin.userEmail,
					happensAt: new Date(event.startsAt),
					title: `${host} added ${event.invitedBandName} to a bill`,
					body: `${host} listed ${event.invitedBandName} on the lineup for "${event.eventTitle}". Confirm to show it on your profile.`,
					href,
					email: {
						recipientName: admin.userName,
						subject: `${host} added ${event.invitedBandName} to a bill`,
						heading: 'You were added to a lineup',
						paragraphs: [
							{
								text: `${host} listed ${event.invitedBandName} on the lineup for "${event.eventTitle}" on ${formatClubDay(event.startsAt)}.`
							},
							{
								text: 'The show will not appear on your band’s profile until you confirm it. If this is wrong, decline and your band will be unlinked from the listing.'
							}
						],
						cta: { label: 'Review the invitation' }
					}
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.band_lineup_invited',
					to: admin.userEmail
				});
			}
		}
	});

	// --- Show cancelled (every committee with open items on it, #1709) ---
	domainEvents.on('production.cancelled', async ({ data: event }) => {
		const by = event.cancelledByName;
		const line = by
			? `${by} cancelled "${event.eventTitle}" on ${formatClubDay(event.startsAt)}.`
			: `"${event.eventTitle}" on ${formatClubDay(event.startsAt)} was cancelled.`;
		for (const member of event.recipients) {
			const items = member.items.join(', ');
			try {
				await dispatch({
					type: 'production_cancelled',
					userId: member.userId,
					userEmail: member.userEmail,
					happensAt: new Date(event.startsAt),
					title: `${event.eventTitle} was cancelled`,
					body: `${line} Called off: ${items}.`,
					href: `/member/groups/${member.committeeSlug}`,
					email: {
						recipientName: member.userName,
						subject: `Show cancelled: ${event.eventTitle}`,
						heading: 'Show cancelled',
						paragraphs: [
							{ text: line },
							{
								text: `Your committee's open ${member.items.length === 1 ? 'item' : 'items'} on it ${member.items.length === 1 ? 'is' : 'are'} called off: ${items}.`
							}
						],
						details: [
							{ label: 'Show', value: event.eventTitle },
							{ label: 'Date', value: formatClubDay(event.startsAt) },
							...(by ? [{ label: 'Cancelled by', value: by }] : [])
						],
						cta: { label: 'Open the committee' }
					}
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.production_cancelled',
					to: member.userEmail
				});
			}
		}
	});

	// --- A committee's work, due soon or late (#1709) ---
	// One event is one person's digest for a reminder pass (#2507). Not caught:
	// a throw here is how the drain knows to leave the items owed. A grant's or
	// sponsorship's item has no show, so it is named for its project (#2622).
	domainEvents.on('volunteer.deliverable_due', async ({ data: { recipient, items: owed } }) => {
		if (owed.length === 0) return;
		const items = [...owed].sort(
			(a, b) =>
				Number(b.stage === 'overdue') - Number(a.stage === 'overdue') ||
				a.dueAt.localeCompare(b.dueAt)
		);
		const late = items.filter((i) => i.stage === 'overdue').length;
		const oneCommittee = new Set(items.map((i) => i.groupSlug)).size === 1;
		const oneShow = new Set(items.map((i) => i.eventId)).size === 1;
		const forWhat = (i: (typeof items)[number]) => i.eventTitle ?? i.projectName;
		const on = (i: (typeof items)[number]) => (forWhat(i) ? ` for ${forWhat(i)}` : '');
		const shows = items.every((i) => i.eventTitle);
		const noun = shows ? 'show items' : 'items';
		const due = (i: (typeof items)[number]) => formatClubDay(i.dueAt);

		const [first] = items;
		const single = items.length === 1;
		const title = single
			? first.stage === 'overdue'
				? `Overdue: ${first.title}${on(first)}`
				: `Due ${due(first)}: ${first.title}${on(first)}`
			: `${items.length} ${noun} need you`;
		const line = single
			? first.stage === 'overdue'
				? `"${first.title}"${on(first)} was due ${due(first)} and is not done yet.`
				: `"${first.title}"${on(first)} is due ${due(first)}.`
			: `${items.length} ${noun} are not done yet: ${late} late, ${items.length - late} due soon.`;

		await dispatch({
			type: 'deliverable_due',
			userId: recipient.userId,
			userEmail: recipient.userEmail,
			happensAt: new Date(first.dueAt),
			title,
			body: single ? `${first.groupName} · ${line}` : line,
			href: items.every((i) => i.forLead)
				? oneShow && first.eventId
					? `/staff/events/${first.eventId}?tab=production`
					: '/staff'
				: oneCommittee
					? `/member/groups/${first.groupSlug}?tab=items`
					: '/member/groups',
			data: { workOrderIds: items.map((i) => i.workOrderId) },
			email: {
				recipientName: recipient.userName,
				subject: title,
				heading: shows
					? late > 0
						? 'Show work overdue'
						: 'Show work due soon'
					: late > 0
						? 'Committee work overdue'
						: 'Committee work due soon',
				paragraphs: [
					{ text: line },
					{
						text: shows
							? 'An item is done once the show says so and its tasks are ticked. If it is done some other way, mark it done anyway.'
							: 'Mark an item done once it is finished.'
					}
				],
				details: single
					? [
							{ label: 'Item', value: first.title },
							...(first.eventTitle ? [{ label: 'Show', value: first.eventTitle }] : []),
							...(!first.eventTitle && first.projectName
								? [{ label: 'Project', value: first.projectName }]
								: []),
							{ label: 'Due', value: due(first) },
							{ label: 'Committee', value: first.groupName }
						]
					: items.map((i) => ({
							label: i.stage === 'overdue' ? `Overdue, ${due(i)}` : `Due ${due(i)}`,
							value: [i.title, forWhat(i), i.groupName].filter(Boolean).join(' · ')
						})),
				cta: { label: oneCommittee ? 'Open the committee' : 'Open your committees' }
			}
		});
	});

	// The last task one of yours waits on is done (#2625). The member's own task
	// page: an assignee need not be staff.
	domainEvents.on('volunteer.task_ready', async ({ data: event }) => {
		const title = `Ready to start: ${event.title}`;
		const line = `"${event.closedTitle}" is done, and nothing else "${event.title}" waits on is open.`;
		await dispatch({
			type: 'task_ready',
			userId: event.recipient.userId,
			userEmail: event.recipient.userEmail,
			title,
			body: line,
			href: `/member/volunteer/tasks/${event.workOrderId}`,
			data: { workOrderId: event.workOrderId },
			email: {
				recipientName: event.recipient.userName,
				subject: title,
				heading: 'Task ready',
				paragraphs: [{ text: line }],
				cta: { label: 'Open the task' }
			}
		});
	});

	// --- Assigned a task by somebody else (#2986) ---
	domainEvents.on('volunteer.task_assigned', async ({ data: event }) => {
		const title = `Task assigned: ${event.title}`;
		const by = event.assignedByName;
		const line = by ? `${by} assigned you "${event.title}".` : `You are assigned "${event.title}".`;
		const due = event.dueAt ? formatClubDay(event.dueAt) : null;
		try {
			await dispatch({
				type: 'task_assigned',
				userId: event.recipient.userId,
				userEmail: event.recipient.userEmail,
				title,
				body: due ? `${line} Due ${due}.` : line,
				href: `/member/volunteer/tasks/${event.workOrderId}`,
				data: { workOrderId: event.workOrderId },
				email: {
					recipientName: event.recipient.userName,
					subject: title,
					heading: 'Task assigned',
					paragraphs: [{ text: line }],
					details: [
						{ label: 'Task', value: event.title },
						...(due ? [{ label: 'Due', value: due }] : []),
						...(by ? [{ label: 'Assigned by', value: by }] : [])
					],
					cta: { label: 'Open the task' }
				}
			});
		} catch (err) {
			captureException(err, {
				event: 'notification.task_assigned',
				to: event.recipient.userEmail
			});
		}
	});

	domainEvents.on('event.unpublished_by_staff', async ({ data: event }) => {
		for (const admin of event.bandAdmins) {
			try {
				await dispatch({
					type: 'band_event_unpublished',
					userId: admin.userId,
					userEmail: admin.userEmail,
					happensAt: null,
					title: `"${event.eventTitle}" was unlisted`,
					body: event.notes
						? `CMC staff removed this event from the public gig guide: ${event.notes}`
						: 'CMC staff removed this event from the public gig guide following a report.',
					// Where the listing is republished from, which is what the email asks
					// them to do.
					href: `/member/events/${event.eventId}/manage`,
					email: {
						recipientName: admin.userName,
						subject: `Your event "${event.eventTitle}" was unlisted`,
						heading: 'Event unlisted from the gig guide',
						paragraphs: [
							{
								text: `CMC staff reviewed a report about ${event.bandName}'s event "${event.eventTitle}" and removed it from the public gig guide. It is back in draft — it has not been deleted.`
							},
							...(event.notes ? [{ text: `Staff note: ${event.notes}` }] : []),
							{
								text: 'You can edit the event and publish it again once the issue is addressed, or reply to CMC staff if you have questions.'
							}
						],
						cta: { label: 'View your band' }
					}
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.band_event_unpublished',
					to: admin.userEmail
				});
			}
		}
	});

	// --- Volunteer hours need review (notify staff) ---
	// Only exceptions are announced; a routine log counts on entry. Fans out
	// per-staffer: this is queue work, so it needs an in-app badge each.
	domainEvents.on('volunteer.hours_submitted', async ({ data: event }) => {
		const staff = await listUsersWithCapability('volunteer.reviewHours');
		for (const member of staff) {
			try {
				await dispatch({
					type: 'volunteer_hours_submitted',
					userId: member.id,
					userEmail: member.email,
					title: `${event.userName} logged ${formatHours(event.hours)} to review`,
					body: `${event.roleName} — ${event.reasons.map((r) => hourLogExceptionLabels[r]).join(', ')}`,
					href: '/staff/volunteering/hours'
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.volunteer_hours_submitted',
					to: member.email
				});
			}
		}
	});

	// --- Volunteer hours approved (notify member) ---
	// Only after a staff review; a log that counted on entry sends nothing.
	domainEvents.on('volunteer.hours_approved', async ({ data: event }) => {
		await dispatch({
			type: 'volunteer_hours_approved',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `${formatHours(event.hours)} of volunteer time approved`,
			body: `${event.roleName} on ${formatClubDay(event.workedOn)}`,
			href: '/member/volunteer',
			email: {
				recipientName: event.userName,
				subject: `Your volunteer hours were approved`,
				heading: 'Volunteer hours approved',
				paragraphs: [
					{ text: 'Thanks for helping out — your logged hours have been approved.' },
					...(event.reviewNotes ? [{ text: `Note from staff: ${event.reviewNotes}` }] : [])
				],
				details: [
					{ label: 'Date', value: formatClubDay(event.workedOn) },
					{ label: 'Role', value: event.roleName },
					{ label: 'Hours', value: formatHours(event.hours) }
				],
				cta: { label: 'View my hours' }
			}
		});
	});

	// --- Volunteer hours rejected (notify member) ---
	// The reason is the point of this email — without it the member can't correct
	// and resubmit, which is why the service requires a non-empty note.
	domainEvents.on('volunteer.hours_rejected', async ({ data: event }) => {
		await dispatch({
			type: 'volunteer_hours_rejected',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `${formatHours(event.hours)} of volunteer time needs another look`,
			body: event.reviewNotes ?? `${event.roleName} on ${formatClubDay(event.workedOn)}`,
			href: '/member/volunteer',
			email: {
				recipientName: event.userName,
				subject: `Your volunteer hours need another look`,
				heading: 'Volunteer hours returned',
				paragraphs: [
					{
						text: 'Staff returned the hours you logged. You can fix them with the correction below.'
					},
					...(event.reviewNotes ? [{ text: `Reason: ${event.reviewNotes}` }] : [])
				],
				details: [
					{ label: 'Date', value: formatClubDay(event.workedOn) },
					{ label: 'Role', value: event.roleName },
					{ label: 'Hours', value: formatHours(event.hours) },
					...(event.reviewNotes ? [{ label: 'Reason', value: event.reviewNotes }] : [])
				],
				cta: { label: 'Log hours again' }
			}
		});
	});

	// --- A place on a shift changes hands ---
	// Three listeners over one payload. The split is audience, not data: staff need to
	// know a claim is waiting and that a place reopened; the member needs to know they
	// are actually expected. Before these, a claim produced no signal anywhere — see
	// docs/reports/volunteer-workflow-findings.md#a3.

	// Invited (notify the member). The one signal that makes a chase a chase: the
	// coordinator has asked, and the member has to be able to answer.
	domainEvents.on('volunteer.signup_invited', async ({ data: event }) => {
		await dispatch({
			type: 'volunteer_shift_invited',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: instantOf(event.startsAt),
			title: `Can you take ${shiftLabel(event)}?`,
			body: `${formatShiftWhen(event.startsAt, event.endsAt)} — say yes or no from your dashboard`,
			href: '/member/volunteer',
			email: {
				recipientName: event.userName,
				subject: `Can you take ${shiftLabel(event)}?`,
				heading: 'Shift invitation',
				paragraphs: [
					{
						text: `A coordinator asked whether you can take ${shiftLabel(event)} on ${formatShiftWhen(event.startsAt, event.endsAt)}.`
					},
					{ text: 'Say yes or no from your volunteering page.' }
				],
				cta: { label: 'Answer invitation' }
			}
		});
	});

	// --- Orientation shifts a day out with nobody signed up (#2567) ---
	// One event is one coordinator's digest for a reminder pass. Not caught: a
	// throw here is how the drain knows to leave the items owed.
	domainEvents.on(
		'volunteer.orientation_unclaimed',
		async ({ data: { recipient, items: owed } }) => {
			if (owed.length === 0) return;
			const items = [...owed].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
			const [first] = items;
			const single = items.length === 1;
			const title = single
				? `Unstaffed orientation: ${first.memberName}`
				: `${items.length} unstaffed orientations`;
			const line = single
				? `${first.memberName}'s orientation, ${formatShiftWhen(first.startsAt, first.endsAt)}, has no volunteer signed up.`
				: `${items.length} orientations in the next day have no volunteer signed up.`;

			await dispatch({
				type: 'orientation_unclaimed',
				userId: recipient.userId,
				userEmail: recipient.userEmail,
				title,
				body: single ? formatShiftWhen(first.startsAt, first.endsAt) : line,
				href: single ? `/staff/tasks/${first.workOrderId}` : '/staff/volunteering?needs=short',
				data: { workOrderIds: items.map((i) => i.workOrderId) },
				email: {
					recipientName: recipient.userName,
					subject: title,
					heading: 'Unstaffed orientation',
					paragraphs: [
						{ text: line },
						{ text: 'Sign up for the shift, or invite a volunteer from the shift page.' }
					],
					details: items.map((i) => ({
						label: i.memberName,
						value: formatShiftWhen(i.startsAt, i.endsAt)
					})),
					cta: { label: single ? 'View shift' : 'View short-staffed shifts' }
				}
			});
		}
	);

	// Declined. The task's news (#2990): its position, else its committee, else
	// every coordinator, because the next move is somebody's to ask.
	domainEvents.on('volunteer.signup_declined', async ({ data: event }) => {
		const staff = await taskNoticeRecipients(event.workOrderId, 'volunteer.manageShifts');
		for (const member of staff) {
			try {
				await dispatch({
					type: 'volunteer_shift_declined',
					userId: member.userId,
					userEmail: member.userEmail,
					happensAt: instantOf(event.startsAt),
					title: `${event.userName} can't do ${shiftLabel(event)}`,
					body: `${formatShiftWhen(event.startsAt, event.endsAt)} — still needs somebody`,
					href: '/staff/volunteering'
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.volunteer_shift_declined',
					to: member.userEmail
				});
			}
		}
	});

	// Claimed (notify staff). In-app only, and fanned out per staffer like the hours
	// queue, because confirming is queue work with a badge rather than news.
	domainEvents.on('volunteer.signup_claimed', async ({ data: event }) => {
		const staff = await listUsersWithCapability('volunteer.manageShifts');
		for (const member of staff) {
			try {
				await dispatch({
					type: 'volunteer_shift_claimed',
					userId: member.id,
					userEmail: member.email,
					happensAt: instantOf(event.startsAt),
					title: `${event.userName} claimed ${shiftLabel(event)}`,
					body: `${formatShiftWhen(event.startsAt, event.endsAt)} — needs confirming`,
					href: '/staff/volunteering?needs=claims'
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.volunteer_shift_claimed',
					to: member.email
				});
			}
		}
	});

	// Confirmed (notify member). This is the message that turns a claim into a booking,
	// and it fires the same way whether they claimed it and staff confirmed, or staff put
	// them on it directly — from where the member sits those are the same event.
	domainEvents.on('volunteer.signup_confirmed', async ({ data: event }) => {
		await dispatch({
			type: 'volunteer_shift_confirmed',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: instantOf(event.startsAt),
			title: `You're on for ${shiftLabel(event)}`,
			body: formatShiftWhen(event.startsAt, event.endsAt),
			href: '/member/volunteer',
			email: {
				recipientName: event.userName,
				subject: `You're on for ${shiftLabel(event)}`,
				heading: "You're on the roster",
				paragraphs: [
					{
						text: `You're confirmed for ${shiftLabel(event)} on ${formatShiftWhen(event.startsAt, event.endsAt)}. We'll send a reminder the day before.`
					},
					{
						text: "If something comes up, drop the shift from your volunteering page so somebody else can take it — that's much more useful to us than a no-show."
					}
				],
				cta: { label: 'View my shifts' }
			}
		});
	});

	// An orientation shift being confirmed is the member's news, not the
	// volunteer's — they are the one who now knows somebody will be at the door.
	// Deliberately not sent when the shift is created: "we hope somebody will
	// meet you" is not information.
	domainEvents.on('volunteer.signup_confirmed', async ({ data: event }) => {
		const { orientationOwnerOf } = await import('#lib/server/volunteer/orientation-service.js');
		const member = await orientationOwnerOf(event.shiftId);
		if (!member) return;

		const when = formatShiftWhen(event.startsAt, event.endsAt);

		await dispatch({
			type: 'orientation_confirmed',
			userId: member.userId,
			userEmail: member.email,
			happensAt: instantOf(event.startsAt),
			title: `${event.userName} is meeting you at the space`,
			body: when,
			href: '/member/reservations',
			email: {
				recipientName: member.name,
				subject: 'Someone is meeting you at the space',
				heading: 'See you there',
				paragraphs: [
					{
						text: `${event.userName} is meeting you at the space for your first booking, ${when}. They'll show you round — where the gear lives, how the door works, and who to tell when something breaks.`
					},
					{
						text: 'Turn up a few minutes early if you can. Nothing to bring, and no need to reply.'
					}
				],
				cta: { label: 'View my booking' }
			}
		});
	});

	// Dropped. The useful half is that a place reopened; routed like a decline.
	domainEvents.on('volunteer.signup_cancelled', async ({ data: event }) => {
		const staff = await taskNoticeRecipients(event.workOrderId, 'volunteer.manageShifts');
		for (const member of staff) {
			try {
				await dispatch({
					type: 'volunteer_shift_dropped',
					userId: member.userId,
					userEmail: member.userEmail,
					happensAt: instantOf(event.startsAt),
					title: `${event.userName} dropped ${shiftLabel(event)}`,
					body: `${formatShiftWhen(event.startsAt, event.endsAt)} — a place is open again`,
					href: '/staff/volunteering?needs=short'
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.volunteer_shift_dropped',
					to: member.userEmail
				});
			}
		}
	});

	// --- Shift called off (notify member) ---
	// Raised per person when staff press "Notify all" on a cancelled shift, not
	// by the cancel. Email on: this is the one volunteer message whose job is to
	// stop somebody turning up to a locked building.
	domainEvents.on('volunteer.shift_cancelled', async ({ data: event }) => {
		await dispatch({
			type: 'volunteer_shift_cancelled',
			userId: event.userId,
			userEmail: event.userEmail,
			happensAt: instantOf(event.startsAt),
			title: `${shiftLabel(event)} is off`,
			body: formatShiftWhen(event.startsAt, event.endsAt),
			href: '/member/volunteer',
			email: {
				recipientName: event.userName,
				subject: `Called off: ${shiftLabel(event)}`,
				heading: 'That shift is off',
				paragraphs: [
					{
						// `formatShiftWhen` carries the unscheduled case — a work order
						// that gets called off has no date to name.
						text: `${shiftLabel(event)}, ${formatShiftWhen(event.startsAt, event.endsAt)}, has been called off, so there's nothing to turn up for. Sorry for the change.`
					},
					{
						text: 'Nothing else is needed from you. There are usually other shifts open, and your volunteering page has them.'
					}
				],
				details: [
					{ label: 'Role', value: event.roleName },
					{ label: 'Was', value: formatShiftWhen(event.startsAt, event.endsAt) }
				],
				cta: { label: 'See what else is open' }
			}
		});
	});

	// --- Shift reminder, the day before (notify member) ---
	// The one notification here that has to reach somebody who isn't looking at
	// the site: they agreed to work tomorrow and the room is counting on it.
	domainEvents.on('volunteer.shift_reminder_due', async ({ data: event }) => {
		await dispatch({
			type: 'volunteer_shift_reminder',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `${shiftLabel(event)} tomorrow`,
			body: formatShiftWhen(event.startsAt, event.endsAt),
			href: '/member/volunteer',
			email: {
				recipientName: event.userName,
				subject: `Reminder: ${shiftLabel(event)} tomorrow`,
				heading: 'Your shift is tomorrow',
				paragraphs: [
					{ text: `You're down for ${shiftLabel(event)} tomorrow. Thanks for helping out.` },
					{
						text: "If something has come up, drop the shift from your volunteering page so somebody else can take it — that's much more useful to us than a no-show."
					}
				],
				details: [
					{ label: 'Role', value: event.roleName },
					{ label: 'When', value: formatShiftWhen(event.startsAt, event.endsAt) }
				],
				cta: { label: 'View my shifts' }
			}
		});
	});

	// --- Shift finished (notify member) ---
	// In-app only: they were just there, so this is a nudge to log the hours
	// rather than news. The pre-filled log is waiting on the page it links to.
	domainEvents.on('volunteer.shift_completed', async ({ data: event }) => {
		await dispatch({
			type: 'volunteer_shift_completed',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `Log your hours for ${shiftLabel(event)}`,
			body: formatShiftWhen(event.startsAt, event.endsAt),
			href: '/member/volunteer'
		});
	});

	// --- How did it go, the day after (notify member) ---
	domainEvents.on('volunteer.shift_feedback_due', async ({ data: event }) => {
		await dispatch({
			type: 'volunteer_shift_feedback',
			userId: event.userId,
			userEmail: event.userEmail,
			title: `How did ${shiftLabel(event)} go?`,
			body: 'Two questions, takes a moment.',
			href: `/member/volunteer/feedback/${event.signupId}`,
			email: {
				recipientName: event.userName,
				subject: `How did ${shiftLabel(event)} go?`,
				heading: 'How did it go?',
				paragraphs: [
					{
						// The date is dropped rather than faked when the work had no
						// scheduled window — "on null" is worse than no date at all.
						text: `Thanks for working ${shiftLabel(event)}${event.startsAt ? ` on ${formatClubDay(event.startsAt)}` : ''}. Two questions, and they genuinely change how we run the next one.`
					}
				],
				cta: { label: 'Answer two questions' }
			}
		});
	});
	// --- Community listing submitted for review (notify staff) ---
	domainEvents.on('community_event.submitted', async ({ data: event }) => {
		const staff = await listUsersWithCapability('listing.review');
		for (const member of staff) {
			try {
				await dispatch({
					type: 'community_event_submitted',
					userId: member.id,
					userEmail: member.email,
					title: `${event.submitterName} submitted "${event.eventTitle}"`,
					body: 'A community listing is waiting for review',
					href: '/staff/events'
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.community_event_submitted',
					to: member.email
				});
			}
		}
	});

	// --- Teaching application submitted (notify staff) ---
	//
	// Fires on a resubmit too: a returned application coming back is exactly when
	// it needs looking at again, and would otherwise sit in the queue unannounced.
	domainEvents.on('instructor.application_submitted', async ({ data: event }) => {
		const staff = await listUsersWithCapability('instructor.review');
		for (const member of staff) {
			try {
				await dispatch({
					type: 'instructor_application_submitted',
					userId: member.id,
					userEmail: member.email,
					title: `${event.applicantName} applied to teach`,
					body: event.headline ?? 'A teaching application is waiting for review',
					href: '/staff/members?role=teacher&status=requested',
					email: {
						recipientName: member.name,
						subject: `${event.applicantName} applied to teach`,
						heading: 'Teaching application',
						paragraphs: [
							{ text: `${event.applicantName} has applied to teach at the Collective.` },
							{ text: 'Open it to read their listing and approve it or send it back.' }
						],
						cta: { label: 'Review application' }
					}
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.instructor_application_submitted',
					to: member.email
				});
			}
		}
	});

	// --- Group or committee application submitted (notify whoever answers it) ---
	domainEvents.on('group.application_submitted', async ({ data: event }) => {
		const notice = await applicationNotice(event.groupId, event.applicantUserId).catch((err) => {
			captureException(err, { event: 'notification.group_application_submitted' });
			return null;
		});
		if (!notice) return;
		const { groupName, applicantName } = notice;
		for (const reviewer of notice.reviewers) {
			try {
				await dispatch({
					type: 'group_application_submitted',
					userId: reviewer.id,
					userEmail: reviewer.email,
					title: `${applicantName} applied to join ${groupName}`,
					body: 'An application is waiting for your answer',
					href: reviewer.href,
					email: {
						recipientName: reviewer.name,
						subject: `${applicantName} applied to join ${groupName}`,
						heading: 'A new application',
						paragraphs: [
							{ text: `${applicantName} has applied to join ${groupName}.` },
							{ text: 'Open it to read their answers and accept or decline.' }
						],
						cta: { label: 'Review application' }
					}
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.group_application_submitted',
					to: reviewer.email
				});
			}
		}
	});

	// --- Teaching application approved or sent back (notify the member) ---
	domainEvents.on('instructor.application_reviewed', async ({ data: event }) => {
		const approved = event.approved;
		const rate = approved ? formatCents((await getBookingTerms('instructor')).hourlyRateCents) : '';
		await dispatch({
			type: 'instructor_application_reviewed',
			userId: event.applicantUserId,
			userEmail: event.applicantEmail,
			title: approved ? 'You can teach at the Collective' : 'Your teaching application came back',
			body: event.reviewNotes ?? undefined,
			href: '/member/profile',
			email: {
				recipientName: event.applicantName,
				subject: approved
					? 'You can now teach at the Collective'
					: 'A change to your teaching application',
				heading: approved ? 'You can teach at the Collective' : 'One change first',
				paragraphs: approved
					? [
							{
								text: `Staff have approved you to teach. You can book the practice room for teaching at ${rate} an hour, with no monthly cap and no practice-space tour. Your profile page shows whether the teacher directory lists you.`
							}
						]
					: [
							{
								// Not a rejection, and the wording has to say so: the row is
								// untouched and resubmitting is one edit away.
								text: 'Staff had a look at your teaching application and asked for one change before it goes live. Nothing is lost — everything you wrote is still there.'
							}
						],
				// The note is the entire point of a return: a member who cannot see
				// what was asked for cannot answer it.
				...(event.reviewNotes ? { quote: event.reviewNotes } : {}),
				cta: { label: approved ? 'See your listing' : 'Edit and send it back' }
			}
		});
	});

	// --- Teaching paused or retired (notify the teacher) ---
	// The staff note stays staff-only; the teacher is told the status, not the reason.
	domainEvents.on('instructor.status_ended', async ({ data: event }) => {
		const paused = event.status === 'paused';
		const title = paused ? 'Your teaching is paused' : 'Your teaching has ended';
		await dispatch({
			type: 'instructor_status_ended',
			userId: event.userId,
			userEmail: event.email,
			title,
			href: '/member/profile',
			email: {
				recipientName: event.name,
				subject: title,
				heading: title,
				paragraphs: [
					{
						text: paused
							? 'Staff have paused your teaching at the Collective. You can no longer book the practice room on teaching terms.'
							: 'Staff have ended your teaching at the Collective. You can no longer book the practice room on teaching terms.'
					},
					{
						text: 'Teaching bookings you already hold still stand. Get in touch with staff if you have questions.'
					}
				],
				cta: { label: 'View profile' }
			}
		});
	});

	// --- Community listing approved or turned down (notify the member) ---
	domainEvents.on('community_event.reviewed', async ({ data: event }) => {
		const approved = event.approved;
		await dispatch({
			type: 'community_event_reviewed',
			userId: event.submitterUserId,
			userEmail: event.submitterEmail,
			happensAt: null,
			title: approved
				? `"${event.eventTitle}" is on the calendar`
				: `"${event.eventTitle}" wasn't published`,
			body: event.notes ?? undefined,
			href: approved ? `/events/${event.eventId}` : `/member/events/${event.eventId}/manage`,
			email: {
				recipientName: event.submitterName,
				subject: approved
					? `Your listing is live: ${event.eventTitle}`
					: `About your listing: ${event.eventTitle}`,
				heading: approved ? 'Your listing is live' : 'Your listing needs a change',
				paragraphs: approved
					? [
							{
								text: `"${event.eventTitle}" is now on the community calendar. Thanks for adding it.`
							}
						]
					: [
							{
								text: `We didn't publish "${event.eventTitle}". You can fix it and submit it again — the listing is still there with everything you entered.`
							}
						],
				// The reason is the entire point of a rejection email; a member
				// who can't see what was wrong can't fix it.
				...(event.notes ? { quote: event.notes } : {}),
				cta: { label: approved ? 'View listing' : 'Edit and resubmit' }
			}
		});
	});

	// --- Community listing pulled by staff (notify the member) ---
	domainEvents.on('community_event.unpublished', async ({ data: event }) => {
		await dispatch({
			type: 'community_event_unpublished',
			userId: event.submitterUserId,
			userEmail: event.submitterEmail,
			happensAt: null,
			title: `"${event.eventTitle}" was removed from the calendar`,
			body: event.notes ?? undefined,
			href: `/member/events/${event.eventId}/manage`,
			email: {
				recipientName: event.submitterName,
				subject: `Your listing was removed: ${event.eventTitle}`,
				heading: 'Your listing was removed',
				paragraphs: [
					{
						text: `Staff took "${event.eventTitle}" off the community calendar. It's back in your drafts, so you can correct it and publish again.`
					},
					{
						text: 'Listings you publish from now on will be checked by staff first.'
					}
				],
				...(event.notes ? { quote: event.notes } : {}),
				cta: { label: 'View listing' }
			}
		});
	});

	// --- Staff replied to a suggestion (notify its author) ---
	domainEvents.on('suggestion.responded', async ({ data: event }) => {
		const href = `/member/suggestions/${event.suggestionId}`;
		await dispatch({
			type: 'suggestion_responded',
			userId: event.authorUserId,
			userEmail: event.authorEmail,
			title: `Staff responded to "${event.title}"`,
			body: event.responseBody ?? `Marked ${event.statusLabel.toLowerCase()}.`,
			href,
			email: {
				recipientName: event.authorName,
				subject: `About your suggestion: ${event.title}`,
				heading: 'Staff replied to your suggestion',
				paragraphs: [
					{
						text: `"${event.title}" is now marked ${event.statusLabel.toLowerCase()}.`
					}
				],
				// The reply is the whole point of the email — a status word alone
				// tells a member what happened but never why.
				...(event.responseBody ? { quote: event.responseBody } : {}),
				cta: { label: 'View suggestion' }
			}
		});
	});

	// --- A suggestion moved on or off the board (notify its author) ---
	//
	// One listener for all four moves. To the author they are one question —
	// where did my suggestion go? — so they get one answer, worded for the case.
	domainEvents.on('suggestion.moderated', async ({ data: event }) => {
		const href = `/member/suggestions/${event.suggestionId}`;

		const copy = {
			under_review: {
				title: `"${event.title}" was held for review`,
				heading: 'Your suggestion is on hold',
				text: `Someone reported "${event.title}", so it's off the board while staff take a look. Most reports are dismissed, and if this one is, your suggestion goes straight back up.`
			},
			visible: {
				title: `"${event.title}" is back on the board`,
				heading: 'Your suggestion is back',
				text: `"${event.title}" is on the suggestion board again. Thanks for your patience.`
			},
			pending_review: {
				title: `"${event.title}" is waiting for review`,
				heading: 'Your suggestion is waiting for review',
				text: `"${event.title}" will go on the board once staff have looked at it.`
			},
			hidden: {
				title: `"${event.title}" was taken down`,
				heading: 'Your suggestion was taken down',
				text: `Staff removed "${event.title}" from the suggestion board.`
			}
		}[event.visibility] ?? {
			title: `"${event.title}" was updated`,
			heading: 'Your suggestion was updated',
			text: `There's an update on "${event.title}".`
		};

		await dispatch({
			type: 'suggestion_moderated',
			userId: event.authorUserId,
			userEmail: event.authorEmail,
			title: copy.title,
			body: event.note ?? undefined,
			href,
			email: {
				recipientName: event.authorName,
				subject: copy.title,
				heading: copy.heading,
				paragraphs: [{ text: copy.text }],
				// A takedown without a reason is the thing members write in about.
				...(event.note ? { quote: event.note } : {}),
				cta: { label: 'View suggestion' }
			}
		});
	});

	// --- Staff moved a classified post on or off the board (#2549) ---
	domainEvents.on('classified.moderated', async ({ data: event }) => {
		const shown = event.visibility === 'visible';
		const title = shown
			? `"${event.title}" is on the classifieds board`
			: `"${event.title}" was taken down`;
		await dispatch({
			type: 'classified_moderated',
			userId: event.authorUserId,
			userEmail: event.authorEmail,
			title,
			body: event.note ?? undefined,
			href: `/member/classifieds/${event.postId}`,
			email: {
				recipientName: event.authorName,
				subject: title,
				heading: shown ? 'Post approved' : 'Post taken down',
				paragraphs: [
					{
						text: shown
							? `Staff reviewed "${event.title}" and it is on the board.`
							: `Staff took "${event.title}" off the board. Edit the post to send it back for review.`
					}
				],
				...(event.note ? { quote: event.note } : {}),
				cta: { label: 'View post' }
			}
		});
	});

	// --- A member appealed an upheld report (notify moderators) ---
	domainEvents.on('moderation.appeal_filed', async ({ data: event }) => {
		const staff = await listUsersWithCapability('moderation.reviewFlags');
		for (const member of staff) {
			try {
				await dispatch({
					type: 'moderation_appeal_filed',
					userId: member.id,
					userEmail: member.email,
					title: `${event.appellantName} appealed a moderation decision`,
					body: 'An appeal is waiting for a second look',
					href: `/staff/flags/${event.flagId}`
				});
			} catch (err) {
				captureException(err, { event: 'notification.moderation_appeal_filed', to: member.email });
			}
		}
	});

	// --- Staff answered an appeal (notify the member of the verdict; the reason stays internal) ---
	domainEvents.on('moderation.appeal_decided', async ({ data: event }) => {
		const copy = {
			granted: {
				title: 'Your appeal was granted',
				text: 'Staff took a second look and agreed with you. The decision has been reversed.'
			},
			partly_granted: {
				title: 'Your appeal was partly granted',
				text: 'Staff took a second look and reversed part of the decision.'
			},
			denied: {
				title: 'Your appeal was not granted',
				text: 'Staff took a second look and the decision stands.'
			}
		}[event.verdict];

		await dispatch({
			type: 'moderation_appeal_decided',
			userId: event.appellantUserId,
			userEmail: event.appellantEmail,
			title: copy.title,
			body: copy.text,
			href: event.href,
			email: {
				recipientName: event.appellantName,
				subject: copy.title,
				heading: copy.title,
				paragraphs: [{ text: copy.text }],
				cta: { label: 'See the details' }
			}
		});
	});

	// --- Staff decided on a proposed edit (notify its author) ---
	domainEvents.on('suggestion.edit_reviewed', async ({ data: event }) => {
		const href = `/member/suggestions/${event.suggestionId}`;
		await dispatch({
			type: 'suggestion_edit_reviewed',
			userId: event.authorUserId,
			userEmail: event.authorEmail,
			title: event.approved
				? `Your edit to "${event.title}" is live`
				: `Your edit to "${event.title}" wasn't applied`,
			body: event.notes ?? undefined,
			href,
			email: {
				recipientName: event.authorName,
				subject: event.approved
					? `Your edit is live: ${event.title}`
					: `About your edit: ${event.title}`,
				heading: event.approved ? 'Your edit is live' : 'Your edit was not applied',
				paragraphs: [
					{
						text: event.approved
							? `The changes you asked for on "${event.title}" are on the board now. The votes it had already carried over.`
							: `Staff kept the original wording of "${event.title}" — the version other members voted for. Your suggestion is still on the board, unchanged.`
					}
				],
				// A rejection without a reason is the thing members write in about.
				...(event.notes ? { quote: event.notes } : {}),
				cta: { label: 'View suggestion' }
			}
		});
	});

	// CMC's own permits, licenses and policies (#1478). The responsible staffer
	// alone when one is named, so a reminder has an owner rather than an audience.
	// A release's yearly radio attestation (#1516), for whoever can renew it.
	domainEvents.on('audio.radio_attestation_due', async ({ data: event }) => {
		const date = formatIsoDay(event.expiresOn);
		const title = `Renew the radio attestation for ${event.releaseTitle}`;
		for (const admin of event.bandAdmins) {
			try {
				await dispatch({
					type: 'radio_attestation_expiring',
					userId: admin.userId,
					userEmail: admin.userEmail,
					title,
					body: `${event.bandName} · runs out ${date}`,
					href: `/band/${event.bandSlug}/music/${event.releaseId}`,
					email: {
						recipientName: admin.userName,
						subject: `${event.releaseTitle}: radio attestation runs out ${date}`,
						preview_text: `Confirm it again to stay on CMC Radio`,
						heading: title,
						paragraphs: [
							{
								text: `The statement ${event.bandName} gave to put ${event.releaseTitle} on CMC Radio runs out on ${date}. Attestations last a year. If nobody confirms it again by then, the release goes off the air until someone does.`
							}
						],
						details: [
							{ label: 'Release', value: event.releaseTitle },
							{ label: 'Runs out', value: date }
						],
						cta: { label: 'Open the release' }
					}
				});
			} catch (err) {
				captureException(err, {
					event: 'notification.radio_attestation_expiring',
					to: admin.userEmail
				});
			}
		}
	});
}
