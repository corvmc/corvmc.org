# Operations Manual

Day-to-day operation of the production app: deploying, migrating the database, managing
secrets, keeping the third-party integrations healthy, running scheduled jobs, and
maintaining the docs. For **first-time provisioning** (creating the D1 database, R2 bucket,
initial secrets, Stripe webhook, custom domain), use the
[deployment checklist](deployment-checklist.md) instead — this manual assumes production
already exists.

See the [architecture overview](overview.md) for how the pieces fit together.

## 1. How deploys work

There is no deploy button in this repo and **no GitHub Action deploys**. Deployment is
handled by **Cloudflare Workers Builds**, which watches the GitHub repo:

1. A PR reaches the front of the merge queue, which puts its commit on a temporary
   `gh-readonly-queue/main/pr-<n>-<sha>` branch, or you push to `main` directly.
2. Cloudflare's build system runs the build command configured in the Cloudflare dashboard
   (Workers & Pages → corvmc → Settings → Build). That command has to be `pnpm ci:migrate &&
pnpm build`: `build` is `vite build` and does **not** migrate, so the dashboard field is the
   only thing that applies a migration on deploy.

   Treat that field as load-bearing. It was recreated without its `pnpm ci:migrate &&` half when
   the repo moved to `corvmc/corvmc.org`; builds kept publishing while migrations silently
   stopped applying, so #267's `band` → `group` rename shipped its code against a database that
   still had `band`, and every route touching a band 500ed with `no such table: group`. For a
   time `build` ran the migrate itself so the field could not skip it (#274). It no longer does
   (#277), and no test in this repo can see whether the field is right.

3. `scripts/ci-migrate.mjs` applies any pending D1 migrations
   **only for a build that publishes to production** — `main` itself, or a
   `gh-readonly-queue/main/*` merge queue branch. It reads `WORKERS_CI_BRANCH` (falling back
   to `CF_PAGES_BRANCH`) and exits 0 without touching the database on any other branch. If
   the migration fails, the whole build fails and **nothing is published** — the old Worker
   keeps serving.

   **Drops run after publish.** A migration that only drops columns or tables (`contract`)
   cannot run before publish: the live Worker still selects what it removes, and fails with
   `no such column` until the new one is out (#1350). With `CMC_MIGRATE_AFTER_PUBLISH=1` in the
   build environment, the build step reads which migrations production has not applied and:
   - applies them before publish if none is a drop, as always;
   - leaves them if all of them are drops, for `pnpm ci:migrate --after-publish` in the deploy
     command to apply once `wrangler deploy` has returned;
   - splits a batch that holds both: the additions run before publish and the drops after it;
   - **fails the build** if one migration both adds and drops, or if a held-back drop rebuilds a
     table that a later addition changes, because the rebuild would discard that change. Ship the
     drop in a PR of its own; `ci:migrate --check-pr` requires it.

   Not a refusal of every mixed batch, because one failed drop then blocked each later deploy:
   production stood still from 2026-12-08 to 2026-12-31 (#3544). Dropping a table production does
   not have is not a drop here, since the live Worker cannot be reading it.

   To apply a refused batch by hand, move the drop folders out of `migrations/` in a throwaway
   worktree, run `drizzle-kit migrate`, then retry the `main` build.

   A table rebuild counts as a drop when it loses a column and gains none: SQLite cannot drop a
   column with a table-level `FOREIGN KEY`, so drizzle drops it by rebuilding the table. The
   build step reads each rebuilt table's columns from production to tell (#1747). A rebuild that
   keeps every column changes a constraint instead, and runs before publish.

   Without that variable a batch holding a drop **fails the build** (exit 1), because nothing would
   run it after publish and running it before breaks the Worker still serving. An expand-only
   batch still runs before publish. So a drop needs both dashboard fields below set; if the deploy
   command loses its `--after-publish` half, drops pile up unapplied while additions keep running. The refusals are deliberate: a drop racing code that reads it is an integrity failure,
   not a warning.

   **Out-of-order publish.** Two queue entries can build at once, and the older build can finish
   last. On 2026-11-12 the build of #2629 (a drop) published, then #2634's build, which had started
   first, published over it. That code still read `sponsor` and `funder`, so event pages 500ed
   until the next build published (#3411). The deploy command therefore starts with
   `pnpm ci:migrate --before-publish`, which exits 1 if production has applied a migration this
   build's `migrations/` lacks: the build is older than the schema, so it does not publish. That
   shows as a failed Workers Builds check on the queue SHA, expected and not a required check.
   A drop also ships alone (conventions.md, "Drops ship last"), so the release before it no longer
   reads what it removes. A build two or more releases old and still in flight can still slip
   between the check and `wrangler deploy`; only deploys serialised in GitHub Actions close that.

   The queue branch counts as production for additions only. Cloudflare once published that build
   and never built `main` again, so #241's `band_member.alias` migration was skipped while its code
   went live, and `/directory/bands/[slug]` 500ed. Today the queue build uploads a preview and the
   `main` build publishes, so `--after-publish` does nothing except on `main`.
   `scripts/ci-migrate.spec.ts` pins the branch matching.

   A `feature/*` branch is not production by that test, and deliberately: its build uploads a
   version and never touches the database, which is what keeps its migrations regenerable right up
   until it lands. The whole feature's migrations then apply in a single queue build when its PR
   merges.

   The last of those two steps also syncs `src/content/help` into production (§7).

4. `pnpm build` compiles the MJML email layout (`scripts/compile-email-layouts.ts`) and
   then runs `vite build`; the Worker is published from `.svelte-kit/cloudflare/`.

The load-bearing configuration lives in the Cloudflare dashboard, not the repo:

- the **deploy command**,
  `pnpm ci:migrate --before-publish && npx wrangler deploy && pnpm ci:migrate --after-publish`,
  together with the build variable `CMC_MIGRATE_AFTER_PUBLISH=1`. Set both: without the variable
  a drop fails the build. If the merge queue's branch is built as a non-production branch, the
  same applies to the **non-production branch deploy command**; `ci-migrate.mjs` does its own
  branch check, so the extra steps are harmless on a preview build;
- two **build environment variables** used by `drizzle.config.ts` for the remote migrate:
  `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_D1_TOKEN` (an API token scoped Account → D1 → Edit).
  `CLOUDFLARE_DATABASE_ID` is no longer among them — `drizzle.config.ts` reads the id from
  `wrangler.toml`, so the migrate targets whatever database the Worker binds `DB` to and one
  less non-secret value depends on a dashboard field surviving. The token has no such escape:
  it is a secret and has to live here. When the build config was recreated for the repo move
  both variables went missing, and the build failed with "Please provide required params for
  D1 HTTP driver";
- which branches Cloudflare builds at all. It currently builds non-production branches, which
  is what puts the merge queue's branch in front of the `main` push. A plain PR branch build
  only uploads a version — `wrangler deployments list` shows no deployment for it — while the
  queue branch's build is promoted to 100% of traffic, which is why the two are treated
  differently. Turning non-production builds off would make Cloudflare build `main` instead;
  the migrate step works either way, but if you change it, check that a queued PR's build log
  still says "applying D1 migrations to remote".

GitHub Actions (`.github/workflows/ci.yml`) run **checks only**, on PRs and pushes to
`main`: prettier+eslint (`lint` on push, `lint:changed` on PRs), `svelte-check`, the full
test suite (unit + Playwright e2e), a schema-drift gate (`drizzle-kit check` +
`drizzle-kit generate` must produce no new files under `migrations/` — i.e. every schema
change has its migration committed), and the docs-integrity gate
(`node scripts/docs/check-docs-drift.mjs --ci`). CI failing does not block the Cloudflare
deploy mechanically — treat a red CI on `main` as an incident.

### Reading a deploy

- **An open issue labelled `deploy-lag` means production is behind `main`.**
  `.github/workflows/deploy-lag.yml` reads the Cloudflare build results on `main` every hour and
  closes the issue after a merge publishes. A failed build does not block the merge queue, so without
  it a run of failed deploys goes unreported (#3544). A merged commit has two builds, the queue's
  and then `main`'s, and only the second counts, so a retried build does not close the issue. Not a read of the live site, because Cloudflare
  answers a GitHub runner with a 403.
- **A drop left pending blocks every later migration.** If `--after-publish` fails, the next PR that
  adds something makes the batch need both sides of the publish, and each build after it is
  refused. Fix the pending drop before merging another migration.
- **"Deployment successful" on an open PR means staging.** Only a merge queue branch or `main`
  publishes to production, although the bot's link has `production` in its path.
- **After changing branch protection, confirm the required checks are still listed.** Unselecting
  "Require status checks to pass" removes them all, and the queue then merges without CI.
- **To test a Worker route before its DNS record exists:**
  `curl -sD - -o /dev/null --resolve <host>:443:<edge IP> https://<host>/`, with any Cloudflare
  edge IP of the zone. `x-sveltekit-page: true` in the response means the Worker answered.

### Manual deploy (fallback)

From a machine with `wrangler login`:

```bash
pnpm db:migrate          # apply pending migrations to remote D1
pnpm check && pnpm lint && pnpm test
pnpm build
wrangler deploy
```

### Rollback

- **Code:** `wrangler rollback` reverts to the previous Worker version. Instant.
- **Schema:** there is no automatic rollback — migrations are **forward-only**. If a
  migration is bad, write a new migration that fixes it (`pnpm db:generate` after
  correcting the schema files, or a hand-reviewed corrective SQL) and deploy again. The old
  Worker code must still be compatible with the migrated schema while you do this, which is
  why additive migrations (add column, add table) are strongly preferred over renames and
  drops.
- **Emergency data fix:**
  `wrangler d1 execute corvmc-db --remote --command "UPDATE ... WHERE ..."` — take a copy
  of the affected rows first (`--command "SELECT ..."`).

## 2. Database operations

Schema source of truth: `src/lib/server/db/schema/`. Migrations: `migrations/<timestamp>_<name>/migration.sql`.

| Task                                     | Command                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Generate a migration from schema changes | `pnpm db:generate` (review the SQL it writes before committing)                                            |
| Apply migrations to **remote** D1        | `pnpm db:migrate` (needs the three `CLOUDFLARE_*` vars in `.env`)                                          |
| Apply migrations to **local** D1         | `pnpm db:migrate:local` (drizzle's migrator over the miniflare SQLite file; tracked, applies only pending) |
| Wipe + rebuild + seed local DB           | `pnpm db:reset`                                                                                            |
| Browse remote data in a GUI              | `pnpm db:studio` (drizzle-kit studio, same `CLOUDFLARE_*` vars)                                            |
| Ad-hoc remote SQL                        | `wrangler d1 execute corvmc-db --remote --command "SELECT count(*) FROM user"`                             |

Notes:

- Both migrates are tracked by drizzle and idempotent: re-running either applies only
  pending migrations. Remote goes through `drizzle-kit migrate`; local
  (`scripts/db/migrate-local.ts`) runs drizzle's own migrator against the miniflare
  SQLite file, writing the same `__drizzle_migrations` table. It cannot use
  `wrangler d1 migrations apply` — wrangler discovers migrations with a flat
  `endsWith('.sql')` scan and does not recurse, while drizzle-kit 1.0 emits
  `<timestamp>_<name>/migration.sql` and has no option to emit anything else.
- The local migrator applies everything in one transaction, which makes
  `PRAGMA foreign_keys` inert — the same condition D1 imposes remotely, and the one
  `scripts/db/d1-safe-rebuild.mjs` rewrites table rebuilds to satisfy.
- `db.transaction()` doesn't exist on D1; multi-statement writes use `db.batch()`. See the
  [overview](overview.md#database).

### Break-glass: acting when no admin is reachable

`admin` is now the only position holding `user.setRole`, `user.purge` and `credit.adjust`
(see [Roles](overview.md#roles) and the matrix in `src/lib/config.ts`). Two people hold it. If both are unavailable and a role genuinely has
to change, this is the way in — **not** a second shared admin account.

A standing shared credential is a permanent risk to defend; a documented procedure is an
occasional one. This needs infrastructure access, which is already a smaller circle than
staff, and it leaves a trail in the Cloudflare audit log.

**Grant somebody admin.** `admin` lives in `roles`, assignment in `model_has_roles`.
Both are plain rows; nothing is cached beyond the request. Every other position is a seat in
the Operations committee (#2992), given on the Access page once an admin can sign in.

```bash
# 1. Confirm the position exists and note its id.
wrangler d1 execute corvmc-db --remote \
  --command "SELECT id, name FROM roles WHERE name = 'admin'"

# 2. Find the user.
wrangler d1 execute corvmc-db --remote \
  --command "SELECT id, name, email FROM user WHERE lower(email) = lower('them@example.org')"

# 3. Grant it. The primary key is (role_id, user_id), so re-running is harmless.
wrangler d1 execute corvmc-db --remote \
  --command "INSERT OR IGNORE INTO model_has_roles (role_id, user_id) VALUES (<role_id>, '<user_id>')"
```

The change takes effect on that person's **next request** — positions are read fresh from
`model_has_roles` every time and are deliberately kept out of better-auth's session cookie
cache, so there is no 60-second window to wait out.

**Afterwards, undo it.** Break-glass access is temporary by definition:

```bash
wrangler d1 execute corvmc-db --remote \
  --command "DELETE FROM model_has_roles WHERE role_id = <role_id> AND user_id = '<user_id>'"
```

Two things worth knowing before you type any of the above:

- **The database is `corvmc-db`.** Using `corvmc` resolves to an empty database and returns
  `no such table` — which reads like a finding about production and is not one.
- **The app's own guard refuses to leave you with no admin.** `updateUser` blocks demoting
  the last one (409) and blocks removing your own elevated access (400). Doing it in SQL
  bypasses both. Count the remaining admins before deleting a row:

```bash
wrangler d1 execute corvmc-db --remote --command \
  "SELECT COUNT(*) FROM model_has_roles mhr JOIN roles r ON r.id = mhr.role_id WHERE r.name = 'admin'"
```

## 3. Secrets and configuration

Three places hold configuration; know which is which before changing anything:

| Where                  | What                                                                                                                   | How to change                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `wrangler.toml [vars]` | Non-secret deploy-time config (URLs, sender identity, Postmark message streams, Turnstile **site** key, `LARAVEL_URL`) | Edit the file, deploy                        |
| Worker secrets         | Everything sensitive (table below)                                                                                     | `wrangler secret put NAME`, or bulk (below)  |
| KV site config         | Runtime settings (`site-config:*` keys)                                                                                | Staff settings UI, or `wrangler kv` directly |

Bulk secret upload: copy `secrets.template.json` → `.secrets.json` (gitignored), fill in,
**delete the `_README` key** (or wrangler creates a secret literally named `_README`), then
`wrangler secret bulk .secrets.json`.

### Secret inventory

| Secret                                                             | Used by                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`                                               | Session/signing key for better-auth (`src/lib/server/auth.ts`)                                                                                                                                                                                                                                            |
| `CRON_SECRET`                                                      | Bearer token every `/api/cron/*` endpoint requires; sent by the Worker's own `scheduled` handler (`worker.js`) and by manual curl invocations                                                                                                                                                             |
| `MIGRATION_SECRET`                                                 | Shared secret for the legacy-Laravel `verify-password` proxy (see §6; retire with the bridge)                                                                                                                                                                                                             |
| `DATABASE_URL`                                                     | **Not read by anything.** The Worker never referenced it, and the three Postgres one-offs that did are deleted — see §6. Remove it from Worker secrets and from `.env`.                                                                                                                                   |
| `MARKETING_UNSUBSCRIBE_SECRET`                                     | Signs unsubscribe links (`src/lib/server/marketing/unsubscribe.ts`)                                                                                                                                                                                                                                       |
| `STRIPE_SECRET_KEY`                                                | All Stripe API calls (`src/lib/server/stripe.ts`)                                                                                                                                                                                                                                                         |
| `STRIPE_WEBHOOK_SECRET`                                            | Webhook signature verification (`src/routes/api/stripe/webhook/+server.ts`)                                                                                                                                                                                                                               |
| `STRIPE_WEBHOOK_ID`                                                | Which endpoint `pnpm stripe:sync-webhooks` manages                                                                                                                                                                                                                                                        |
| `POSTMARK_SERVER_TOKEN`                                            | Outbound email (`src/lib/server/notification/email/postmark-client.ts`) + the `email:push/pull` CLI                                                                                                                                                                                                       |
| `POSTMARK_INBOUND_TOKEN`                                           | Authenticates Postmark's inbound webhook (`src/routes/api/inbox/postmark/+server.ts`) — sent as the HTTP Basic _password_ in the hook URL                                                                                                                                                                 |
| `POSTMARK_WEBHOOK_TOKEN`                                           | Authenticates Postmark's event webhook (`src/routes/api/webhooks/postmark/events/+server.ts`), sent as the `x-postmark-token` header. Enable the Delivery, Bounce and SpamComplaint events on the broadcast stream: all three update the campaign's recipient list, and the last two suppress the address |
| `INBOX_REPLY_SECRET`                                               | Signs the thread id in inbox reply addresses (`src/lib/server/inbox/reply-address.ts`). Optional — falls back to `POSTMARK_SERVER_TOKEN`                                                                                                                                                                  |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN`                         | SMS send/receive (`src/lib/server/inbox/twilio-client.ts`)                                                                                                                                                                                                                                                |
| `META_APP_SECRET` / `META_PAGE_ACCESS_TOKEN` / `META_VERIFY_TOKEN` | Instagram + Messenger inbox channels (`src/routes/api/inbox/meta/+server.ts`) — built and tested, not yet provisioned; see [meta-inbox-setup](meta-inbox-setup.md)                                                                                                                                        |
| `ULTRALOC_CLIENT_SECRET`                                           | U-Tec smart-lock API (`src/lib/server/lock/ultraloc-client.ts`) — an optional fallback, like `ULTRALOC_CLIENT_ID` / `_DEVICE_ID` / `_REFRESH_TOKEN`. All four are staff-settable and the stored value wins                                                                                                |
| `TURNSTILE_SECRET_KEY`                                             | Server-side Turnstile verification (`src/lib/server/turnstile.ts`)                                                                                                                                                                                                                                        |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ZONE_ID`                      | Band custom domains (`src/lib/server/band/custom-domain-service.ts`) — optional; unset, the feature reports itself unavailable                                                                                                                                                                            |

Local equivalents: Worker secrets go in **`.dev.vars`** (read by `vite dev` / wrangler),
Node-script vars (drizzle-kit, seed, bridge scripts) go in **`.env`**. Both are gitignored;
`.env.example` documents the local set.

> **Turnstile:** `PUBLIC_TURNSTILE_SITE_KEY` in `wrangler.toml` is the real site key — an
> older comment in that file wrongly described it as Cloudflare's always-pass test key, which
> is `1x00000000000000000000AA`. Its matching `TURNSTILE_SECRET_KEY` Worker secret is
> **required**: `verifyTurnstile` only falls back to the always-pass test secret on a local
> origin (`isLocalOrigin`), so an unset secret in production now rejects every submission and
> raises a Sentry event, rather than silently accepting every bot.

## 4. Third-party integrations

### Stripe

- API key: `STRIPE_SECRET_KEY`. All server calls go through `getStripe()` in
  `src/lib/server/stripe.ts`.
- **One webhook endpoint** at `https://corvmc.org/api/stripe/webhook`. The set of
  subscribed events is code-defined in `src/lib/server/finance/webhook-events.ts`
  (`checkout.session.completed`, `invoice.paid`, `customer.subscription.updated`,
  `customer.subscription.deleted`). After changing that list, run:

  ```bash
  pnpm stripe:sync-webhooks
  ```

  `scripts/sync-webhooks.ts` updates the endpoint identified by `STRIPE_WEBHOOK_ID` to
  exactly the registered events (prints an added/removed diff). With no `STRIPE_WEBHOOK_ID`
  but `APP_URL` set, it **creates** a new endpoint and prints the new secret + id for you
  to store.

- Triage: Stripe dashboard → Developers → Webhooks shows delivery attempts and lets you
  re-send. The route returns 500 on handler failure precisely so Stripe retries.

### Postmark (email)

- Two message streams on one server token: one for receipts and reminders, one for
  marketing campaigns. Their ids come from `POSTMARK_TRANSACTIONAL_STREAM` and
  `POSTMARK_BROADCAST_STREAM` in `wrangler.toml [vars]` (currently
  `corvmc-transactional` / `corvmc-broadcast`). Both are **required** — there is no
  fallback, and every send throws `POSTMARK_<...>_STREAM is not configured` when unset.
  Because these are custom streams rather than Postmark's defaults
  (`outbound`/`broadcast`), a Postmark server pointed at by a different
  `POSTMARK_SERVER_TOKEN` must have streams with the configured ids or every send is
  rejected. Client: `src/lib/server/notification/email/postmark-client.ts`.
  Note the id `corvmc-transactional` is also, coincidentally, the alias of the Postmark
  **layout template** under `postmark/templates/_layouts/` — unrelated concepts.
- **Transactional templates** live in the repo under `postmark/templates/` and are synced
  with Postmark's CLI: `pnpm email:push` (repo → Postmark) / `pnpm email:pull`
  (Postmark → repo). Both shell out to `postmark-cli`, so they read `$POSTMARK_SERVER_TOKEN`
  from your shell rather than `.env` — export it first. Run `pnpm email:validate` before a
  push; it renders every template through real Mustachio without sending. The repo is the
  source of truth.
  - **`email:push` must run before `wrangler deploy`** — otherwise transactional sends fail
    with template-not-found until it does.
  - **Merging a `postmark/**` change pushes the templates automatically**
    (`.github/workflows/email-templates.yml`), possibly before the Worker deploys. Ship a new
    template field in the Worker first, or it renders empty until the deploy finishes.
  - **Static assets must deploy before `email:push`** on a from-scratch environment — the
    layout hardcodes `https://corvmc.org/email/cmc-speaker.png` (Postmark templates can't
    read env vars), so the logo 404s in every email until `static/email/` is live.
- The **campaign layout** is different: it's a hand-maintained TS constant,
  `src/lib/server/marketing/campaign-layout.ts`, deliberately kept identical to
  `postmark/templates/_layouts/corvmc-transactional` so the two treatments don't drift.
  There is no build-time compile step — editing one does not update the other.
- **Inbound email** (support inbox) is a Postmark inbound webhook pointed at
  `/api/inbox/postmark`, authenticated by `POSTMARK_INBOUND_TOKEN`. A separate delivery-
  events webhook posts to `/api/webhooks/postmark`.
- **Inbound auth is HTTP Basic in the URL**, not a header. Postmark's "up to 30 custom
  headers" feature belongs to _modular_ (message-event) webhooks — which is why
  `/api/webhooks/postmark/events` can use `x-postmark-token`. The inbound hook is a bare
  `InboundHookUrl`, so configure it as
  `https://postmark:<POSTMARK_INBOUND_TOKEN>@corvmc.org/api/inbox/postmark`. The route also
  accepts `x-postmark-token` for local curl testing, and **rejects every request when the
  secret is unset**.
- **Reply routing.** Staff replies go out with a plus-addressed
  `Reply-To: reply+<threadId>.<sig>@replies.corvmc.org`. Postmark parses the part after the
  `+` into the inbound payload's `MailboxHash`, which routes the response straight back into
  its original thread (`src/lib/server/inbox/reply-address.ts`). The thread id is HMAC-signed
  — without that the address is a bearer token for writing into a thread, and it is visible
  to anyone the recipient forwards our reply to.
  - Requires `MX replies.corvmc.org → inbound.postmarkapp.com` (priority 10) and _Inbound
    domain forwarding_ set to `replies.corvmc.org` in the Postmark server settings.
  - **Enabled** as of 2026-08-19: the MX is live and `INBOX_REPLY_ADDRESS` is set in
    `wrangler.toml`. Unsetting it is the rollback — replies fall back to
    `Reply-To: STAFF_CONTACT_EMAIL`, a human rather than a bounce. Enablement steps and the
    reply-routing troubleshooting table: [inbox-reply-setup.md](inbox-reply-setup.md).
  - **Never point `corvmc.org`'s root MX at Postmark** — `contact@corvmc.org` is a live
    mailbox. Also confirm Cloudflare Email Routing is off for the zone; it claims the zone's
    MX records.
- The `email` **channel toggle** (Staff → Inbox → Channels) gates only _new-sender_
  mail. A reply to a thread we started always lands, because we invited it.

### Twilio (SMS)

Support-inbox SMS channel. `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` secrets; inbound
messaging webhook → `/api/inbox/twilio`. **`TWILIO_PHONE_NUMBER` is intentionally unset**
(no number provisioned yet — noted in `wrangler.toml`); outbound SMS is dormant until it
exists as a `[vars]` entry.

### U-Tec / Ultraloc (door locks)

Smart-lock access for the practice space. Client code in `src/lib/server/lock/`
(`ultraloc-client.ts`, `utec-oauth.ts`); OAuth handshake routes under
`src/routes/api/integrations/utec/`; daily provisioning via the `lock-access` cron. A Postman
collection for the vendor API is checked in at
`docs/architecture/U-Tec Api.postman_collection.json`.

**All four values are staff-settable**, each falling back to its `ULTRALOC_*` env var when
the stored value is blank. Change any of them under **Lock settings** in the **Building
access** sidebar on Staff → Practice space (behind **Reconnect** once connected); no deploy is
involved, and the client secret is not a special case. `/staff/settings?tab=integrations`
redirects there.

#745 had moved the client secret out to a Worker secret alone. That is **reversed**: a client
id and its secret are one credential, and keeping half of it somewhere the app could not write
meant the two could be rotated apart — which U-tec reports as `invalid_client` and nothing
more specific. The credential that relocation was protecting, the refresh token, stayed in KV
throughout, so the split bought little: a refresh token mints access tokens on its own, while
a client secret cannot without a user authorization bound to this origin's redirect URI.

Neither credential reaches the browser. The settings query projects `{ configured, source }`
and the fields render empty, so **saving blank keeps what is stored** rather than clearing it
— the OAuth callback is a second writer for the refresh token, and a wipe would undo a Connect.

"Connect to U-tec" runs the OAuth code flow: the callback under
`src/routes/api/integrations/utec/` exchanges the authorization code and writes
`integration.utec.refreshToken`.

**"Run now" runs the daily job off-schedule**, and the line beside it shows what the last run
did — when, who triggered it, the counters and any errors. Use it after fixing credentials
rather than waiting for the 16:00 UTC batch: before this existed, the only trace of a failed
run was a log line, which is how three days of unminted door codes went unnoticed (#1326).
Pressing it twice is safe — every stage filters on work still outstanding, so a repeat run
reports zeros rather than issuing a code again. The run record lives in KV at
`ultraloc:lastJobRun`, written by the scheduled batch too.

**Only `errors` fail the `lock-access` run.** Any entry there — an offline lock, a failed
provisioning, a failed list — returns 500 and turns the Sentry check-in red. A failed U-tec
read or delete of one lock user goes in `warnings` instead: it is logged and returned, the run
stays 200, and the next run retries it. That covers cleanup's read and delete of a temporary
user, since cleanup re-lists every type-2 user and the lock enforces each window meanwhile
(#3277), and confirming a standing code's sync, which stays unconfirmed until a later run reads
it (#3333). Building access shows `errors` only.

**A U-tec 5xx is retried twice, after 0.5 s and 2 s.** Every call except `add` is safe to repeat.
Not `add`, because a failed one may still be queued, and a second would put two users on the lock
(#3337). Each 5xx logs its response headers, for a report to U-tec. A 429 pauses all calls instead.

**The Building access view reads KV and D1 only.** Lock status is the daily job's last
health reading (`ultraloc:lastSeenOnline`) and last-seen time (`ultraloc:lastOnlineAt`); the
Lock offline link in the Practice space header is the same reading. Active codes list
per-booking codes, standing key-holder codes and the break-glass code, each by its last two
digits and whether the lock has confirmed it. Recent usage is not shown: no U-tec directive
for access history has been confirmed (#2589).

### Cloudflare for SaaS (band addresses)

Every band answers at `{slug}.corvmc.org` through the `*.corvmc.org/*` route in `wrangler.toml`,
which needs a proxied wildcard DNS record in the zone. A premium band's own domain is a Cloudflare
for SaaS custom hostname that `custom-domain-service.ts` creates through the API, with TXT
validation; the band points a CNAME at `domains.corvmc.org`. The wildcard-host route in
`wrangler.toml` is what lets the Worker answer those hosts as the fallback origin. The API calls
need `CLOUDFLARE_API_TOKEN` (Zone → SSL and Certificates → Edit) and `CLOUDFLARE_ZONE_ID` as Worker
secrets; with either unset, the band's settings page reports custom domains as unavailable.

### Turnstile (bot protection)

Widget on public sign-up/contact/subscribe forms. Site key in `wrangler.toml [vars]`
(public), secret key as a Worker secret. See the action item in §3 — the shipped site key
is the always-pass test key.

### Sentry (errors + traces)

- SDK events: DSN hardcoded in `src/lib/sentry-dsn.ts`, initialized per-request in
  `src/hooks.server.ts`. Releases are tagged from the Worker version metadata binding.
- Cron check-ins: every scheduled job reports Sentry Crons check-ins over the plain HTTP
  check-in API (`src/lib/server/cron/sentry-check-in.ts` — no SDK involved; the per-request
  SDK client doesn't exist when a `scheduled` invocation starts). See §5 for the monitors.
- Platform traces/logs: `wrangler.toml [observability.*]` exports OTel data to
  destinations named `sentry-traces` / `sentry-logs`, which must exist in the Cloudflare
  dashboard (Workers & Pages → Observability → Destinations) pointing at Sentry's OTLP
  endpoint. If those destinations are deleted, the export silently stops — recreate them
  with exactly those names.
- 4xx errors create no Sentry issue. `handleError` logs every error, so search Sentry Logs for
  `[<status>] <METHOD> <path>`.

### Meta / Messenger

Instagram DMs and Facebook Messenger, both as staff-inbox channels. The code path is
complete and covered: `/api/inbox/meta` verifies `x-hub-signature-256`, classifies each
event (inbound / echo / skip), dedupes on Meta's `mid`, and files non-text messages with a
placeholder body; `meta-client.ts` holds the Graph calls and the outbound window logic.

**Not provisioned.** Both channels are toggled off, in production and in the dev seed, and
nothing is subscribed on Meta's side — so nothing is delivered and nothing is lost. Turning
them on is [meta-inbox-setup](meta-inbox-setup.md); the long pole there is Meta's app
review for Advanced Access, measured in days to weeks.

Two things worth knowing before touching it:

- **One Page token serves both channels**, which works only because Instagram is reached
  through `graph.facebook.com/…/me/messages` with the account linked to the Page under
  Facebook Login for Business. The Instagram Login flavour needs `graph.instagram.com` and a
  token of its own, and connecting it that way fails silently.
- **The token has no refresh path.** Staff → Inbox → Channels carries a Test
  connection button for each Meta channel, which is the only thing that makes an expired
  token visible before replies start failing.

## 5. Cron

All scheduled work is HTTP — see the [overview](overview.md#scheduled-work-cron) for the
full endpoint table. Requirements:

```
POST https://corvmc.org/api/cron/<name>
Authorization: Bearer <CRON_SECRET>
Content-Type: application/json
```

**The schedule lives in this repo, on native Cloudflare cron triggers.** The `[triggers]`
block in `wrangler.toml` defines the cron expressions; the `scheduled` handler in
`worker.js` (the wrangler `main` entry) maps each firing to its endpoints via
`src/lib/server/cron/schedule.ts` and calls them **in-process** through the generated
worker's own `fetch` export — no external scheduler, no network hop. Deploying the Worker
registers the triggers; trigger changes take up to 15 minutes to propagate.

Cron expressions are **UTC only** (no DST handling), so the Pacific wall-clock times below
shift an hour when DST flips. Weekdays are **named** (`MON`, never `1`): Cloudflare numbers
them 1 = Sunday, while the Sentry monitor that receives the same string numbers them 1 = Monday.

| Cron (UTC)     | Endpoints, in order                                                                                                                                                                                                                                                                                                                                                                    | Pacific                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `*/5 * * * *`  | `/api/cron/send-campaigns`, `/api/cron/send-outbox`, `/api/cron/lock-job-requested`                                                                                                                                                                                                                                                                                                    | every 5 min                 |
| `*/15 * * * *` | `/api/cron/auto-complete`, `/api/cron/complete-shifts`, `/api/cron/expire-waitlisted`, `/api/cron/wake-snoozed`, `/api/cron/lift-lapsed-removals`, `/api/cron/lock-sync`, `/api/cron/reminders`, `/api/cron/schedule-radio`, `/api/cron/sweep-door-sales`                                                                                                                              | every 15 min                |
| `0 16 * * *`   | `/api/cron/generate-recurring-reservations`, `/api/cron/lock-access`, `/api/cron/cancel-stale-tickets`, `/api/cron/sweep-audio-purchases`, `/api/cron/sweep-membership-gifts`, `/api/cron/sweep-incidents`, `/api/cron/sweep-contacts`, `/api/cron/open-tasks`, `/api/cron/expire-credits`, `/api/cron/sweep-audit-log`, `/api/cron/import-partner-calendars`, `/api/cron/sweep-media` | daily, 8am PST / 9am PDT    |
| `0 17 * * MON` | `/api/cron/reconcile-ledger`                                                                                                                                                                                                                                                                                                                                                           | Mondays, 9am PST / 10am PDT |

Each trigger runs its jobs sequentially in the order listed. The daily batch generates
first, so freshly generated occurrences are visible to lock provisioning. Reminders are not
a daily sweep: `/api/cron/reminders` drains a registry every 15 minutes, after
`complete-shifts`, which completes sign-ups on shifts that have ended and closes nothing else:
a task and its equipment reports stay open until someone marks the task done (#2518).
`CRON_SCHEDULE` in `src/lib/server/cron/schedule.ts` is the source; the
schedule spec pins both `wrangler.toml [triggers]` and this table against it.

Manual invocation (safe — every job is idempotent and returns a JSON summary):

```bash
curl -s -X POST https://corvmc.org/api/cron/expire-waitlisted \
  -H "Authorization: Bearer $CRON_SECRET" \
  -H "Content-Type: application/json"
```

A `401` means the secret doesn't match; a `500 CRON_SECRET not configured` means the
Worker secret is missing; a `403 Cross-site POST form submissions are forbidden` means the
content type is missing, which Kit refuses before the endpoint runs. If reservations pile up unresolved, reminders stop, or recurring
series stop generating: check **Sentry → Insights → Crons** first (see below), then the
Worker's cron events in the Cloudflare dashboard (Workers & Pages → corvmc → Settings →
Triggers shows the schedules; the logs show `[cron]`-prefixed per-job lines) and confirm
the latest deploy succeeded — triggers only update on deploy. The endpoints themselves
have unit tests.

**Monitoring (Sentry Crons).** The `scheduled` handler brackets every job with
`in_progress` → `ok`/`error` check-ins over Sentry's HTTP check-in API
(`src/lib/server/cron/sentry-check-in.ts`), so Sentry alerts on failed **and missed**
runs. One monitor per endpoint, slugged by `monitorSlug()` — the basename (`auto-complete`,
`send-campaigns`, …) — visible under Sentry → Insights → Crons. Monitors are **upserted
from the check-ins themselves**, so adding or rescheduling a job needs nothing in the Sentry
dashboard: schedule changes in `wrangler.toml [triggers]` propagate on the next run.
Removing or renaming one does need a step there — see
[Retiring a cron job](#retiring-a-cron-job). Check-ins go to the `production` monitor
environment by default; when testing locally, keep test noise out of production
missed-run detection by passing a different environment:

```bash
npx wrangler dev --test-scheduled --var CRON_SECRET:local-test --var SENTRY_ENVIRONMENT:development
```

### Retiring a cron job

Nothing removes a Sentry monitor, so a job that leaves `CRON_SCHEDULE` leaves a monitor that
raises "missed check-in" every run. `CRON_MONITORS` in `src/lib/server/cron/schedule.ts` lists
every slug that has ever had one, and `schedule.spec.ts` fails until the two agree. Not a
deploy-time reconcile, because it needs a long-lived Sentry token with `alerts:write` as a build
secret and an API call on the publish path (#1327).

1. Mark the slug retired in `CRON_MONITORS` — `{ retired: 'YYYY-MM-DD', ref: '#<pr or issue>' }`.
   Never delete the entry, and never schedule a retired slug again: a disabled monitor records
   no check-ins, so the job would run unmonitored.
2. In **Sentry → Insights → Crons →** the monitor, choose **Disable**, not Delete. Disabling
   keeps the history and stops both check-ins and alerts. It needs a Sentry member with write
   access to the `javascript-sveltekit` project, and no token. Name the slug in the PR body so
   whoever holds that access knows it is owed.
3. Resolve any open `Cron failure: <slug>` issue.

Through the API instead, use a **user auth token or internal integration token with
`alerts:write`** (`project:write` also works):
`PUT /api/0/organizations/corvallis-music-collective/monitors/<slug>/` with
`{"status": "disabled"}`. An organization auth token (`sntrys_…`, scope `org:ci`) cannot do this,
and neither can the build plugin's `.env.sentry-build-plugin` token or the claude.ai Sentry
connector.

## 6. The legacy Laravel bridge

**D1 is canonical.** This app is the live site and its D1 database is the production data
store. The legacy Laravel/Postgres app is no longer active; the server stays up for exactly
one reason, described below.

`pnpm db:sync` and the Postgres ETL beneath it are **gone** — deleted along with
`scripts/sync-d1.sh`, `scripts/migrate-from-postgres.ts`, `scripts/reorder-seed.mjs` and
`scripts/gen-d1-delete.mjs`. They reloaded D1 from a DigitalOcean Postgres that stopped
being canonical long ago, so keeping them meant keeping a documented way to overwrite
production with a stale snapshot. If you need to move data into D1, write it against the
current schema; there is no supported path from Postgres any more.

`scripts/d1-table-order.mjs` **stayed** — despite being on the old teardown list, it is live
infrastructure: `e2e/reset-db.ts` derives the between-test wipe from it and
`scripts/d1-table-order.spec.ts` pins it to the drizzle snapshot. Add new FK-bearing tables
to it as before.

### What the Laravel server is still for

**bcrypt sign-in.** Passwords migrated from the old app are bcrypt hashes, and bcrypt
cannot be verified on Workers (`bcrypt-ts` returns `false` in 0 ms). So when a sign-in
presents a `$2...` hash, `verifyBcryptViaLaravel` (`src/lib/server/auth.ts`) posts to the
legacy server's `/api/verify-password` using `LARAVEL_URL` + `MIGRATION_SECRET`, and on
success **rewrites the hash to scrypt**. See the
[overview](overview.md#password-hashing-three-formats-coexist).

That makes the population self-draining: an account uses this path at most once, and any
account still on bcrypt is one that has not successfully signed in since the move. It never
grows.

### Retiring it

The bridge ends when the remaining bcrypt accounts are few enough to migrate by forcing a
password reset instead of proxying — **but there is no password reset flow yet**, so that exit
is blocked until one is built (see the Auth emails row in
[the feature catalog](../reports/feature-catalog.md)). The alternative exit, which costs users
nothing, is getting bcrypt to run on Workers: `bcrypt-ts` fails there the same way
`@noble/hashes` scrypt did, so the candidate is a WASM build. Test any such spike **on a
deployed Worker** against a known hash/password pair — local Node passes even when workerd
does not, which is exactly how both previous libraries went unnoticed.

Once one of those lands:

- remove the bcrypt branch and `verifyBcryptViaLaravel` from `src/lib/server/auth.ts`;
- remove `LARAVEL_URL` from `wrangler.toml` and the `MIGRATION_SECRET` Worker secret;
- the Laravel server and its Postgres can then be shut down.

`DATABASE_URL` is **not read by anything any more** and can be removed from the Worker secrets
and from `.env`. The three Postgres one-offs that read it — `seed-admin.ts`,
`migrate-bcrypt-to-scrypt.ts` and `backfill-charge-payment-intents.ts` — are deleted, along with
the `postgres` devDependency they were the only importers of. They pointed at the legacy database
that stopped being canonical, none was wired into `package.json`, and keeping them meant keeping a
second documented route into a database this app must not read from. Their SQL is in git history
if a future backfill needs the shape of it.

To see whether anyone is still using the bcrypt path, search Sentry for
`auth.bcrypt_migration` events (§8).

## 7. Keeping the docs healthy

Two mechanisms keep documentation in sync with the code; the manual one works with no AI
involved and is the one you should know cold.

### The manual procedure

The deterministic checker is `scripts/docs/check-docs-drift.mjs` (plain Node, no deps):

```bash
pnpm docs:check
```

It validates **help-content integrity** (frontmatter parses, slugs unique, internal
`/member/help/<slug>` links resolve, every `static` slug seeded in `scripts/seed-dev.ts`
has a backing file) and reports **route drift** — routes added/removed compared to the
committed snapshot `docs/manual/route-inventory.json`. Exit codes: 0 clean, 1 findings, 2
script error; it always writes `docs-drift-report.json` (gitignored working artifact).
CI runs it with `--ci`, which fails **only** on integrity errors — route drift there is
informational.

When you add, move, or remove a route:

1. Write/update the matching help article in `src/content/help/<category>/<slug>.md`
   (frontmatter: `title`, `slug`, `category`, `summary`, `minRole`, `sortOrder`) and the
   manifest entry in `docs/manual/README.md`.
2. Regenerate the route snapshot: `pnpm docs:routes` (commits the updated
   `route-inventory.json`).
3. `pnpm docs:check` — must come back clean.
4. Sync articles into your local D1: `pnpm help:sync` (`scripts/sync-help-articles.ts` —
   upserts `source='static'` articles and deletes orphaned static rows). It connects through
   wrangler's `getPlatformProxy()`, i.e. the **local** D1 state.

Production syncs itself. Every production deploy runs `pnpm help:sync --remote` from
`ci:migrate`, over the D1 HTTP API with the same `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_D1_TOKEN`
the migrate uses, and after the migrations so any new help column exists (#1698):

- with `CMC_MIGRATE_AFTER_PUBLISH=1`, in the deploy command's `ci:migrate --after-publish`,
  once the new Worker is live;
- without it, in the build command's `ci:migrate`, right after the migrate and before publish
  (a batch holding a drop never gets that far: it fails the build).

The sync is idempotent, so running it on every deploy is safe. It never publishes: a **new**
article lands in production as a draft for staff to publish from Staff → Help, and an update
leaves `published` alone. A failed sync exits non-zero like a failed migrate. Before publish
that fails the build and nothing ships; after publish the Worker is already live, so a red
deploy step whose log ends in `help:sync` means only the help content is stale. Re-run it
with `CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_D1_TOKEN=… pnpm help:sync --remote`, or let the
next deploy retry it.

No other automation exists. A `nightly-docs-sync.yml` workflow used to run a detector and
have Claude draft a docs-only PR from it; it was removed in August 2026, having failed on
every scheduled run because the `ANTHROPIC_API_KEY` secret it needs was never added.
`pnpm docs:check` in CI remains the only automatic gate on the content itself, and it checks
integrity, not staleness.

Also keep current as you change things:

- `docs/README.md` — the index; every doc gets a row and a status emoji.
- `docs/reports/features/` — one file per shipped feature; `pnpm docs:catalog` renders the
  tables (see [conventions](../development/conventions.md)).

## 8. Monitoring and incident triage

- **Sentry** is the first stop for 5xx errors — the app deliberately filters bot-probe
  404s and other 4xx noise, so what's there is real. Auth anomalies are tagged
  `event: auth.sign_in` / `auth.bcrypt_migration`.
- **Live logs:** `wrangler tail` streams production console output.
- **Cloudflare dashboard:** Workers & Pages → corvmc → Logs / Observability for platform
  traces (D1 query timing, KV/R2 ops) exported to Sentry.
- **Deploy history:** Workers & Pages → corvmc → Deployments (this is also where
  `wrangler rollback` targets show up).

### A feature that "never worked"

Compare production row counts and `created_at` dates (`wrangler d1 execute corvmc-db --remote`,
read-only) with `wrangler deployments list` before reading code. They show whether the fix is
deployed, and whether anyone has used the feature since.

### Latency alerts

Three Sentry metric monitors on the `javascript-sveltekit` project catch a slow regression
within a day, as with the 12-second booking (#3141). Each uses a 1 h window and emails the
owner through the Alert **Slow pages and calls email**. The owner approved the thresholds on
#3194; change them in Sentry and here together.

| Monitor                      | Query                                                                                   | Threshold     | Why                                                                                   |
| ---------------------------- | --------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------- |
| Page load p75 over 4 s       | `span.op:pageload`                                                                      | p75 > 4000 ms | What a member waits for. All pages together: a monitor cannot group per page.         |
| Remote calls p95 over 3 s    | `span.op:http.server` on `/_app/remote/*`, without `runLockJobNow` and `retryDoorCodes` | p95 > 3000 ms | Remote queries answer in about 200 ms; a button that waits 3 s invites a re-click.    |
| Server render p75 over 1.5 s | `is_transaction:true span.op:http.server`, segment `GET /*`, without `GET /api/*`       | p75 > 1500 ms | Page renders sit near 200 ms at p75. `/api/notifications/stream` is a long-lived SSE. |

The two lock actions are excluded because they call U-tec and took over 40 s in production; they now
queue, but the exclusion stays in case a slow call remains. The server queries filter on
`sdk.name:sentry.javascript.cloudflare`: the Cloudflare OTLP export (§4, Sentry) sends a
second span for every request, with no `sdk.name` and a longer wall time, and would count
each request twice.

Failure signatures by symptom:

| Symptom                                     | First place to look                                                                                                                                                                                                                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Paid but not confirmed (reservation/ticket) | Stripe → webhook deliveries; Sentry `stage: 'handler'`. See [workflows §1/§5](../development/business-workflows.md).                                                                                                                                                                 |
| Refund a membership gift                    | `/staff/system/transactions/gifts`, Refund on the row, held or paid (`finance.refund`). Running it again does nothing. An hours gift with any hour spent has Refund disabled. [Workflows §3](../development/business-workflows.md#3-membership-signup-subscription-monthly-credits). |
| Credits missing after renewal               | Stripe `invoice.paid` delivery; `creditTransaction` ledger. [Workflows §3](../development/business-workflows.md#3-membership-signup-subscription-monthly-credits).                                                                                                                   |
| Reservations stuck / reminders silent       | Sentry → Insights → Crons (missed/failed monitors), then Cloudflare cron events and the endpoint's JSON result (§5).                                                                                                                                                                 |
| Sign-in failures for old accounts           | Sentry `auth.bcrypt_migration` events; is the legacy Laravel server up? (see §6)                                                                                                                                                                                                     |
| Emails not arriving                         | Postmark activity stream (transactional vs broadcast), then Sentry.                                                                                                                                                                                                                  |
| Site-wide 500s right after a deploy         | `wrangler tail`; consider `wrangler rollback`; check whether a migration ran.                                                                                                                                                                                                        |
| Feature "missing" in production             | Its switch in `surfaces` (`src/lib/config.ts`) is off. Turning it on is a code change and a deploy.                                                                                                                                                                                  |
