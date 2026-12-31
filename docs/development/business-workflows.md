# Business Workflows, Traced Through Code

This guide walks through the core workflows of the app in plain language, with the
actual code path for each. Read the [architecture overview](../architecture/overview.md)
first — it explains the building blocks these workflows are made of (remote functions,
guards, the event bus, `db.batch`, site config).

Each section follows the same shape: **the story** (what happens, in plain English), **the
code path** (file → function for every step), **data touched**, and **where it breaks**
(what to check when this workflow misbehaves). A section links the decision records that explain
why it works the way it does.

---

## 1. Reservation booking, confirmation, and payment

### The story

A member books a practice-room slot, and the booking is `confirmed` the moment it exists —
however far ahead it is. Booking spends any credits that cover it and leaves the
rest as cash due at the door, or the member **pays ahead** online via Stripe. There is no
later confirmation step and no sweep that releases unconfirmed bookings (#2502).

### Code path

**Booking.** The wizard on `/member/reservations` submits the `bookAndPayReservation` form
in `src/lib/remote/reservations.remote.ts`, which calls `create()` in
`src/lib/server/reservation/reservation-service.ts`. `create()`:

1. Validates the time range against operating hours and advance-booking limits —
   `validateBooking()` in `conflict-service.ts`, driven by KV site config
   (`reservation.operatingHoursStart`, `reservation.maxAdvanceDaysOneoff`, ...).
2. Checks for overlapping reservations, inserts the row with `status: 'confirmed'`, then
   **re-checks** for a race and deletes its own row if another booking landed concurrently
   (D1 has no transactions — this compensating-delete pattern is commented in the source at
   `reservation-service.ts:110`).

3. Announces it: `reservation.created`, then `reservation.confirmed` from
   `announceConfirmed()`. That is the only announcement the booking gets.

**Who the booking is for (#3029).** One booking form, `BookingDialog.svelte` in
`src/lib/components/reservations/booking/`, serves `/member/reservations` and
`/band/[slug]/reservations`. Its **For** field lists Me, each band the member may book for
(`listBookableBands()` in `reservation/bookable-bands.ts`: a live band with an active roster row,
the rows `requireGroupRole(…, 'member')` admits) and Teaching for an active instructor. It shows
only when there is more than one choice; the band page opens it on that band. The choice picks
the remote, and each keeps its own guard, terms and settlement:

- **Me:** `bookAndPayReservation`, `bookerType: 'user'`, member terms; a recurring series needs
  the member's sustaining membership.
- **A band:** `bookBandReservation`, `bookerType: 'group'`, guarded by
  `requireGroupRole({ slug }, 'member')`. Book leaves it owed, payable by any member of the band;
  Pay ahead sets `payNow` and charges the booker after their own free hours (#2095). A recurring
  series needs at least one active bandmate with a sustaining membership.
- **Teaching:** `bookInstructorReservation`, `bookerType: 'instructor'`, teaching terms (see
  [Teaching bookings](#teaching-bookings)). Book leaves it owed; Pay ahead sets `payNow` and
  charges the teacher at the teaching rate after their own free hours (#3025).

Clubs and committees are not offered: their bookings are program holds, free room time that
`notAProgramHold()` keeps off a member's own list. Changing For restarts the date step, since
notice, duration floor, pricing and the recurring option follow the booker. A band booking
appears on the booker's own list with the band's name (`groupName` on `getReservations`).

**Booking rules.** The room's facts are `ReservationConfig` in
`src/lib/server/reservation/config.ts`, each a `reservation.*` site-config key with a default:
30-minute slots, 1 to 8 hours, 09:00 to 22:00, at least 60 minutes' notice, and one-off
bookings up to 14 days ahead.

**New-member notice (#2565).** A member's own booking (`CLEARANCE_BOOKER`, `bookerType: 'user'`) needs
`reservation.newMemberMinAdvanceMinutes` of notice (default 4320, 3 days) while they hold no
current **Practice space** clearance, so someone can be found to show them around. With the
clearance, or while no orientation role (`volunteer.orientationRoleId`) is set and so nobody runs
a tour (#2752), it is the room's 60 minutes. `noticeFor()` in `conflict-service.ts` decides it, and both
`validateBooking()` (given the member's `userId` by `create()` and `createWaitlisted()`) and the
picker's slot queries (`getAvailableDates`, `getReservationStartTimes`) read it, so the picker
never offers a start the server refuses. The picker says why in one line. Above the picker, the member
reservations page lists the first-booking rules to a member without the clearance while an
orientation role is set: the notice, and the tour length and that it is free (`firstBooking` on
`getMemberReservationsPage`, #2747); a cleared member, or anyone while no role is set, sees nothing. Band, teaching and
event bookings keep the room minimum, and `staffCreate()` checks neither. Teaching bookings need
neither the clearance nor the tour, and raise no orientation shift (#2808): the notice, the tour,
the orientation listener and the first-visit and orientation reminders all key on
`CLEARANCE_BOOKER` in `config.ts`, and `clearance-booker.spec.ts` fails a clearance reader that
names a booker type of its own. **Cleared through a bandmate (#3028).** Whether a member is
cleared is `practiceSpaceClearance()` in `volunteer/practice-space-clearance.ts`, or its SQL form
`clearedForPracticeSpaceSql()` for list reads: their own current clearance, or an active roster
place in a live band (`group.kind = 'band'`, not deactivated) where another active member holds
one. Holding the clearance is enough; the bandmate need not have booked. Every reader above goes
through it, and `clearance-booker.spec.ts` fails one that reads the member's own row alone. The
band path writes no `member_certification` row, so it lasts only while both roster places do. A
booking cleared that way gets one `reservation.cleared_through_band` audit entry naming the band
and bandmate, and the member's staff record shows "Cleared through {band}" on the Clearances card. A teacher sees two strips on the reservations page, practice
terms and teaching terms (`getReservationPolicy('instructor')`), and teaching bookings carry a
Teaching badge in the list. The clearance is
granted when an orientation is completed or waived — see
[Rehearsal orientation](#rehearsal-orientation).

**Tour time (#2568, #3511).** While an orientation role is set, the same member's booking also
holds the room for `volunteer.orientationMinutes` before the start they asked for, as a second
reservation (below). `noticeFor()` returns the length as `tourMinutes`; `validateBooking()` checks
opening hours and notice against the earlier arrival time; `create()` checks the room over the
tour and the booking, then writes both in one `db.batch` (`insertReservationWithTour()`). The
practice row keeps the requested start, so every price and credits figure is its plain window:
`billableHours(row)` in `reservation-credit-service.ts` returns 0 for a tour, and
`billable-hours.spec.ts` fails on a stored window turned into hours without naming
`tourForReservationId`. The picker offers a start only when the tour's slots before it are free
too (`isBookableStart()`), and `DateTimeStep` shows the arrival time in one line. A recurring
series repeats the session, not the tour. `staffCreate()` adds none. Every booking made before the
clearance gets a tour, and staff mark the member cleared after it; only the first raises an
orientation shift, placed from the tour's start (`tourOf()` in the listener). A waitlisted booking
holds no tour: `createWaitlisted()` stores the requested window, and `confirmWaitlistedBooking()`
books the tour with the confirmation, refusing with a conflict when the tour's slot has been taken.
The `tour_minutes` column is gone; the migration `split_tour_rows` gave each existing booking a
tour row, and a later migration dropped the column.

**Tour rows (#3511).** A reservation with `tour_for_reservation_id` set is a tour: its own
reservation, linked to the practice booking it precedes, booked by the member as
`booker_type = 'user'`. It holds the room and nothing else: no charge
(`billableHours()` returns 0 for it), no door code (someone lets the member in, so the lock sweep,
`provisionOnConfirm` and `syncAccessWindow` skip it), and no events. A partial unique index allows
one live tour per booking. Readers treat it as follows: first-visit rules
(`isFirstReservationSql()`, `priorBookingCount()`) skip it, so the practice booking stays the first;
cancelling the practice booking cancels its tour in the same `db.batch`; a member cannot cancel a
tour alone, and staff cancelling one emit no event; `adjustWindow()` moves a tour by the same
delta and checks the room over both; deactivation, the "starting soon" reminder, the first-visit
mail, the member's week and the room-use session count skip it; the staff list and detail and
the member list and detail label it "Tour".

- Not a new booker type for the tour, because `bookerTypes` names the table `bookerId` points
  into, and a new value is stored data every booker switch would need extended (#3511).
- Not `staffCreate()` for the tour row, because it announces the row: a second confirmation
  email, a door code and an orientation shift for the tour (#3511).
- Not a tour row held by a waitlisted booking, because promotion, expiry and the duplicate check
  would each need to skip it; the tour is booked when the place is confirmed (#3511).

The rate, minimum duration and advance windows depend on who is
booking, so callers read them through `getBookingTerms(bookerType)` (see
[Teaching bookings](#teaching-bookings)). `hasConflict()` in `conflict-service.ts` counts any
reservation that is not `cancelled` or `waitlisted`, widened by `bufferMinutes` (default 0),
and any `closure`. A closure is a reason and a time range with no booker, and takes no buffer.
`reservation.bookerType` names the table `bookerId` points into; `createdByUserId` is always
the member who owns, pays for and may cancel the booking.

**Book (no online payment).** Submitting with `skipPayment` on calls
`commitCreditsAndSettleIfCovered()` (a helper inside `reservations.remote.ts`). That commits
credits via `commitReservationCredits()` in `reservation-credit-service.ts`; if
credits fully cover the price, the reservation is settled with `cashDueCents: 0`; otherwise
the cash remainder is recorded in `cashDueCents` for staff to collect at the door. Settling
changes payment fields only — never the status, and it never announces again.

**Pay online.** The remote commits credits the same way, then creates a Stripe Checkout
Session via `checkout()` in `src/lib/server/finance/payment-service.ts` with
`metadata: { reservation_id: res.id }`, and sends the member to the in-app
`/checkout/<session>` page, where they pay on a Stripe Payment Element. Payment
completion comes back asynchronously:

```
Stripe → POST /api/stripe/webhook            src/routes/api/stripe/webhook/+server.ts
       → handleCheckoutCompleted()           src/lib/server/finance/webhook-handlers.ts
       → domainEvents.emit('checkout.completed', ...)
       → handleReservationCheckout(session)  src/lib/server/reservation/checkout-listener.ts
       → paidAt set, cashDueCents 0 on the confirmed row
```

The listener is idempotent (it only writes a `confirmed` row's payment fields), and the
webhook route returns 500 on handler failure so Stripe re-delivers.

**Pay at the reader (#1659).** A member's own booking that still owes money can be paid on the
practice room's Stripe smart reader, from two hours before it starts until it ends
(`readerPayable()` in `src/lib/server/reservation/reader-payment.ts`). The `payAtReader`
command commits credits first, as booking does, and touches the reader only for a remainder.
`startReaderPayment()` creates a `card_present` PaymentIntent with
`metadata.type: 'reader_reservation'` under an idempotency key, and puts it on the reader through
the server-driven Terminal API with tipping off. `payment_intent.succeeded` dispatches on
`metadata.type`; `settleReservationAtReader()` is the only writer, and its conditional update on
a `confirmed`, unpaid row makes a redelivered event a no-op. The member's phone polls
`getReaderPayment` and never reports a payment itself. The action is hidden until
`STRIPE_TERMINAL_READER_ID` is set in `wrangler.toml`; the fake driver has its own reader.

**Door code.** `announceConfirmed()` is called only where a row becomes confirmed — `create()`,
`staffCreate()`, recurring generation and waitlist confirmation — never from a settle path,
which is what sent members up to five "Reservation confirmed" emails before #2502. It emits
`reservation.confirmed`; a listener registered in
`src/lib/server/event-bus/register-listeners.ts` calls `provisionOnConfirm()` in
`src/lib/server/lock/lock-service.ts`. That mints the code on the lock straight away if the
booking starts within `BOOKING_LEAD_DAYS` (3), has no code yet, and its member holds no
standing code. It is best-effort and never throws — a U-tec failure must not fail a confirm — and
the daily lock job (`runDailyLockJob()`, which provisions across the same window) picks up
anything it missed. A booking made further ahead gets its code from the daily job once it
comes inside that lead.

**Spare door codes (#2120).** A code reaches the lock only while the lock is online, so one minted
during an outage opens nothing. `src/lib/server/lock/door-pool-service.ts` keeps spare codes on the
lock ahead of time. The `lock.poolSize` setting in Building access says how many; it is 0, off,
until staff set it. With at least one spare ready, bookings are not given a code of their own:

- **Claim.** `claimDueCodes()` gives each confirmed booking starting within a day a spare and writes
  it to the booking's lock columns, stamped as synced, so pages and the `door_code_ready` notice
  need no other path. It runs on confirm, in the daily job, and every 15 minutes in `lock-sync`,
  online or not. Tours claim nothing. A member who owes a fee, and unpaid teaching time, claim once
  paid. A standing-code holder's own booking claims nothing; their band's does, for a bandmate who
  arrives first.
- **Empty.** With no spare ready the booking gets a code of its own, the break-glass code covers the
  wait, and staff are emailed once a day (`lock_pool_empty`).
- **Removal.** `maintainPool()` removes a claimed code 30 minutes after its booking ends, or when the
  booking is cancelled. A claimed code is never handed out again. While the lock is offline the
  removal waits, and the code keeps working.
- Not a lock-side expiry on a spare, because the lock must be online to learn one (#2120).
- Not reading an unreadable setting as 0, because that would take every spare off the lock.

**The other half of the lifecycle — cron.** Endpoints under `src/routes/api/cron/`
(all `POST` with `Authorization: Bearer <CRON_SECRET>`, invoked by the Worker's own
`scheduled` handler on native Cloudflare cron triggers — see the operations manual):

- `auto-complete` → `autoCompleteExpired()` — marks confirmed, fully-paid reservations
  past their end time as `completed` (cash-owed ones are left for staff).
- `reminders` — drains the registry in `src/lib/server/reminders/registry.ts` every 15
  minutes and emits the reminder events for anything owed one (notification listeners
  send the emails). `reminder_sent` is what makes each fire once. A definition marked
  `digest` (today only the two committee show-work stages) is folded with every other one
  sharing its event into one emit per recipient per pass, so a person owed four items gets
  one mail; each item is still stamped under its own stage, and only once its recipients'
  sends went through (#2507).

**Cancellation.** `cancel()` in `reservation-service.ts`: authorization (owner or staff
override), atomic conditional status update, Stripe refund if a payment record exists
(`refund()` in `payment-service.ts`), credit reversal
(`reverseReservationCredits()`: the hours go back to the lots they came from with those lots'
expiry, and the part already lapsed is not returned), and finally emits `reservation.cancelled` — which the
waitlist listener uses to promote the next person (workflow 2).

**Staff resolution.** Unresolved reservations (past end with cash owed)
surface under the `payment_due` status on the staff reservations page (`getStaffReservationsPage`
in `reservations.remote.ts`, counted by `countOwedAfterSession`); staff resolve with the
`completeReservation` / `noShowReservation` / `cashReceivedReservation` /
`compReservation` / `refundAndCancelReservation` / `refundOnlyReservation` forms in the same
file. The two refund forms are the staff member's intent made explicit: the first delegates to
`cancel()` above; the second leaves the booking standing (a comp after a session that ran) and
only stamps `refundedAt`, which `reservationTrack` reads ahead of `paidAt`.

### Data touched

`reservation` table (status machine: `confirmed → completed`, or `cancelled` / `no_show`;
`waitlisted → confirmed` when an offered slot is taken), `creditTransaction` ledger (free-hour commits and reversals),
`paymentCache`, plus Stripe objects (Checkout Session, PaymentIntent, Refund).

### Where it breaks

- **Member paid but `paidAt` still null** → the webhook didn't arrive or the
  listener failed. Check Stripe dashboard → webhook delivery attempts, and Sentry for
  `stage: 'handler'` captures from the webhook route.
- **"Time slot is not available" that looks wrong** → check the `waitlisted`/`cancelled`
  exclusions in the conflict query, and whether a `bookerType: 'event_listing'` reservation
  (created by an event) is holding the slot.
- **Member got two "Reservation confirmed" emails** → something other than a transition
  into `confirmed` called `announceConfirmed()`; the settle paths must not (#2502).
- **Booked inside the lead days but no door code** → the confirm-time mint failed; look for
  `Failed to provision lock access on confirm` in the logs. The next daily lock job (or Run now
  in Staff Settings, or re-issue on the staff reservation page) mints it. The reservation's lock
  columns are blanked once a booking ends or is cancelled, so whether a code was ever issued is
  read from the audit log: `reservation.door_code_assigned`, `_cleared` and `_failed`, written by
  `lock/lock-audit.ts` on the member who booked. A row names the lock access id, never the code
  (#3425). Not a column on the reservation, because the clear is what erased the history.
- **Spare codes never fill** → `lock-sync` adds five a pass and only while the lock is online. A row
  in `lock_pool_code` with no `synced_at` is waiting for the lock; one the lock never lists is
  deleted after ten minutes and added again.
- **Double-deducted credits** → shouldn't happen: `commitReservationCredits` is idempotent
  (keyed on the reservation). If suspected, read the `creditTransaction` ledger for the
  reservation id.

### The status track

A reservation is shown with one status, its track (#2861, #3003). It is derived from
`status` and the payment columns and never stored. Staff and members read the same words.

| Track       | Rule, first match wins                                                          |
| ----------- | ------------------------------------------------------------------------------- |
| Waitlisted  | `status = waitlisted`                                                           |
| No-show     | `status = no_show`                                                              |
| Refunded    | `refundedAt` set                                                                |
| Cancelled   | `status = cancelled`                                                            |
| Paid        | `paidAt` set                                                                    |
| Payment due | confirmed or completed, ended, owes money (`owesMoneySql`)                      |
| Booked      | confirmed and owes money but has not ended, or an event hold that has not ended |
| Covered     | everything else: credits or a comp settled it, or an event hold ended           |

- `reservationTrack` in `src/lib/utils/reservation-actions.ts` and `reservationTrackSql` in
  `src/lib/server/reservation/payment-due.ts` are the same rule in JS and SQL.
  `reservation-track.spec.ts` runs every combination of the columns through both.
- Payment due is `paymentDueSql`: the staff filter, the dot, the member's Payment due list and
  the fee gate read it. An upcoming booking that owes cash at the session reads Booked.
- `completed` is stored and not shown. A completed booking reads Paid, Payment due or Covered:
  owing is decided by money (#3003). Not reopening the booking to confirmed when it owes,
  because the stored status records what happened to the session and payment is read from the
  payment columns (#3003).
- Not a stored track, because Booked becomes Payment due when the session ends, and a stored
  value would need a job to keep it true (#2861).
- Covered does not say whether credits or a comp settled it. `trackDetail` does, on the staff
  reservation page; a comp is also a `reservation.comped` audit row.
- A reservation ref (`toReservationRef`) carries the track as its status.
- `scripts/reservation-track-only.spec.ts` fails a reservation component that decides on
  `paidAt`, `refundedAt` or `cashDueCents` itself, or hands a stored status to `StatusBadge`.

### The staff side

Staff work the same table from `/staff/reservations` (the Practice space list, filtered by
booker type, date and track, with a create-on-behalf modal; a `status=confirmed` link from
before the track opens Booked) and `/staff/reservations/[id]`
(detail plus every action).
Two things differ from the member path:

- Not a Resolve modal beside the filters, because two lists of the same rows can disagree
  (#2586).
- **Staff may override.** Conflicts and business-hours violations are warnings with an
  override, not refusals. `ConflictWarnings` currently conflates "overlaps a confirmed
  booking" with "outside operating hours" into one flag — see #563; a double-booking
  deserves louder treatment than a late night.
- **Payment due is the settling queue.** A session that ended owing money shows Cash
  received and No-show on its row, and a dot on the Status filter while any is left. Paid
  ones auto-complete after their end time via the `auto-complete` cron, so they never reach
  it, which is why the queue is short enough to be worth working.

- **An outstanding fee stops booking and door code messages** (#2748, #2859). A session that
  ended still payment due and started on or after the **Count from** date in Practice space
  settings is an outstanding fee for the member who booked it. One refuses the member's own
  booking at the remote (`refuseOnOutstandingFees`), band and teaching bookings included, counted
  on the booking member's own fees. The booking button opens **Payment due** instead of the form,
  naming the reservation date, with **Message staff** prefilled with that date. Staff booking on a
  member's behalf see the fees and are never refused. While a fee is owed, the `door_code_ready`
  reminder skips the member's upcoming reservations; the code is still minted and shown to staff,
  and the first reminder drain after the fee is paid sends it (`membersOwingFees`). Member-facing
  reads hold the code too (#2874): the member's detail and list, and the band detail for every
  bandmate, return no door code and no break-glass code (`doorCodeHeldSince`), and the page shows
  the payment-due notice with **Message staff** where the code would be. Staff pages keep it. With no date
  set the check is off; rows before it keep their status and are never counted
  (`src/lib/server/reservation/outstanding-fees.ts`).

- **An outstanding fee is reminded by email at 1, 7 and 21 days** after the session ended
  (#2876). Three reminder registry stages (`PAYMENT_DUE_BANDS` in
  `src/lib/server/reservation/payment-reminder.ts`) read the same rows the fee gate counts
  (`listFeesEndedBetween`: `owesMoneySql`, started on or after **Count from**). Each band
  runs to the next stage, and the last ends at 35 days, so a drain sends one stage and fees older
  than five weeks get none. Each stage sends once per reservation; a session paid, comped or
  refunded drops out before its next stage. With no **Count from** set none are sent. The email
  names the date and amount, links to the reservation's pay page, and says new reservations and
  door codes are held. It is mandatory: no notification preference turns it off, because a
  member who turned it off would learn of the fee only when a booking was refused (#2981). It does
  not copy staff. Every attempt writes a `reservation.payment_reminder` audit row on the member,
  with its outcome: `sent` (with the outbox row), `skipped` (account removed)
  or `failed` (the outbox refused it; the stage stays owed for the next pass). The staff
  reservation's Payment card lists the stages sent.

Cash settlement (`cashReceived`), comping, refunds and no-shows all live here, each as a
shared action component under `$lib/components/actions/`, so the member and staff
surfaces cannot drift in what they do — only in who may do it.

### Teaching bookings

An **instructor** is a member staff have granted teaching terms in the practice room
(`instructor` table, one row per user). CMC rents the room to the teacher and records nothing
about students (#2540).

- Not enrolment, lesson records or payouts, because students are not a party to anything CMC
  records, and taking their fees would need Stripe Connect (#2540).
- Not a teaching rate below the member rate, because it would be the cheapest rehearsal in the
  building (#2540).
- Not replacing or deriving `teachesLessons`, because either turns a member's description of
  their own life into a staff decision (#2540).
- Not a separate `teaching.` config prefix, because it adds a second config read on a hot path
  and a second place to look for the rate (#2540).
- Not a filter on the member directory, because the instructor directory has a different
  reader, card and predicate (#2540).
- Not an appeal for a declined application, because appeals contest behaviour calls and an
  application is a proposal returned with a reason (#2540).

- **Status:** `requested` and `rejected` are the application, `active`, `paused` and `retired`
  the grant (`instructorStatuses` in `src/lib/config.ts`). A member applies from
  `/member/profile` with the draft listing; staff approve, send back with `reviewNotes`, grant
  directly, pause, resume, retire or reinstate from the Teachers view or the member's record
  panel (`instructor-service.ts`). `STAFF_TRANSITIONS` in `instructor-transitions.ts` scopes
  each write, and `staff-actions.ts` gives each status its controls. Pause and retire need a
  `statusNote` and leave future teaching bookings in place; their modals show how many, linked
  to the reservations list. Resume and reinstate are `grant()`. The approve modal and the record
  panel show the listing as it would publish.
- **Notices:** an application emails every holder of `instructor.review`. Every staff transition
  tells the member: approve, send back and grant through `instructor.application_reviewed`, pause
  and retire through `instructor.status_ended`. The staff note is never sent to the teacher.
- **Booking:** Teaching under **For** on the booking form (#3029) submits
  `bookInstructorReservation` in `reservations.remote.ts`, which calls
  `requireInstructor()`, which matches `status = 'active'` only, and books with
  `bookerType: 'instructor'` and `bookerId` = the instructor row. `termsFor()` in
  `reservation/config.ts` gives that booker type `reservation.teaching*` terms: $5/hr (the rate a
  sustaining contribution buys), 30-minute minimum, 60 days one-off and 90 recurring by default.
  Staff with `settings.update` change them with Edit teaching terms on the Teachers view
  (`updateTeachingTerms` in `settings.remote.ts`); the recurring window must exceed the member
  one-off window, checked from both forms. Credits apply. A teaching series needs no sustaining membership, and `cancelAllForUser()` cancels only
  `bookerType: 'user'` series when a subscription ends.
- **Paying and the door code (#3025):** paying ahead is optional, as for a band. Book leaves the
  booking owed and the teacher pays it later from their reservations list (`payForReservation` /
  `payReservation`; the teacher is the row's `createdByUserId`). Until it is paid, or covered by
  free hours, it gets no door code: `doorCodeWithheld()` in `reservation/door-code-gate.ts`
  holds the code on the member list and detail page, the break-glass code, and the
  `door_code_ready` notice, which carries no sent-mark, so the first reminder drain after payment
  sends it. The lock is still provisioned; staff surfaces still show the code. Member and band
  bookings are unaffected.
- **Listing:** `/directory/instructors` (public) and `/member/directory/instructors` list active
  instructors who are accepting students and have not hidden their directory listing, through
  `instructor-directory-service.ts`. Approval creates no directory entry, so a teacher who never
  saved a profile is not listed. `directoryReach()` reads the same predicate and tells the
  teacher on their card, and staff in the approve modal, when the directory will not list them. The
  contact shown is `teachingContact`, falling back to the member's directory contact, and both
  pass `contactForView('public', …)`.

---

## 2. Recurring reservations and the waitlist

- Not booking fields on the series, because every booker type's fields would be copied onto
  the series table and kept in step with `reservation` (#2540).
- Not monthly on a fixed date for a booking, because the 15th falls on a different weekday each
  month (#2540).
- Not skipping cancelled occurrences in the existence check, because re-running the job would
  recreate an occurrence the member cancelled (#2540).

### The story

Sustaining members can make a booking repeat (weekly, biweekly, monthly). The first
occurrence is a normal reservation that acts as the **prototype**; a nightly job clones it
forward into concrete rows. If an occurrence collides with an existing booking, it's
created as **waitlisted** instead; when the blocking reservation cancels, the waitlisted
one is offered the slot with a 24-hour window to confirm. A booker never waits behind
themselves: a slot the same booker already holds is a duplicate and is refused, not waitlisted.

### Code path

- **Creating a series:** the booking forms in `reservations.remote.ts` (member and band
  variants) require a sustaining membership (a live `user.subscription`), then call
  `create()` in `src/lib/server/reservation/recurring-series-service.ts` with the prototype
  reservation id and an RRULE built by `buildRRule()` in `rrule-helpers.ts`. If the first
  slot itself conflicts, the booking is created via `createWaitlisted()` instead of failing.
  `createWaitlisted()` throws `DuplicateBookingError` ("You already have this time booked")
  when the same booker (`booker_type` + `booker_id`) already holds a row overlapping the slot,
  `heldBySameBooker()` in `same-booker-hold.ts` (#3031).
- **Daily generation:** cron `generate-recurring-reservations` → `generateRecurring()` in
  `src/lib/server/reservation/generation-job.ts`. Events are expanded **before**
  reservations (recurring events book their own space reservations, which the reservation
  pass must treat as hard blocks — see the doc comment in that file). Occurrences that
  can't be booked emit `reservation.recurring_skipped` / `reservation.recurring_waitlisted`
  events so the member hears about it. An occurrence the same booker already holds through
  another booking is skipped silently, with no row written. The generation window is ~2.5 weeks
  (`reservation.maxAdvanceDaysRecurring` config, default 17.5). It is longer than the 14-day
  one-off window on purpose: an occurrence is already booked before any one-off booking can
  reach its day. An instance already generated for a day, cancelled ones included, is never
  generated again, so cancelling one occurrence leaves the series running.
- **Schedules:** `buildRRule()` writes weekly, biweekly or monthly rules in club time. A
  monthly room booking repeats on the nth weekday of the month, so it stays on the weekday
  the member chose; only a recurring event may pick a fixed day of the month. A series may carry
  an end date (`recurring_series.endsAt`, from `recurringSeriesEnd()` in `series-until.ts`).
  A series is active while `cancelledAt` and `supersededBy` are both null.
- **Changing the schedule:** `reschedule()` in `recurring-series-reschedule.ts`, from
  **Edit schedule** on the member's recurring list or the staff series page. It writes a new
  series whose prototype is the first session of the new schedule (waitlisted if that slot is
  booked; refused if it falls on a closure or show, or on the booker's own other booking), sets `cancelledAt` and `supersededBy` on
  the old one, and generates the new window at once. Old bookings before the change day stand.
  From that day an untouched one is deleted (the old prototype is cancelled instead); one that
  is paid, has a door code or is referenced is kept and listed for the booker to keep or
  cancel, so nothing is refunded in bulk. A staff edit emits
  `reservation.recurring_rescheduled` to the booker. `previewReschedule()` shows the new
  sessions with the conflict generation would meet, and what is removed or kept. Not an edit
  of the series row in place, because generated bookings would no longer match their rule and
  the history would be gone. Not every old booking left in place, because the member would hold
  both schedules. Not every old booking cancelled, because paid sessions would be refunded
  (#2719).
- **Changing an event series' schedule:** `rescheduleEventSeries()` in
  `event-series-reschedule.ts`, from the same **Edit schedule** on a program's session row or
  the staff event page's series bar. Guarded by `requireSeriesWriter()`: `event.manage`, a
  leader of the program for a program's series, else the listing's writer. It follows the
  booking rules above with listings for bookings. The new first session copies the prototype
  and holds the room for the same setup and teardown, waitlisted behind a booking and refused
  on a closure or another show. From the change day an occurrence no record touches is deleted
  and its hold cancelled; one with an RSVP, attendance, ticket, production or other record
  (`LISTING_RECORDS`) is kept with its hold. Nobody is notified.
- **Waitlist promotion:** `cancel()` emits `reservation.cancelled`; the listener in
  `src/lib/server/event-bus/register-listeners.ts` calls `promoteNextWaitlisted()` in
  `waitlist-service.ts` — oldest overlapping waitlisted reservation wins, gets
  `waitlistNotifiedAt`/`waitlistExpiresAt` set, and a `waitlist_slot_available`
  notification with a confirm link.
- **Member confirms the offered slot:** `confirmWaitlisted` form in
  `reservations.remote.ts` — checks the offer hasn't expired, re-checks the slot is free,
  flips to `confirmed`, then re-checks again and backs out if a competing booking raced in.
- **Expiry:** cron `expire-waitlisted` → `expireWaitlisted()` in `waitlist-service.ts` —
  cancels offers past their 24h window and promotes the next in line. It emits both
  `reservation.waitlist_expired` (the member's own notification) and
  `reservation.cancelled` carrying `cause: 'waitlist_expired'` — the row really was
  cancelled, and listeners on that event need to know. The two listeners that path
  already handles — the cancellation email and the promotion cascade — stand down on
  that `cause`; every other listener treats it as an ordinary cancellation.

### Data touched

`recurringSeries` (RRULE, prototype pointer, end date; `supersededBy` points at the series
that replaced it), `reservation` rows
(status `waitlisted`, `waitlistNotifiedAt`, `waitlistExpiresAt`).

### Where it breaks

- **No new occurrences appearing** → the daily cron isn't firing. Hit the endpoint
  manually (see the [operations manual](../architecture/operations-manual.md#5-cron)) and
  check its JSON result — it reports per-series errors without aborting the batch.
- **Series stopped after subscription cancelled** → intentional:
  `handleSubscriptionDeleted` in `finance/webhook-handlers.ts` calls `cancelAllForUser()`.
- **Waitlisted member never notified** → check that the cancellation actually went through
  `cancel()` (a raw status update in the DB bypasses the event emit).

---

## 3. Membership: signup, subscription, monthly credits

Stripe is the payment ledger: see [the overview](../architecture/overview.md).

### The story

Membership is free. A **sustaining membership** is a monthly Stripe subscription at a
member-chosen amount in $5 units. Each $5/month grants 1 free practice-room hour
(= 2 credits, since credits are 30-minute blocks) per billing cycle, plus
equipment-loan credit at $1 = $1. Credits arrive when Stripe collects each invoice, not
when the member signs up.

### Code path

1. **Signup:** `/membership` (public) or `/member/membership` → `createSubscription` form
   in `src/lib/remote/membership.remote.ts`. It guards against a duplicate live
   subscription, creates a Stripe customer on demand (`ensureStripeCustomer()` in
   `finance/stripe-customer-service.ts`), and redirects to Stripe Checkout built by
   `createCheckoutSession()` in `finance/subscription-service.ts` (`quantity` = dollars/5).
2. **Money arrives:** Stripe fires `invoice.paid` → `handleInvoicePaid()` in
   `finance/webhook-handlers.ts`:
   - finds the member by Stripe customer id;
   - finds the **contribution line** on the invoice (`findContributionLine()` — carefully
     excludes the fee-coverage line and prorations; read its doc comment before touching);
   - allocates credits via `allocateCreditsFromInvoice()` → `credit-service.ts`
     `allocateMonthlyCredits()` (practice hours) and `allocateEquipmentCredits()` — **idempotent
     by invoice id**, so webhook re-delivery can't double-grant. The hours are a lot of
     `origin: subscription` that lapses where the contribution line's period ends, so last
     period's unused hours lapse as the new grant lands. A second allocation for the same period
     tops up to the plan rather than adding to it, and hours from other origins are untouched;
   - snapshots the subscription state onto the `user.subscription` JSON column
     (`hoursPerReset`, `creditsResetAt`, `coveringFees`, `cancelAtPeriodEnd`).
     An invoice with no subscription was drawn by hand, usually because the site was down. It
     grants no credits. `recordOneOffInvoice()` in `finance/one-off-invoice.ts` records it by line:
     gear rental is `equipment`, anything else is `reservation`. If the member has an unpaid booking
     owing exactly that amount, it is marked paid too, so do not also take cash for it at the desk.
     A booking entered after the invoice was paid is not matched: waive what it owes (#3555).
3. **Changes:** `updateAmount` / `resumeSubscription` forms in `membership.remote.ts` call
   `updateQuantity()` / `resume()` in `subscription-service.ts` and write-through to
   `user.subscription` so the page updates before the webhook lands. `cancelSubscription`
   calls `cancel()`, which sets `cancel_at_period_end`: the member keeps the month they paid
   for, and `resumeSubscription` undoes it until then. The card on file and invoice history
   are `getBilling` and the card commands in `src/lib/remote/billing.remote.ts`, over
   `finance/billing-service.ts`, loaded in their own boundary so a Stripe failure leaves the
   rest of the page standing. The page's community figures come from `getCommunityStats()` in
   `finance/community-stats.ts`, cached in KV for 24 hours.
4. **Cancellation lands:** `customer.subscription.deleted` → `handleSubscriptionDeleted()`
   — lapses the member's subscription hours at once (hours from other origins stay), zeroes
   equipment credits, cancels the member's recurring series, and clears `user.subscription`.

Note: "is this member sustaining?" is answered by `user.subscription != null` (see
`isSustainingMember` in `subscription-service.ts`), not by the `sustaining` role.

**Staff credit adjustments.** `adjustCredits` in `src/lib/remote/users.remote.ts` takes two
authorities. A holder of `credit.adjust` (admin only) adds or deducts any amount, written as
`admin_adjustment`. A holder of `credit.comp` alone (staff) may only add, up to
`creditCompCeiling` in `src/lib/config.ts` per adjustment: 4 credits (2 hours), and no
equipment credits. A comp is written as `staff_comp`, so the ledger shows it apart. Free hours
a staffer adds are subscription hours, lapsing at the member's current period end, so a member
with no subscription is refused on the amount field. A refused
amount comes back as a field issue on `amount`, not a 403. Not `credit.adjust` for staff,
because deductions and unbounded additions stay an admin act. Not a per-period cap, because
every comp is in the ledger with its source and reason, which the treasurer reads (#579).

### Data touched

`user.stripeId`, `user.subscription` (JSON snapshot), `creditTransaction` ledger, Stripe
Subscription/Invoice objects.

### Where it breaks

- **Member paid but has no credits** → check Stripe webhook deliveries for `invoice.paid`,
  then the `creditTransaction` ledger for a `monthly_allocation` row with the invoice id.
  Staff can reconcile via the subscription sync (`finance/subscription-sync-service.ts`),
  which reuses `allocateCreditsFromInvoice` so both paths compute identically.
- **Credits doubled** → shouldn't be possible (idempotency by invoice id); if seen, look
  for two different invoice ids.
- **Wrong credit amount when member covers fees** → the fee line was mistaken for the
  contribution line; that's exactly what `findContributionLine()` guards against.

### Membership gifts (#3464, #3514)

`/gift` takes a payment for an email address from someone with no account. `startEmailGift`
(`finance/membership-gift-service.ts`) reads no user: a verified member's address and a stranger's
get the same checkout (product "Membership gift", no name), the same `pending` row and the same
response, so the form cannot show who is a member. The webhook claims `pending` to `held`
(`fulfillMembershipGift`), writes the ledger once and emails the gifter's receipt
(`membership.gift_paid`); an address with a verified account is attached at once, any other is
emailed an invitation (`membership.gift_held`). `attachHeldGift` sets the recipient, measures the
months against the member's current contribution, credits the Stripe customer balance and, for a
member who is not sustaining, starts a subscription that ends where the balance runs out
(`cancel_at`), then flips `held` to `paid` and tells the recipient. Each contribution invoice
draws the balance down before a card is charged, so `invoice.paid` allocates full hours for a
$0.00 card charge. The gift is booked as membership revenue when paid, with its card fee, whether
or not it is attached yet.

**Hours gifts (#3522).** `/gift` also sells whole practice hours at the member booking rate
(`hourGiftTerms`), as the same checkout type with `gift_kind` in its metadata. Nothing is granted
at payment: `attachHeldGift` calls `grantGiftHours`, one lot of origin and source `gift` (`sourceId`
the gift id, no expiry), written once however many times claim and sweep race. The payment is
booked `earned`/`gift`. A refund first calls `revokeGiftHours`, which refuses once any of the lot
is spent, so a refusal moves no money; if a refund wins the race with an attach, the attach takes
its hours back. The staff list reads `hoursLeft` and `refundable` from the ledger.

**Claiming.** `claimVerifiedEmail` calls `claimHeldGifts` when an address is verified (the link
click or a confirmed email change), so a gift attaches the moment its address belongs to an
account. The daily `sweep-membership-gifts` cron finishes any attach that failed part-way and sends
the 7- and 30-day reminders (`membership_gift_reminder`, one row per gift and kind). A held gift
has no expiry.

**Correcting the address.** The receipt carries `/gift/resend/<token>`. Only the token's hash is
stored (`resend_token_hash`). `resendGift` changes the address of a gift that is still held and
unclaimed and sends the invitation again; for any other gift it does nothing and answers the same,
so the gifter learns nothing about whether the address was a member. Three sends a day per token.

**Refund (staff, `finance.refund`).** `refundGift` refunds the gifter's charge, takes back the
unspent credit (at most the gift; credit an invoice already drew stays spent; a held gift has none), ends a subscription
the gift made, flips the gift to `refunded` and reverses its ledger rows, then writes
`membership_gift.refunded`. Each Stripe call is safe to repeat and the status flips last, so a
run that failed part-way is finished by running it again; only the call that wins the status
claim writes the ledger and audit rows. The gifts list is the `gifts` tab of Transactions, held
gifts included with their address.
The Membership page reads credit left and the date it covers until through `getMyGiftCredit`, a
query of its own, so a Stripe outage leaves the page up.

- Not a decline, because the money is paid for a service and booked as membership revenue
  when paid (owner, #3464). A gift cannot be declined.
- Not a lookup at checkout, because the form would show who is a member (#3514). The match is
  made when the payment lands.
- Not a claim at sign-up, because typing an address into the form proves nothing; a gift
  attaches when the address is verified (#3514, #757).
- Not a ledger write on claim, because the weekly reconciliation would see an unrecorded Stripe
  charge until the address was claimed (#3514).
- Not a refund after 30 days, because a gift waits until claimed (owner, #3514). Staff refund on
  request.
- Not a link per member, because the link named a member to the gifter and had to be shared by
  the member (#3514). The `membership_gift_link` table is dropped.
- Not a part refund, because a gift is a mistake corrected whole; credit an invoice has spent is
  the member's. The same for hours: no refund of spent hours, whole or part (owner, #3522).
- Not a `purchase` origin for bought hours, because `gift` already carries a grant that never
  expires and the member's hour breakdown already lists it (#3522).
- Not a gift of both kinds at once, because a gift's refund and its balance are one thing (owner,
  #3522).
- Credit left on the page counts months by the current contribution: a gift to a sustaining member
  covers `floor(credit / monthly)` invoices after the next one is due.
- **Gift paid but no credit** → `membership_gift` row still `pending`, or `held` with a verified
  account for its address: run the cron, or re-send `checkout.session.completed`; every step resumes where it
  stopped.

---

## 4. Bands: creation, invitations, premium pages

- Not a polymorphic roster over bands and programs, because it needs a purge helper on every
  delete path and a discriminator branch in every query (#247).
- Not a profile table split by entity type, because promoting an external act to a band would
  move name, bio and avatar between tables (#247).
- Not `unique(kind, slug)`, because a slug alone would no longer resolve a group (#247).
- Not group kinds as booker types, because they copy `kind` and miss the next kind added (#247).
- Not subdomains as the premium feature, because they cost nothing and the free tier needs an
  address to hand out (#2558).
- Not HTTP validation for custom hostnames, because the live site would be down between the DNS
  change and the certificate (#2558).
- Not a 301 for a released address, because a cached permanent redirect cannot be taken back
  when another band claims the slug (#2558).
- Not `ensureUniqueSlug` for a chosen address, because an owner who asked for `theneons` should
  hear it is taken, not get `theneons-2` (#2558).
- Not a panel for every group, because a club member mostly receives. Not member sections on the
  public `/groups/{slug}` page, because private documents would sit on a public, cacheable
  route (#326).
- Not one contact per act, because an act's manager and its tour manager are different people.
  Not the act's people moved to the band on claim, because the booking contact is often a
  manager, not a member (#2622).

### The story

Any member can create a band and invite others. Invitees who already have accounts get an
in-app invitation; people without accounts get a **group invite** by email, which is
automatically resolved into a band membership the first time they log in after signing up.
Bands have their own role ladder (`owner > admin > member`) and can optionally buy a
premium subscription that unlocks a public band microsite.

### Code path

- **Create:** `member/bands` UI → `bands.remote.ts` / `band-page-editor` remotes →
  `create()` in `src/lib/server/band/band-service.ts` — a `db.batch` inserts the `band` row
  and the owner's `groupMember` row atomically; the slug is uniquified by
  `ensureUniqueSlug()`.
- **Invite:** `invite()` in `band-service.ts`. Existing users get a pending `groupMember`
  row + a `band.invitation_sent` event (email/in-app notification). Unknown emails go
  through `createInvite()` in `group-invite-service.ts` (a `groupInvite` row with a token)
  and a `group_invite.created` event that emails a signup link.
- **Invite resolution at login:** `src/hooks.server.ts` calls
  `resolvePendingInvites(userId, email)` once per session (tracked in the in-memory
  `resolvedSessions` set) — any `groupInvite` rows matching the user's email become real
  band memberships. This is why "invite someone with no account" just works after they
  register. The signup page sends the link's token as `x-invite-token`, and `beforeAuth`
  in `src/lib/server/auth.ts` refuses a sign-up whose email is not the live invite's.
- **Accept/decline:** `acceptInvitation()` / `declineInvitation()` in `band-service.ts`
  (accept emits `band.invitation_accepted`, which notifies band admins).
- **Roles/ownership:** `transferOwnership()` (another `db.batch` — demote old owner,
  promote new), `leaveBand()` (owners must transfer first — `OwnerCannotLeaveError`).
- **Premium:** `band-subscription.remote.ts` → `createBandPremiumCheckout()` in
  `band-subscription-service.ts`. Fulfillment mirrors reservations: the
  `checkout.completed` bus event → `handleBandPremiumCheckout()` in
  `band-checkout-listener.ts`; ongoing state syncs from
  `customer.subscription.updated/deleted` webhooks via `syncFromWebhook()` (dispatched by
  `metadata.subscription_type === 'band_premium'`). The public microsite lives under
  `src/routes/band-site/[slug]/`, gated on the band's tier alone since the launch, with
  member-editable page config on `bandSite` — custom CSS passes through `css-sanitizer.ts`.
- **Staff moderation:** `staff/bands` pages → the staff forms in `bands.remote.ts`
  (`deactivateBand`, `reactivateBand`, `updateStaffBand`, ...), each guarded on a `band.*` capability.
- **Addresses:** every band answers at `{slug}.corvmc.org`. `handleBandSubdomain` in
  `src/hooks.server.ts` lets a premium band through to its microsite and 302s anything else to the
  group's public page. A premium owner can attach a custom domain (`band-custom-domain.remote.ts` →
  `custom-domain-service.ts`, a Cloudflare for SaaS hostname with TXT validation); `reroute` in
  `src/hooks.ts` resolves such hosts through `/api/host-route`, KV-cached for five minutes. A rename
  does not move the address: the owner changes it with `changeBandAddress` →
  `changeBandSlug()` in `band-address-service.ts`, three times per 30 days. The released slug goes
  into `group_slug_history`, and `resolveBandSlug()` 302s it to the new address until another group
  claims it.

### Data touched

`group`, `groupMember`, `groupInvite`, `groupSlugHistory`, `bandSite`,
`directoryEntry`, Stripe subscription (band premium).

### Where it breaks

- **Invite email never became a membership** → the email on the invite must match the
  login email exactly; check `groupInvite` rows and whether `resolvePendingInvites`
  errored (it's fire-and-forget in hooks with `captureException` — look in Sentry).
- **Premium page not appearing** → the band's `band_site.tier` is not `premium`, so
  subscription state didn't sync — check the `customer.subscription.*` webhook deliveries
  and `syncFromWebhook`.
- **Custom domain section says it is unavailable** → `CLOUDFLARE_API_TOKEN` or
  `CLOUDFLARE_ZONE_ID` is unset (`isCustomDomainConfigured()`).

### Clubs and committees

Staff create clubs and committees from `/staff/clubs` and `/staff/committees` (`createStaffGroup`, `group.manage`), and
appoint their chairs; a program has admins and no owner. Staff alone set a program's `joinPolicy` and
listing visibility (`updateStaffGroup`). Members find programs on `/member/groups` and use one
tabbed page per program, `/member/groups/[slug]`, loaded by `getMemberGroup`. `open` programs take
`joinGroupForm`; `by_application` programs take applications (§24).

- **Sessions:** `group-events.remote.ts` → `createGroupEvent()` in `event-service.ts`.
  `requireProgramGroup()` (`src/lib/server/group/group-kind.ts`) refuses a band, so only a program
  holds the room free: a `confirmed` reservation with `bookerType: 'group'`, after a `hasConflict`
  check. The recurring generator re-checks the kind.
- **Attendance:** `session-attendance.remote.ts` → `attendance-service.ts`. A lead marks who came to
  a past session (`requireProgramRole(…, 'admin')`, then the event re-scoped to the group; a
  cancelled session refuses). The list is the active roster, the RSVPs and anyone already marked;
  an id outside it is dropped. Saving writes the difference to `event_attendance` in one
  `db.batch`. The Roster tab shows each member's count over the group's sessions.
- **Announcements** (bands too): an announcement is a `group_announcement` row, a draft until
  published (`announcement-service.ts`). Publishing posts it as one message in the group's single
  Announcements thread (`channel: 'group'`, `post_policy: 'leadership'`), title first, and emits an
  event. The listener in `announcement-fanout.ts` latches on the row's `notified_at`, reads
  recipients in one query (active, not muted on `group_member.notifyAnnouncements` or on the
  thread, not the author), inserts in-app rows in chunks, and writes one outbox `email` row per
  recipient, sent on the transactional stream (#2971).
  A band has no Announcements page: its thread is listed in band Messages beside General from the
  start, and owners and admins write, publish and pin there with the same composer (#3229).
  - Not one thread per group for everything, because it removes named topics and turns
    announcements into chat messages (#2618).
  - Not per-post state on `inbox_message`, because pin, soft delete and the email latch are not
    message concerns (#2618).
  - Not `dispatch()` in a loop, because it breaks on the subrequest ceiling and fails part-way
    without a record (#333).
  - Not one notification type per kind of group, because the preferences page would show
    several identical rows for one choice (#333).
  - Not the broadcast stream, or honouring `suppressedAt`, because a marketing opt-out would
    silence a group the member chose to join (#333).
- **Documents** (clubs and committees only): `files.remote.ts` → `file-service.ts`, into
  `R2_PRIVATE`, capped at 250 MB and 50 files per group. `GET /api/files/[id]` authorizes against
  the file's own group with `requireGroupRole(…, 'member', { staff: groupRead })` and answers
  `private, no-store`, `Vary: Cookie`, as an attachment. Removing a document sets `deletedAt`;
  `sweepGroupFiles()` in the media sweep reclaims the object.

### Outside acts

"Outside act" is the one UI name for this record: the Contacts role (`performer`), a bill chip
and the console action. The acts list is Contacts with that role (`/staff/contacts?role=performer`,
where **Add act** creates one); `/staff/bands/acts` is a 308 to it (#2765). An act CMC books that has no account is a `directory_entry`
with no user and no group, forced hidden (`createExternalAct()` in `src/lib/server/directory/entry-service.ts`, from
`external-acts.remote.ts` under `event.manage`). Its private side is an `organization` with the
`performer` role and `directory_entry_id` set (`performerFor()` in `organization-service.ts`,
made with the entry). Its people are `contact` rows on that organization, read and written only
through `contact-service.ts`. Staff can send a contact-sheet link (`issueContactSheetLink()` in
`contact-sheet-service.ts`, `directory.shareContactSheet`): the act edits its own details at
`/act/[token]` for 30 days, with no session, and cannot change its name. The person it types is
written by `writeActContactUnguarded()`: an email already on file updates that contact, and
without an email the act's own earlier entry is updated. A show's contact is
`production_slot.contact_id`, picked from that act's people
(`listActContacts()`: whoever books or runs the show's project, or `directory.readContact`).
The same page lists the act's own booked shows from `offered` on, upcoming and the last 90 days
(`listActSlotTerms()` in `run-of-show-service.ts`, keyed on the entry the token resolves to):
call times, `describeTerms()`, the show's contact by name (`actContactNamesUnguarded()`, people at
that act's own organization only) and, once settled, what it was paid. Never another act's slot.
The staff bill's search (`searchBillActs` in `external-acts.remote.ts`, under the listing's
writer guard) offers member bands and outside acts; a picked act is saved as the credit's
`directory_entry_id` (`actId` on the lineup entry). A credit already naming an outside act keeps
that link when any editor saves the bill by name. **Record as outside act** on the console
(`listCreditInDirectory()`) links the outside act already on file under the credit's name, and
creates one only when none matches.
`claimExternalAct()` turns the entry into a band, sets `group.from_organization_id`, archives the
organization and gives its people a retention horizon a year out. The band's staff page links to
that organization, which keeps the act's gigs, payments and people.

The act's organization page in Contacts (`/staff/contacts/[id]`, linked from each row of the acts
list) has a Booked events section: every bill crediting the act's entry, newest first, with the
slot's terms (`describeTerms()`) and payment (`organizationRecords().shows`). The section's rows
need `event.read`. Its actions are Send contact sheet (`directory.shareContactSheet`) and Claim
(`event.manage`).

---

## 5. Events and tickets

- Not a `ticket_order` table beside `ticket`, because it would hold a quantity and a status the
  ticket rows already answer (#2553).
- Not `pending` tickets counted toward capacity, because an abandoned checkout would hold seats
  nobody paid for (#2553).
- Not a "request a free ticket" flow, because it makes a buyer ask a person for permission to
  afford a show. The sliding scale makes free an outcome (#2553).
- Not a member discount, because half off a pay-what-you-can price is a discount off nothing
  (#2553).
- Not Stripe Connect payouts to acts for a collective sale, because a touring band should not
  need a Stripe account to be paid. An act is paid the way a contractor is (#2553).
- Not the acts' guarantee anchored on the gross paid, because every generous buyer would raise
  the acts' floor and cap what they could send to the collective (#2553).
- Not staff event pages split by source, because moderation covers CMC's own shows too, and a
  source-scoped page cannot show a member's listing duplicating a CMC show (#2553).
- Not the production console at `/staff/events/[id]`, because `entity-href` sends every event
  reference there, and a volunteer coordinator following a shift would land on the most
  privileged view (#2553).

### The story

Staff and bands both create events. Publishing makes an event
visible on the public site. Ticketed events sell through Stripe — guests can buy without an
account — and each ticket gets a unique code rendered as a QR for door check-in. Free
events use RSVP instead.

### Code path

- **Two staff surfaces, one table, and the URLs say which is the general case.** `/staff/events`
  is **Calendar** — `getStaffCalendar` → `listStaffCalendar()`, every listing staff may see
  (a community draft is its author's alone), filtered by source, search, date range and status
  with the Practice space list's filter row (`ListFilters`). It opens on From today by club day,
  soonest first; Past 30 days lists newest first. Pending listings sit in date order with their
  badge; the dashboard feed collects the ones waiting for review. A listing with a production
  links to it. **Productions** (`/staff/productions`, #3112) is a list of its own:
  `getStaffProductions` → `listProductions()`, every `production` row from draft to closed,
  listed or not, filterable by production status, short-of-acts and date (the Calendar's date
  presets plus a custom range, over the listing's start else the project's; Any date is the
  default, so undated drafts stay listed). Each row opens its listing,
  or its project when it has none. Venues and every market's vendor applications are the
  Calendar's other views (#2766).
- **The detail view is one page with tabs (#3270).** `/staff/events/[id]` has a fixed header
  (title, status, date line, "Posted by", the next step — Publish, or Approve / Turn down — plus
  Share and a More menu), a sidebar on every tab (the poster; for a CMC show its Crew and open
  Tasks) and tabs: **Listing**, **Production** (CMC shows), **Vendors** (markets) and
  **History**. It opens on Listing, which is also where creating an event lands, and is the
  address `entity-href` resolves every event ref to. `?tab=` addresses the others; a tab the
  event does not have opens Listing. The old `/production` and `/vendors` addresses redirect to
  their tabs. The two-hour window of what else is on (`listEventsNear`) is now a "Possible
  duplicate" warning in a community listing's Approve dialog; approval is still allowed.
- **Staff lineup edits carry a consent rule.** Staff booked a production, so acts they name on
  its Production tab are already agreed. On a member's listing the Listing form's Performers go
  through `updateEvent` with `asStaff: false`: a newly linked act stays `pending` and the band is
  invited, because staff cannot agree on a band's behalf (#3271). Either way `setEventLineup`'s prior-row branch
  runs first, so a `declined` credit stays declined.
- **Create/publish:** `staff/events` UI → `createEvent` / `publishEvent` / `updateEvent`
  forms in `src/lib/remote/events.remote.ts` → `create()` / `publish()` / `update()` in
  `src/lib/server/event/event-service.ts`. Events that reserve practice space create a
  linked `bookerType: 'event_listing'` reservation; `checkRebookNeeded()` handles time changes.
  `publish()` with `checkListing` (the staff Publish dialog's `publishEvent`) checks three fields
  on every source (title, start date and time, description), through `listingGaps()` in
  `event/show-readiness.ts`; the member, band, group and committee callers cannot acknowledge a
  warning and publish unchecked. A gap is a warning: the dialog links each
  one to its Listing tab field, and Publish anyway needs a reason and writes
  `event.published_over_warnings` with the gap keys. Not poster or production status at publish,
  because the owner set the three missing fields (#3271); `showBlockers` keeps those for the
  staff dashboard. `updateEvent` also takes `releaseHold` (cancels the linked hold, keeps the
  listing) and, for band and community listings only, `lineup`.
  Recurring events expand nightly via the same generation job as reservations (workflow 2).
- **Purchase:** public event page → `purchaseTickets` form in `events.remote.ts` — creates
  `pending` tickets via `createTickets()` in `ticket/ticket-service.ts` under a fresh
  `purchaseId`, then opens Stripe Checkout with
  `metadata: { type: 'ticket', purchase_id }`. Fulfillment:
  `checkout.completed` bus event → `handleTicketCheckout()` in
  `ticket/checkout-listener.ts` → `fulfillPurchase(purchaseId)` flips the purchase's
  tickets `pending → valid` and emits `ticket.purchased` (confirmation email with codes).
- **Who sells.** `sellerFor` in `ticket/ticket-seller.ts` answers per listing. A `ticket_sale` with
  no `group_id` is the collective's, and the collective sells only `source = 'cmc'` shows. A band
  sells its own gig into its Connect account by destination charge (#1471), only while its site is
  premium and Stripe takes charges for it. No seller means no checkout.
- **What the buyer chooses, and what the row remembers.** `ticket_sale.priceCents` is the
  suggested price, where the sliding scale opens, and `priceFloorCents` (default 0) is the least a
  buyer may pay; a floor equal to the price is a fixed-price show. The buyer also drags a split bar
  between the acts and the collective, with card processing a locked third slice.
  `src/lib/finance/ticket-split.ts` does the arithmetic for both the preview and the server, and
  `purchaseTickets` re-derives it with `validateTicketSplit` from the listing's own price and floor.
  The purchase's first ticket records `actsCents`, `collectiveCents` and `feeCoveredCents`; for a
  collective sale the money all lands in CMC's account and staff settle the acts from those rows.
  Paying above the suggestion is a contribution, sent as a second line item under the
  `ticket_contribution` product, never a bigger ticket price. There is no member discount;
  `discountWaived` survives on older rows and is no longer written. Both purchase surfaces — the public `/events/[id]/tickets` page and
  the member event page's `<Action>` modal — render the same `TicketPurchaseFields` component, so
  the total they preview is the total Stripe charges; fee coverage is computed on the ticket
  subtotal _plus_ the gift, because that is what Stripe takes its cut of.
- **The receipt has to unpick the charge.** `handleTicketCheckout` has no line-item breakdown to
  read, so it derives fees by subtracting the known parts from `amount_subtotal`. The contribution
  is one of those parts (`ticket_contribution_cents` in the session metadata) and must come out
  before the remainder is called fees — otherwise the buyer's confirmation email reports their gift
  back to them as a processing charge. Guarded by `checkout-listener.spec.ts`.
- **NOTAFLOF is operational online.** Checkout does sell a $0 ticket: at zero `purchaseTickets`
  skips Stripe entirely and mints valid tickets outright, capped per email by
  `FREE_TICKETS_PER_EMAIL`. A show whose `ticketPriceFloorCents` is above 0 takes its scale no
  lower than that floor, and on those the purchase page points at the door and staff
  `compTickets` remains the mechanism for a free ticket.
- **Check-in:** `staff/events/[id]/check-in` → `checkInTicket` form → `checkIn()` in
  `ticket-service.ts` (records who checked in and when; rejects reused codes). Both door lists
  (staff and the volunteer's shift) mount `DoorScanner`, which keeps the camera open between
  tickets and takes the page's own check-in call (`scanTicketIn`, `scanTicketInAsVolunteer`).
  The lists carry cancelled tickets through `doorListTickets`, off the default list, so a scan or
  search says the ticket was cancelled; a code from another show names that show (#2795–#2797).
- **Cancellation:** `cancelEvent` → `event-service.cancel()` — collects ticket holders and
  emits `event.cancelled` so every holder is notified with the refund note.
- **RSVP / comps:** `event/rsvp-service.ts`; staff `compTickets` form creates valid
  tickets with no charge.
- **Guests per act (#3274):** `ticket.event_band_id` (nullable, set null) ties a free ticket to
  one act's credit. `addActGuest` / `removeActGuest` (`event.manageGuests`, scoped to the show the
  credit or ticket is on, read from the row) go through `ticket/guest-service.ts`: one seat per
  guest, `issueFreeTickets` (so `ticket.purchased` sends the ticket) and `recordTicketComp`.
  Guests count against `ticket_sale.quantity` like any issued ticket. `writeLineup` cancels the
  `pending` and `valid` guests of every dropped credit in the same `db.batch` as the delete, so
  every path that removes an act cancels them; `checked_in` stays and nobody is emailed. A
  credit that goes by `directory_entry` cascade leaves its guests valid with a null act. Not
  removing the comp button, because band-run events still use it (#3274).

### Door sales

A card or cash payment taken at the door. Cards are taken on the CMC phone, which runs the
`door-app/` shell over `/member/volunteer/door` ([door-app.md](door-app.md); #612, #2800).
Cash is recorded from any browser.

- Not cash kept off the app and reconciled only through Cash counted, because check-ins and the
  Door sales card would undercount the night, and the acts' share of cash would follow a
  different rule from cards (#2800).
- Not Cash counted split on top of recorded sales, because recorded sales are already in the
  pool and the acts would be paid twice (#2800).
- Not a `payment_method` column on `ticket`, because the purchase id already carries it (#2800).
- Not the `/checkout/[id]` Payment Element page, because it is card-not-present and opened by a
  buyer (#612).
- Not a `door_ticket` Stripe product, because one show's revenue would split across two
  products (#612).

- **Who:** `finance.collect`, checked per show by every remote in `src/lib/remote/door.remote.ts`.
  Staff hold it everywhere. A confirmed door volunteer holds it for their own show during the
  shift. Only collective-sold shows are offered (#1629).
- **Lead time (#2993):** a role grant opens at the shift's start unless the role sets
  `grant_lead_days`, which opens it that many days before the event (`grantWindow`).
- **Door list:** the shift page's Check people in list and `checkInAsVolunteer` take
  `event.checkIn`, through the same role-grant resolver (`roleGrantAllows`): a confirmed signup
  on a role that carries it, for that show, during the shift (#2794). Door roles carry both.
- **Till count (#3273):** the Till counts card on both check-in screens (`TillCount.svelte`, on
  `/staff/events/[id]/check-in` and the volunteer shift's check-in page) records one count per
  handoff through `countTill`, as `finance.collect` on that show and as the signed-in member.
  `removeTillCount` takes the show from the count's row: its own counter may remove it while they
  hold the door grant, and `production.run` on the project may remove any. A removal is audited
  (`production.till_count_removed`, with the amount and who counted it), because a count is a
  cash record. A role that carries
  `event.checkIn` without `finance.collect` sees no card. Not a refusal when the same person
  counts twice or alone, because a small night has one door person; `oneCounter` warns at
  settlement (#3273).
- **Sale:** `startDoorSale` → `ticket/door-sale.ts`. It refuses a price below the show's floor. A
  $0 sale mints `checked_in` tickets under a `door-…` purchase id and charges nothing. A card
  sale opens a `card_present` PaymentIntent and mints `pending` tickets under the intent's `pi_…`
  id. Capacity only warns, and the door can still sell past it.
- **Cash (#2800):** a cash sale of any amount above zero mints `checked_in` tickets under a
  `cash-…` purchase id, with no intent. `doorTicketSplit` divides it as it divides a card, with no
  fee and no charge minimum. `recordDoorTicketSale` writes `ticket_sales` and `act_payout` rows
  with `settlement: 'cash'`, and the sale writes an `event.door_cash_sale` audit row.
- **How it was paid:** `src/lib/door/takings.ts` maps each method to its purchase-id prefix
  (`pi_`, `cash-`, `door-`). `getEventDoorTakings` builds one line per method from that table,
  and the Door sales card, the settlement and the check-in count read those lines.
- **Fulfilment:** the `payment_intent.succeeded` webhook → `fulfillDoorSale` flips the purchase's
  `pending` rows to `checked_in` and writes the ledger rows: `ticket_sales` earns the charge less
  the acts' share, `act_payout` holds the acts' share, and `card_fees` spends the fee once, so a
  sale nets to the charge less the fee (#2731). A redelivered event matches no
  `pending` row and writes nothing. The door screen polls `getDoorSale` and never reports a
  payment itself.
- **Refunds:** on the staff site, under `finance.refund`, never on the phone. `refund()` in
  `payment-service.ts` refunds a `pi_…` record directly. Taking door payments does not grant it.
- **Missed webhook:** `/api/cron/sweep-door-sales` runs every 15 minutes (#2547). It lists the
  last 48 hours of succeeded `door_ticket` intents and runs `fulfillDoorSale` on any with `pending`
  rows, so it writes what the webhook would have, once.
- **Where it breaks:** a succeeded intent with no `pending` or `checked_in` rows is reported to
  Sentry as `door-sale.unmatched`, usually rows `cancelStalePendingTickets` cancelled, and opens
  one task at its show (#2757, `openUnmatchedPaymentTask`). A staffer attaches the payment or
  refunds it in Stripe, which the app cannot see, then marks the task done; it is never opened
  again for that payment. Opening it writes nothing to the money. A sale
  abandoned before the tap is released by `cancelDoorSale`, or later by
  `cancelStalePendingTickets`.
- **Donations (#2548):** `startDoorDonation` → `finance/door-donation.ts` opens a `card_present`
  intent (`type: door_donation`) for one amount and holds a `pending` `donation` row under the
  intent's id. The same webhook flips it to `paid` and writes an `earned`/`donation` row and the
  card fee. `getDoorSale`, `cancelDoorSale` and `simulateDoorTap` serve both kinds; the show comes
  from the ticket rows or the donation row. The sweep covers donations too, and reports a charged
  gift with no pending row as `door-donation.unmatched`, with the same task. No acknowledgment is
  sent from the app.

### Data touched

`event_listing`, `ticket_sale` (the sale terms and the seller), `ticket` (status:
`pending → valid → checked_in`, or `cancelled`; plus the money the purchase settled at —
`unitPriceCents` on every row, and `contributionCents`, `actsCents`, `collectiveCents` and
`feeCoveredCents` on the purchase's first row only), `eventRsvp`, linked `reservation` rows for
space-holding events.

### Where it breaks

- **Buyer charged but tickets still `pending`** → same webhook triage as reservations
  (workflow 1). `fulfillPurchase` is idempotent per purchase.
- **Ticket count oversold** → `getTicketsRemaining()` is checked at purchase time; look
  for concurrent purchases racing the check (same D1 no-transaction caveat).
- **QR won't scan at the door** → the code is also printed as text; `checkIn` can be
  driven from the search box on the check-in page.

---

## 6. Inventory, gear and consumables

- Not a cached on-hand counter, because that counter was the defect the ledger removed. If
  profiling ever needs one, it follows `creditTransaction`: a cached column reconciled by cron,
  with the ledger canonical (#286).
- Not one `kind` enum covering returnability, because cables are counted and returnable and
  strings are counted and not (#286).
- Not a lending product (Cheqroom, myTurn, Snipe-IT), because loans settle against membership
  and credits, which an outside system cannot see without a sync (#286).
- Not a monetary threshold for serialization, because value and tracking do not correlate: a
  $200 microphone needs its own row, and a $1,500 cable order is not one asset (#302).
- Not a `NOT NULL` asset tag, because gear entered before the tag roll arrives would need
  placeholders, which collide in a unique column (#286).
- Not GS1 Digital Link, because its syntax needs a paid GS1 company prefix (#286).
- Not a remote function for `/a/[tag]`, because a scan is navigation and a phone should get a
  302 from the server (#286).
- Not a flag on every donated disposal, because CMC has never signed a Form 8283, so every flag
  would be false. Not an in-kind disclosure screen or Schedule M, because CMC has neither
  requirement (#302).
- Not a supplier select of its own on a purchase order, because a new shop would mean leaving
  the form for Contacts first. A supplier is an organization (#2622).

### The story

The collective tracks two kinds of physical thing on one ledger. **Gear** — amps,
guitars, PAs, mics — is lent to members and comes back. **Consumables** — strings,
sticks, batteries — leave and do not.

Members browse the catalog, request an item for a weekend, and staff schedule a
pickup, hand it over and take it back. Charges are computed at return from days
borrowed × a per-tier daily rate, discounted for sustaining members, payable from
equipment credits first and cash for the rest. No feature flag gates either
surface. The member nav shows Equipment once the catalog holds a loanable item
(`hasLoanableItems()` in `item-service.ts`, read by `layout.remote.ts`), even when
every unit is out on loan. If that query fails, the row stays hidden.

### The rule everything rests on

**Stock is a ledger, not a number.** Every change to what the collective holds is
an append-only `stock_movement` row — a signed quantity, a reason, a time, an
actor. On-hand is the sum of those rows and is never stored. A stocktake
correction is itself a movement, with reason `adjust`.

The predecessor kept `equipment.totalQuantity` as an integer somebody typed,
which is why consumables could not be tracked at all: the only way to record a
pack of strings being opened was to overwrite the count.

Two axes, deliberately separate:

- `inventory_item.kind` — `serialized` (one `inventory_asset` row per physical
  unit) or `bulk` (a count).
- `inventory_item.isLoanable` — whether it comes back.

A **consumable is a bulk item that is not loanable**, derived and never stored.
Twelve XLR cables are bulk _and_ returnable, which is why one enum could not
carry both.

### Gear and Supplies

Staff see the catalog as two lists, two sidebar rows under Space (#2573):

- **Gear**, `/staff/inventory`: `kind = 'serialized' OR is_loanable`. The room's
  PA is serialized and never lent, and it is Gear. Its lists are Items, Loans
  (`/staff/inventory/loans`, with kit loans as `?kind=kits`), Reported problems
  (`/staff/inventory/problems`), Orders (`/staff/inventory/orders`) and
  Acquisitions (`/staff/inventory/acquisitions`, with the Form 8282 queue as
  `?show=form-8282`), each behind its own capability (#2767). Locations and
  categories are its settings, opened from the item list's toolbar.
- **Supplies**, `/staff/inventory/supplies`: `kind = 'bulk' AND NOT is_loanable`,
  the consumable definition, with stock levels, restocking and orders.

The two are disjoint and cover every item. The predicate lives once, in
`src/lib/server/inventory/sections.ts`: `inSection()` is the `WHERE` term every
list filters with (`listItems`, `listLowStock`), and `sectionOf()` labels a row.
`sections.spec.ts` runs both against a real SQLite. One intake,
`/staff/inventory/intake`, serves both lists, and each line files under its
item's section. Item pages stay at `/staff/inventory/[id]` for either.

### Code path

Services live in `src/lib/server/inventory/`, driven by `inventory.remote.ts`:

- `stock-service.ts` — the ledger. Nothing else writes `stock_movement`.
  `signedQuantity` applies the direction from `STOCK_REASON_SIGN`, so a caller
  can never pass a negative `receive`. A transfer is written as a **matched
  pair** (`-n` at the origin, `+n` at the destination) so it nets to zero in
  every sum without any query filtering it out.
- `item-service.ts` — catalog and categories. `kind` is not updatable.
- `asset-service.ts` — one physical unit. Tags are **bound, not generated**; an
  asset's identity is the row, never the sticker, so a lost tag is a rebind.
  Retirement writes a movement rather than deleting.
- `acquisition-service.ts` — receiving. All arrivals go through an acquisition.
- `loan-service.ts` — the five-state machine, unchanged from the shipped module:

```
requestLoan()  member asks; emits equipment.loan_requested (staff notified)
   ↓ scheduleLoan()   staff sets pickup date; emits equipment.loan_scheduled
   ↓ checkoutLoan()   staff hands over a *specific unit*; writes loan_out;
                      emits equipment.checked_out
   ↓ returnLoan()     staff take it back; writes loan_return; computes charge,
                      settles credits/cash; emits equipment.returned
   (cancelLoan() from the pre-checkout states)
```

Pricing helpers `calculateDailyRate()` / `calculateLoanCharge()` are pure
functions; rates come from `#lib/config.js` (`DAILY_RATE_MAJOR`,
`DAILY_RATE_ACCESSORY`). Invalid transitions throw `InvalidLoanTransitionError`;
checking out a serialized item without naming a unit throws
`AssetRequiredError` — the checkout form asks which unit is being handed over,
and a unit already bound to the loan satisfies it. Equipment credits are the same ledger as practice credits
(`credit-service.ts`, type `equipment_credits`).

### Kit loans

A location can go out as one set: the offsite kit case and everything in it (#2725).
`kit-loan-service.ts` drives it from **Check out kit** on the Loans tab.

- `checkoutKit()` walks the location and every location nested in it, and writes one
  `inventory_kit_loan` row plus one ordinary `inventory_loan` per `in_service` unit,
  each linked by `kit_loan_id`, already `checked_out`, with `loan_out` movements and
  the units set `on_loan` — one `db.batch`. Those loan rows are the snapshot: moving
  a unit afterwards does not change what was lent.
- A unit on another loan or in the shop is left behind, not refused, and recorded as
  `kit_loan.checked_out_incomplete`. A location with nothing to lend is refused.
- Kit loans are the collective's own use, so the rate is zero and nothing is charged.
- `returnKit()` on `/staff/inventory/kits/[id]` takes the ticked units back the way a
  single return does (an open blocking report sends a unit to the shop). Unticked
  units stay on loan to the same member, the kit stays open, and the return is
  recorded as `kit_loan.returned_incomplete`. The kit closes (`returned_at`) once
  every unit is back, including a unit returned on its own from its loan page.
- Loan-due reminders skip kit units; the kit's due date shows on the Loans tab.

### Replenishment and spend

A `bulk` item can carry a reorder point. `listLowStock()` in `stock-service.ts`
returns everything at or below it, emptiest first, with a `suggestedOrder` (the
reorder quantity where one is set, otherwise enough to reach the point) and an
`isOut` flag. It surfaces as the `?show=restock` view on Supplies (and on Gear, for a returnable
bulk item with a reorder point), grouped by category with
a Receive action per row and a bulk **Mark as ordered**, which writes one `placed`
purchase order with a line per ticked item. Its supplier is an organization holding the
`supplier` role: the field suggests the suppliers in Contacts, and a name not on file, compared
trimmed and case-insensitively, becomes a new one. The lists' other cross-item views
(`?show=on-order` and `late` on both; `on-loan`, `overdue` and `problems` on Gear)
stay as filters; `/staff/inventory/restock` redirects to Supplies. Every purchase order,
open ones first, is listed on Gear's Orders list (#2767), and each has its own page.

An item at or below its point with nothing on a placed order has one open **restock task**
(#2756), linked to the item (`work_order_link.item_id`) and titled "Restock {item}".
`syncRestockTasks()` in `restock-tasks.ts` opens and closes it after every ledger write and
every order status change: a placed order or stock back above the point closes it, and a
cancelled order on a still-low item opens a new one. A placed order past its expected date and not fully received
opens a **late order task** (#2757, `syncLateOrderTasks`), linked to its supplier, closed when it
is received, closed short or cancelled. The restock view links each row to its
task. The dashboard's low-stock list is gone; the task is the reminder.

`/staff/inventory/spend` reports purchase spend over a window (default: the
current calendar year), per category via `spendByCategory()` and per supplier via
`spendBySource()`. **Donations and
grants are excluded** — a gift is not spend, and counting one would overstate the
budget by exactly what was given. The gifts-in-kind disclosure has no query or
screen: ASU 2020-07 binds the financial statements rather than the organisation,
and CMC has never been asked for a GAAP statement. The fields it needs
(`acquisition.monetized`, line values, category) are captured.

### Acquisitions

`/staff/inventory/acquisitions` is what arrived, from whom, and for how much;
`/staff/inventory/acquisitions/[id]` is one of them. Receiving has written these
rows since Phase 1, but nothing read them back until this existed — and that gap
is why several columns sat permanently empty in production. A Form 8283 is signed
weeks after a gift walks in, so capturing it only at the door captured it never.

- `acknowledgeForm8283()` sets `acknowledgedAt` / `appraisalRef`. **This is the
  switch that arms Form 8282** — see below.
- `updateAcquisition()` amends the rest, including `fairValueCents` and
  `monetized`, the flag that splits the ASU 2020-07 disclosure into monetized and
  utilized gifts.
- **The lines are read-only.** They have already emitted their `receive`
  movements; rewriting a quantity would put the ledger and the paperwork into
  permanent disagreement. A miscount is an `adjust` movement, like every other
  stock error.

**Reimbursement.** `paidByUserId` records who fronted the money — distinct from
`recordedByUserId` (who typed the row in) and `donorUserId` (who gave the goods),
because a volunteer who _buys_ strings is owed for them and one who _donates_
strings is not. `markReimbursed()` stamps `reimbursedAt`, and is idempotent by
intent: re-marking keeps the original date rather than moving it, so a double
click cannot falsify when somebody was actually paid. The app moves no money; it
records that a person did, the same shape as `resolveForm8282`. Receipts attach
through the shared media layer under a `receipt` slot on `attachableType:
'acquisition'` — no table of their own.

Both queries are covered by `src/lib/server/inventory/reports.spec.ts`, which
runs them against a real in-memory SQLite rather than a mocked `db` — a mock
returns whatever the test told it to and cannot catch a wrong `GROUP BY`.

### Attached resources and damage reports

Documentation hangs off the **catalog entry** — the manual for a K12.2 is the
manual for all four — and evidence hangs off the **unit**. Both go through the
shared media layer (`media` + `media_attachment`, #289) rather than a table of
this module's own: `attachableTypes` gained `inventory_item` and
`inventory_asset`, `mediaSlots` gained `manual` and `damage`.

Tutorials are `help_article` rows joined by `inventory_item_article`, not prose
of their own — help articles already carry publish state, `minRole`, a category
and a sync path. The member view filters to published, so a draft imported by
`help:sync` cannot leak to whoever scanned the amp.

A damage report is a **`work_request` row**: `reportDamage()` in
`resources-service.ts` calls `raiseFlag()`, which records the note, the reporter and
whether the unit is still usable, and takes an in-service unit out of service only when
the reporter says it is not. A second report on the same unit is a second row — three
people noticing one crackle is the signal.

A new report goes straight to a task (#2756, `sendToRepair`): the open task already linked to
its unit, else a new **repair task** linked to the unit. A building problem opens its own
task with no unit. Every untriaged report on the unit goes with it.

Staff see them in Gear's Reported problems tab, `/staff/inventory/problems` (#1840), behind
`inventory.manageAssets`, open reports first: dismiss, or move to another work order — an open
one on the same unit or a new one — and every other untriaged report on that unit goes with it
(`sendToWorkOrder`). Dismissing a report leaves its task to staff. Marking the task done closes every report attached to it
(`resolveWorkOrder` → `resolveFlagsForWorkOrder`), and nothing else does: a shift on the task
ending leaves its reports open, and the task waits on the Schedule's ended-shifts list
(#2518). The "close reports on completion" option and its listener are gone.

Each kind of app-opened task waits on a committee position set on its module's settings page
(#2940): repair, restock, late order and Form 8282 on `/staff/inventory/settings`
(`inventory.*PositionId`), lapsing insurance on `/staff/contacts/settings`
(`contractor.insurancePositionId`), unmatched door payments on `/staff/system/transactions/settings`
(`finance.doorPaymentPositionId`). The task takes the position and its committee
(`work_order.position_id`, `group_id`), so its holders see it under "Your tasks" and hear about it.
A position on a deleted committee, or none, leaves the task unassigned on the Tasks page.
`sourcePosition` reads the settings through a full `Record<TaskSource, …>`, so a new kind needs
one. `work_order.source` and `source_id` record which record opened a task, and
`uq_work_order_open_source` keeps one open per record. The daily `/api/cron/open-tasks` sweep
runs the same rules over every record, which also covered records that predate #2756 and #2757.

**Where it breaks** — a report appears to do nothing: check the form validated.
A select's empty option submits `''`, which `z.enum([...]).optional()` rejects,
and a remote `form()` that fails validation runs no handler at all.

### Contractors: paid repairs and building work

- Not `purchase_order` for contractor work, because its lines name a catalog item and
  receiving records an acquisition (#2562).
- Not `acquisition`, because an acquisition means goods entered stock. Contractor spend is
  reported beside equipment spend (#2562).
- Not the name `vendor`, because it means a market vendor (#2562).

A contractor is somebody the collective pays: an `organization` holding the `contractor` role
(#2622), with a `contractor_detail` row for trade, licence and `insurance_expires_at`, a bare date
where null means no certificate is on file (`listLapsingInsurance` leaves those out). The person to
call is a `contact` at the organization. A contractor is archived, never deleted. A
`contractor_job` is one contractor's engagement on a work order, which holds the title, the unit
and the project. `createJob` refuses an organization that does not hold the role. Staff work them in Contacts with the contractor role (`/staff/contacts?role=contractor`, which
also shows lapsing insurance and overdue jobs and adds a contractor with its trade) and on each
contractor's Contacts page (#2764); jobs are the Tasks table's contractor filter. A certificate
lapsing within 30 days opens one task linked to the contractor and due on the expiry
(`syncInsuranceTasks`, #2757); saving a later date closes it.

`contractor/contractor-job-service.ts` moves an engagement `asked → booked → completed`, or ends
it `declined`, `no_show` or `cancelled`. Custody goes through `setAssetStatus`, the one writer of
the stock ledger:

- `scheduleJob` takes the work order's unit to `maintenance` only when it is `in_service`, so a
  unit on loan or already out is not touched twice.
- `completeJob` brings the unit back only while it is still in `maintenance` and
  `returnToService` is not false. It writes the cost to the ledger, resolves the work order and
  updates the unit in one `db.batch`. A donated job carries `fair_value_cents` and no cost.
- `cancelJob`, `declineJob` and `markJobNoShow` leave the unit where it is, because it is still
  broken. `reopenJob` is admin-only (`contractor.reopen`) and takes a reason.

Late is derived: `booked` with `expected_back_at` in the past. `contractorSpend` counts completed
jobs by `completed_at`, apart from equipment spend. The invoice is a reference string, not a file.

### The donation wishlist

`/contribute` shows **What We Need**: `getPublicWishlist` (unguarded, in
`inventory.remote.ts`) → `getDonationWishlist()` in `wishlist-service.ts`, which
projects `listPlannedGear()` (`planned` only — `in_progress` is already being
got) and `listLowStock()` (minus anything an open order already covers). Names
only, because the page is public. Staff maintain it by doing what they already
do: marking a gear suggestion planned, and setting reorder points.

A signed-in member can claim an entry (`pledgeWishlistItem` → `pledge-service.ts`,
a `wishlist_pledge` row). It holds for 30 days; an open row past `expiresAt`
simply stops counting, with no sweep. Other viewers see only "someone is
bringing this"; the pledger sees their own and can release it. Intake lists open
pledges, and `recordIntake` closes them: every pledge on the linked gear
request, and supply pledges by the named donor on a donation carrying the item.

A non-member claims with a name and email instead (`pledgeWishlistAsGuest`,
Turnstile plus five a day per address). That writes a `pending` row, which holds
nothing, and emails a link to `/contribute/pledge/[token]`. Only the token's
SHA-256 is stored. Confirming within 24 hours opens the pledge for the same 30
days, unless someone else confirmed first. A guest's name is as private as a
member's. It has no release. A guest's gear pledge closes when intake links the
request; a supply pledge has no donor account to match, so it closes on expiry.

### Form 8282

Disposing of donated property within three years of receipt can oblige the
collective to file IRS Form 8282 within 125 days, with a copy to the donor.
`src/lib/server/inventory/form-8282.ts` holds the rule as a pure function with
`now` injected; `listForm8282Obligations()` narrows candidates in SQL (donated,
disposed, unresolved) and applies the window in JS so the rule lives in one
place.

It surfaces on the unit's page when it is retired and on the Acquisitions list's
Form 8282 filter (`/staff/inventory/acquisitions?show=form-8282`) thereafter. Resolving it writes
`form8282ResolvedAt` plus a free-text `form8282Note`, which covers both "filed"
and "no filing was due, because…".

Each obligation also opens one task linked to the unit and due with the form (#2757,
`syncForm8282Tasks`), after a retirement, a reopen, a signed 8283 and the daily sweep.
`resolveForm8282` closes it; closing the task by hand records nothing.

**Where it breaks** — nothing appears when expected, in order of likelihood:

- **No Form 8283 is recorded against the acquisition.** This is the usual answer
  and it is usually correct: an unsigned gift is not "charitable deduction
  property" and owes nothing. Sign it on the acquisition page if one really was
  signed. Until #302's follow-up there was no way to record it at all, so every
  disposal landed in the `noFormOnRecord` count and the page always read zero.
- The asset carries no `acquisitionId`, or its acquisition is not a donation. A
  unit created directly rather than through receiving has no acquisition, so the
  system cannot know it was a gift.

### Scanning a tag

`/a/[tag]` renders nothing. Its `+page.server.ts` resolves the tag and hands the
routing decision to `entityHref` — the same policy the identity chips use — so
staff get `/staff/inventory/assets/[id]` and a member gets
`/member/equipment/assets/[id]`. A signed-out scan has no public arm to land on,
so it redirects to `/login?redirect=…` rather than 404ing. A `load` rather than
a remote function because it is navigation, not data: a phone camera should get a
302 off the server, not a blank page that redirects after hydration.

**Staff scan in the app**, through `BarcodeScanner` (`barcode-detector`, ZXing
via wasm, imported dynamically so the module stays out of the SSR graph). It
appears at tag binding, the inventory search and loan checkout — always _beside_
the field it fills, never instead of it, since a USB barcode wedge already types
into those fields and every camera failure has to degrade to typing.

`parseScan()` in `src/lib/utils/scan.ts` decides what came back: a tag QR carries
the whole `/a/{tag}` URL (that is what makes a phone camera resolve it), while a
consumable's own barcode is a bare GTIN. The two read different columns, so
guessing wrong looks up the wrong record. A digit run that is not a GTIN length
comes back as unknown rather than assumed — it is far likelier to be a serial
number.

### Data touched

`inventory_item`, `inventory_asset`, `stock_movement`, `inventory_loan`,
`acquisition`, `acquisition_line`, `inventory_location` (a tree through
`parentId`), `equipment_category`
(unchanged), `media` + `media_attachment` (manuals, damage photos, receipts),
`creditTransaction` (equipment credit spends).

### Where it breaks

- **"Only N available"** → for a serialized item, availability is the count of
  units with `status='in_service'`, not the ledger sum: an amp in `maintenance`
  is on hand and unavailable. For bulk it is on-hand minus quantities held by
  `scheduled` loans.
- **On-hand looks wrong** → read `stock_movement` for the item. It is the whole
  answer; there is no cached figure that could be stale.
- **A serialized item's on-hand disagrees with its unit count** → that invariant
  should hold. A mismatch means something wrote a movement without an asset, or
  an asset without its `receive`.
- **"Tag is already bound"** → `AssetTagTakenError`; another unit wears it.
  Rebinding _that_ unit is the fix, not renumbering this one.
- **Charge looks wrong** → recompute with `calculateLoanCharge()`'s inputs: days
  borrowed, tier, sustaining status at return time. Days are `Math.ceil`'d, so a
  loan out for a whole number of days plus a minute bills the next day.
- **A checkout submit appears to do nothing** → `scheduleLoanSchema` and
  `checkoutLoanSchema` validate `itemId` / `assetId` with `z.uuid()`, and both
  arrive as hidden inputs. A non-UUID id fails validation with nowhere to render
  the error, so the form silently goes nowhere.

---

## 7. Marketing campaigns

### The story

Staff compose email campaigns, pick audiences (rule-based or manual lists of subscribers),
and either send immediately or schedule. A frequent cron sweeps for due campaigns and sends
them through Postmark's **broadcast** message stream (separate from transactional mail, so
newsletter complaints can't hurt receipt deliverability). Every recipient gets a signed
unsubscribe link.

A `subscriber` is an email address, not an account. `subscriber.userId` links it to a member
when one matches. An audience is either a staff-kept static list or a built-in: a row whose
`systemKey` names a code-defined predicate in `marketing/system-audience-defs.ts`, resolved
against member accounts at send time. Staff cannot create or edit built-ins. An audience with
`allowOptIn` appears on the public `/subscribe` pages and in the member's account
subscriptions.

Opting out works at two levels. The unsubscribe link sets `audience_member.unsubscribedAt` for
the one audience its token names. The page then offers "unsubscribe from all", which sets
`subscriber.suppressedAt` with reason `unsubscribe` and excludes the address from every
campaign. Opting in again clears that reason; `bounce` and `complaint` suppressions stay. The
RFC 8058 one-click POST to the same URL only ever leaves the named audience.

### Code path

- **Compose/schedule:** `staff/marketing` UI → `marketing.remote.ts` →
  `campaign-service.ts`: `createCampaign()`, `scheduleCampaign(id, when)`, `sendNow(id)`.
  Status is derived, not stored: `deriveCampaignStatus()` maps
  (`scheduledFor`, `sentAt`) → `draft | scheduled | sending | sent`.
- **Audiences:** `audience-service.ts` + `subscriber-service.ts`;
  `getRecipientsForCampaign()` resolves and dedupes recipients at send time. A recipient in
  several targeted audiences keeps the lowest-sorted audience id, so the audience their
  unsubscribe token names does not depend on row order.
- **The send:** cron `send-campaigns` (`src/routes/api/cron/send-campaigns/+server.ts`) →
  `processDueCampaigns()` → `executeSend(campaignId)` — claims the campaign and queues one
  `campaign_send` row and one outbox row per recipient (#2971). The outbox's
  `campaign-delivery.ts` renders each copy into the campaign layout, a hand-maintained TS
  constant in `marketing/campaign-layout.ts` kept identical to the Postmark-hosted
  transactional layout, and sends it on the broadcast stream; see
  [outbox.md](../architecture/outbox.md).
- **Unsubscribe:** `/unsubscribe` route under `(public)`, links signed with
  `MARKETING_UNSUBSCRIBE_SECRET` (see `marketing/unsubscribe` service code).

### Where it breaks

- **Scheduled campaign never sent** → the cron isn't running.
  `processDueCampaigns()` picks up anything with `scheduledFor <= now` and
  `sentAt IS NULL`, so a late cron still sends (late).
- **Broken layout** → `marketing/campaign-layout.ts` is a plain source file, not generated;
  the bug is in that file directly, not in a build step.

---

## 8. Support inbox

### The story

Inbound email (to the support address), contact-form submissions, and SMS all land in a
unified staff inbox as threaded conversations. Staff reply from the app; replies go out
through Postmark (email) or Twilio (SMS). Every inbound message notifies all staff. Behind
the retired `staffInbox` feature flag, which never guarded anything. (A Meta/Messenger handler exists but the Meta integration is
not provisioned.)

Contact-form ('web') threads reply **by email** — the submitter gave us their address, and
the reply carries a plus-addressed `Reply-To` so their response threads back into the same
conversation. The thread stays `channel: 'web'`; that provenance is what the staff UI shows,
and re-labelling it `email` would let unrelated mail from the same address merge into it.

Follow-up work on a conversation is a task (#2758). The details strip carries the thread's
Related tasks card; its New task links the task to the thread (`work_order_link.inbox_thread_id`)
and to the person or organization the thread is filed to, for a viewer with `contact.read`. The
thread and the task keep their own status: resolving one leaves the other open.

### Code path

- **Inbound email:** Postmark inbound webhook → `src/routes/api/inbox/postmark/+server.ts`
  (authenticated with `POSTMARK_INBOUND_TOKEN`) → `handlePostmarkInbound()` in
  `src/lib/server/inbox/inbound-handlers.ts`.
- **Inbound SMS:** Twilio webhook → `worker.js` (`admitTwilioInbound`, past Kit's CSRF check) →
  `src/routes/api/inbox/twilio/+server.ts` (verifies the signature) → `handleTwilioInbound()`.
- **Contact form:** the public `/contact` page also funnels in via `handleContactForm()`,
  which additionally emits `contact.form_submitted` → an alert email to `STAFF_CONTACT_EMAIL`,
  or to `BOOKING_CONTACT_EMAIL` when the subject is "Performance Inquiry". Both carry the
  thread's signed `Reply-To`, so a reply from either inbox is relayed and recorded.
- All three thread the message via `thread-service.ts` / `message-service.ts` (match on
  sender address/number, else create a thread) and emit `inbox.message_received` — the
  listener in `events/register-listeners.ts` notifies every staff user, linking to
  `/staff/inbox/<threadId>`.
- **Replies:** `staff/inbox` UI → `inbox.remote.ts` → outbound via the channel's client
  (`notification/email/postmark-client.ts` or `inbox/twilio-client.ts`), recorded with an
  `inbox.message_sent` event.
- **Reply round trip (email + web):** `channel-dispatcher.ts` attaches a `Reply-To` built by
  `inbox/reply-address.ts` (`reply+<threadId>.<hmac>@…`). The contact's response reaches
  Postmark Inbound, which parses the part after the `+` into `MailboxHash`;
  `handlePostmarkInbound()` verifies the signature and appends to that exact thread,
  reopening it if it was resolved. No hash → find-or-create by sender address, but only when
  the `email` channel is enabled.

### Where it breaks

- **Inbound mail not appearing** → check the Postmark server's inbound webhook URL and
  token, then Sentry. Same for Twilio's messaging webhook config. With no `TWILIO_AUTH_TOKEN`
  set, a signed Twilio post is refused with a 403, the same answer as a wrong signature.
- **Staff not notified** → the notification dispatcher respects per-user preferences
  (`notification/preference-service.ts`); check the staff user's settings before suspecting
  the listener.
- **Outbound SMS failing** → `TWILIO_PHONE_NUMBER` is intentionally unset until
  provisioned (see the comment in `wrangler.toml`).
- **A contact's reply started a new thread instead of continuing theirs** → check the
  message's `channelMetadata.unresolvedMailboxHash`. Present means the address survived but
  the signature failed (usually `INBOX_REPLY_SECRET` / `POSTMARK_SERVER_TOKEN` changed since
  the reply went out); absent means the `+hash` never made it back, so check the MX record
  and Postmark's inbound activity view.
- **Replies going to the wrong place** → `INBOX_REPLY_ADDRESS` unset silently degrades to
  `Reply-To: STAFF_CONTACT_EMAIL`. That's the intended pre-MX state, not a bug.

---

## 9. The gig guide and community listings

- Not a pre-approval queue for every listing, because a queue nobody works is worse than a
  listing nobody reported (#2553).
- Not `cancelled` for a rejected submission, because `cancelled` is a public, terminal fact that
  the show was called off, and `cancel()` releases rooms, voids tickets and emails holders
  (#2553).
- Not cancelled shows dropped from the guide, because their pages would 404 and anyone with a
  shared link would learn nothing (#2553).
- Not a total listing cap per member, because a published listing costs staff nothing and a cap
  would stop a promoter with fifteen real shows (#2553).
- Not an account required for every lineup credit, because most acts on a bill have none
  (#2553).
- Not a credited band editing or cancelling the gig, because cancelling deletes the poster and
  two bands editing `startsAt` is last writer wins (#2553).
- Not an upheld report on an imported listing charged to the staffer who added the feed,
  because that staffer chose a venue, not the show (#1459).
- Not a visibility check per page, because remote functions bypass page loads. The check is in
  the service read and the remote (#2662).
- Not members listings on the public guide when signed in, because the guide is the public's.
  A member's wider view is the member events page (#2662).
- Not a performers field on the member event form. Staff credit acts on a community listing
  from the staff bill editor, and existing credits stay (#3262).

### The story

`/events` is one gig guide across three layers, and the layer an event belongs to is a
single column: `event.source` is `cmc` (staff-created), `band` (published by a band admin
from the band panel), or `community` (authored by any signed-in member for a show at
another venue). Nothing else about the row changes between layers — the same table, the
same detail page, the same poster.

`event.kind` answers a different question, and the two are easy to confuse: `source` is
whose listing it is, `kind` is what the thing _is_ — `show`, `work_party`, `meeting` or
`class`. Everything on the guide is a listing; only some of it is a show. Work parties and
monthly deep cleans get listings because they need advertising as much as a gig does, and
the moment they exist `source = 'cmc'` stops being a usable stand-in for "this is a show".
So the three surfaces that mean shows rather than listings — `listUpcoming()` behind the
homepage posters, `getShowTonight()`, and `listPast()` — filter on `kind` as well. The
public guide deliberately does not, which is what keeps the work party advertised. A
recurring series inherits `kind` from its prototype, so a monthly deep clean does not
generate twelve shows. A club's or committee's session (`source = 'group'`) is always a
`meeting`; `createGroupEvent` writes it, and `scripts/group-listing-kind.spec.ts` fails any
other `source = 'group'` insert that leaves `kind` to the column default.

A listing has no visibility setting: every listing is public, and only its status (draft, in
review, published, cancelled) hides it. Not members-only or group-only listings, because no
listing needed them (#3266). The month poster prints a club's meeting and leaves out a
committee's, which keeps club sessions on it (#2605). Not satori for every poster size, because
each aspect ratio needs a hand-measured fit and a print-size PNG is heavy for a Worker. Not
satori kept for the social PNG either, because two layouts of one poster drift (#2605).

Who may publish differs by layer, and that is the whole moderation model. CMC events are
staff work; band events are gated to band admins; community listings publish **directly**,
with no queue, until a report against that member is upheld — after which their later
listings go to review first. Publishing is reactive-moderated, not pre-approved, because a
queue nobody works is worse than a listing nobody reported.

Separately, an event credits the acts on the bill. `event.bandId` is **ownership** — whose
panel it lives in and who may edit it — and `event_band` is **attribution**, who actually
played. A credited band is a plain text credit until it confirms, so nobody can put a band
on a bill and have it appear on that band's own profile without their say-so.

### Code path

- **The guide:** `(public)/events` → `calendar.remote.ts`: `getPublicGigGuide({from, offset})`
  for the poster-forward list and `getPublicCalendar({month})` for the mini-calendar
  date-jumper. Both read across all three sources; `idx_event_source` on
  (`source`, `status`, `startsAt`) is the index they are written for.
- **Member authoring:** the Add a show modal on `/member/events`, then `/member/events/[id]/manage` →
  `community-events.remote.ts` → `event/community-event-service.ts`:
  `createCommunityEvent()` (always a draft), `updateCommunityEvent()`, then either
  `publishCommunityEvent()` — which checks standing and routes to `visible` or a pending
  submission — or `withdrawCommunityEvent()` / `deleteCommunityEventDraft()`.
  `checkForDuplicate()` runs before create so two people announcing the same show notice
  each other.
- **Staff review of submissions:** `getPendingSubmissions()` / `countPendingSubmissions()`
  feed the queue; `approveSubmission()` and `rejectSubmission()` decide. A rejected listing
  stays editable and republishable — that is deliberate, and `listRejectedForUser()` is how
  the author finds it again.
- **Lineups:** `event-service.ts`: `setEventLineup()` writes `event_band` rows,
  `getEventLineup()` / `getEventLineups()` read them (the plural batches, for lists),
  `listBandLineupInvites()` is the band panel's invite inbox, and
  `confirmLineupSlot()` / `declineLineupSlot()` are the band's only two answers.
- **Moderation:** `flags.remote.ts`: `submitEventReport()` files against `entityType:
'event'`; upholding in `/staff/flags/[id]` can `unpublishWithNotice()` in the same step,
  which notifies every band on the bill rather than only the owner.
- **Cancelled stays listed:** the guide and the feeds read `publicEventStatuses`
  (`published`, `cancelled`), so a cancelled show stays on `/events`, marked, until its date
  passes. The homepage posters and the mini-calendar dots read published only.
- **Deleting:** `remove()` in `event-service.ts`, from `/staff/events/[id]`, is for a row that
  should never have existed. It refuses once the event has any ticket, in any status, with
  `EventHasTicketsError`. It cancels the linked reservation rather than orphaning it, detaches the
  poster and deletes the event's `content_flag` rows; `event_band` and `event_rsvp` cascade.
- **Syndication:** `/events/calendar.ics` is the guide as an iCalendar subscription, from 30 days
  back to a year ahead so a client keeps last week's show, and `/events/feed.xml` is RSS over the
  next 100 listings. Both read the public statuses above.
- **Partner imports:** `calendar_source` is one partner venue's iCalendar feed, added, paused or
  fetched now from `/staff/venues/[id]`. The daily `/api/cron/import-partner-calendars` runs
  `runPartnerImports` in `event/partner-import-service.ts`: a 15-second fetch capped at 2 MB, then
  `parseFeed` (`ical.js`) keeps timed events from today to a year ahead and expands recurrences.
  Rows are upserted on `(importSourceId, importUid)` as `source = 'community'` listings at the
  feed's venue, authored by the staffer who added the feed. A run overwrites an imported row only
  while it is `published` or `cancelled`, skips a new show already listed at that venue on that
  local day, and leaves a show that left the feed alone. A fetch failure is written to
  `lastError`.
- **Access answers:** `venue` carries `stepFreeEntry`, `accessibleRestroom` and `seating`, each
  `yes`, `no` or `unknown` (the default), set in the venue's edit form on `/staff/venues/[id]`.
  `getVenueAccess()` in `venue/venue-service.ts` drops the unknown ones, and the public and member
  event pages show what is left as one line in the event facts. A listing at a venue nobody has
  checked, or with no venue, shows no access line.
- **Recaps:** once an event has started and is not cancelled, `uploadEventPhotos`
  (`event-photos.remote.ts`) attaches photos to the listing's `gallery` slot through
  `event/event-photo-service.ts`, at most 10 per upload and 60 per event. The uploader holds
  `event.uploadRecap` everywhere, or for that one show through a volunteer-role grant
  (`recapUploadAccess` in `event/recap-access.ts`). `saveEventRecapText` writes `recapText` for
  `event.manage`, or for that show's photographer, who gets the field beside the uploader on the
  public event page. Captions, alt text and removal need `event.manage`. Removing a photo detaches it, and the media sweep reclaims the
  object. `/events/[id]#photos` shows the gallery, and `listRecentRecaps` feeds the Recent recaps
  strip on `/events`.

### Data touched

`event_listing` (`source`, `status`, `startsAt`, `bandId`, `submittedByUserId`, `importSourceId`,
`importUid`, `recapText`), `event_band`, `content_flag`, `member_standing` (scope
`community_event`), `calendar_source`, `media_attachment` (slot `gallery`).

### Where it breaks

- **A listing published straight through when you expected review** → check
  `member_standing` for that user at scope `community_event`. Absence of a row is good
  standing, which is the overwhelmingly common case and the default every reader assumes.
- **A band's gig is missing from its profile** → the `event_band` row is probably still
  unconfirmed. An unconfirmed credit renders as text on the event and appears nowhere on
  the band.
- **A cancelled event vanished instead of showing as cancelled** → cancelled events are
  meant to stay on the guide until their date passes, so anyone who already had the date
  finds out. Deleting is the wrong verb; check whether the caller cancelled or deleted.

---

## 10. Messaging: portal threads, direct messages and band enquiries

Features that reach a group of people (a roster, an event's attendees, a committee) use email.
Chat gets fixes for crashes and data loss only; existing band and group chat stays.

- Not new chat features, nor `directMessages` switched on, because chat is a large surface to
  maintain (#2065).
- Not a separate member messaging feature, because staff would work two queues (#204).
- Not `getThread()` for members, because it returns staff-only notes (#204).
- Not live push, because the SSE registry is per isolate on Workers. The notification bell
  covers a reply that arrives while the page is open (#204).
- Not a helpful error per direct-message refusal, because a sender who can tell them apart can
  tell a decline from an unopened request (#213).
- Not the message quoted in email, because decline, block and report cannot reach an email
  already sent (#213).
- Not enquiry participant rows written at send time, because later band admins would never see
  the thread and former members would keep it (#487).
- Not snooze, assignment, notes and tags on band enquiries, because a four-person act is not a
  work queue (#487).

### The story

`/member/messages` shows a member every conversation they are in — with staff, and with
other members — as one list. It is one list because both kinds are participant-based:
`inbox_participant` scales from one signed-in party (a portal thread, where the other side
is "staff" collectively) to two (a direct message). The transport is the same staff inbox
described in §8; member↔staff threads land there as `channel: 'portal'` and staff answer
them with the tools they already use.

Direct messages are almost entirely a safety layer on top of that transport. A first
message is a **request**: one message, no notification, and no signal back to the sender
about what happened to it. A decline, a block, messaging switched off, and simply not
opening it are all indistinguishable from the outside — which is the point, because a
visible decline is one people hesitate to make.

A band's booking enquiries run on the same tables. The contact form on a band's public profile
opens a `channel: 'band'` thread owned by `inbox_thread.group_id`, and the band's owner and
admins answer it at `/band/[slug]/messages`. Neither side sees the other's address.

### Code path

- **The list:** `/member/messages` → `direct-messages.remote.ts`: `getMyMessages()` →
  `inbox/direct-service.ts`: `listMemberConversations()`, which returns both kinds from a
  single query.
- **Portal threads:** `inbox.remote.ts`: `startConversation()` → `inbox/portal-service.ts`:
  `startPortalConversation()`, `replyToPortalThread()`, `markPortalThreadRead()`. Staff
  answer from `/staff/inbox` exactly as in §8. A member holds at most
  `MAX_OPEN_PORTAL_THREADS` open or snoozed threads. A resolved thread is read-only to the
  member, and a member reply to a snoozed one reopens it. `portal-service.ts` never reads
  `inbox_note`, which is why it exists instead of reusing `getThread()`.
- **Portal delivery:** `dispatchReply()` sends nothing for `portal`; the stored message is the
  delivery. The `inbox.message_sent` listener sends `portal_message_reply` to the participant.
- **Starting a DM:** `startDirectConversation()` → `direct-service.ts:startDirectThread()`.
  Every rejection except one comes back as a plain success — the exception is a member whose
  own standing forbids it, who is entitled to know and to read the staff reason.
- **Consent:** `acceptDirectRequest()` / `declineDirectRequest()` →
  `acceptDirectThread()` / `declineDirectThread()`. Declining closes the thread **and**
  blocks the sender, silently.
- **Blocks:** `moderation/moderation-service.ts`: `blockUser()`, `unblockUser()`,
  `isBlockedEitherWay()` — one row covers both directions, and it is enforced on send,
  reply and accept but deliberately **not** on read, since the person who blocked still
  needs the conversation in order to report it.
- **Member switch:** `user.acceptsDirectMessages` via `setAcceptsDirectMessages()`, surfaced
  on `/member/account`. This is the member's own preference and is not `member_standing`.
- **Reporting:** `reportDirectThread()` verifies participation before filing, because filing
  the flag is what makes a private conversation readable by staff.
- **Limits:** `MAX_PENDING_SENT_REQUESTS` caps unanswered requests a member has sent, and
  `MAX_UNRESOLVED_REPORTS` caps their reports waiting in the staff queue. Both are counted
  in the database and fall as the other side acts.
- **Staff visibility:** `staffVisibleThread` in `inbox/thread-service.ts` hides every
  channel in `PRIVATE_CHANNELS` (`direct`, `band`, `group`) from staff lists, counts and
  search unless the thread has a pending flag. `getThread()` refuses those channels outright.
- **DM email:** a notification type with `emailOmitsUserContent` has its quote and preview
  stripped in `notification/email/normalize-model.ts`, so DM emails never carry the
  message. `handlePostmarkInbound()` drops any inbound email aimed at a `direct` thread.
  DM rows use `inbox_message.direction = 'peer'`, so the email reply chain, built from
  `inbound` rows, skips them.
- **Band enquiries:** `band-contact.remote.ts:submitBandContactForm()` →
  `inbox/band-service.ts:handleBandEnquiry()`, which always opens a new thread. A band
  thread has no `inbox_participant` rows; readers come from the roster at read time, and
  `inbox_group_read` holds each reader's cursor. `band-messages.remote.ts` guards with
  `requireGroupRole(…, 'admin')`, and its mutations resolve the band from the thread
  (`bandOfThread()`), never from the slug. Replies go out through `dispatchBandReply()` in
  `inbox/channel-dispatcher.ts` as "<Band> via CorvMC". The Postmark relay that turns a
  staffer's emailed reply into an outbound message skips band threads.
- **Enquiry notifications:** `band_enquiry_received` goes to the band's owner and admins.
  The old `band_site_contact` email goes only to a press-kit or profile booking address
  that matches no owner or admin. `band/enquiry-destination.ts:enquiryDestination()` picks
  that address (the press kit's booking contact, else the profile email), and the profile
  editor shows its answer read-only with a link to the booking contact.

### Data touched

`inbox_thread` (including `group_id`), `inbox_message`, `inbox_participant`,
`inbox_group_read`, `user_block`, `user.acceptsDirectMessages`, `member_standing` (scope
`messaging`), `content_flag`.

### Where it breaks

- **A message "sent" but never arrived** → usually working as designed. Check
  `user_block` both ways, `acceptsDirectMessages`, and `member_standing` at scope
  `messaging` before suspecting delivery.
- **Requests not showing in the nav badge** → they never do. An unconsented message must not
  follow anyone around the site; the count renders on the Messages page only.
- **A staff reply reads as anonymous** → the staff inbox orients bubbles by `outbound`
  rather than by author, so a colleague's reply reads as the organisation's. That is
  deliberate and pinned from both sides by `ThreadTimeline.svelte.spec.ts` — do not flip
  the axis to "fix" it. The member inbox passes `viewerUserId` and orients by author.
  `EnquiryThread.svelte` omits it, so a bandmate's reply to a booker reads as the band's.

---

## 11. Moderation: reports, standing, and the suggestion board

- Not a single global standing per member, because one bad listing would cost a member the
  suggestion board too (#224).
- Not a status type per scope, because it cannot be one SQLite text column and every query
  would turn scope-conditional (#224).
- Not `requiresReview` beside `status`, because two columns would encode one ladder (#224).
- Not the event rule for suggestions (a report moves nothing until staff act), because abuse
  would stay up on a small board (#212).
- Not a dismissal that leaves the post down, because every member would hold a permanent
  takedown button (#212).
- Not one field for status and visibility, because a member could not tell a decision from a
  disappearance (#212).
- Not every suggestion edit sent to staff, because it adds staff work for a typo fixed in the
  first minutes. Not edits that reset the vote count, because fixing a typo would cost a
  popular suggestion its votes (#212).
- Not an appeal as an inbox thread, because a thread has no outcome, cannot be queried for
  unanswered appeals, and cannot trigger the restore (#578).
- Not the consequence lifted while an appeal waits, because anyone restricted could lift it by
  filing (#578).
- Not a soft warning the resolving staffer clicks through, because it leaves the self-review
  rule to habit (#578).
- Not a `/staff/appeals` page, because the appeal renders under the report it contests (#578).
- Not a ban flag beside `deletedAt`, because every `deletedAt` reader would have to learn it
  (#2552).
- Not a removal kind for self-deletion, because it has no report to appeal (#2552).
- Not an appeal through a session, because a removed member cannot sign in (#2552).
- Not a lapsed subscription re-created on lift, because a lapsed membership needs the member's
  own checkout (#2552).

### The story

One report queue covers everything members write: profiles, bands, event listings,
suggestions, and reported conversations. A staffer either **dismisses** — which costs the
reported member nothing at all — or **upholds**, which is the only action that moderates
anything.

Upholding produces two independent decisions: what happens to the post, and what happens to
the person. The second is `member_standing`, keyed on (`userId`, `scope`) rather than on
`userId` alone, so an upheld report about a gig listing does not put someone on probation
for suggestions. **Absence of a row means good standing** — that is the common case and the
default every reader is built around — and lifting writes `status: 'none'` rather than
deleting, so "we looked at this and cleared it" stays distinguishable from "this never came
up."

The suggestion board is the same machinery applied to a different surface: reporting a
suggestion pulls it off the board pending review, and an upheld report puts the author's
later suggestions through review first.

A suggestion carries two independent fields. `status` is what staff decided about the idea.
`visibility` is whether it is on the board: `visible`, `pending_review` (posted by a member on
review, never yet public), `under_review` (pulled by a report) or `hidden`. The board shows
`visible` only. One pending report is enough to pull a post (`SUGGESTION_FLAGS_TO_WITHHOLD`),
and dismissing the report puts it back.

Every moderation action is an upheld report. A staffer acting on their own files a
`staff_action` report (`content_flag.origin`), resolved as they file it, so the member can
appeal it like any other. An appeal makes two separate decisions, one about the content and
one about the standing. Nothing changes while an appeal waits.

Enforcement hides; it never destroys a member's work. A takedown that must kill a public URL
moves the bytes rather than deleting them: unpublishing an event copies its poster to the
private bucket, and a granted appeal copies it back (`event-service.ts`). Before writing a
delete on an enforcement path, check whether making the thing unreachable is enough.

Removing a member's access is a suspension, which has a term, or a ban, which lasts until staff
lift it. `user.deletedAt` enforces both, and an `account_removal` row records each: who, why,
the upheld report it rests on, and what the deactivation cancelled. A suspension cancels only
bookings that start in its term, pauses billing instead of cancelling it, and lifts itself when
the term ends. A ban also puts the member's address on the email blocklist, which refuses it at
sign-up. The blocklist is never read at sign-in, so it cannot lock out an existing member.

The removal email carries a signed link to `/removed/[token]`, which works without a session.
The page shows the notice, never the staff reason, and takes one appeal against the removal's
report. Granting it on `/staff/flags/[id]` lifts the removal; a suspension that lapsed while the
appeal waited can still be granted.

### Code path

- **Filing:** `flags.remote.ts`: `submitFlag()` for profiles and listings (narrowed to
  `memberReportableEntityTypes`, **not** the full `flagEntityTypes`),
  `submitEventReport()` for events, `suggestions.remote.ts:flagSuggestion()` for
  suggestions, and `direct-messages.remote.ts:reportDirectThread()` for conversations. The
  last two have their own remotes because reporting them has side effects — a suggestion
  comes down, a conversation becomes readable — that a generic id-taking form must not grant.
- **The queue:** `/staff/flags` → `getFlagsQueue(filters)` → `flag/flag-service.ts:listFlags()`;
  `/staff/flags/[id]` → `getFlagDetail()` → `getFlag()` plus `getFlaggedDirectThread()`
  when the target is a conversation.
- **Resolving:** `resolveFlag({resolution, notes, unpublishEvent})` →
  `flag-service.ts:resolveFlag()`. `scopeForFlag()` in `moderation/standing-service.ts` maps
  an entity type to the standing scope it can affect.
- **Standing:** `standing-service.ts`: `getStanding()` / `getStandings()`,
  `restrictStanding()`, `restoreStanding()`, with `setStanding()` underneath. Surfaced on
  the member record via `standing.remote.ts`. Every scope shares the ladder `none` /
  `restricted` / `disabled`; `standingScopeConfig` in `src/lib/config.ts` lists the rungs
  each scope may hold, and `setStanding()` throws on any other, or on a call without a
  `flagId`. Only `messaging` may be `disabled`. `restoreStanding()` only updates an existing
  row, keeping its `reason` and `triggeringFlagId`.
- **Messaging reachability:** `moderation-service.ts:messagingIsDisabled()` returns one
  boolean from the member's own `acceptsDirectMessages`, the age rule and `messaging`
  standing, so a sender cannot tell which one applied.
- **Appeals:** `appeals.remote.ts` → `moderation/appeal-service.ts`. `fileAppeal()` finds the
  member's upheld flag from what they are looking at (a suggestion, a listing, a standing),
  never from a flag id, and is rate-limited per member. `uq_moderation_appeal_flag` allows one
  appeal per report. `decideAppeal()` applies the restores first and stamps `decidedAt` last;
  `decidedAt IS NULL` means pending. A restored listing is published directly, not through
  the standing-aware submit. The staffer who resolved the report may grant but not deny
  (`SelfReviewError`). `reopenAppeal()` returns a decided appeal to the queue without undoing
  its effects. The member's notification states the verdict only.
- **Removals:** `user/user-service.ts:banUser()` deactivates, files a `staff_action` report
  against the member's profile when none is given, then `moderation/removal-service.ts:recordRemoval()`
  stamps the row and `blocklist-service.ts:blockEmail()` lists the address. The partial unique
  index `uq_account_removal_open` allows one open removal per member. `unbanUser()` lifts the
  open row and unblocks only the address that ban added. The member record's Account tab lists
  removals (`getUserRemovals`).
- **Suspensions:** `user-service.ts:suspendUser()` runs `deactivateUser()` with `until` (the
  term end) and `billing: 'pause'`, then records the removal. `liftSuspension()` restores the
  account, unpauses billing and stamps the lift. `/api/cron/lift-lapsed-removals` runs
  `liftLapsedSuspensions()` every 15 minutes. The term is capped by `moderation.suspensionMaxDays`.
  `reactivateUser()` refuses an open suspension, as it refuses a ban.
- **Removal appeals:** `moderation/removal-link.ts` signs the link (60 days, `BETTER_AUTH_SECRET`).
  `removal-notice.remote.ts` is public; the token is the bearer. `appeal-service.ts:fileRemovalAppeal()`
  inserts against the removal's `flagId`. `decideAppeal()` records `accountOutcome`, and
  restoring an account needs `user.ban` as well as `moderation.reviewFlags`. Staff resend the
  notice from the member's Account tab.
- **Blocklist:** `/staff/moderation/blocklist` → `blocklist.remote.ts`, behind `user.ban`.
  `auth.ts:beforeAuth()` refuses a listed address on `/sign-up/email`, after Turnstile, and
  counts the attempt on the entry. Blocking suppresses a deliverable `subscriber` with reason
  `blocked`; unblocking clears only that reason.
- **Suggestions:** `suggestion/suggestion-service.ts` — the board
  (`getSuggestionBoard`, votes deduped per member), the staff queue
  (`getSuggestionsQueue`, `respondToSuggestion`, `setSuggestionVisibility`),
  edit review (`getEditableState()` decides _for_ the caller whether an edit applies
  directly or files for review — a client that could ask would be asking to skip the check),
  and `mergeSuggestion()` for duplicates, which transfers and dedupes votes.

### Data touched

`content_flag`, `member_standing`, `suggestion`, `suggestion_vote`, `suggestion_edit`,
`user_block`, `account_removal`, `email_blocklist`, `subscriber.suppressionReason`, and
`event.status` when an upheld report unpublishes a listing.

### Where it breaks

- **A restriction that seems not to apply** → check the _scope_. Restricted at
  `community_event` does nothing to suggestions or messaging, by design.
- **A member says they cannot appeal** → an appeal needs an upheld (`resolved`) report
  that is theirs. Standing rows written before `setStanding` required a `flagId` have no
  `triggeringFlagId`, so there is nothing to hang an appeal on; the member sees the old
  "contact staff" line instead. No staff form restricts directly since `setMemberStanding`
  was deleted (#1528); `fileStaffAction` files the `staff_action` report such a form would need.
- **An appeal the staffer cannot deny** → by design: whoever resolved the report may grant
  but not deny (`SelfReviewError`). A second staffer answers it (#578).
- **A suspended member still signed in** → the session cookie cache answers for up to 60
  seconds after the removal purges the session rows (`hooks.server.ts`).
- **A removed member says the appeal link fails** → links expire after 60 days. Resend the
  notice from the Account tab, which signs a new one.
- **A restriction staff need to lift** → the Restore action on the member's Moderation panel
  (`/staff/members/[id]`), one scope at a time.
- **A reported suggestion nobody can see** → reporting takes it off the board immediately,
  so this queue is time-sensitive in a way the flag queue is not.

---

## 12. Volunteering

- Not hours that earn practice hours on entry, because most logs count without a look and the
  owner wants a staffer's approval to be the grant. Not a cap, because the owner set none
  (#3512).
- Not volunteer roles as an enum or a config string, because a role carries a markdown job
  description and adding one would need a deploy (#235).
- Not midnight as the `worked_on` anchor, because in a zone ahead of UTC every log on the 1st
  would bucket into the prior month (#235).
- Not logging gated on an auth role, because staff would have to grant it before anyone filed a
  first log (#235).
- Not a `requires_training` flag on each role, because it has nowhere to put First Aid, and
  training that clears two roles would be recorded twice (#235).
- Not overwriting a certification on renewal, because it erases whether a card was current on
  a past date. Not deleting a pulled clearance, because it erases the window it covered (#235).
- Not a stored certification status, because it is wrong once the clock passes midnight (#235).

### The story

Staff define **roles** — job types with markdown descriptions. Members say which roles
interest them (a standing note, not a commitment to a date), sign up for dated **shifts**, work
the **tasks** assigned to them, and log **hours**. Staff work an approval queue, and a date-ranged report rolls approved hours up by
member, role and month — which is the number the board and grant applications ask for.

**Approved hours earn practice hours, 1 for 1 (#3512).** A log a staff member approves grants one
practice credit per 30 minutes, rounded down, as a lot that never expires (origin `volunteering`,
`sourceId` the log id). A log that counted on entry earns nothing until a staffer approves it, so
staff can approve those from the queue, and staff entering a log is the approval.
`syncVolunteerCredit` (`volunteer/volunteer-credit.ts`) compares the log with its net on the
ledger and writes the difference, so approving twice, editing, returning and withdrawing all leave
the ledger in step. A return takes back only what remains of that log's own lot: hours the member
already spent stay spent, the shortfall is audited as `volunteer_hours.credit_shortfall`, and the
return is never refused. The daily `expire-credits` sweep re-syncs logs touched in the last 7 days,
for a grant whose write failed after the status write. The other ledger write is contributed
services: an approved log under a specialized-skill role with a market rate writes an `in_kind`
financial entry (`finance/in-kind-listener.ts`), and returning the log reverses it.

**A log counts on entry unless something needs a look.** `submitHours` lands a member's log
`approved`, or `pending` when `flagHourLogExceptions` names a reason: the member was not cleared
for the role on the date worked, the role is a specialized skill, or the log is over eight hours.
Only pending logs notify staff. Hours are integer minutes, at most twelve hours a log, and a
member may backdate 90 days. A member edits or withdraws their own log until a staffer approves
it, and withdrawing deletes it. Staff return a log with a required reason, which the member sees as
**Returned**, including one already approved. Approving a returned log takes a reason, audited as
`volunteer_hours.approved_over_return`.

**Roles and clearances keep their history.** A role with logs is archived, not deleted
(`VolunteerRoleInUseError`), and archiving hides it only from the log form. A clearance that was
ever true is revoked with a reason.

**The under-18 block is enforced in the service.** `completeVolunteerOnboarding` maps an under-18
answer to a `blocked` profile, `updateVolunteerProfile` accepts neither `isAdult` nor `status`,
and `requireActiveVolunteer` refuses a blocked member in `claimShift`, `submitHours` and
`updateHourLog`. Approving a minor moves `status` and leaves `isAdult` set.

### Tasks and shifts (#2518)

A **task** (`work_order`) is the work; a **shift** (`volunteer_shift`) is a time volunteers
sign up for it. A task has zero or more shifts. Deliverables and repairs usually have none.
Not one row in two states, because a setting existed only to close reports on a time. Not a
sign-up on a task, because a task with two shifts would need a second choice inside the sign-up.
Not `work_order` renamed to `task`, because a table with children rebuilds on rename and every
index and check name moves with it (#2518).

- **Assigning and signing up are two acts.** Staff and committees assign a task to people
  (`work_order_assignee`, `assignee-service.ts`). Volunteers sign up for a shift
  (`volunteer_signup.shift_id` → `volunteer_shift`). A sign-up never stands for an assignment.
- **Being assigned is announced.** `assignToTask` emits `volunteer.task_assigned` when somebody
  else assigns the member, and the `task_assigned` notification (email and in-app by default)
  links their task page. Taking a task yourself sends nothing. `assignToTask` is the only writer
  of `work_order_assignee`; `assigned-tasks.spec.ts` holds it there.
- **A shift is open by existing.** There is no posting step. **Open shift**
  (`openShift(taskId, times)`) needs the task to have a role and be open; the shift is then on
  the member board. It is offered on the task page, on Today's ended-shift rows, on the
  Schedule's rows with no shift, and as the project assign picker's "Open shift" tab. Every
  call adds a shift; a task can be assigned and have shifts at once.
- **The clock never closes a task.** When a shift ends, the completion cron completes its
  sign-ups. The task stays open, and an open task whose last live shift has ended is on the
  Schedule's **Tasks with ended shifts** list (`listTasksWithEndedShifts`) until someone marks
  it done or opens another shift; each row offers both. The sidebar badge counts that list.
- **Marking a task done** (`resolveWorkOrder`) resolves its equipment reports, stamps
  `completed_at` on its assignees and writes the next recurring occurrence. It does not touch
  sign-ups, which the clock completes.
- **Hours** name a shift, a task (`volunteer_hour_log.work_order_id`), or neither.
- **Capability grants** from a role last for a confirmed sign-up's shift window, and for an
  assignment the task's event window, each plus the role's grace days.
- **The task page lists every shift** (`/staff/tasks/[id]`, in a project or
  not, #2625), each with its own roster, invitations and edit, copy and cancel. Cancelling
  a shift (`cancelOneShift`) leaves the task and its other shifts live; **Cancel task** calls off
  the task and all of them. **Copy forward** adds a shift to the same task, so a standing weekly
  slot is one task with a shift a week. Assignees are listed apart, each with Unassign. "Who to
  ask" adds people to a chosen shift, or assigns the whole task.
- **Engaging a contractor** from the task page or the project picker warns when people are on
  the task, then removes its assignees and calls off its shifts still to come
  (`engageContractorOnTask`, `task-people.ts`).
- On a project, Reschedule moves the task's due date only; a shift's time is the shift's own.
  The task list shows the latest live shift's time and how many more there are; the side panel
  lists every live shift.
- **The member's page** (`/member/volunteer`) lists shifts, never tasks, on the board: each
  shift is its own row with **Sign up**, so a task with two shifts shows both, and signing up for
  one leaves the other there. **My shifts** lists the member's sign-ups, one row per shift,
  named by the task. **Your tasks** lists the open tasks waiting on them
  (`listAssignedTasksForUser`, filtered by `waitingOn`): assigned to them, or unassigned and
  either tagged for a position they hold or in a committee they sit on whose tagged position, if
  any, is vacant. **Mark done** (`markMyTaskDone`) closes any of them; a task with a done
  condition asks for a reason first. A task marked done moves to **Unlogged work** beside
  the shifts that owe hours, until an hour log names the task (`workOrderId`).
- **Open task** goes to `/member/volunteer/tasks/[workOrderId]` (#2582): the task's due date,
  notes and checklist, with **Assign to me** (`takeTask`) and **Hand back** (`handBackTask`).
  Items are ticked there (`setMyTaskItemDone`), writing through `setWorkTaskDone` as staff's and
  a committee's ticks do.
- **Who may act on a task** is one rule, `canActOnTask` (#2989): its assignee, a holder of the
  position it is tagged for, an active seat on the committee that owns it, or a holder of
  `volunteer.manageShifts` scoped to the task's committee and project. The reason is returned in
  that order.
- **A task may be tagged for a position** of its own committee (`work_order.position_id`, #2990),
  set from **Set position** on the staff task page (`setTaskPosition`, the same guard as any task
  edit). The tagged task waits on that position's holders; a vacant position leaves it waiting
  on the whole committee. A position of another committee admits nobody, and handing the item to
  another committee drops the tag (`reassignDeliverable`).
- **A task's notices go to the task first** (`task/task-audience.ts`): the holders of its
  position, else its committee's active seats, else every holder of the capability. A decline, a
  dropped place and an unstaffed orientation route this way; a committee seat is offered those
  switches on its preferences (`forSeats`). A claim still goes to every holder of
  `volunteer.manageShifts`, because confirming it needs `volunteer.manageRoster`, which no
  committee carries. It guards take, tick, mark done and hand back on every surface (the task
  page, a committee's Open items, the staff task page); `scripts/task-duty-guard.spec.ts` fails on
  a duty write that skips it. A sign-up for one of the task's shifts is not enough, and an item
  must belong to the named, live task. Editing, assigning others and calling off still need the
  grant.

Certifications gate _scheduling_, never the record of work already done. A role can require
one; whether a member held it is evaluated **as of the shift's date**, with a deliberate
asymmetry — a clearance pulled on the day was not in force, but a card is valid through its
expiry date. Held certifications append and are never overwritten, which is the only way to
answer "was their First Aid current on the night of the incident?"

**Training happens on a shift** (#2720). A signup's `supervising_signup_id` names the signup it
trained under. Staff set it from the shift roster, and the supervisor marks trainees on their own
shift page; a member cannot name someone else as supervisor or undo another supervisor's mark.
The supervisor must be on the same shift and be a different member — `training-service.ts`
refuses anything else, since this is integrity, not a workflow gate. When staff grant a
clearance, the member's completed supervised shifts whose role requires it are offered as
evidence, and the one chosen is stored on the grant (`member_certification.training_signup_id`).

### The coordinator's half

Everything above is the member's path. The staff side was inferred from it, and a hands-on
pass ([reports/volunteer-workflow-findings.md](../reports/volunteer-workflow-findings.md))
found the asymmetry: a coordinator could not put anybody on a shift, take anybody off one,
or record hours for somebody — while the help text told members to ask them to do the last
of those. All three services already took the user as a parameter; only the remote functions
were bound to the session.

So:

- **Volunteering is the shift worklist (#2379, #2625).** `/staff/volunteering` lists volunteer
  shifts by date, 14 days ahead by default. Claims to confirm, short-staffed shifts and tasks
  whose shifts have ended are count chips that filter it (`?needs=`); clearances lapsing before a
  booked shift link to the Members volunteer filter (`/staff/members?role=volunteer&lapsing=1`). Each is hidden at zero. A
  short-staffed shift opens the people interested in its role beneath it, to invite. Hours to
  review are in the staff review feed (#2623). `/staff/volunteer`, `/staff/volunteer/shifts`
  and `/staff/volunteer/schedule` 308 here; the Schedule's untimed, contractor and unassigned
  queues 308 to Tasks.
- **A record's shifts are on the record (#2630).** The staff event, production, project, group and
  role pages show `RelatedShifts`: the shifts of the record's related tasks that have not ended,
  booked places against capacity, and Add shift, which opens a shift on one of the record's tasks
  or on a new task with the record's links. `?about=<type>:<id>` narrows Volunteering to the same
  shifts. It replaces the production page's shift card and the role page's shift list.
- **Members see them too.** The member group page (Projects tab, or Overview without one) and the
  member event page show the record's open shifts with Sign up, and the tasks that are the
  member's: assigned to them, or owned by a club or committee they sit on.
- **Three homes.** Volunteering (`/staff/volunteering`) holds the shifts; Tasks
  (`/staff/tasks`) holds the work, its recurring schedules and work with no shift. Members, filtered to volunteers (`/staff/members?role=volunteer`), holds the
  people, the under-18 queue (`&status=blocked`) and clearances; Volunteering's **Hour logs**
  (`/staff/volunteering/hours`) is the review queue. `/staff/members/volunteers` and its `/hours`
  are 308s (#2765). Roles
  (`/staff/volunteer/roles`) holds roles and certifications, and the report is
  `/staff/reports/volunteering`. The retired routes (`shifts`, `people`, `setup`,
  `clearances`, `certifications`, `interest`, `hours`, `report`) are 308s.
- **A called-off shift is a notify list.** Cancelling a shift or a task has always left its
  sign-ups in place; now `notifySignupsOfCancellation` is the button that tells them, and
  `volunteer_signup.notified_at` records how far down the list staff have got. Cancelling
  deliberately notifies nobody on its own — calling a shift off and telling six people about
  it are two decisions, and the first is sometimes reversed.
- **Staff can assign, release and confirm.** On a task with a shift, `assignShiftToMember`
  lands a sign-up `confirmed` — a coordinator typing the name in _is_ the decision, and leaving
  it `claimed` would cost the member their reminder. On a task with no shift it assigns the
  task instead. For staff the clearance and onboarding gates warn,
  record and allow: an uncleared member, or one with no volunteer profile, is added, the
  gaps come back as warnings, and `work_order.assigned_over_warnings` is written to the
  audit log. A profile awaiting under-18 review is still refused.
- **A staff release is a cancellation, not a no-show.** Notice given is not a mark against
  somebody, and the two were previously the same button.
- **`logHoursForMember`** lifts the 90-day backdate window and lands the log `approved`,
  stamped with the staffer. The window stays for members, which is what makes "ask staff to
  add anything older" a real sentence.
- **Claims, confirmations and cancellations emit events** (`volunteer.signup_claimed`,
  `…_confirmed`, `…_cancelled`). Before them a claim produced no signal at all: staff were
  never told one had arrived, and confirming — which is what earns the reminder, the
  auto-complete and the hour log — had nothing prompting it.
- **Every list splits `confirmed` from `claimed`.** One conflated number made a shift with
  three unconfirmed claims read as fully staffed. The member's half now draws the same
  distinction as a two-step **Signed up → Booked** rail, because a claim nobody confirms earns
  no reminder and never auto-completes — and the person who made it could not previously tell
  that from a booking.
- **"Who to ask" sits beside the shift**, not on the role's page, and is judged as of the
  shift's own date. Three scopes — interested, has worked it, everybody — and one flag line
  per candidate, resolved in priority order: a missing clearance (sorted last; Add still
  offered, over a warning), a lapsing one warns, a
  day their availability argues against warns, a skill tag on the role's `skillMatches` list
  shows as "Skills: …", otherwise what they have done before. Within a scope, candidates rank
  by times worked on this role, then by how many of their skill tags are on that list (#1445).
  Staff set the list on the role's page. It ranks and never gates.

### Code path

- **Roles and interest:** `volunteer/volunteer-role-service.ts`,
  `volunteer-interest-service.ts` (`listInterestedMembers()` filters by role with an EXISTS,
  so a filtered member still comes back with all their roles).
- **Role briefing:** `volunteer_role.briefing_article_id` names a help article, picked on
  `/staff/volunteer/roles/[id]`. The member's shift page (`getMyShift`) and the door screen
  (`getDoorEvents`, through `listBriefingsForEvents`) link it. Both go through
  `listReadableArticles`, so a draft or an article above the member's tier is not shown (#2728).
- **Onboarding:** `volunteer-profile-service.ts` — the one-time name/phone/over-18 gate on
  `/member/volunteer/start`.
- **Tasks and shifts:** `work-order-service.ts` (tasks, shifts, the queues) +
  `volunteer-signup-service.ts` + `assignee-service.ts`. A task may name the event it staffs.
  Only _confirmed_ sign-ups get the reminder; claimed and confirmed both auto-complete as
  worked once the shift ends (#1943).
  `claimShift(shiftId, userId, { assignedByStaff })` serves both the member's claim and the
  coordinator's assignment; `releaseSignup` is `cancelSignup` without the owner clause.
- **What is waiting:** no one query composes the volunteer queue; three readers each take
  the part they show.
  - `getStaffDashboard` in `staff-dashboard.remote.ts` lists `listShortStaffedShifts` from
    `work-order-service.ts` for a viewer holding `volunteer.read`.
  - `countStaffQueues` in `user/staff-queue-counts.ts` gives the sidebar's Volunteering badge
    from `countVolunteerWorkWaiting` in the signup service: shifts in the next week short of
    bookings plus tasks whose shifts have ended, by the same predicates as the page's chips.
    Claims and hour logs waiting on a decision are the review feed's count, not this one.
  - `getStaffVolunteers` in `volunteer.remote.ts` (the roster) indexes
    `listOutstandingClaims` and `listLapsingBeforeRosteredShift` by member, so each row carries
    its unconfirmed claim and its lapsing clearance, and the lapsing filter narrows the roster
    to those members.
- **Certifications:** `volunteer-certification-service.ts` (catalog),
  `member-certification-service.ts` (held; append-only, `expiresAt` stamped at grant time
  from `validityMonths` and never computed on read).
- **Hours and review:** `hour-log-service.ts`; the report is `volunteer-report-service.ts`.
- **Feedback:** `volunteer-feedback-service.ts` — the day-after two-question survey, rolled
  up per role anonymously.
- **Crons:** `complete-shifts` (every 15 minutes) under `src/routes/api/cron/` completes
  sign-ups on ended shifts and closes nothing else. The shift reminder and the feedback ask are
  entries in the reminder registry keyed on `volunteer_shift` times, drained by
  `/api/cron/reminders` on the same tick.
- **Surfaces:** `volunteer.remote.ts` for the member
  side; the staff pages under `/staff/volunteer/` are always on, per the panel-wide rule
  that staff surfaces ignore flags.

### Duty lists (Project Templates)

> **Since #2034** these are **Project Templates** (`/staff/tasks/templates`, under Projects,
> edited with `project.manage`). The tables keep the `duty_list` names. A template is stamped
> into a **project**, and the `event` and `reservation` subjects are retired. `doors`, `start`
> and `end` read the project's earliest live event, or the show it is applied from, and the
> production anchors read that event's production. Each stamped row copies its `anchor`
> (#2033). A missing anchor time stamps the items unscheduled with a warning and
> `pending_offset_minutes` (and, for a window, `pending_duration_minutes` and
> `pending_capacity`), and `placePendingWorkOrders` places them once the time is set: a
> window gets its shift then, a deadline its `due_at`.
> Re-applying by hand needs an audited reason. A template is stamped **once per project**, not
> once per show (#2152): a second night in the same project gets it by a reasoned re-apply from
> that show's console, timed from that show. The rest of this section is the history and the
> item model, which is unchanged.

**Starting from a template (#2387).** New project on `/staff/tasks` and its Projects view has a Template select over
active templates with items. `startProject` reads the template first, creates the project, then
applies it through `applyDutyList`, so the once-per-project rule and the audit entry are the usual
ones.

One template may carry `duty_list.project_kind = 'production'`, a checkbox on its edit form, and
marking another moves it. Picking that one starts a show in one action: `createShowProject` writes
the project (`kind = 'production'`), the `production` row (`draft`) and the show's committees in one
`db.batch`, then the checklist is applied. The listing attaches when it exists, and event-timed
items are placed then (`placeWorkAwaitingEvent`). Until it has a listing, the show is on
Productions with no event, and its row opens the project. Turning an existing general project into a show
is not offered.

The other ways of opening a show have nobody to ask, so they stamp that same template with
`stampProductionTemplate` once the listing names the project: the New Production modal and the
event console (`createProduction`), and `event-service.create`, which a recurring series also goes
through. No active template means no checklist, and the show still opens.

This replaced the `production.created` auto-apply and its listener. The direction for what
remains of `auto_apply_on` is a rules system (#2389), not new trigger values.

A duty list is a named set of work orders stamped onto a **subject** — an event, or a member's
rehearsal booking. Staffing a show is six of them, and every one used to be entered by hand on
the production page.

Two grains, one level of nesting, and **hours are what separate them**. A volunteer signs up
for Tear Down and logs one entry for it; nobody signs up for "take the trash out" or logs four
minutes against it. `volunteer_signup` is unique per (shift, member) and
`volunteer_hour_log.minutes` carries a positive CHECK, so a checklist cannot be more work
orders — it sits a level below one, as `work_task`. That table is four columns and stops:
`doneByUserId` is attribution, never credit, and nothing in it touches hours.

One `duty_list_item` row type produces both halves of a show. An item with `offsetMinutes` +
`durationMinutes` stamps a task and one shift (Door, at doors): the task takes the role,
title, committee, `done_when`, section and checklist; the shift takes the times and places.
Both carry the anchor. An item with only `dueOffsetMinutes` stamps a task with a `dueAt`
(Booking Lead, a week out, whose tasks are the advance checklist). So there is **no `phase` column and no "advance" concept** — which phase a piece of
work belongs to is which role's work order its tasks are on, and the offset says when.

Applying is `applyDutyList(id, subject, createdByUserId)` in
`volunteer/duty-list-service.ts`. The subject is a `DutySubject`, which names a project only:
`{ kind: 'project', id, eventId? }`. There is no reservation branch. `loadClock` reads the
project's start, its grant dates when it is a grant project, and one show's times: the
`eventId` given, or else the project's earliest show that is not cancelled or rejected.
`projectOfEvent` finds the project a show's work belongs to, its own or its production's.
Offsets are plain instant arithmetic from a real anchor (`doorsAt ?? startsAt`, a listing or
production time, or a grant date at 17:00 club time), so DST needs no handling here, unlike
`duplicateShift`, which shifts a wall-clock date and does. An anchor with no time yet is a
warning, not a refusal: its items land unscheduled. Writes go through `db.batch` with the task
insert chunked to stay under D1's 100 bound parameters. A second apply of the same template to
the same project needs a reason, which is audited; without one (as from a listener) it is
refused by name, because doubling a roster looks exactly like the first apply from the outside.

`duty_list.subject` is only ever written as `project` now. `event` lists were backfilled to it
and `reservation` lists, which were orientation, became a setting (#2034);
`dutyListStoredSubjects` keeps both values for the column type. The `doorsAt ?? startsAt`
fallback exists because not every show sets a doors time, but a show without one still has
doors.

For an event, the event is the parent and there is no separate one. Work parties and monthly
deep cleans get their own event listings — they need advertising as much as a show does — so
every application already has a row identifying it, and March's deep clean is a different event
from April's.

### Rehearsal orientation

> **Since #2565** finishing an orientation is what clears a member to book at short notice.
> `completeOrientation` and `waiveOrientation` grant the **Practice space** clearance
> (`PRACTICE_SPACE_CLEARANCE_ID`, catalog id `practice-space`, never expires) through
> `grantPracticeSpaceClearance` in `volunteer/practice-space-clearance.ts`: an append-only
> `member_certification` row, skipped when a current one exists, carrying the waive reason as
> its note. Until a member holds it, their own booking needs 3 days' notice, which is the time
> the orientation shift has to find a volunteer. **Since #3028** a member active in a live band
> where another active member holds it counts as cleared too, with no row of their own (see
> [New-member notice](#1-reservation-booking-confirmation-and-payment)).
> **Since #2568** a tour of `volunteer.orientationMinutes` is booked before that booking, at no
> charge (its own reservation since #3511), and the shift is raised from the tour's start. The migration that added it backfilled every
> member with a `completed` booking of their own (not a staff hold) and every completed or
> waived orientation. Staff switch the shift on by picking a role under Orientation on Practice space settings
> (`/staff/reservations/settings`); `pnpm db:seed` sets it locally.

> **Since #2567 and #2569** two reminders in `reminders/registry.ts` cover the day before, both
> read from `volunteer/orientation-reminders.ts`:
>
> - `orientation_unclaimed` — a live orientation shift starting within 24 hours with no claimed,
>   confirmed or completed sign-up. A digest to the task's position holders, else its committee,
>   else every holder of `volunteer.manageShifts` (#2990), in-app
>   and email, linking to the shift (or to the short-staffed schedule for several). Keyed by
>   shift and start, so a moved shift is owed the alert again.
> - `first_visit` — a member's own confirmed booking starting within 24 hours while they are
>   not cleared for the room, own clearance or a bandmate's. It says when to arrive (the orientation shift's start), the
>   address (`org.addressStreet`, `org.addressCity`), that the door code arrives separately and
>   opens at the reservation's start, and staff's plain-text notes
>   (`volunteer.firstVisitNotes`, Volunteering → Settings → Orientation; empty leaves them out). It replaces
>   `reservation_reminder` for that booking: the reservation reminder skips uncleared members'
>   own bookings and any booking already sent `first_visit`.

> **Since #2034** orientation is a **setting**, not a list. `volunteer.orientationRoleId` and
> `volunteer.orientationMinutes` are set from Orientation on Practice space settings, and an empty role means
> off. `raiseOrientationShift` inserts one task, marked `work_order.is_orientation`, with one
> shift at the booking's start and no project, or reuses the live one already on the booking.
> Retiming or cancelling the booking moves or calls off the shift; `member_orientation`
> points at the task. That marker
> is what `orientationOwnerOf` and `orientationForReservation` read. The trigger and re-apply
> guard described below are retired.

The one list that applies itself. `duty_list.auto_apply_on` names the domain event that stamps
a list out with nobody pressing a button; a partial unique index allows one list per trigger,
and `'reservation.first'` is the only trigger there is.

`reservation.created` is emitted from `create()` and `staffCreate()` in
`reservation/reservation-service.ts` — from the service, not from the five booking remotes,
where a sixth would be forgotten — and **after** the post-insert race re-check, so a booking
that gets compensated away never announces itself. `orientation-listener.ts` checks the booking
is a member's (`bookerType === 'user'`), that they are not cleared (`practiceSpaceClearance`,
recording a bandmate's clearance when that is what cleared it, #3028), and that it is their
first (`priorBookingCount`), then applies.

A booking that came off the **waitlist** announces itself too, from
`announceWaitlistConfirmed()`, called by the `confirmWaitlisted` remote after its own race
re-check. The emit hangs off the `waitlisted → confirmed` transition and nothing else:
`createWaitlisted()` stays quiet because a queue position is not a visit, and
`promoteNextWaitlisted()` stays quiet because it only _offers_ the slot — it stamps the 24h
window and leaves the row `waitlisted`, where `expireWaitlisted()` can still cancel it without
emitting `reservation.cancelled`. An orientation raised at promotion would outlive its booking;
one raised at confirmation cannot, because the row is real from then on and an ordinary
`cancel()` stands the shift down. `announceWaitlistConfirmed()` re-reads the row under the
`not in ('cancelled','waitlisted')` filter rather than trusting the caller's copy, so a
confirmation the race check rolled back announces nothing.

The status filter in `priorBookingCount` is what makes this work in both directions: the rest of
the member's queue counts for nothing while they are still in it, so the booking they actually
got is still their first — and once one of those queued rows is itself confirmed, it becomes
history and suppresses a second orientation.

**Idempotence is the re-apply guard**, not a mechanism of its own. The bus is in-process and
best-effort with no dedupe, so a re-delivered event lands on the same check that stops a
coordinator double-clicking Apply and is refused by name. Without an orientation list in the
database the feature is simply off, which is how it degrades before the seed exists.

`reservation.rescheduled` moves it. A booking can be re-timed in place rather than cancelled and
remade, and that leaves anything pinned to the old window behind — worse than a cancellation,
because the volunteer turns up at an hour nobody is coming and nothing on any screen says so. The
shift moves by the **delta**, not by recomputing from the duty list: the stamped work order has no
link back, so a list edited since must not silently re-time work somebody has already claimed.
Cancelled and resolved shifts stay where they are, being history rather than plans.

`reservation.cancelled` stands the shift down through `cancelShift`, so it appears in the staff
surfaces exactly as a hand-cancelled shift does — with the un-notified count and the "Notify
all" button, because telling the volunteer is deliberately still a person's decision. The
cascade is keyed on the **reservation**, not the member, which is why rebooking needs no
special case: the new booking is that member's first again by the shared rule, gets its own
shift, and the old one stays cancelled as a record.

`member_orientation` holds timestamps and no status; `stateOf()` derives
`pending | scheduled | completed | waived`. Two of those would be wrong the moment a clock
ticked if they were stored — `scheduled` is really a fact about whether the shift is still
live, and an orientation **nobody claims emits no completion event at all**, so a stored status
would sit at `scheduled` for ever with its time in the past and need a cron to un-stick.

Who may run one is the ordinary clearance gate: `volunteer_role_certification` links the
Rehearsal Orientation role to the Space Orientation Trained certification, and `claimShift`
already enforces it. Nothing new claims or assigns; the two notices are the reminders above.

- Not a scheduled job per shift or booking, because reminders derive from rows that exist. A
  stored future send would need moving whenever the booking moves (#2567).
- Not parking and building rules in code, because staff change them without a deploy (#2567).
- Not the requested start kept with wider conflict checks for the tour, because the door code,
  the calendar and every conflict query would each need to know about the tour (#2568). Since
  #3511 the tour is its own row, so the booking keeps its requested start.

### Committee deliverables

- Not done-conditions stored as data, because they cannot be typed or validated, and nobody
  reviews SQL kept in a table (#1701).

A work order can name the committee that answers for it (`work_order.group_id`) and a fact that
marks it done (`done_when`, one of `workDoneConditions`). Both are copied from the template item
when a template is stamped. `evaluateDone` in `volunteer/done-conditions.ts` reads an item as done
when it is resolved by hand, or when its condition holds and its tasks are ticked; nothing is
stored, so an item reopens if the fact goes away. The conditions share their predicates with the
publish and close-out gates (`event/show-readiness.ts`), and a deliverable never gates anything.

- **Reads:** `deliverables-service.ts` — `listCommitteeOpenItems` for a committee's Open items
  tab on `/member/groups/[slug]`, `listShowDeliverables` for a show's Deliverables card,
  `reassignDeliverable` to hand an item to another committee. The remote is
  `deliverables.remote.ts`, guarded by `requireCommitteeMember(groupId, 'volunteer.manageShifts')`.
- **Reach:** owning a live (not cancelled) deliverable on a project puts the committee on it, so
  its `'owned'` grants reach that project as if it were named in `project_committee`
  (`projectCommitteeGrantsFor`, #2959). A person's access page lists each project and how.
- **Cancellation:** cancelling a show reads its committees' open items first, cancels them, and
  notifies each committee that had one (`production/cancellation-notice.ts`).
- **Reminders:** `deliverable_due_3d` and `deliverable_overdue` in the reminders registry, over
  open, committee-owned items with a due date. Items finished early or overdue by more than 14
  days are not chased. Items on a grant or sponsorship project also get `deliverable_due_14d`,
  4 to 14 days out, because a report needs more lead time (#2622). An item with no show is
  named by its project in the mail. An unassigned item goes to its position's holders before its whole
  committee (#2990). The show's event lead gets each item on the show as well, under a subject of
  their own, linking to the show's production page.
- The coordinator's unscheduled-work queue leaves out committee-owned items.

### Data touched

`volunteer_role`, `volunteer_role_interest`, `volunteer_profile`, `volunteer_hour_log`,
`work_order`, `volunteer_signup`, `volunteer_shift_feedback`,
`volunteer_certification`, `member_certification`, `volunteer_role_certification`,
`duty_list`, `duty_list_item`, `work_task`, `member_orientation`.

### Where it breaks

- **Hours bucketed into the wrong month** → `workedOn` is anchored at **noon** club time on
  purpose. Midnight local is the previous UTC day in any UTC-ahead zone, and the report
  buckets with `strftime('%Y-%m', worked_on, 'unixepoch')`, which reads the instant in UTC.
- **A member cannot claim a shift** → check the role's required certifications against the
  _shift's_ date, not today's.
- **The member surface is missing entirely** → the `volunteering` flag gates the member side
  only. The staff panel showing it while members cannot see it is the intended state, not a
  bug.
- **No orientation shift appeared for a first booking** → in order: is there an active
  `duty_list` with `auto_apply_on = 'reservation.first'` and `subject = 'reservation'`; is
  `booker_type` actually `'user'`; and does the member have an earlier non-cancelled,
  non-waitlisted booking. A **waitlisted** row is not history — that was a real defect in
  `isFirstReservationSql`, harmless while it only drove a badge and silently suppressing an
  orientation once it drove this.
- **A member whose first booking was waitlisted got no orientation** → they get one when they
  confirm the slot, not when they join the queue and not when it is offered to them. Check the
  row actually reached `confirmed`: `confirmWaitlisted` rolls a confirmation back to
  `waitlisted` if a competing booking landed mid-write, and `announceWaitlistConfirmed()`
  deliberately says nothing for a row still in the queue. A booking that is only _offered_ —
  `waitlist_notified_at` set, status still `waitlisted` — has not been confirmed yet and is
  correctly silent.
- **An orientation stuck at "Booked" after the date passed** → it cannot be. The state is
  derived, and `stateOf` falls back to `pending` once `scheduledFor` is in the past with no
  completion.
- **An orientation left behind after a booking was re-timed** → `adjustWindow` emits
  `reservation.rescheduled`; check the listener ran. Only live shifts move, and a shift whose
  booking moved by zero minutes (an extension in place) is deliberately untouched.

---

## 13. Music and CMC Radio

Behind two flags: `bandAudio` (the storefront) and `cmcRadio` (the station). The money split
is in the [Stripe Connect manual](../architecture/stripe-connect-manual.md).

- Not public-bucket URLs for audio, because a download URL would be permanent and shareable
  (#1572).
- Not a transcoded stream copy, because Workers cannot run ffmpeg (#1572).
- Not a seeded shuffle for the radio, because a band opting out would re-deal every listener's
  evening (#1646).

### The story

A band uploads a record from `/band/[slug]/music`, prices it (free, or at least
$2), and optionally opts it into CMC Radio. Anyone can stream the whole thing for
free from `/music/[bandSlug]/[releaseSlug]`; what is sold is the file. A buyer
names their price, divides it between the band and the collective on a split bar,
and gets a download link — by email, because they may well have no account.

### The code path

**Upload.** `POST /api/bands/[id]/audio` (multipart — a remote `form()` cannot
carry 50MB). `requireGroupRole(…, 'admin')`, validate every file before writing
any, `putAudioObject` → `R2_PRIVATE`, then `addTrack`. Duration comes from the
browser (`<audio>` metadata) and is clamped, not trusted: the radio builds a
wall-clock timetable out of it.

**Streaming.** `GET /api/audio/track/[id]/stream`, public, Range-aware.
`parseRangeHeader` is pure and specced separately — Safari opens every media
request with `Range: bytes=0-1` and will not play a file answered with a 200.

**Buying.** `buyReleaseForm` → `beginPurchase`. Free short-circuits to a `paid`
row with no Stripe. Paid writes a `pending` row, then `checkout()` with
`transfer_data.destination` and `application_fee_amount` from `computeSplit`.
Stripe's webhook emits `checkout.completed`; `handleAudioCheckout` self-selects on
`metadata.type === 'audio_purchase'` and calls `fulfillPurchase`, which is
idempotent on the pending status. That emits `audio.purchased` → the receipt.

**Downloading.** `GET /api/audio/download/[token]/[trackId]`, gated on a paid
purchase, `Content-Disposition: attachment`, Range honoured so a dropped
connection resumes.

**The radio.** `/api/cron/schedule-radio` every 15 minutes fills `radio_play` 45
minutes ahead (three passes of slack). `getRadioState()` returns the current
entry, the next three, and the **server's clock**; the widget in the root layout
seeks to `serverNow − startsAt`. A release plays only while its attestation is
current: given to today's wording of `RADIO_PRO_ATTESTATION` (originals only, by
band members who belong to no PRO) and under a year old. The reminder registry
tells the band's admins 30 and 7 days before it lapses.

### Data touched

`audio_release`, `audio_track`, `release_purchase`, `band_stripe_account`,
`radio_play`; `media`/`media_attachment` for cover art only; `group` throughout.

### Where it breaks

- **A second Stripe webhook endpoint with its own secret.** Wrong or missing, and
  band accounts never flip to `charges_enabled` — silently. Verify by checking the
  column, not by watching for an error.
- **A band's Stripe account restricted after a priced release went up.**
  `beginPurchase` re-checks `destinationFor` rather than trusting publish-time
  state, and the release page hides the Buy control instead of offering one that
  409s.
- **An empty rotation.** The scheduler writes nothing and `getRadioState` returns no `current`;
  the widget renders nothing at all. This is the expected pre-launch state, not a
  fault.
- **A track outside the duration bounds** is opted in and still never heard.
  Surfaced on the band's release page and counted on `/staff/music`.
- **An abandoned checkout** leaves a `pending` row; `/api/cron/sweep-audio-purchases`
  clears it after 24h.

## 14. Producing a show: the production record

- Not a production as the parent that creates its event, because it gave staff two front doors
  for one show (#1133).
- Not a fixed split percentage on the production, because ticket buyers set the acts' share, and
  one percentage cannot express a donated set or a guarantee (#1133).
- Not settlement snapshot columns, because they duplicate the ledger and need reconciling
  against it (#1133).
- Not `production.venueId`, because venue is a public fact and lives on the listing (#1133).
- Not stored, editable set times, because the column would be sometimes derived and sometimes
  not, and editing one set length would leave the lineup disagreeing with itself (#1133).
- Not an integer `sortOrder` with a unique index, because SQLite checks it row by row during an
  `UPDATE`, so swapping two slots trips it mid-statement (#1133).
- Not one owner column on `project`, because a show has two committees doing different halves
  of it (#1673).
- Not shift times recomputed from the template offset, because `work_order` does not record
  which template item made it, and a recompute would undo a coordinator's change (#1673).
- Not a lead role on `project_committee`, because it names committees and a lead is a person.
  Not a host shift as the lead, because booking appoints the lead before any shift exists
  (#2726).
- Not Cloudflare image transformations to read poster art, because `format=auto` can answer
  AVIF, which resvg cannot decode (#852).
- Not a cutoff job that swaps in the template poster at the due date, because running on the
  template is the Communications committee's call (#852).
- Not the print poster fitted inside a margin, because the art is the poster and runs full
  bleed. Not the satori art-with-footer flyer retired, because it is the social-size poster and
  the publish gate reads it (#2609).

### The story

A listing on the gig guide says a show is happening. A **production** is the other
half: load-in at four, soundcheck at half five, doors at seven, curfew at eleven,
and somebody's name against all of it. Most listings never become one — a band's own
gig and a member's community post never do — which is why it is a separate row
rather than ten columns that would be NULL on the guide's hottest query.

A staffer opens one from the event page, works on it in the console, and walks it
forward as the night gets more real: **draft** (somebody is thinking about it) →
**offered** (the offer is out, waiting on an act) → **confirmed** (it is happening) →
**completed** (it happened) → **settled** (the money is worked out) → **closed** (the
room is reset and the books are done). Each has a button on the console.

Status follows [warn, record, allow](conventions.md#workflow-gates). Any non-terminal
status may move to any other: skipping a step, walking back, or closing with load-out
tasks still open comes back as a warning, and goes through once the staffer gives a
reason, which is written to the audit log as `production.override`. That path lives in
the console's overflow menu ("Set status…"), not beside the usual buttons.

`closed` and `cancelled` are terminal: the show is read-only, every write path refuses
it, and leaving one is **Reopen…**, an admin-only (`production.reopen`) act with a
reason, audited as `production.reopened`. Reopening clears `closedAt`; it does not
restore crew shifts or retract a cancellation notice.

### Code path

1. `/staff/events/[id]` → **Add production** → `createProduction`
   (`lib/remote/productions.remote.ts`, guard `production.create`, org-wide) →
   `production-service.createProduction()`. The service reads the listing's `source`
   first and refuses anything but `'cmc'` (422) — a production is the ops record for a
   show CMC puts on, and about nine listings in ten are somebody else's gig at somebody
   else's venue. The button is hidden for those too, but the service is the guard.
   `createShowProject` writes the project (`kind = 'production'`), the production and the
   show's `project_committee` rows (Booking as `booking`, Production as `production`) in one
   `db.batch`. Moving the listing onto that project is the claim: a conditional update that
   matches nothing when the listing is already on a show's project, in which case the new
   rows are deleted and the call answers `ProductionExistsError`. There is no
   `production.event_id`; `announcedBy(eventId)` finds a listing's production through
   `event_listing.project_id`.
2. **Guards on the console** go through `requireProjectCommittee(projectId, cap)`, cut by
   what an action commits CMC to (#2959).
   `production.run` is the show's own work: times and notes (`updateProduction`), run of
   show, the advance, the door take, expenses, poster art, and the listing's description and
   times. It has `'owned'` reach, held by a seat on any committee on the show: one named in
   `project_committee`, or one owning a live deliverable on the show's project. Staff and the
   event lead hold it too, the lead through the Event lead role (item 4). The committees granted it are Booking, Production, Art and
   Merchandise, and Communications. `production.book` is what binds CMC outside it: the deal terms
   (`setRunOfShowTerms`), the bill of a show (the Production tab), moving to `draft`, `offered`,
   `confirmed` or `cancelled`, and cancelling a series. It is org-wide.
   `advanceProduction` asks for `run` to move to `completed`, `settled` or `closed`.
3. The event page's Production tab (`/staff/events/[id]?tab=production`) reads it through `getStaffEventProduction`, which
   adds one entry to its existing `Promise.all` rather than a second remote query.
4. The Production tab's record card → `updateProduction` (times and notes). The event lead is a
   volunteer task with no shift (#3274): the **Event lead** role (`EVENT_LEAD_VOLUNTEER_ROLE`,
   matched by name) carries `production.run` and `event.manageGuests` through
   `volunteer_role_capability`. `createProduction` makes the show's task
   (`ensureLeadTask`, idempotent; none when staff have not created the role), and the sidebar's
   **Crew** box assigns it with the shared staffing component (`CrewAssign` → `TaskStaffing`),
   guarded `volunteer.manageRoster`. The grant is per show, through `workOrderAssignee` and
   `roleGrantAllows`: `roleGrantAllowsOnProject` lets project-scoped `production.run` checks
   (`can`, `requireProjectCommittee`) see it. It starts when the lead is named and ends
   `graceDays` (7) after the show, with no lead time and so no 90-day cap. It also opens the
   staff panel while the show is open (`holdsLeadOnOpenShow`). The `production.producer_user_id`
   column and its project grant are gone: a migration made each production's producer
   the assignee of its lead task (and created the role, with both capabilities, where staff had
   not), skipping a producer with no live account and a show whose lead task already had an
   assignee. Not `production.producer_user_id`, because a lead is a volunteer task with no shift, and hours, claiming and the task's page already exist for one
   (#3274). Naming the lead moved from `production.book` to `volunteer.manageRoster`, so bookers
   lose the Assign button.
5. `ProductionStatusAction` → `advanceProduction` →
   `production-service.transitionProduction()`. It reads the status, computes
   `transitionWarnings()` (`lib/production/status.ts`), and returns them unmoved unless
   acknowledged with a reason. The move itself is `UPDATE … WHERE id = ? AND status = ?`
   on the status it read, plus a `getRowCount` check: D1 has no interactive
   transactions, so this is the house pattern, and a zero count is a 409 "it changed
   under you". Side effects follow the move in both directions: expenses post at
   `settled`/`closed` and reverse on a move back below `settled`; the show's project is
   `done` from `completed` on, `declined` when cancelled, and `open` again if walked
   back. `reopenProduction` (guard `production.reopen`) is the only way out of a
   terminal state.
6. The event header's **Settle event** button (from the show's start time) opens the Settle dialog
   (`SettleDialog.svelte`, #3273), which reads `settle` from `getStaffEventPage`: the net after
   costs, the staff count form (`recordStaffCount`, `production.run`, shown to those who hold
   it) with the door warnings, and one row per unpaid act with an editable payout, prefilled from
   the deal, and a **Donated set** box that records zero. **Record payouts** → `recordPayouts`
   (`finance.refund`) writes every row through `recordSlotPayout`, skips an act already paid, and
   refuses a slot of another production before writing any; a retry finishes the rest, so it is
   not all-or-nothing. When every act is paid (`Settlement.settled`) the header shows a Settled
   badge and the button reads **View settlement**: the same figures, read-only. A payout is
   never edited: `undoActPayout` writes reversing ledger rows for that act alone
   (`reverseActPayout`, matched on `metadata.slotId`) and marks it unpaid, and it is
   recorded again. All are audited. The Production tab has no settlement section: the dialog is
   the one place the night's figures are settled. Not a fully read-only View settlement, because
   nothing else corrects a payout: the dialog keeps a per-act **Undo payout**, for
   `finance.refund` holders and on a show that is not closed (#3273). Not a Settlement section
   on the Production tab beside the dialog, because two homes for one set of figures drift
   (#3273).
7. `event-service.cancel()` → `cancelProductionsForEvent()`. One conditional update
   over the three pre-completed statuses; a production that already `completed`
   describes a night that happened, and cancelling the advertisement does not
   un-happen it.
8. Productions (`/staff/productions`) reads through `getStaffProductions`: `listProductions()`
   reads `production` joined to its project, and left-joins the listing and its `venue` (both
   1:1, so no fan-out).
9. **Lineup** and **Run of show** on the Production tab → the remotes in `productions.remote.ts`:
   `addLineupAct` / `removeLineupAct` (`production.book`, through `lineup-service.ts`, which keeps the
   credit and its set together), `setRunOfShowTime` / `markRunOfShowDone` / `updateRunOfShowSlot`
   (`production.run`; the changeover is one per show, `production.changeover_minutes`) →
   `run-of-show-service.ts`. A `production_slot` is one act's night, keyed to its
   `event_band` row (set-null, so a dropped credit keeps the payout record). Set times are
   never stored by hand: `computeSetTimes` in `production/run-of-show.ts` walks the slots
   from `firstSetAt`, and the service rewrites them on every slot change and when the
   downbeat moves. `sortOrder` is a `real` placed at the midpoint of its neighbours and
   renumbered only when two converge past `SORT_EPSILON`. `runOfShowWarnings` flags a curfew
   overrun, a first set before doors, an odd set length or a late soundcheck, and refuses
   nothing. `setRunOfShowTerms` (`production.book`) writes the deal: `guaranteeCents`,
   `percentageBps`, `versus`, `againstNet` and `contributed`.
10. **Settlement** reads through `getSettlement` in `production/settlement-service.ts`, with
    no settlement table. The acts' pool is the `pass_through` ledger rows in the show's
    settlement group plus the acts' share of the door cash; the collective's revenue is the
    show's tickets' `ticket_sales`, `fee_coverage` and `card_fees` rows, found through
    `ticket.purchaseId` because no ticket row carries the group (#2733), plus its share of the
    door. Cash sales recorded at the door are ticket rows like any other, so they reach both
    sides through the ledger. The door cash is counted in `production_till_count` (#3273): one
    row per handoff, each with who counted it and when, and at most one staff count.
    `recordStaffCount` (`production.run`) replaces the staff row and sets the headcount and
    split in one batch; an empty cash field clears the count. The settlement's cash is the
    staff count when there is one, else the handoffs' sum, else nobody counted.
    `splitDoorTake` splits only the cash counted beyond the recorded cash sales, at
    `doorSplitActsPercent` or the house `DOOR_SPLIT_ACTS_PERCENT`; a short drawer splits nothing.
    A drawer that differs from the recorded cash sales warns in the Settle dialog, and never
    blocks (#2800). Only one kind of count, a staff count that differs from the handoffs' sum, or
    one person behind the staff count and every handoff (`oneCounter`) warns in the dialog and on a
    move to `settled` or `closed`, and never blocks. Not a refusal when one person counts the
    till, because a small night has one door person; it warns as `oneCounter` and is recorded
    (#3273, reversing the #2722 refusal). `Settlement.settled` is derived from the recorded
    payouts (every act paid), not from the production's status. Expenses come from `production_expense`. Each act's
    suggested payout comes from its deal, and a guarantee above what buyers sent the acts is
    a collective top-up. Door cash never goes to Stripe.
11. **Poster.** `askForArtifact` (`production.run`) asks any directory entry for
    `poster_art`, and the artist uploads on `/act/{token}` through
    `/api/acts/{token}/poster-art` → `deliverPosterArt`, which attaches the file to the
    **request**, slot `poster`. `usePosterArt` (`production.run`) → `promotePosterArt`
    points the listing's poster slot at the same media row. `usePosterArtWithFooter` and
    `useTemplateFlyerAsPoster` render a 1080×1350 PNG with `renderFlyer`
    (`src/lib/server/poster/flyer.ts`, on `@cf-wasm/og`) and replace the slot; a flyer is a
    snapshot and is not re-rendered when the event changes. Its footer draws the sponsors
    `creditsForEvent(eventId, 'eventPage')` returns. `sponsorLogos` reads each logo through
    the R2 binding, and a logo that is not PNG, JPEG or SVG is drawn as the sponsor's name.
12. **Crew follows the clock.** When a production time, or the listing's doors, start or
    end, moves, `shiftAnchoredWorkOrders` in `volunteer/retime-work-orders.ts` moves every
    live work order anchored to it by the same delta, in the same batch.
13. **Burn.** `getProjectBurn` returns a `show` block for a production's project: ticket
    revenue, the acts' pool in, act payouts, guarantee top-ups and show expenses. Expenses
    and top-ups count as spend; the pool passes through and never does. The project's
    Budget page lists that cost sheet with Add and Remove (`production.run`, locked once the
    show is closed or cancelled); a festival parent lists only its own production's lines,
    and each child keeps its own Budget page (#3273).
14. **Festivals and runs** (#2543). A
    project, usually a show's, can name another project as its parent (`parent_project_id`),
    set from Edit project on `/staff/tasks/projects/[id]` with `project.manage`. Each night
    keeps its own production, run of show, door take and settlement. `getProjectBurn` on the
    parent sums each child's own burn with the parent's, against the parent's budget, and
    lists each one's cash spend in `parts`, which the budget page shows. Parents are one
    level deep: `updateProject` refuses a project as its own parent, a parent that has a
    parent, and a parent as a child (`ProjectParentError`, 400).
15. **Rider against stock** (#2724). The Production tab's Requested gear card reads
    `getEventRiderStock` in `production/rider-stock-service.ts`, inside
    `getStaffEventProduction`. It takes each `venue` rider element of the acts on the bill and
    matches it to the catalog. A staff link (`rider_element.inventory_item_id`, set by
    `setRiderStock`, `production.run`) wins. Without one, a category whose name has a word
    starting with one of the kind's `KIND_CATEGORY_HINTS` is a suggestion: rider kinds are a
    fixed list and category names are free text, so the link is the primary path. An element
    with neither is listed as not in stock. Availability is `getAvailableQuantityMany`
    (in-service units, or the ledger for bulk, less scheduled loans). Demand is counted per
    act, because acts on one night share the backline between sets. A link survives the
    band's re-save by label, as stage placement does.

### Data touched

- `production` — the record. It specialises one `project` (`project_id`, restrict, required
  by the `production_project_required` triggers); the listing reaches it through
  `event_listing.project_id`. `createdByUserId` is set-null,
  because purging a staff account must not delete the collective's production records.
- `project` (`kind = 'production'`) and `project_committee` — the show's budget, dates and
  committees.
- `production_slot`, `production_expense` — the run of show, the deal and payouts, and the
  cost sheet.
- `production_till_count` — the door cash counts, one row per handoff and at most one staff
  count (#3273).
- `financial_entry` — ticket rows read through the show's tickets, payout and expense rows by
  settlement group. The headcount and
  the door split stay on `production` (`doorCount`, `doorSplitActsPercent`). The six
  `doorCash*` columns that held the old counts were dropped (#3372) after #3273 copied them
  into the table.
- `event_listing.venueId` — where the show is, and therefore whether it holds the
  practice room. Deliberately **not** duplicated onto `production`.
- `event_band` — the bill, which the index summarises and the production never
  re-declares.
- `rider_element.inventory_item_id` — the staff match from a rider request to a catalog item.

### Where it breaks

- **The index shows a production against a cancelled show.** The cascade in
  `cancel()` did not run — it is the only thing keeping the status column honest.
- **"Add production" is missing on a CMC show that has none.** `getStaffEventPage`
  stopped returning `production`; the button is gated on it being null.
- **A transition button does nothing.** The row moved underneath the page: the
  conditional update matched zero rows and answered 409. Reload rather than retrying.
- **An edit on a closed or cancelled show is refused (409).** That is the rule, not a
  bug: an admin reopens it first, with a reason.
- **A settled night's costs appear twice in the ledger.** `postProductionExpenses`
  skips a line whose entries net to non-zero; a reversal that did not land would
  re-post it on the next settle.

## 15. The packing list: what goes in the van, and who is bringing it

- Not a list per show, because a list that has to be created per show is a list nobody creates
  (#729).
- Not one owner column, because the band's merch tub has no owner and still needs a carrier
  (#729).
- Not packing restricted to owners and admins, because the person walking the list at load-out
  is not reliably an admin (#729).
- Not delete-and-reinsert on save, as the rider does, because it would drop every claim on each
  spelling fix (#729).
- Not a `rider_element_id` foreign key, because the rider mints fresh ids on every save (#729).
- Not a global `sort_order`, because two members saving their own rows would reorder each
  other's (#729).

### The story

A tech rider asks _what does the desk have to find?_, which only a band that has already
played out can answer. A packing list asks _what do you bring to a gig?_, which a band can
answer on the day it forms. Every member of a band gets `/band/[slug]/packing`, the same
rule the rider uses and for the same reason.

Three verbs with three different permission rules. **Editing** is the row's owner or an
admin. **Assigning** lets anyone claim an unassigned row or release their own, with admins
assigning anybody. **Packing** — ticking a thing off as loaded — is anyone on the roster on
any row, because one person walks the list at load-out and it is not reliably an admin.

Rows that carry a `rider_kind` can be **promoted onto the tech rider**, which is the bridge
between the two features: walking through the easy door furnishes the rider on the way.

The bridge runs both ways (#3133). The rider page offers the viewer's waiting packing items in
place, and says the packing list is where to start when their corner is empty. The packing page
counts the stage items already on the rider.

### Code path

- **Read:** `getBandPackingPage` in `packing.remote.ts` — one load-bearing query, guarded at
  `member` with `staff: 'band.read'` so a staffer can read but not tick.
- **Edit:** `saveOwnItems` (no owner argument) and `saveItemsFor` (admin, names a target) in
  `src/lib/server/band/packing-service.ts`. The save is a **diff, not a replacement**:
  drafts carry ids scoped by `(listId, ownerUserId)`, so `packed`, `assignedUserId` and
  `promotedAt` survive an edit.
- **Assign:** `claimItem` is a conditional write carrying its own `assigned_user_id IS NULL`
  predicate; zero affected rows becomes `PackingAlreadyClaimedError`, which the remote
  renders as "somebody else is already bringing that" rather than a 422.
- **Pack / reset:** `setPacked`, and `resetPacked` which clears ticks in a `db.batch` and
  **leaves assignments alone** — two verbs, two lifetimes.
- **Promote:** `promoteOwnItems` → `appendOwnElements` in `rider-service.ts`.

### Data touched

- `packing_list` — one durable row per band, existing for `last_reset_at`.
- `packing_item` — two owner columns that are not redundant: `user_id` is whose gear it is,
  `assigned_user_id` is who is carrying it. The band's merch tub is the case forcing both.
- `rider_element` / `rider_input` — written by promotion, read by the on-page match.

### Where it breaks

- **A member's rider corner empties after they promote something.** `appendOwnElements`
  stopped reading the existing corner, or stopped carrying its inputs through.
  `replaceElementsForOwner` deletes and rebuilds, and `rider_input.element_id` is
  `on delete cascade`, so a promote that saves only the new rows takes the member's whole
  input list with it. Pinned by two tests in `packing-service.spec.ts`.
- **Something the band deleted from the rider keeps being suggested.** The nudge is gated on
  `promotedAt` as well as `onRider`. `onRider` alone re-suggests a deliberate deletion on
  every load; that difference is the whole reason both exist.
- **A tick re-seeds somebody's open editor.** A tick or a claim must not touch
  `packing_list.updated_at` — the page's `{#key}` remount keys off it.
- **The unassigned count reads zero on a list that plainly has gaps.** `assigned_user_id`
  null means "nobody has this"; a member leaving nulls it via `on delete set null`, which is
  the state the count should then show.

## 16. The staff audit log: who changed a member's account

- Not change-data capture over every table, because it answers "what changed in this table",
  not "what happened to this member" (#1131).
- Not a foreign key on the actor with `set null`, because purging a staff account would leave
  rows attributed to nobody (#1131).
- Not failing the action when the audit write fails, because the log is for accountability, not
  non-repudiation. Rolling back a change the staffer saw succeed costs more than a missing row
  (#1131).
- Not logging reads, because with a handful of staff a read log buries the writes (#1131).

### The story

Several people share staff access, so a member asking "who took my credits?" or "who
closed my account?" needs an answer that the current value of a row cannot give. Each
change to a member's authority, money or account existence appends one row naming the
action, the actor and a small payload. Staff read the latest twenty on the member's
**Account** tab, in the **History** card.

### Code path

- **Write:** `recordAuditEntry` in `src/lib/server/audit/audit-service.ts`. It takes the actor
  from `locals.user`, or records "System" outside a request. It never throws: a failed write
  goes to Sentry, because the action it describes has already happened.
- **Roles, profile, credits:** `updateUser` and `adjustCredits` in `users.remote.ts`, after the
  write succeeds. A profile edit records field names only.
- **Deactivate, reactivate, purge:** inside `deactivateUser` / `reactivateUser` / `purgeUser`
  in `user-service.ts`, so a member closing their own account is recorded too, and a bulk
  deactivation writes one row per member sharing `details.batchId`.
- **Read:** `getUserHistory` (`user.read`) → `listAuditEntriesForSubject`, rendered by
  `summarizeAuditEntry` in `src/lib/utils/audit-display.ts`.
- **Global log:** `/staff/system/audit` → `getAuditLog` (`audit.read`, which `user.read` does not
  grant) in `src/lib/remote/audit.remote.ts` → `listAuditEntries`, 50 rows a page, filtered by
  action, actor (matched against the stored name and email, so a purged staffer is still
  findable) and a from–to range in whole days.

### Data touched

- `audit_log` — append-only. `actor_user_id` is `set null` on delete, and the actor's name and
  email are copied in. `subject_id` is not a foreign key, so a purge's own row survives it.
- **Retention:** `/api/cron/sweep-audit-log`, in the daily batch, runs `sweepAuditLog` in
  `src/lib/server/audit/audit-retention.ts`. It deletes rows older than 24 months in batches of
  500, except `user.purged`. Those rows are kept, but lose `details.name`, `details.email` and
  the subject label once they are past the window. No other code deletes from the table, and a
  spec beside the sweep fails on any code that does.

### Projects and work orders

- Not a stored assignment mode, because it could disagree with the sign-ups and engagements it
  describes (#1806).
- Not a section as a text column, because sections are renamed, reordered and left empty
  (#1806).
- Not `contractor_job` renamed, because a table with children rebuilds on rename (#1806).
- Not a `blocked` status or column, because something would have to keep it right as blockers
  close. Not refusing to close a blocked task, because work gets done out of order; only a cycle
  is refused. Not due dates that move with their blockers, because the graph shows order, not
  time. Not cross-project dependencies, because they would need both projects' guards and show
  half a graph on each page (#2625).

- **Write:** task changes are recorded in the shared services the task page and the
  Tasks table call (`editTask`, `editShift`, `openShift`, `cancelOneShift`, `cancelShift`
  for the whole task, `resolveWorkOrder`,
  `assignToTask` and `unassignFromTask`, `claimShift` for a staff place on a shift,
  `releaseSignup`, `inviteToShift`), engagement steps in
  contractor-job-service.ts against the engagement's work order, and project edits, status
  moves, duty lists and sections in the project and section services.
- **Read:** `listActivity` in `src/lib/server/project/project-activity.ts` merges a project's
  entries, its work orders' entries, duty ticks (from `work_task`, never audited) and the
  origin chain (suggestion, ballots, project start, from their own rows). The project page's
  Activity sidebar and the task page render it, each loaded lazily.
- **Dependencies** (#2625): a task waits
  on others in its project through `work_order_dependency`, added and removed on the task page
  (`task-dependencies.ts`), and audited as `work_order.dependency_added` / `_removed`.
  `addDependency` refuses a loop with a recursive query. Blocked is the count of open blockers,
  read with the row (`openBlockersSql`); marking a blocked task done records `openBlockers` on
  `work_order.resolved`. Marking a task done or calling it off on its own runs
  `announceTasksReady`, which emits `volunteer.task_ready` for each assignee of a task that now
  waits on nothing open. Templates keep their own edges in `duty_list_item_dependency`, and
  `applyDutyList` copies them onto the tasks it stamps.

### Where it breaks

- **A task's history is missing an edit.** The edit went round the shared services; any new
  write path to `work_order` should end in `auditWorkOrderChange`.
- **A change shows no History row.** Look for the write in Sentry first; the action went
  through by design even when the insert failed.
- **A payload over 4 KB is dropped, not truncated.** The only free-text field is a credit
  adjustment's description.

## 17. The local resources directory

- Not a shared supplier and resource table, because it would put public descriptions on a spend
  rollup and invoice data near a public listing (#575).
- Not unowned `directory_entry` rows, because that is a third meaning for one table and a leak
  risk in every directory query (#575).
- Not categories as a `config.ts` constant, because adding one would need a deploy (#575).
- Not a terminal rejection, because staff hand a listing back with a note (#575).

### The story

Staff keep a public list of music businesses around Corvallis. They define categories, add
listings, which publish on save, and review anything pending. A listing that is not right is
returned with a note and can be published later. Removing one takes it off the page and keeps
the row.

### Code path

- **Public:** `getLocalResourceDirectory` (unguarded) → `listPublishedByCategory()`, which filters
  `status = 'published'` and `deleted_at is null` in SQL and groups rows in category order.
  Rendered by `ResourceDirectory.svelte` inside its own boundary above the tip form.
- **Staff:** `local-resources.remote.ts` behind `localResource.manage`, over
  `src/lib/server/local-resource/local-resource-service.ts`.
- **Tips:** `TipForm.svelte` → `submitLocalResourceTip` (Turnstile, unguarded) → `submitTip()`,
  which inserts a `pending` row with `submitterEmail` and emits `local_resource.submitted`. The
  listener in `local-resource-listener.ts` notifies holders of `localResource.manage` in-app.
  Publishing or returning a row that has a `submitterEmail` emits `local_resource.reviewed`, which
  emails the submitter (`dispatchEmailOnly`), quoting the `staffNote` on a return. A re-publish
  sends nothing.

### Where it breaks

- A tip that "did nothing": read `turnstileFailureMessage` first. `onfailure` suppresses Form's
  fallback toast, and the Turnstile token has no field to show its error in (#803).

- A category with listings cannot be deleted, including removed ones, because the foreign key
  restricts on them too.
- A website that is not http(s) is refused, since it is rendered as a public link.

## 18. Staff email change

- Not an editable email field, because it would turn the panel into an account-takeover tool
  (#820).
- Not approval from the old mailbox, because the old address is usually the one that does not
  work (#820).
- Not a GET link that applies the change, because a mail scanner or prefetch would apply it
  (#820).

### The story

A member typed their address wrong at signup and cannot sign in. Staff open their record,
**Account** tab, **Login email** card, and enter the right address. Nothing changes yet: a
confirmation link goes to the new address, and the card shows the pending request with
**Resend** and **Cancel request**. When the member clicks the link and presses **Confirm**, the
address is swapped and marked verified, every session is signed out, and the old address gets
a notice naming the new one, masked, with a button that emails contact@corvmc.org asking staff
to reverse the change. There is no one-click undo: a reversal is staff proposing the old address
again through the same card. The password is untouched.

Staff never move the login on their own say-so. The address is the credential, and a panel
that could set it directly could point any account at a mailbox staff control and reset the
password from there.

### Code path

- Card: `src/routes/staff/members/[id]/EmailChangeCard.svelte`, mounted by `AccountPanel`.
- Remotes: `src/lib/remote/email-change.remote.ts`. `requestEmailChange` and
  `cancelEmailChange` require `user.setEmail`; `getPendingEmailChange` requires `user.read` and
  returns `canChange` so the card hides its buttons from viewers without it.
- Service: `src/lib/server/user/email-change-service.ts`. `requestEmailChange` checks the
  address is new and unused, spends one of five daily sends (`allowRateLimited`), replaces any
  earlier request, and mails the link through the generic `notification` template.
- Landing page: `src/routes/(public)/confirm-email/[token]/+page.svelte`.
  `getEmailChangeRequest` only reads, so a mail client prefetching the link changes nothing;
  `confirmEmailChange` is the POST that applies it.

### Data touched

- `verification`: one row per pending request, `identifier = email-change:{userId}`, `value` =
  the new address, 24-hour `expires_at`. The link is an HMAC (`BETTER_AUTH_SECRET`) over
  `{userId}:{row id}` and works only while that row lives, so Cancel and a newer request
  both revoke it, and confirming deletes it.
- `user.email`, `user.email_verified`; `session` rows for the member are deleted.
- An unclaimed `subscriber` row at the new address is claimed, as on signup verification.
- The member's `subscriber` row under the old address moves to the new one, or merges into an
  unclaimed row already there (audiences move across; an unsubscribe travels, a bounce does
  not). A row another account holds is left alone.
- The Stripe customer's email, via `customers.update`. Best-effort: a Stripe failure goes to
  Sentry and the change still applies.
- `audit_log`: `user.email_change_requested` (actor: the staffer) when proposed, and
  `user.email_changed` (actor: the member, with both addresses) when applied.

### Where it breaks

- **"This link has expired or has already been used."** Also what a cancelled or superseded
  request shows. Check the card for a newer pending request before resending.
- **"That address now belongs to another account."** Someone took the address between the
  request and the click. Merging two accounts is out of scope.
- **The member still looks signed in for up to a minute** after confirming: `cookieCache`
  trusts the signed cookie for 60s, as it does after deactivation.
- **Resend refuses with "Too many confirmation emails".** Five sends per member per rolling
  day, counted in KV.

## 19. Market vendors: applications for a market day CMC hosts

A market vendor is an organization (#2622). Open question: #1504 (what the public sees).

- Not the public form prefilled from `vendor_detail`, because the form has no session, so anyone
  who typed a vendor's email would see that vendor's details (#2622).
- Not `vendor_detail` overwritten from each application, because a one-off request would replace
  what staff recorded (#2622).
- Not the thread's contact columns dropped, because the Inbox sends replies to them (#2622).

### The story

Staff make a listing a market day on its event page's Vendors tab (`/staff/events/[id]?tab=vendors`), setting when applications
close and how many tables there are. The public event page then shows **Apply for a table**.
A vendor with no account fills in `/events/[id]/vendors/apply`, and staff accept each vendor
with a table label, waitlist or decline. Each way a message goes to the vendor by email.
Accepted vendors are listed on the event page.

### Code path

- **Open:** `openMarketDayForm` → `openMarketDay` upserts `market_day` and sets the listing's
  `kind` to `market`.
- **Apply:** `submitVendorApplicationForm` checks Turnstile, then `submitApplication` refuses
  with `MarketClosedError` unless the listing is published, not started and before
  `applications_close_at`. It opens a `web` inbox thread and posts the application as its first
  message. `recordApplicantUnguarded` in `contact-service.ts` finds the vendor's organization
  through a contact already holding the email, or creates one named for the business with the
  person as its first contact, and gives it the `vendor` role. The thread is filed to that
  organization. A first application writes `vendor_detail`; a later one leaves it alone and takes
  its blank setup notes and website from it and the organization. The public form shows none of
  it. Then `market_vendor` is inserted with its own copy of what was asked.
- **Decide:** `decideVendorForm` → `decideApplication` moves the status and queues the written
  message as an inbox reply in the outbox, in the same batch (#2819). A refused send leaves the
  decision standing. The staff vendors page marks a row whose message has not gone ("Message not
  sent", from `latestDeliveries`), and `resendVendorDecisionForm` sends it again now with fresh
  attempts (`retryNow`). `withdrawn` is final.
- **Recipient (#2830):** every message to a vendor goes to the vendor organization's primary
  contact in Contacts (the first kept person with an email), read when the message is queued or
  resent. `addressVendorThread` in `vendor-recipient.ts` points the thread at that address in
  the same batch, so replies from it land on the same thread. Only an organization with no such
  contact falls back to the address typed on the application, and the staff vendors page says so
  under the contact. `vendor-recipient.spec.ts` fails a market sender that skips the resolver or
  reads an address off the thread. `waitlisted` (#2832) is reachable
  from `applied` and moves on to `accepted`, `declined` or `withdrawn`. While the market has
  free tables, both applications views name the first waitlisted vendor (`WaitlistPrompt`).
- **Guard:** `requireMarketDecider` in `market.remote.ts` takes the market's event id; a form
  acting on one vendor reads it off the vendor's row with `getVendorEventId`. It passes the
  market's vendor host (`can('market.host', { eventId })`), then a committee on the market's
  project (`requireProjectCommittee` on `getMarketProjectId`), with `event.manage` as staff cover
  (#1503). A market on no project is decided by its host and staff. Committee members decide
  from `/member/groups/[slug]/markets/[eventId]`, reached from the group's Projects tab; that view (`getCommitteeMarketVendors`) carries no contact details.
- **Vendor host (#2993):** a market's vendor host passes the same guard (`requireMarketDecider`)
  through `market.host`, a volunteer-role grant scoped to the vendor's own market, read off the
  vendor's row. The role's `grant_lead_days` opens it that many days before the market; it closes
  7 days after the shift. The host decides, seats, withdraws, checks in and takes table fees from
  `/member/volunteer/markets/[eventId]`, linked from their shift page. Setup and vendor contacts
  stay with `event.manage`. Staff set the lead time beside the role's grants.
- **Public list:** `getPublicMarket` → `listPublicVendors`, which names its columns and
  returns accepted rows only.
- **Table fee (#1502):** the market's setup carries a per-table fee and an opt-in sliding scale
  with a per-table floor. Accepting fixes `fee_cents` / `fee_floor_cents` on the vendor (times
  their tables) and appends a link to `/market/pay/[vendorId]` to the message. That page
  (`getVendorFeePage`, `payVendorFeeForm`, no account; the vendor id is the key) starts a
  `checkout()` with metadata `type: market_vendor_fee`. `recordVendorFeePaid` marks it paid from
  `checkout.completed`, and the checkout entries listener writes `market_fees` plus the card fee.
- **Refunds:** CMC cancelling refunds through `refund()` — declining an accepted vendor who
  paid, or `event.cancelled` for the market (`refundMarketFees`). A vendor who withdraws is
  not refunded.
- **Market day (#1505):** `/staff/events/[id]/vendors/check-in`,
  `/member/groups/[slug]/markets/[eventId]/check-in` and
  `/member/volunteer/markets/[eventId]/check-in` all render
  `src/lib/components/market/VendorCheckIn.svelte` over `getMarketDayCheckIn`, which lists
  accepted vendors and no-shows with no contact detail. `checkInVendorForm` stamps
  `checked_in_at` on an accepted vendor, or clears it. `markNoShowForm` moves `accepted` to
  `no_show` for a vendor not checked in, or back. No decision or withdrawal moves a no-show, and
  its fee is kept. `inviteBackForm` records `invite_back` and a note on an accepted vendor or a
  no-show. Its form starts with no answer chosen and a blank answer is refused. All three use
  `requireMarketDecider`. Tables still move on the staff vendors page (`setTableLabelForm`).
- **Invite back on the next application:** `listApplications` attaches `previous`: the newest
  invite-back record from a market that started earlier, matched on `organization_id`. Both
  applications views show it under the vendor.
- **Vendor setup:** the organization page (`/staff/contacts/[id]`) shows `vendor_detail` and
  the vendor's applications, and `saveVendorDetail` edits it under `contact.manage`.
  `event.manage` opens vendor organizations.

### Data touched

- `market_day`: one row per market listing, with the fee setup.
- `organization`, `party_role` (`vendor`), `contact` and `vendor_detail`: the vendor, its people
  and its standing setup (offering, tables, power, own table, tent, setup notes).
- `market_vendor`: one row per application, with `organization_id`, its own copy of what was
  asked (`tables_requested`, `needs_power`, `brings_own_table`, `brings_tent`, `notes`) and no
  contact columns. The linked `inbox_thread` is the conversation; its address follows the
  organization's primary contact each time a message is sent. Fee columns: `fee_cents`, `fee_floor_cents`,
  `paid_cents`, `paid_at`, `stripe_payment_record_id`, `refunded_at`. Day-of columns:
  `checked_in_at`, `invite_back` (null until someone says), `invite_back_note`.
- `financial_entry`: `market_fees` earned and `card_fees` spent, subject `market_vendor`.

### Where it breaks

- **A vendor was never told.** The decision is recorded even if the thread was deleted
  (`thread_id` set null). In that case no message is sent.
- **A returning vendor shows no invite-back record.** The match is on the organization. A
  vendor who applied from an address not on file became a second organization of the same name.
  Possible duplicates offers the two for merge, and merging joins their history.
- **Applications are open but nobody can apply.** Check that the listing is `published`. A
  draft market returns 404 on the apply page.

## 20. The incident & safety log

### The story

Whoever ran the night tells staff something went wrong — a neighbour called, a drummer fell on
the stairs, the lobby window was found cracked. A staffer records it from Governance → Incidents,
`/staff/incidents` (`/staff/moderation/incidents` redirects there; a record is at
`/staff/incidents/[id]`): when, where, what kind, a one-line summary and the account, optionally
linking a member who was involved. Follow-ups are notes under it. Staff resolve it with a
resolution, and reopen it if it comes back. Reading back is the list's status, kind and text
filters; the status filter starts at "Not resolved", which includes crew filings.

Crew of a show can file for it themselves from `/member/volunteer/shifts/[signupId]`. A filing
lands `reported`; staff accept it onto the log as `open`, or resolve it directly. The shift page
lists only what that member filed for that show, without staff notes.

The account is written once and later facts are notes, so the record reads the way it happened.
Recording an incident changes nothing on the linked member's account, and that member cannot see
it.

Follow-up work, such as a repair after a hazard, is a task made from the incident's Related tasks
card (#2758). It links to the incident (`work_order_link.incident_id`), starts on the show it
happened at, and links the involved member's contact record when one is kept and the viewer has
`contact.read`. The incident and the task keep their own status.

### Code path

- **Read:** `getIncidentLog` and `getIncidentDetail` in `incidents.remote.ts`, behind
  `incident.read`. Admin, staff, the site moderator and the volunteer coordinator hold it.
- **Write:** `recordIncidentForm`, `addIncidentNoteForm`, `resolveIncidentForm`,
  `reopenIncidentForm`, `acceptIncidentForm` and `setIncidentRetainForm`, behind
  `incident.record` (admin and staff), over `src/lib/server/incident/incident-service.ts`.
- **File:** `fileShowIncidentForm`, behind `requireCapability('incident.file', { eventId })`.
  `incident.file` is a volunteer-role grant: a `confirmed` or `completed` signup, on a shift of
  that event that was not called off, in a role carrying the grant, from the shift's start until
  7 days after it ends. `listIncidentsFiledBy` feeds the filer's own list.
- **Resolve** is a conditional update on `status != 'resolved'`; **reopen** clears the old
  resolution and writes it to an `incident.reopened` audit entry.
- **Retention:** `/api/cron/sweep-incidents` runs `sweepExpiredIncidents()` in
  `incident-retention.ts` daily. It deletes every incident that happened more than seven years ago
  and is not marked `retain`, and writes an `incident.deleted` audit entry for each, actor System.
  Marking or releasing `retain` takes a reason, kept as an `incident.retention_changed` audit
  entry. `audit-retention.ts` keeps `incident.reopened` and `incident.retention_changed` past the
  audit log's 24 months while the incident exists.

### Data touched

- `incident` — the account, written once. Author and resolver FKs are `set null`; the reporter's
  name is copied beside the FK, so purging an account does not anonymise a report. `eventId`
  names the show a crew member filed at; `retain` exempts the row from the sweep.
- `incident_note` — append-only follow-ups, each with the author's name as written. They cascade
  with their incident.
- `audit_log` — reopenings, retention changes and sweep deletions only. The incident tables are
  their own trail for everything else.

### Where it breaks

- Nothing acts on the member linked. Enforcement is the moderation surfaces' job.
- Staff cannot delete an incident. Only the retention sweep does, and the `incident.deleted`
  audit entry is then the only trace of it.
- A crew member sees no filing form → their signup is `claimed` rather than `confirmed`, the role
  lacks the `incident.file` grant, or the window closed 7 days after the shift ended.

## 21. Sponsors and grants: what comes due next

- Not a `project_id` on each task-like table instead of a project per grant, because a grant
  would have no owner, budget link or template (#2622).
- Not each stage template applied on a status change, because a status set by mistake would
  stamp tasks nobody asked for. An offer costs one click (#2622).
- Not a NOT NULL `project_id`, because adding one to a populated table is a rebuild on D1
  (#2622).
- Not a `kind` column on `organization`, because one business can be several things in the
  same year. Not likely duplicates merged automatically, because a shared `info@` or front-desk
  number belongs to an organization, not a person (#2622).

### The story

The Development committee signs sponsors and applies for grants. They are two modules over one
set of parties: a sponsor or a funder is an `organization` holding that role (#2622), and the
person there is a `contact`. A sponsor is a business with a history of terms; a grant is an application to a funder. Staff
read both on `/staff/funding`, by stage, whatever needs something soonest first. Status moves by
hand through each edit form, with no side effects.

Each grant application and sponsorship is a project of kind `grant` or `sponsorship`, made with it
and owned by the Development committee. The work (the application's steps, the reports an award
owes, follow-ups) is that project's tasks, with due dates, assignees and committee reminders.

### Code path

- **Funding (`/staff/funding`):** `getFunding` in `funding.remote.ts` reads grants for a viewer
  holding `grant.read` and sponsorships for one holding `sponsor.read`, and refuses a viewer with
  neither. `listFunding` in `development/funding-service.ts` maps each status onto a stage
  (prospect, applied, active, closed) and orders a stage by `nextOn`, the sooner of its next open
  task and its deadline. A closed row with open work stays listed. `/staff/grants`,
  `/staff/sponsors` and `/staff/agreements` redirect here.

- **Sponsors:** `getSponsorDetail` in `sponsors.remote.ts`, guarded by `sponsor.read`, calls
  `getSponsor` in `sponsor-service.ts` with `clubToday()`.
  `sponsorshipDeadline` is pure: an active term's end, nothing otherwise. Writes are guarded by
  `sponsor.manage`; `createSponsorship` refuses an organization without the `sponsor` role.
- **Retiring a sponsor or funder (#1615):** it is archived, not deleted. `archiveOrganization`
  in `contacts.remote.ts`, guarded by `contact.manage`, calls `setOrganizationArchived`, which
  stamps `organization.archivedAt`. An archived organization leaves the lists and pickers
  (`listOrganizations` without `includeArchived`); a grant or sponsorship that already names it
  keeps it, and `getGrantDetail` keeps an archived funder pickable on the application that names
  it. `deleteOrganization` exists for a row that
  should never have been made: `deleteUnusedOrganization` deletes only an organization with no
  role, person, record, link or act listing, so a sponsor or funder is never deleted while it
  holds that role.
- **Grants:** `getGrantDetail` / `getFunders` in `grants.remote.ts`, guarded by
  `grant.read`. `grantDeadline` in `grant-service.ts` is pure: apply-by for a prospect and the
  award's end once awarded. Writes are guarded by `grant.manage`; `createGrant` refuses an
  organization without the `funder` role. A funder is archived, not deleted, as a sponsor is.
- **The project (#2622):** `createGrant` and `createSponsorship` write the project, its `owner`
  row and the side-table row in one batch, through `funding-project.ts` in
  `src/lib/server/development/`. The owner is the live committee holding `grant.manage` or
  `sponsor.manage`, `development-committee` first; with none, the project has no committee.
  `createGrant` then stamps the template whose `duty_list.grant_stage` is `application`, timed
  from the apply-by date (the `apply_by`, `award_start` and `award_end` anchors read the grant's
  dates). Without that date its tasks wait, and `updateGrant` places them once it is set. Editing
  the title renames the project; deleting the row deletes the project and its tasks. The three
  stage templates come from a migration and carry their help text in each item's notes.
- **Tasks and the next step:** a task added by hand to a grant or sponsorship project carries
  the owning committee (`createTask`), so its reminders reach the committee while nobody holds
  it. `nextOpenTasks` names each project's earliest open task, soonest due first; the grant page
  and each sponsorship row show it.
- **Stage offers:** `grantStageOffers` offers the `award` template once a grant is Awarded and
  the `close_out` template from 30 days before its award end, each until it is on the project.
  The grant page shows each offer with one button (`applyGrantStage`); nothing applies them
  unasked.
- **Funded project:** `funds_project_id` on a grant or sponsorship names what the money pays
  for, never another grant or sponsorship project (`assertFundable`). `getProjectBurn` returns
  `funding`: awarded or closed grants and active or ended sponsorships naming the project, each
  listed, beside the spend and never subtracted from it. The project's budget report shows them.
- **People:** each form's contact name, email and phone is the organization's first `contact`,
  written and read through `primary-contact.ts`, which calls `contact-service.ts`. Seeing them needs
  `contact.read` and changing them `contact.manage`, which staff and the Development committee
  hold. A new person whose normalized email is already on file attaches to that contact rather
  than making a second one (`createContact`, `setPrimaryContact`).
- **Contacts (`/staff/contacts`):** one table of every organization and every person with no
  organization (#2760), filtered by role (several at once), type, search (name, main person,
  website) and archived, and sorted by name, last activity or next task due. Filters and sort live
  in the URL; `listContacts` (`party/contact-list.ts`) filters, sorts and pages on the server. An
  organization's row and page open to `contact.read`, or to one of its roles' own capability
  (`grant.read`, `sponsor.read`, `contractor.read`), which sees only those roles' rows and role
  options, without the people. Person rows need `contact.read`. Every write needs `contact.manage`. A
  contractor is added from the contractor view (`?role=contractor`), which asks for the trade.
  `/staff/contractors`, `/staff/contractors/[id]`, `/staff/grants/funders` and
  `/staff/sponsors/[id]` redirect into Contacts (#2764). An organization page shows each role's
  section only to that role's capability: grant applications to `grant.read`; contractor details
  and jobs to `contractor.read`; a sponsor's logo, sponsorships (anchored `#sponsorships`, where
  Funding links) and event placements to `sponsor.read`. An organization with no role, person or
  record can be deleted (`deleteOrganization`, `contact.manage`). Possible duplicates
  (`/staff/contacts/duplicates`) lists people with the same name or phone and organizations with
  the same website domain or the same name (case, punctuation and a trailing "Co.", "Inc." or
  "LLC" ignored); merging moves roles, records, people, notes and task links to the one
  kept, deletes the other, and writes `contact.merged` or `organization.merged` to the audit log.
  The list shows each organization's last activity (its latest note, `contact.read`) and next
  open task (`project.read`): the soonest-due open task linked to it, on its contractor jobs, or on
  its grants' and sponsorships' projects.
- **Timeline (#2622):** an organization's page and a person's page
  (`/staff/contacts/people/[id]`) show one timeline, newest first, read by `getPartyTimeline`
  under `contact.read`: notes staff log (`activity`: call, meeting, email or note, on a day, added,
  edited and deleted under `contact.manage`), Inbox conversations filed to it, the audit entries for the organization and for its
  grant and sponsorship projects and contractor jobs, and the tasks linked to it through
  `work_order_link` that were marked done, in-kind gifts from it, and the campaigns sent or delivered to its people (a `campaign_send` row matched through `contact.subscriber_id`; for an organization, every person kept there). Follow-ups are tasks: Related tasks on the same pages
  adds one linked to the record. A staff Inbox conversation is filed from its Details panel
  (`fileThreadForm`, `inbox.reply` and `contact.manage`) to an organization or person; one from an
  address on file is offered for filing to that person (#2630). Not a type and id pair on the
  task, because it has no foreign key and a deleted record leaves a dangling link. Not a JSON
  array of targets on `work_order`, because SQLite cannot index membership and two edits can
  overwrite each other. Not a stored timeline table, because every source already has its own
  rows (#2630).
- **In-kind gifts (#2727):** a gift of goods or services that is neither stock nor volunteer
  time (printing, food, a free night at a venue) is recorded from the giver's timeline under
  `finance.refund` (`recordGiftForm`, `finance/in-kind-gift.ts`). It writes one `in_kind`
  `donation` entry with the fair value, the day, an optional project, and the organization or
  person as its subject; `metadata.giftId` lets one gift be reversed without the giver's others.
  Gifts are not moved by a merge: the ledger is append-only, so the rows stay under the merged-away
  party. Donated stock is still recorded as an acquisition, and specialized volunteer time
  through hour logs.
- **Retention:** a contact with a `retain_until` stays visible until that date, and
  `/api/cron/sweep-contacts` deletes it, with its roles, once the date passes. An act's contact
  is given a horizon a year out when the act becomes a member band.
- The sort and date display are shared, in `src/lib/utils/deadline.ts`.
- **Archive:** a sponsor or funder with history is archived (`archivedAt`) rather than deleted
  (#1577). It leaves the list until "Show archived", keeps its history, and can be restored. An
  archived funder stays pickable on an application that already names it.
- **Reminders (#1477):** `development_deadline_14d` and `development_deadline_3d` in
  `src/lib/server/reminders/registry.ts` read `listDevelopmentDeadlinesBetween` (in
  `src/lib/server/development/deadline-service.ts`) over every open deadline: a prospect's
  apply-by, an award's end, and an active sponsorship's end. Reports are tasks, reminded as
  tasks. The first
  stage covers 4 to 14 days out and the second 0 to 3, so one drain sends one stage and a
  past deadline gets none. The subject is `<module>:<deadline>:<date>`, so a moved date is
  reminded again. `development.deadline_due` fans out to holders of `grant.manage` or
  `sponsor.manage` as `development_deadline`. The staff dashboard lists the same deadlines
  through the next 30 days, overdue ones included, to whoever holds the matching `read`.
- **Sponsored placement (#583):** `placeSponsorship` puts one sponsorship on one event, crediting
  it on the public event page, in blasts about that event, or both. `creditsForEvent` in
  `credit-service.ts` reads it, and `toCredits` credits only an `active` or `ended` term, naming
  each sponsor once. `getPublicEventDetail` renders the result through `SponsorCredit.svelte`.
  `campaign-delivery.ts` and the stored preview append `withSponsorCredit` below the body of any
  campaign with an `eventId`. Both use `SPONSOR_CREDIT_LEAD` from `src/lib/utils/sponsor-credit.ts`.
  The credit is read when the campaign renders, so a placement added after drafting still goes out.
- A sponsor's logo is a `media_attachment` (`sponsor`, slot `logo`), swept like any other.

### Data touched

- `organization`, `sponsorship`, `sponsor_placement`, `grant_application`, and the `project`,
  `project_committee` and `work_order` rows each one's work lives in. Dates are
  `YYYY-MM-DD` text, compared as strings. The amount columns are `notAccounting` in
  `money-map.ts`; an award arrives outside the app, as a manual `grant` entry.

### Where it breaks

- **A deadline shows a day early or late.** Something parsed a date column as a `Date`.
  `new Date('2026-10-01')` is UTC midnight, the day before in Corvallis. Display goes through
  `formatIsoDay`, and comparisons stay on the strings.
- **A grant has no tasks.** The `application` template was inactive or missing when it was
  created, or the stamp failed (reported to Sentry as `grant.template`). Apply it from the
  project page.
- **Nobody was reminded.** Nobody holds `grant.manage` or `sponsor.manage` through a position.
  The fan-out goes to capability holders, not to the Development committee (#607).
- **A placed sponsor does not show.** Its sponsorship is still Pitched. Pitches and declined terms
  are never credited publicly.

## 22. Renewals: CMC's own permits, licenses and insurance

Renewals are recurring work (#2611).

- Not a separate renewals module, because recurring work already has a due date, an assignee
  and a reminder (#2611).
- Not a calendar-date mode on recurring work, because generate-on-close dates the next
  occurrence from the close. Staff correct the open work order's due date by hand, at most once
  a term (#2611).

### The story

The collective holds things that expire: a liability policy, a business license, a sound permit.
Each one is a `maintenance_schedule` named "Renew <name>", on a yearly interval, shown in the
Schedule's Recurring view. Its notes carry the issuer and the reference number. The open work
order is due about a month before the expiry date, and its assignee is the person who renews it.
Resolving it writes next year's.

### Code path

The recurring-work path in full: `maintenance-schedules.remote.ts` and
`src/lib/server/volunteer/maintenance-schedule-service.ts`. Nothing is specific to renewals.

### Where it breaks

- **The next one is due on the wrong day.** Generate-on-close dates the next occurrence from the
  close, not from the certificate. A renewal resolved late or early moves next year's due date
  with it; fix the open work order's date by hand.
- **The certificate is not in the app.** Recurring work holds no documents.

## 23. Formal ballots: a frozen roll, a secret or recorded vote, a certified result

- Not a row per vote with no user id and no timestamp, because SQLite's implicit `rowid` grows
  with each insert, so ordering both tables by `rowid` pairs voters with choices (#577).
- Not cryptographic secrecy, because the design is secret from the app and its tables, not from
  a Cloudflare account holder or whoever deploys the Worker. An election that needs that uses a
  managed service (#1452).

### The story

A committee chair, or staff for a member-wide question, drafts a ballot: the question, 2 to 10
choices, the closing day and a named certifier. **Open** freezes the roll. For a committee ballot,
that is the committee's active roster; for a member-wide ballot, it is members of record plus staff
overrides. Electors are notified.

Electors vote from `/member/ballots/[id]`:

- a committee vote is recorded and can be changed until the close;
- a member-wide vote is secret and final.

A **member of record** is an account that is neither deleted nor banned, was created at least
`ballot.memberOfRecordDays` before the ballot opens, and has completed or been waived through
orientation. Holders of `ballot.manage` include or exclude a member by hand on a member-wide
ballot, with a reason, audited as `ballot.elector_overridden`. On a draft an override applies at
open; on an open ballot it changes the roll at once, and an exclude is refused for anyone who
has already voted.

Nobody sees a tally until the close. After it, the certifier certifies the result, and every member
is told. Certifying includes the certifier's call on whether the result **passed**: the app never
infers it from the tally, so "which of three venues?" can pass as well as "yes or no?".

A ballot can decide something. Staff put a suggestion to a ballot from its staff page, and the
suggestion reads **In ballot** once voting opens (back to Open if the ballot is cancelled). A
ballot certified as not passed declines that suggestion, with the certified result as the
response. One certified as passed offers **Start project** to holders of `project.manage`. That creates the project linked to the ballot and
the suggestion, and moves the suggestion to Planned. The project's staff page shows the chain under
"Why this exists".

### Code path

- **Remote:** `src/lib/remote/ballots.remote.ts`.
  - A member-wide ballot is managed only through `ballot.manage`.
  - A committee ballot is managed through `requireGroupRole({ id: ballot.groupId }, 'admin')`, or
    `ballot.manage`.
  - `getBallotPage` 404s a draft for non-managers, and an open or closed ballot for anyone not
    involved.
- **Service:** `src/lib/server/ballot/ballot-service.ts`.
  - `openBallot` is one `db.batch`: the conditional stamp, `INSERT … SELECT` of the roll,
    zeroed counters, and the roll size.
  - `castVote` for a secret ballot batches the participation insert, then `votes = votes + 1`.
  - `getTally` refuses until `closes_at`.
  - `certifyBallot` snapshots `certified_result`.
  - `setElectorOverride` audits `ballot.elector_overridden`.
- **Fan-out:** `ballot-fanout.ts`, from the `ballot.opened` and `ballot.certified` events. Each
  email is an outbox row (#2971).
- **The chain:** `src/lib/server/project/decision-chain.ts` (`startProjectFromBallot`,
  `getProjectOrigin`, `getSuggestionChain`, `getBallotChain`), with the form in `projects.remote.ts`.

### Data touched

- `ballot` (with `suggestion_id` and `project_id` for what it decides), `ballot_option`,
  `ballot_elector`, `ballot_elector_override`.
- `suggestion.status` (`in_ballot`, then `planned`) and `project.ballot_id`.
- **Secret ballots:**
  - `ballot_participation` records who voted: no option, no timestamp.
  - `ballot_choice` is a per-option counter: no user and no timestamp.
  - `ballot-secrecy.spec.ts` fails if a join path between them appears.
- **Recorded ballots:** `ballot_recorded_vote`.
- `notification` rows (`ballot_opened`, `ballot_result`) and `audit_log`.

### Where it breaks

- Secrecy is from the app, not from Cloudflare account holders. D1 Time Travel can diff the database
  between two votes. The decision record states this limit.
- A member purged before certification drops out of the participation count but not the counter.
  The certified snapshot is taken from the live tables at that moment.
- The member-of-record age is `ballot.memberOfRecordDays` in site config (default 60). It is read at
  open, so changing it moves only ballots not yet opened.

## 24. Group applications: applying to a club or a committee

One application mechanism serves clubs and committees (#1700; #1727–#1730).

- Not a `requested` roster status, because it carried no content and blocked re-applying
  (#1700).
- Not two paths for clubs and committees, because members saw contradictory answers about the
  same committee (#1700).

### The story

A group decides how people get in with its `joinPolicy`. `open` groups take a join straight to an
active membership. `invite_only` groups grow by invitation only. A `by_application` group takes
**applications**, and every committee is one. A member applies to a club from its Apply dialog,
which shows the club's `joinInstructions` above one optional question. A committee's Apply button on
`/member/groups` opens a dialog with that committee ticked. One application there can name
several committees and answers the board's two questions.

A reviewer answers for each group separately. They can mark the applicant contacted, accept, or
decline with a reason the applicant sees. The reviewers are the group's owner and admins, of any
kind. For committees only, holders of `committee.reviewApplications` (the volunteer coordinator)
can also review, from `/staff/committees`. Accepting **invites** the applicant, who then accepts
the invitation like any other. The applicant sees each decision and its reason on
`/member/groups`. They can withdraw while a choice is still open, and can apply again once
nothing is open for that group.

### The code path

- **Apply:** `applyToGroups` in `src/lib/remote/group-applications.remote.ts` →
  `submitApplication()` in `src/lib/server/group/application-service.ts`.
  - The policy is read from each group row.
  - Several groups are allowed only when all of them are committees.
  - Answers are filtered to that kind's `groupApplicationQuestions`.
  - Groups the applicant is already on, or has an open choice for, are dropped.
  - It emits `group.application_submitted` once per group it lands on. The listener resolves
    reviewers through `application-reviewers.ts` and notifies them (#1726).
- **Review:** `markApplicantContacted`, `acceptGroupApplication` and `declineGroupApplication` →
  `requireApplicationReviewer()` in `group-context.ts`, then `markContacted` /
  `acceptApplication` (which calls `invite()`) / `declineApplication`. Each write re-scopes the
  choice id to the group the guard resolved.
- **Read:**
  - `getMemberGroup` and `getStaffGroupPage` return `applications` to a viewer the guard would
    admit, and `ApplicationsCard` renders them.
  - `getMemberGroups` returns `applied`, the applicant's latest choice per group.
  - `getStaffCommittees` counts open applications per committee on `/staff/committees`, and
    `getStaffCommitteePage` lists them on `/staff/committees/[id]` for a capability holder.
- `joinGroupForm` / `joinGroup()` serve `open` groups only, and throw `ApplyInsteadError` for a
  `by_application` group.

### Data touched

- `group_application`: who applied, the answers as JSON keyed by question id, and `withdrawn_at`.
- `group_application_choice`: one row per group named, with `status`, `review_notes` and the
  decider.
- `group_member` is written only when an application is accepted, as a `pending` invitation.
- The migration `*_group_application_backfill` copied `committee_application*` across and turned
  every `requested` roster row into an application. It deleted those rows and set every committee
  to `by_application`. `*_group_application_recopy` repeated the copy for stragglers, and the next
  migration dropped the old tables. `'requested'` is no longer a roster status.

### Where it breaks

- **A committee set back to `invite_only` stops taking applications.** Its Apply button disappears
  and `submitApplication` refuses it. Open choices stay answerable.
- **`group.manage` alone cannot decide an application.** A staffer who is not the group's owner or
  admin sees no card. On a committee they need `committee.reviewApplications`.

## 25. Classifieds: wanted and offered posts

Switched off: `surfaces.classifieds` in `src/lib/config.ts` is `false` (#2116), so every route and
remote 404s through `requireSurface('classifieds')` until a deploy turns it on.

### The story

A member posts a short wanted or offered notice in a category, optionally tagged and optionally
posted as a band they run. It stays on `/member/classifieds` for 30 days unless the author renews
it, and the author closes it once it is filled. Others answer by direct message, or through the
author's or band's profile when direct messages are off. A report withholds the post until staff
decide.

### Code path

- **Post:** `createClassified` → `createPost()` in
  `src/lib/server/classified/classified-service.ts`. At most `MAX_OPEN_CLASSIFIEDS` (5) open,
  unexpired posts per member. An author whose `classified` standing is restricted posts into
  `pending_review`.
- **On the board:** `status = 'open'`, `visibility = 'visible'` and `expires_at` in the future,
  computed at read time (`onBoard`); no cron job expires anything. The author and staff see a post
  in every state; anyone else gets a 404.
- **Edit, renew, close:** author only. An edit to a hidden post, or by a restricted author, returns
  it to `pending_review`. A renewal resets `expires_at` and refuses a closed or hidden post.
- **Expiry reminder:** the `classified_expiring` entry in `src/lib/server/reminders/registry.ts`
  emails the author `CLASSIFIED_EXPIRY_REMINDER_DAYS` (3) before a post on the board expires, via
  `listPostsExpiringBetween`. The subject carries `expires_at`, so a renewed post is reminded again.
  The entry returns nothing while the surface is off.
- **Report:** `reportClassified` files a `content_flag` (`classified_post`), and `createFlag` moves
  the post to `under_review`. Resolving the flag in `flag-service.ts` hides an upheld post with the
  staff note and restores a dismissed one; an upheld report also restricts the author's
  `classified` standing.
- **Staff:** `/staff/classifieds` under `listing.review`; `moderateClassified` hides (a note is
  required) or restores.
- **Author notice:** `setVisibility` emits `classified.moderated` when staff move a post to
  `visible` (approve or restore) or `hidden` (take down, with the note), and the
  `classified_moderated` notification tells the author. A report's `under_review` and an author's
  own `pending_review` send nothing, and neither does a staffer moderating their own post.
- **Matching posts:** `getMemberDashboard` adds up to six posts on the board that share a tag with
  the member's directory profile (`listPostsMatching`), shown by `ClassifiedMatchesCard` on
  `/member`. Genre and skill match the same kind; a post's instrument matches one the member plays
  or, on an offered post, one their project is seeking. Empty while the surface is off. Not a
  stored reminder time per post, because every renewal would owe it a reschedule; the sweep
  derives it from `expires_at`. Not matching by free text, because text matching would need
  ranking (#2549).

### Data touched

`classified_post`, `classified_post_tag` (instrument, genre and skill values normalised like
`directory_tag`), `content_flag`, `member_standing`.

---

## 26. The staff member record

### The story

A member calls about a cancelled booking, missing credits or a band. Staff open
`/staff/members/[id]`, or the side panel on the Members lists, and read the answer from one
record: an identity header and scoreboard above nine tabs — Overview, Space, Bands, Volunteer,
Instructor, Money, Comms, Moderation and Account. A tab's badge counts only things that want a
staff member. The Overview badge counts every attention item, such as a deactivated account, an
open report, an overdue loan or an unpaid booking.

### Code path

- Page: `src/routes/staff/members/[id]/+page.svelte` mirrors the tab into `?tab=` with a
  shallow update, so a tab change is not a navigation. `tabs.ts` holds the tab keys.
- Record: `MemberRecord.svelte`, shared by the page and `MemberRecordPanel.svelte`. A tab mounts
  on first visit and is hidden, not unmounted, after that. Its queries run once, and a half-typed
  Account edit survives a tab change.
- First paint is one query, `getUserPage` (`user.read`). It returns `getUser` and
  `getUserOverview`, which back the header, scoreboard, every tab badge and the Overview tab.
  Every other tab fetches its own data (`getUserReservations`, `getUserMembership`,
  `getUserCreditHistory`, `getUserHistory`, …) when first opened.
- Service: `getUserOverview` in `src/lib/server/user/user-overview-service.ts`.
- No tab is gated on a feature flag. A switched-off program shows its empty state.

### Where it breaks

- **A tab key in the URL that does not exist** falls back to Overview (`parseTab`).

## 27. View as member

### The story

An admin supporting a member opens the member's record, chooses **View as member** on the
Account tab, and lands on `/member` signed in as that member. A banner on every page names the
member and offers **Stop**, which returns the admin to the record (#2847). While viewing, the
admin may act for the member, such as fixing a booking. Payments, password changes and email
changes are refused.

### Code path

- **Who:** `assertMayImpersonate` in `src/lib/server/impersonation/impersonation-service.ts`.
  The viewer must hold the `admin` role (`positionsFor`), not a capability, so no position
  matrix or committee grant can give it. An admin is never viewed as, nor oneself, nor a closed
  account. `canImpersonate` decides whether the button shows.
- **Start and stop:** `startImpersonation` / `stopImpersonation` in `impersonation.remote.ts`
  call the `impersonation` better-auth plugin (`impersonation-plugin.ts`, `SERVER_ONLY`). It
  creates a session for the member with `session.impersonated_by` set and keeps the admin's
  session token in the signed `admin_session` cookie until Stop. The view-as session lasts an
  hour. better-auth's admin plugin is not used: its other endpoints gate on a `user.role`
  column this app does not have.
- **Request:** `handleBetterAuth` in `hooks.server.ts` sets `locals.impersonator` to the
  admin, refuses better-auth's own credential endpoints (`refusedWhileImpersonating`), and after
  the response writes `user.impersonated_write` for every request that could write
  (`auditImpersonatedRequest`): method, path and status.
- **Refusals:** `refuseWhileImpersonating` (`impersonation-guard.ts`) in `checkout()`, the
  password, account-deletion and email-change remotes, and in the `stripe` gateway proxy, which
  turns every call but `retrieve` and `list` into a 403 while viewing.
- **Audit:** `user.impersonation_started` and `user.impersonation_stopped`, and any other entry
  written meanwhile, name the admin as actor (`currentActor` reads `locals.impersonator`) and the
  member as subject. They show in the member's History card.
- **Banner:** `ImpersonationBanner.svelte` in the root layout, over `getImpersonation`.

### Data touched

- `session.impersonated_by`: the admin's user id on a view-as session.
- `audit_log`: the three actions above.

### Where it breaks

- **Stop signs the admin out.** The admin's own session ended while they were viewing; sign in
  again.
- **A payment button returns 403 while viewing.** By design; the member pays for themselves.
- **Specs:** `impersonation-service.spec.ts` (who may, the audit rows) and
  `impersonation-refusals.spec.ts` (the gateway refuses writes; every remote that changes a
  password or email calls `refuseWhileImpersonating`).

## Cross-cutting patterns worth internalizing

- **Everything money-related converges on two Stripe entry points:** `checkout()` in
  `finance/payment-service.ts` (one-off) and `createCheckoutSession()` in
  `finance/subscription-service.ts` (recurring) — and one webhook route that fans out via
  `webhookHandlerMap`. New paid features should reuse these, put a discriminator in the
  Checkout Session `metadata`, and fulfill from a `checkout.completed` listener.
- **Status transitions are atomic conditional updates** (`UPDATE ... WHERE status IN
(...)` + row-count check — see `updateStatus()` in `reservation-service.ts`), because
  D1 has no transactions. Follow the same pattern for any new state machine.
- **Side effects ride the event bus** and must stay idempotent — Stripe re-delivery and
  cron overlap both re-run them.
- **Feature switches gate whole workflows** (`requireFeature()`, `requireSurface()`); when
  something "doesn't exist" in production, check `surfaces` in `src/lib/config.ts` first.
