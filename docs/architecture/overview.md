# System Architecture Overview

This document explains how the CorvMC app is wired, for a developer who knows web
development but may be new to SvelteKit remote functions or Cloudflare Workers. Everything
here is traced from source — file paths are given so you can read the real thing.

Companion documents:

- [Local dev quickstart](../development/local-dev-quickstart.md) — get it running first
- [Business workflows](../development/business-workflows.md) — what the app _does_, traced through code
- [Operations manual](operations-manual.md) — deploys, secrets, integrations, cron
- [Deployment checklist](deployment-checklist.md) — first-time production provisioning

## Big picture

The whole app is **one Cloudflare Worker** (named `corvmc`) running a SvelteKit 2 / Svelte 5
server build. There is no separate API server, no queue worker, no VM.

```
                    ┌──────────────────────────────────────────────┐
  Browser ────────▶ │  Cloudflare Worker "corvmc"                  │
                    │  (SvelteKit app, .svelte-kit/cloudflare)     │
  Stripe webhooks ─▶│                                              │──▶ Stripe API
  Postmark inbound ▶│  Bindings:                                   │──▶ Postmark (email)
  Twilio inbound ──▶│   DB        → D1 (SQLite database)           │──▶ Twilio (SMS)
                    │   R2_BUCKET → R2 (media/file storage)        │──▶ U-Tec API (door locks)
  Cron triggers ───▶│   KV        → KV (site config cache)         │──▶ Sentry (errors/traces)
  (wrangler.toml)   │   ASSETS    → static files                   │──▶ Legacy Laravel app
  (POST /api/cron/*)└──────────────────────────────────────────────┘    (bcrypt verify only)
```

The bindings (`DB`, `R2_BUCKET`, `KV`, `ASSETS`, and `BROWSER` for Browser Rendering, which only
the calendar and print posters use) are declared in `wrangler.toml` and read from
`env` in `cloudflare:workers` (typed by `Cloudflare.Env` in `src/app.d.ts`; kit 3 has no
`event.platform`). The first thing the server hook does is hand them to the module-level
singletons:

```ts
// src/hooks.server.ts
import { env as bindings, waitUntil } from 'cloudflare:workers';

const handleBetterAuth: Handle = async ({ event, resolve }) => {
	if (bindings.DB) initDb(bindings.DB);
	if (bindings.R2_BUCKET) initStorage(bindings.R2_BUCKET);
	if (bindings.R2_PRIVATE) initPrivateStorage(bindings.R2_PRIVATE);
	if (bindings.KV) initKv(bindings.KV);
	registerWaitUntil(waitUntil);
```

Only the Worker may import `cloudflare:workers`: services reach `waitUntil` through
`registerWaitUntil` in `src/lib/server/after-response.ts`, because seeds and scripts load them
under tsx. Environment variables read through `$app/env/*` must be declared in
`src/env.ts`, which kit 3 treats as the full list.

Everywhere else in server code, `db`, storage, and KV are imported directly (e.g.
`import { db } from '#lib/server/db/index.js'`). Those imports are lazy proxies — if you use them
before `hooks.server.ts` ran (say, in a standalone script), you get an explicit error from
`src/lib/server/db/index.ts`: `Database not initialized — call initDb(d1) in hooks.server.ts first`.

## The data layer: remote functions, not load functions

This is the part most likely to surprise a SvelteKit developer: **the app has essentially no
`+page.server.ts` load functions and no hand-rolled JSON API routes for its own UI.** All
reads and writes go through SvelteKit **remote functions** — `query()` and `form()` from
`$app/server` — defined in the 21 files under `src/lib/remote/*.remote.ts`.

A remote function is a server function you can import and call directly from a Svelte
component; SvelteKit turns the call into an HTTP request automatically. Docs:
<https://svelte.dev/docs/kit/remote-functions>.

### Reads: `query()`

```ts
// src/lib/remote/reservations.remote.ts
export const getReservationPayment = query(z.string(), async (id) => {
	const currentUser = requireUser();

	const [row] = await db.select().from(reservation).where(eq(reservation.id, id)).limit(1);

	if (!row) throw error(404, 'Reservation not found');
	if (row.createdByUserId !== currentUser.id) throw error(403, 'Not your reservation');
	if (!isAwaitingPayment(row)) throw error(400, 'This reservation is not awaiting payment');

	const hourlyRateCents = await config<number>('reservation.hourlyRateCents');
	// ... compute duration, total, credit balance ...
});
```

The anatomy repeats across every query in the codebase:

1. **Zod schema** as the first argument validates the input (`z.string()` here).
2. **Auth guard** as the first statement (`requireUser()` — see the auth section below).
3. **Authorization check** against the loaded row (owner or staff).
4. Business logic / DB reads.

And the component side — note there is no load function; the page awaits the query
directly in `$derived`:

```ts
// src/routes/member/reservations/[id]/pay/+page.svelte (inside <script lang="ts">)
import { payReservation, getReservationPayment } from '#lib/remote/reservations.remote.js';
import { page } from '$app/state';

let data = $derived(await getReservationPayment(page.params.id!));
```

### Writes: `form()`

Mutations are `form()` remote functions. The Svelte side wires them up through the shared
`<Form>` component (see [ui-patterns.md](../development/ui-patterns.md) — this is mandatory,
enforced by a custom ESLint rule):

```svelte
<!-- src/routes/member/reservations/[id]/pay/+page.svelte -->
<Form remote={payReservation}>
	<input {...payReservation.fields.reservationId.as('hidden', res.id)} />
	<Field name="coverFees" type="checkbox" ... />
	<SubmitButton class="mt-4 w-full btn-primary">Pay</SubmitButton>
</Form>
```

The record id travels as a schema field. A form or command never reads it from
`getRequestEvent().params`, which on a remote call comes from a client header;
`scripts/remote-query-request-scope.spec.ts` enforces this.

```ts
// src/lib/remote/reservations.remote.ts — a short staff mutation
export const createReservation = form(staffCreateSchema, async (data, _issue) => {
	await requireCapability('reservation.manage');
	const startsAt = buildDateInTz(data.date, data.startTime, DEFAULT_TIMEZONE);
	const endsAt = buildDateInTz(data.date, data.endTime, DEFAULT_TIMEZONE);

	const res = await staffCreate({
		userId: data.memberId,
		bookerType: 'user',
		bookerId: data.memberId,
		startsAt,
		endsAt,
		notes: data.notes,
		status: 'confirmed'
	});

	return { reservationId: res.id };
});
```

### The layering rule

```
+page.svelte  ──calls──▶  src/lib/remote/<area>.remote.ts  ──calls──▶  src/lib/server/<domain>/<service>.ts  ──▶  db
   (UI only)                (guard + zod validation +                     (business logic, DB access,
                             thin orchestration)                           input limits, domain errors)
```

- **Remote files** (`src/lib/remote/`) hold the auth guard, the Zod input schema, and thin
  orchestration. They may do simple reads inline, but anything with rules lives in a service.
- **Services** (`src/lib/server/<domain>/`) hold business logic. Domains: `reservation`,
  `finance`, `band`, `event_listing`, `ticket`, `equipment`, `marketing`, `notification`, `inbox`,
  `lock`, `directory`, `user`, `help`, `flag`, `site-config`.
- Services throw typed domain errors (e.g. `ReservationConflictError`); remotes translate
  them to HTTP responses via `mapDomainError()` in `src/lib/server/errors.ts`.

The only plain API routes under `src/routes/api/` are the ones that must speak HTTP to the
outside world: Stripe/Postmark/Twilio webhooks, cron endpoints, the SSE notification
stream, media uploads, and the U-Tec OAuth handshake.

The bell holds the notification stream only while its tab is visible, and on each reconnect
refreshes only if the stream's unread count differs from the page's. Not polling, because
closing is the smaller change and keeps instant delivery for same-isolate pushes (#3409).

## Authentication and authorization

### Sessions (better-auth)

Auth is [better-auth](https://better-auth.com) configured in `src/lib/server/auth.ts`
(email + password only). `src/hooks.server.ts` resolves the session on every request into
`event.locals.user` / `event.locals.session`. Two details worth knowing:

- **Deactivated users**: a user row with `deletedAt` set is treated as anonymous on every
  request — the session row stays in the DB but is inert (see the comment at
  `src/hooks.server.ts:46`). Sign-in for deactivated accounts is also rejected with the same
  generic message as a wrong password, to avoid account enumeration.
- **Banned users**: `banUser` in `src/lib/server/user/user-service.ts` writes `user.bannedAt`,
  `bannedById` and `banReason`, then deactivates the account, so the `deletedAt` gate above
  does the enforcing. `reactivateUser` refuses a banned account; `unbanUser` is the only way
  back. Sign-in names the suspension only after the password matches. A ban is indefinite and
  is not routed through a report, so it cannot be appealed in the app.
- **`ORIGIN` is required**: better-auth uses it as its `baseURL` and `createAuth()` throws at
  startup if it's unset.

### Password hashing (three formats coexist)

The `account.password` column holds hashes in three formats, distinguished by prefix, all
handled by the custom `verify` callback in `src/lib/server/auth.ts`:

| Prefix    | What it is                          | Path                                                                                                                                                                 |
| --------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scrypt:` | Current format (node:crypto scrypt) | Verified locally. All new hashes are written in this format.                                                                                                         |
| `$2...`   | Legacy bcrypt from the Laravel app  | Proxied to the legacy Laravel server (`LARAVEL_URL` + `MIGRATION_SECRET`) for verification; on success the hash is **rewritten to scrypt**. Retires with the bridge. |
| `pbkdf2:` | Brief interim format                | Verified locally via Web Crypto; still accepted.                                                                                                                     |

Why scrypt via `node:crypto` and not a JS library: the pure-JS scrypt implementations
better-auth falls back to are silently broken on Cloudflare Workers. The `nodejs_compat`
flag in `wrangler.toml` exposes the native implementation. Note from the source: scrypt
costs ~80ms CPU per hash and **requires the Workers Paid plan** — the Free plan's
per-request CPU cap kills it.

Public sign-up is additionally gated by **Cloudflare Turnstile** (bot protection): the
before-hook in `auth.ts` rejects `/sign-up/email` unless the `x-turnstile-token` header
verifies (`src/lib/server/turnstile.ts`). Verification fails closed — Cloudflare's always-pass
test secret is reachable only from a local origin, so an unset `TURNSTILE_SECRET_KEY` in
production rejects submissions instead of accepting everyone.

### Roles

Site-wide roles live in the `roles` / `model_has_roles` tables (names inherited from the
Laravel app), except the positions below `admin`: each of those is a seat in the Operations
committee (#2992), a `group_position` row whose `job` names the position. Priority order, from `primaryRoleFor()` in `src/lib/server/authorization.ts`:

```
admin > staff > sustaining > member
```

- `admin`, `staff` and the named positions — each grants a set of capabilities from the
  matrix in `src/lib/config.ts`; guards name the capability, never the role. `admin` alone
  holds `adminOnlyCapabilities` (granting roles, purging, adjusting credit, reopening a terminal
  record). `staff` holds every other capability, derived, so a new capability reaches `staff`
  unless it is named admin-only. A named position is one job, grantable alone (outreach,
  content editing, teacher review, the audit log, and the older four); `config.spec.ts` fails
  on a capability outside the admin-only set that no job position or org-wide committee grant
  carries, apart from a named list still waiting for a position (#1624).
  - Not one role for everyone with panel access, because purge and money movement would be
    open by default rather than by choice (#1624).
  - Not roles as runtime data (an editable matrix, spatie, Keycloak), because a mapping kept
    only in the database is not reviewed (#1624).
  - Not better-auth's organization plugin for committees, because its permissions have no
    per-team check, and every band would become an organization with tenant-switching session
    state (#1624).
  - Not an external authorization service (OpenFGA, SpiceDB, Cedar, Oso), because each check
    would cost a network hop from the Worker for about eight positions (#1624).
- A committee grant with `'owned'` reach counts only when the guard names the record: a guard
  on a task, shift, sign-up, schedule, project or event passes
  `requireCapability(cap, () => taskScope(id))` (the resolvers are in
  `src/lib/server/capability/record-scope.ts`), which reads the committee and project off the
  row. `scripts/owned-grant-scope.spec.ts` fails on an owned capability guarded without one.
- `sustaining` — paying member (monthly Stripe subscription). Note that most sustaining
  checks actually look at the `user.subscription` JSON column, not the role — see
  `isSustainingMember` in `src/lib/server/finance/subscription-service.ts`.
- `member` — the default for everyone.

Bands have their own **separate, per-band role hierarchy**: `owner > admin > member`,
stored on the `bandMember` table.

### Guards — where authorization actually happens

There are **no `+layout.server.ts` guards and no route middleware**. Every protected remote
function starts with a guard call. The guards:

| Guard                                    | Defined in                              | What it does                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requireUser()`                          | `src/lib/server/authorization.ts`       | 401 unless logged in; returns the user                                                                                                                                                                                                                                                                                                                         |
| `requireCapability(cap, scope?)`         | `src/lib/server/authorization.ts`       | 401/403 unless one of the caller's positions grants `cap`, or a committee or volunteer-role grant does (an optional `{ eventId, groupId, projectId }` scope); returns the user                                                                                                                                                                                 |
| `requireCapabilityOrOwner(cap, ownerId)` | `src/lib/server/authorization.ts`       | Allows the resource owner or a holder of `cap`; returns which one matched                                                                                                                                                                                                                                                                                      |
| `can(cap)`                               | `src/lib/server/authorization.ts`       | The same test without throwing, for a branch inside a handler                                                                                                                                                                                                                                                                                                  |
| `requireGroupRole(ref, min, opts?)`      | `src/lib/server/group/group-context.ts` | Resolves a group from an **explicit** `{ slug }` or `{ id }` ref — never `params` — and requires the caller holds at least `min` (`owner > admin > member`); returns `{ user, group, role }`. `{ staff: cap }` admits a non-member holding that capability as `role: 'staff'`; holding a position is never enough (`scripts/guards-name-capabilities.spec.ts`) |
| `requireCommitteeMember(groupId, cap)`   | `src/lib/server/group/group-context.ts` | For a record a committee owns: an active member of that committee whose grants carry `cap`, or any holder of `cap`. `groupId` is read off the record, never the request                                                                                                                                                                                        |
| `requireFeature(flag)`                   | `src/lib/server/feature-flags.ts`       | 404 unless the switch in `surfaces` is on (see Feature switches below)                                                                                                                                                                                                                                                                                         |

Each of the three logged-in areas also has a **layout guard remote** in
`src/lib/remote/layout.remote.ts` that the layout component awaits: `getMemberLayout()`
(redirects to `/login` if anonymous), `getStaffLayout()` (redirects `/` unless staff), and
`getBandLayout(slug)` (403 unless band member or staff). These return the nav data (user,
bands, feature switches) in the same call.

**Important:** the layout guard only protects the page shell. The real security boundary is
the guard inside each remote function — a new remote function without a guard is publicly
callable regardless of which page uses it.

### Route groups

| Route group                    | Audience                     | Layout guard            |
| ------------------------------ | ---------------------------- | ----------------------- |
| `src/routes/(public)/`         | Anonymous visitors           | none                    |
| `src/routes/member/`           | Any logged-in user           | `getMemberLayout()`     |
| `src/routes/band/[slug]/`      | Members of that band         | `getBandLayout(slug)`   |
| `src/routes/staff/`            | `admin` / `staff` roles      | `getStaffLayout()`      |
| `src/routes/band-site/[slug]/` | Public premium band pages    | none (feature-gated)    |
| `src/routes/api/`              | Webhooks, cron, SSE, uploads | shared secrets / tokens |

## The domain event bus

Side effects are decoupled from mutations through a single typed
[emittery](https://github.com/sindresorhus/emittery) instance in
`src/lib/server/event-bus/event-bus.ts`. Services `emit`; listeners subscribe.

```ts
// src/lib/server/event-bus/event-bus.ts
export type DomainEvents = {
	'checkout.completed': CheckoutCompletedEvent;
	'reservation.confirmed': ReservationConfirmedEvent;
	'reservation.cancelled': ReservationCancelledEvent;
	// ... 20 more event names, all defined in this one file ...
};

export const domainEvents = new Emittery<DomainEvents>();
```

Listeners are registered once per Worker isolate by `registerListeners()` in
`src/lib/server/event-bus/register-listeners.ts`, which is called from `hooks.server.ts`
inside the request handler (it must run there, not at module load, because
`$app/env/private` isn't available earlier on Cloudflare). The registrations:

| Event                    | Listener(s)                                                                                         | Effect                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `checkout.completed`     | `reservation/checkout-listener.ts`, `ticket/checkout-listener.ts`, `band/band-checkout-listener.ts` | Each inspects the Stripe session metadata and fulfills its own kind of purchase            |
| `inbox.message_received` | inline in `register-listeners.ts`                                                                   | Notifies every staff user about a new support-inbox message                                |
| `reservation.cancelled`  | inline in `register-listeners.ts`                                                                   | Promotes the next waitlisted reservation into the freed slot                               |
| (most others)            | `notification/notification-listeners.ts`                                                            | Emails/in-app notifications, routed through the dispatcher with per-user preference checks |

**In-app digest (#3409).** Each type in `NOTIFICATION_TYPES` declares `inAppDelivery`:
`immediate`, `digest`, or `digestIfLater` (held only when the caller passes `happensAt` more than
24 hours out). The dispatcher stores a held notice as an ordinary `notification` row with
`data.heldForDigest`, pushes nothing, and the bell list and unread count skip it. From 9am club
time, `/api/cron/reminders` writes one `notification_digest` row per member listing what was held
since the last pass, latched in `reminder_sent` like the open-shift digest
(`reminders/daily-latch.ts`). Reading the summary reads the rows it lists. Email is unchanged for
every type. Not a registry entry, because the registry dispatches once per member and these rows
are written directly. Not `readAt` set at write time, because that would count unseen notices as
read. Announcement and ballot fan-outs insert rows directly and stay immediate, as do
`band_invitation` and `band_enquiry_received`. Not digest for those two, because most band
invitations sit unanswered for weeks and a delay would make that worse. Not an email digest,
because the issue is the bell's read rate (#3409).

Every `dispatch` of a `digestIfLater` type passes `happensAt`: a `Date`, or `null` for a subject
with no time, and `notification/digest-happens-at.spec.ts` fails a call that says neither. Not a
default of "immediate", because a forgotten time reads the same as a deliberate one. `null` is
passed today by `band_event_unpublished`, `community_event_reviewed` and
`community_event_unpublished`, whose payloads carry no start; they stay immediate.

**Failure mode to understand:** this is an in-process event emitter, not a queue. Listeners
run best-effort inside the same request; there is no persistence, retry, or dead-letter. If
a listener throws or the isolate dies mid-listener, that side effect is lost. The one place
this matters most — Stripe checkout fulfillment — is protected by Stripe's own webhook
retries: the webhook route returns 500 on listener failure so Stripe re-delivers.

## Database

- **Engine:** Cloudflare D1, which is SQLite. Timestamps are stored as integers, JSON
  columns are TEXT.
- **ORM:** Drizzle. The schema lives in `src/lib/server/db/schema/` (one file per domain,
  re-exported by `index.ts`). Table names/shapes are the single source of truth — there are
  no model classes.
- **Migrations:** generated, never hand-written. Change the schema files, then run
  `pnpm db:generate` (drizzle-kit) to produce `migrations/<timestamp>_<name>/migration.sql`.
  Applying: `pnpm db:migrate` (remote D1, via the `d1-http` driver configured in
  `drizzle.config.ts`) or `pnpm db:migrate:local` (local dev DB). Migrations are
  **forward-only** — there is no down migration; you fix mistakes with another forward
  migration. Details in the [operations manual](operations-manual.md).

### No transactions — use `db.batch()`

`db.transaction()` **does not work on D1** and is banned by the custom ESLint rule
`eslint-rules/no-db-transaction.js`. When multiple writes must succeed together, use
`db.batch([...])`, which D1 executes atomically:

```ts
// src/lib/server/band/band-service.ts — create a band + its owner membership atomically
await db.batch([
	db.insert(band).values({
		id: bandId,
		name: data.name,
		slug,
		bio: data.bio ? sanitizeBio(data.bio) : null,
		ownerId
	}),
	db.insert(bandMember).values({
		bandId,
		userId: ownerId,
		role: 'owner',
		status: 'active'
	})
]);
```

`db.batch()` can't express read-then-write transactions, so check-then-write races are
handled with explicit re-checks — see the comment "no transactions on D1" in
`confirmWaitlisted` (`src/lib/remote/reservations.remote.ts`) for the canonical example of
the pattern: write, re-check for a race, back out if one landed.

## Scheduled work (cron)

Scheduled work runs on **native Cloudflare cron triggers**. The `[triggers]` block in
`wrangler.toml` defines four cron expressions; the `scheduled` handler in `worker.js`
(the wrangler `main` entry, a thin wrapper around the adapter-generated SvelteKit worker)
maps each firing to plain HTTP endpoints under `src/routes/api/cron/*/+server.ts` via
`CRON_SCHEDULE` in `src/lib/server/cron/schedule.ts`, and calls them **in-process**
through the generated worker's own `fetch` export — the full hooks chain (Sentry, auth)
runs, and nothing leaves the Worker. Each endpoint requires:

```
POST /api/cron/<name>
Authorization: Bearer <CRON_SECRET>
```

The endpoints and their schedule (cron expressions are UTC — Pacific wall-clock times shift
an hour with DST). The schedule spec pins this table to `CRON_SCHEDULE`:

| Endpoint                                    | Purpose                                                                                                                                       | Cron (UTC)     |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `/api/cron/send-campaigns`                  | Send email campaigns whose `scheduledFor` has arrived                                                                                         | `*/5 * * * *`  |
| `/api/cron/send-outbox`                     | Send outbox messages that are due, retrying failed sends with backoff                                                                         | `*/5 * * * *`  |
| `/api/cron/lock-job-requested`              | Run the daily lock job when staff asked for it (Run now, Retry door codes)                                                                    | `*/5 * * * *`  |
| `/api/cron/auto-complete`                   | Mark paid reservations past their end time as `completed`                                                                                     | `*/15 * * * *` |
| `/api/cron/complete-shifts`                 | Complete sign-ups on ended shifts; tasks and their reports stay open                                                                          | `*/15 * * * *` |
| `/api/cron/expire-waitlisted`               | Expire waitlist offers past their 24h window; promotes the next in line                                                                       | `*/15 * * * *` |
| `/api/cron/wake-snoozed`                    | Return snoozed and long-awaiting-reply inbox threads to the open queue                                                                        | `*/15 * * * *` |
| `/api/cron/lift-lapsed-removals`            | Lift suspensions whose term has ended                                                                                                         | `*/15 * * * *` |
| `/api/cron/lock-sync`                       | Confirm pending door codes reached the lock, soonest booking first, 25 reads per run                                                          | `*/15 * * * *` |
| `/api/cron/reminders`                       | Send every reminder the registry says is owed (`src/lib/server/reminders/`), then the 9am open-shift digest (#3258) and in-app digest (#3409) | `*/15 * * * *` |
| `/api/cron/schedule-radio`                  | Fill the CMC Radio timetable 45 minutes ahead; no-op while `cmcRadio` is off                                                                  | `*/15 * * * *` |
| `/api/cron/sweep-door-sales`                | Check in door card sales the webhook missed; report charged intents with no tickets                                                           | `*/15 * * * *` |
| `/api/cron/generate-recurring-reservations` | Expand active recurring series into concrete reservation/event rows (2.5-week window)                                                         | `0 16 * * *`   |
| `/api/cron/lock-access`                     | Provision/clean up U-Tec door lock access for the day's reservations                                                                          | `0 16 * * *`   |
| `/api/cron/cancel-stale-tickets`            | Cancel `pending` tickets whose Stripe Checkout was abandoned                                                                                  | `0 16 * * *`   |
| `/api/cron/sweep-audio-purchases`           | Clear `pending` music purchases whose checkout was never completed                                                                            | `0 16 * * *`   |
| `/api/cron/sweep-membership-gifts`          | Attach held membership gifts whose address is now verified; remind unclaimed ones at 7 and 30 days                                            | `0 16 * * *`   |
| `/api/cron/sweep-incidents`                 | Delete incidents over seven years old not marked `retain`; audit each deletion                                                                | `0 16 * * *`   |
| `/api/cron/sweep-contacts`                  | Delete contacts whose `retain_until` has passed                                                                                               | `0 16 * * *`   |
| `/api/cron/open-tasks`                      | Open and close the tasks records call for (repair, restock, orders, 8282, insurance)                                                          | `0 16 * * *`   |
| `/api/cron/expire-credits`                  | Write off free-hour lots past their expiry so the cached balance matches the ledger replay                                                    | `0 16 * * *`   |
| `/api/cron/sweep-audit-log`                 | Delete audit rows over 24 months old; strip name and email from old `user.purged` rows                                                        | `0 16 * * *`   |
| `/api/cron/import-partner-calendars`        | Copy partner venues' iCalendar feeds onto the gig guide (`calendar_source`)                                                                   | `0 16 * * *`   |
| `/api/cron/sweep-media`                     | Reclaim R2 objects nothing points at any more                                                                                                 | `0 16 * * *`   |
| `/api/cron/reconcile-ledger`                | Compare last week's ledger against the Stripe balance                                                                                         | `0 17 * * MON` |

Each trigger runs its jobs sequentially. The `0 16 * * *` batch (8am PST / 9am PDT) runs
generation first, so freshly generated occurrences are visible to lock provisioning. Each
job is bracketed with Sentry Crons check-ins (plain HTTP,
`src/lib/server/cron/sentry-check-in.ts`), so Sentry alerts on failed and missed runs.
See the cron section of the [operations manual](operations-manual.md) for the runbook.

## Rate limiting: KV, on purpose

`allowRateLimited(key, max, ttlSeconds)` (`src/lib/server/rate-limit.ts`) is a KV counter.
Its own docstring calls it best-effort, and it is: the read and the write are not atomic,
so two concurrent requests can both see the old count and both be allowed. Pair it with a
stronger gate (Turnstile) on anything public.

**Cloudflare's own rate-limiting binding does not fit, and this is not a backlog item.**
It supports a `period` of 10 or 60 seconds only. Every one of the seven call sites is a
product quota measured in hours or days, not a flood control measured in seconds:

| Call site                                   | Key                        | Budget      |
| ------------------------------------------- | -------------------------- | ----------- |
| `direct-service.requestThread`              | `dm-request:<user>`        | 5 / 24 h    |
| `direct-service.sendDirectMessage`          | `dm-send:<user>`           | 60 / 1 h    |
| `community-event-service.publish`           | `community-publish:<user>` | 20 / 1 h    |
| `band-contact.remote.submitBandContactForm` | `band-contact:<band>:<ip>` | 5 / 1 h     |
| `suggestions.remote.flagSuggestion`         | `suggestion-flag:<user>`   | 5 / 1 h     |
| `band-address.remote` slug change           | `band-slug:<band>`         | 3 / 30 days |
| `/api/audio/track/[id]/stream`              | `audio-stream:<ip>`        | 600 / 5 min |

The shortest window in the table is sixty times the binding's longest. These also aren't
the same _kind_ of control: the binding is a sliding window sized to absorb a burst,
whereas "five DM requests a day" is a policy someone chose, and the member is meant to
feel it. Two of them are additionally per-band or per-user rather than per-IP, which the
binding's per-colo counting would not preserve.

The one call site the binding would suit is `audio-stream`, and it is also the one where
the race costs nothing.

## Configuration: three tiers

1. **`wrangler.toml [vars]`** — non-secret deploy-time config: `ORIGIN`, public URLs, email
   sender identity, the public Turnstile site key, `LARAVEL_URL`. Changing these requires a
   deploy. (`wrangler.toml` also carries the cron `[triggers]` and points `main` at
   `worker.js`, the cron-aware wrapper; `wrangler.adapter.toml` is a build-only config read
   by the SvelteKit adapter — see the comments in both files.)
2. **Worker secrets** — everything sensitive (Stripe keys, Postmark tokens, `CRON_SECRET`,
   `BETTER_AUTH_SECRET`, ...). Managed with `wrangler secret`; the full inventory is
   `secrets.template.json` and the table in the [operations manual](operations-manual.md).
   Read in code via `$app/env/private`.
3. **Runtime site config in KV** — settings staff can change without a deploy, via
   `src/lib/server/site-config/site-config-service.ts`. Keys are namespaced strings with
   code-side defaults:

```ts
// src/lib/server/site-config/site-config-service.ts (excerpt of DEFAULTS)
const DEFAULTS: Record<string, string | number | boolean> = {
	'reservation.operatingHoursStart': '09:00',
	'reservation.operatingHoursEnd': '22:00',
	'reservation.hourlyRateCents': 1500,
	'org.addressStreet': '6775 SW Philomath Blvd'
	// ...
};
```

`config('reservation.hourlyRateCents')` returns the KV value if staff have set one,
otherwise the default. **A key belongs here only if something reads it** — the org's name,
short name, contact email and timezone lived here for a long time while the app read
`SITE_NAME` and `DEFAULT_TIMEZONE` from `#lib/config.js`, so staff had four settings fields
that saved into a void. `site-config-consumers.spec.ts` now fails on a key with no declared
reader; settings that never change without someone editing text belong in `#lib/config.js`.

### Feature switches

A feature that is built but not launched is switched off in code, not in KV: `surfaces` in
`src/lib/config.ts` holds `classifieds`, `ballots`, `directMessages`, `bandAudio` and `cmcRadio`,
all `false` (#3117). Turning one on is a deploy; there is no staff toggle. Server code gates with
`requireFeature` and `isFeatureEnabled` (`src/lib/server/feature-flags.ts`), universal code with
`requireSurface` (`src/lib/surfaces.ts`); both 404, so a switched-off feature reads as a missing
page. A help article's `surface:` frontmatter names one of the five and is hidden while it is off.
`feature-flags.spec.ts` fails on any code that reads or writes a `feature.*` site-config key.

The e2e build turns on the switches its specs walk through `VITE_E2E_SURFACES` in
`playwright.config.ts`; no production build sets it.

`directMessages`, `bandAudio` and `cmcRadio` gate the **member, band and public** surfaces only.
The staff panel ignores them — `getStaffLayout` does not read them and staff remote functions
are guarded by `requireCapability()` rather than `requireFeature()` — so staff can configure a
feature before it is switched on for everyone else.

## Money (orientation)

All payments run through Stripe; the app never touches card data. The moving parts, all in
`src/lib/server/finance/`:

- `payment-service.ts` — one-off charges via Stripe Checkout Sessions (`checkout()`), plus
  `recordCashPayment` / `refund`.
- `subscription-service.ts` — the sustaining-membership subscription (checkout, billing
  portal, quantity updates, cancel/resume).
- `credit-service.ts` — the internal credit ledger (`creditTransaction` table). Sustaining
  members get monthly credits; reservations and equipment loans spend them.
- `webhook-handlers.ts` — the single Stripe webhook entry point
  (`src/routes/api/stripe/webhook/+server.ts`) dispatches by event type:
  `checkout.session.completed` (emits `checkout.completed` on the event bus),
  `invoice.paid` (allocates monthly credits, records one-off invoices), `customer.subscription.updated/deleted`
  (syncs subscription state).

**Stripe is the payment ledger.** There are no local order, transaction or line-item tables.
Card payments are Checkout Sessions; cash and $0 credit-covered payments are reported to Stripe
as Payment Records (`stripe.paymentRecords.reportPayment`), so each purchasable row
(`reservation`, `ticket`, …) stores a `stripePaymentRecordId` as its proof of payment. What the
collective earned and spent, for accounting, is the separate `financial_entry` ledger
([domain model](domain-model.md#4-the-append-only-ledger-one-per-vertical-plus-money)).
Not a port of the Laravel ledger, because its models and state machines duplicate Stripe and
need reconciling against it (#2540). Not stored Stripe Price ids, because a price change would mean
copying a new id into config; inline `price_data` keeps the amount in one place (#2540).

- **Products and prices.** `product-config-service.ts` finds or creates each Stripe Product by
  `metadata.corvmc_key`; unit amounts come from site config and go to Stripe as inline
  `price_data`, never stored Price ids.
- **Checkout is in-app.** `checkout()` creates sessions with `ui_mode: 'elements'`, so the buyer
  pays on `/checkout/[id]` and the card fields stay in Stripe's iframe. A landing page can load
  before the webhook lands, so each one polls its own query on a bounded retry
  (`RETRY_LIMIT` / `RETRY_MS`) keyed on the fact the webhook writes.
- **Credit balances.** `credit_equipment` (cents) is an integer column on `user`: D1 has no
  transactions, so `credit-service.ts` deducts with a guarded relative decrement
  (`WHERE col >= amount`) and adds with a bounded compare-and-swap retry. Free hours (30-minute
  blocks) are the `credit_transaction` ledger replayed (`finance/hour-ledger.ts`): a positive row
  opens a lot with an `origin` and an `expires_at`, a spend draws the lots live when its session
  starts (`applies_at`), soonest expiry first, and an `expired` row writes off a lot that
  lapsed. `user.credit_free_hours` is a cache of the replay at the last write. Every write
  appends the `expired` rows due in the same `db.batch`, and the compare-and-swap token is the
  cache plus the newest ledger row id. Reads replay as of now, and `/api/cron/expire-credits`
  catches the cache up for members nobody wrote to (#3512). Not a stored lot table, because
  replay is deterministic and a second table would be a second place to disagree (#3512).
- **The gateway seam.** `src/lib/server/stripe.ts` returns a `PaymentGateway`
  (`finance/gateway/types.ts`): the real Stripe client when `PAYMENTS_DRIVER` is `stripe`, and
  otherwise the in-memory `fake-gateway.ts`. Production opts in through `wrangler.toml`; dev, e2e
  and specs get the fake, because a developer `.env` here has carried a live key. Not
  Stripe's hosted pages driven from tests, because Stripe's guidance is that they block
  automated testing. Not `stripe-mock`, because it is stateless and every flow here needs a
  session that persists between requests (#522).
  `gateway.contract.spec.ts` runs one suite against both drivers. Under the fake, the checkout
  page renders a card-number form and Stripe.js never loads, so the real browser half of a
  payment is checked by hand against a sandbox key.

The full money flows, including reservation pricing and credit settlement,
are traced step-by-step in [business-workflows.md](../development/business-workflows.md).

## Reports

`/staff/reports` holds four views, each behind its own capability (`views.ts` beside the
route): Annual (`finance.read`), Volunteering (`volunteer.report`), Inventory spend
(`inventory.report`) and Acquisitions (`inventory.manageAcquisitions`).

Each module computes its own figures in its own `*-report-service.ts`. The shared kit is
`src/lib/server/report/`: `range.ts` (`rangeCondition`, whole days in the collective's time
zone), `bucket.ts` (`monthBucket`, `dayBucket`) and `csv.ts`, plus
`src/lib/components/ui/DateRangeFilter.svelte` with This year, Last year and All time presets.
`annual-report-service.ts` writes no queries of its own. It calls the module services, and its
money lines come from the `financial_entry` ledger.

A CSV download is a `+server.ts` route (`/staff/reports/export`,
`/staff/reports/volunteering/export`) whose first statement is `requireCapability`. `toCsv`
forces `escape_formulas` on, so a member-written cell beginning `=`, `+`, `-` or `@` is not run
as a formula. `csvResponse` adds a UTF-8 BOM and `cache-control: no-store` (#825).

- Not a central reporting system (a registry, a query builder, saved reports), because none
  had a second consumer (#825).
- Not a hand-written `toCsv`, because it would quote correctly and leave formula injection
  open (#825).
- Not a client-side table library for sorting, because it sorts the rows on screen, not the
  result set (#825).
- Not a date-range picker component, because native date inputs match every other filter bar
  and work without JavaScript (#825).

## Observability

- **Sentry** is initialized per-request in `src/hooks.server.ts` via
  `Sentry.initCloudflareSentryHandle` (a Node-style `Sentry.init()` breaks the Workers
  bundle — see the comment there). Manual captures go through `captureException` in
  `src/lib/server/sentry.ts`. 404-probe noise and 4xx errors are deliberately filtered.
- **Release tagging** comes from the `[version_metadata]` binding in `wrangler.toml`.
- **Platform-level traces/logs** (D1 queries, KV/R2 ops) are exported to Sentry by
  Cloudflare's native OTLP observability, configured under `[observability.traces]` /
  `[observability.logs]` in `wrangler.toml`. The destination names (`sentry-traces`,
  `sentry-logs`) must exist in the Cloudflare dashboard — see the operations manual.

## Worker startup

A cold isolate downloads, parses and evaluates the whole Worker script before its first I/O, so
script size is a cost on every cold request. `scripts/worker-budget.mjs` runs in CI after the
build and fails on a gzipped size over `WORKER_GZIP_BUDGET_KB` or a package in
`DENIED_PACKAGES`; lower the budget when a change shrinks the script.

- Measure locally: `pnpm build`, then `pnpm exec wrangler deploy --dry-run --outdir <dir>
--metafile <dir>/meta.json` (its Total Upload line and the metafile's per-package bytes) and
  `pnpm exec wrangler check startup` (a CPU profile of top-level evaluation).
- `await import()` defers evaluation, not download or parse, because wrangler inlines it into the
  one script.
- Not lazy import() alone, because wrangler inlines it into one script (#3451).
- Cold starts are tagged, not timed. `handleIsolate` (`hooks.server.ts`) sets `worker.cold_start`,
  `worker.isolate_requests`, `worker.isolate_age_ms`, `cf.colo`, `cf.client_tcp_rtt` and
  `cf.http_protocol` on the `http.server` span, and sends `Server-Timing: cold;desc="1"|"0"` and
  `rtt;dur=` so a browser navigation entry can split cold from warm. The span opens inside the
  handle, after script load and top-level evaluation, and the Workers clock advances only on I/O, so
  neither shows in span durations: compare browser TTFB grouped by `worker.cold_start`, and take
  CPU from Cloudflare's `cpuTime`.

## Migration status

This app is a rewrite of a legacy Laravel/Postgres system, and the migration is done: **D1 is
canonical** and the legacy app is no longer active. One thread is still open:

- Sign-in for accounts still on a bcrypt hash proxies verification to the legacy Laravel
  server, which is the only reason it stays up. The hash is rewritten to scrypt on success,
  so the population only shrinks.
- `LARAVEL_URL` (wrangler var) and `MIGRATION_SECRET` (secret) serve that proxy and retire
  with it. `DATABASE_URL` is not read by the Worker at all.
- `pnpm db:sync` and the Postgres ETL scripts under `scripts/` have been **deleted** — they
  reloaded D1 from Postgres, which is backwards now. See
  [operations manual §6](operations-manual.md).
