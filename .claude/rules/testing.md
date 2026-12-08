---
paths:
  - '**/*.test.ts'
  - '**/*.spec.ts'
  - 'e2e/**'
---

# Tests

> Before changing a test here, check what is already known about it:
> `gh issue list --state open --label flaky`. The backlog is GitHub Issues, not a
> markdown file.

## No flaky tests in main

A flaky test is grounds for rejecting the work (owner, 2026-11-02). CI fails the E2E job on any
test that passed only on a retry (`--fail-on-flaky-tests`), and vitest runs with no `retry`.

- **Never re-run a failed job to get green.** A red that goes green on a re-run is a flake that
  merged. Read the failure instead.
- **A flake is diagnosed, filed, fixed, then re-queued.** File it with the `flaky` label, fix it
  in its own PR, and re-queue the PR it blocked only once that fix has merged.
- **A test you add or touch is deterministic**: no wall-clock races, no same-second ordering, no
  fixed sleeps.

## If you only remember one thing

**A bug fix names its class.** State the class, grep for what else has that shape, and add the
cheapest guard that catches the whole class. The regression check that fails before the fix sits
at the class level; a point test is the fallback when no class guard fits.

Pick the level by what the test proves, cheapest first: **types** → **lint rule** → **invariant
spec** (walk a list the code already has: "every X has Y") → **real SQLite** (`migratedSqlite()`)
→ **remote spec** → **component spec** (what a user sees or decides) → **E2E** (journeys across
systems). A test also survives a layout change that keeps the behaviour: no assertion
scoped to a card, tab or position
([conventions.md#do-not-assert-on-layout](../../docs/development/conventions.md#do-not-assert-on-layout)).
Worked examples and the rest of the policy:
[conventions.md#tests-catch-classes](../../docs/development/conventions.md#tests-catch-classes).

## Suites

Two vitest projects in `vite.config.ts`: `client` (chromium, `*.svelte.{test,spec}.ts`) and
`server` (node, `vmForks` pool). Storybook is gone (#2200): a component's behaviour is pinned in a
colocated `.svelte.spec.ts`. `expect.requireAssertions` is on globally, so a
test that asserts nothing fails.

- **Scope the run.** Cost is dominated by per-file module-graph evaluation, not by assertions —
  a targeted path is far cheaper than the suite. Compare warm runs to warm runs.
- A `"timed out in 5000ms"` failure on a cold `.vite` cache is usually an in-test `await import`,
  not flakiness. Hoist the import.
- **The `server` project's test and hook timeouts are 30s**, set once in `vite.config.ts`, because
  the whole-tree invariant specs parse every source file in one `it` or `beforeAll` (#1606, #3378,
  #3387). Such a spec adds no `{ timeout }` to an `it` and none to a hook. The `client` project
  keeps the defaults. A spec that scans the tree in several `it`s memoises the scan per file
  (#3386); a cache cannot span files, since each file gets a fresh VM context.
- **Don't merge sibling `.test.ts` and `.spec.ts` files** to share imports. Their preambles are
  fixtures: unioning the `vi.mock` calls silently stubs out the very thing the other file was
  testing for real.
- **A spec whose answer depends on SQL runs against a real database.** A mocked `db` agrees with a
  `WHERE` whether or not it is there, so predicates, aggregates, joins, migrations and backfills
  use `migratedSqlite()` from `$lib/server/testing/migrated-sqlite` — an in-memory SQLite with
  every committed migration replayed, behind drizzle's D1 driver so errors and `batch` behave as
  in production — and point `vi.mock('$lib/server/db')` at its `testDb` (see
  `src/lib/server/reservation/program-hold.spec.ts`). It works in CI: `better-sqlite3` ships
  prebuilt binaries, so nothing needs compiling.
- **A component spec asserts what a user sees or decides** — conditional copy, a choice offered
  or withheld, a computed value. It does not re-assert form wiring (field names, ids, hidden
  inputs, the type given to `.as()`) against a mocked `fields` proxy: the type check and e2e own
  that, and what a submit writes or refuses is tested at the remote, in a server spec. Components
  whose specs mock the same modules share one file (`actions/inventory-actions.svelte.spec.ts`).
- A spec of orchestration — which service is called, what is thrown, what is returned — mocks
  `$lib/server/db` outright. To assert only a fragment's shape, render it through
  `SQLiteSyncDialect` (see `src/lib/server/authorization.spec.ts`).
- **The browser-mode project gets a port per checkout** — `client` via `browserPort()`. vitest's
  default is the fixed constant 63315, so without this every checkout asks for the same number.
- **A browser project that cannot bind reports no failure at all.** It never starts, so the summary
  is every test passing over a file count that is short:

  ```
  Test Files  206 passed (231)
       Tests  2766 passed (2766)
  ```

  Zero failed tests, 25 files that never ran, and nothing naming the project that died. **Compare
  the file total, not the test total** — this shape went unnoticed across several PRs, and it reads
  as flake rather than as a collision because the run is red with nothing red in it.

- **Browser specs wait on the signal, not a clock.** After setting `scrollLeft` or the like,
  await the event (`scrollend`, not `scroll`, which fires mid-scroll) and `tick()`, then assert. `expect.poll` and `expect.element` get
  10 s from `test.expect.poll` in `vite.config.ts` (the 1 s default lost to parallel load, #3502);
  do not set a per-call timeout to paper over a spec that has no signal to wait on. A spec that
  measures layout first awaits `document.fonts.ready`: the web fonts land after first layout and
  move every width.
- **Repeated `--project` flags intersect**: two of them match no tests and exit 0. Run each singly.
- **Never pipe a gate into `tail`**: the exit status becomes `tail`'s.
- **A CI red that starts near 00:00 UTC is a date bug**, not a flake. Vitest's unhandled errors
  show only in the full job log, not in the annotations.
- **`maxWorkers` is halved outside CI.** The `server` project's `vmForks` pool takes a fresh VM
  context per file and is memory-hungry by design; several worktrees running suites at once would
  each claim nearly every core until the OOM killer took one. That surfaces as `Worker exited
unexpectedly`, or as a bare SIGKILL, and never as anything about the tests.

## Date and time specs run at the clock edges

`$lib/test/clock-edges` names the instants where club-time code breaks: `noon` (the control),
`pacificEveningAfterUtcMidnight`, the spring-forward and fall-back changeovers (each bracketed by a
`…Before` and `…After`), `monthEnd` and `yearEnd`. Each carries its `clubDate` and `clubTime`, so
a spec asserts against those rather than a literal it worked out by hand.

- `forEachClockEdge(title, fn, { fakeTimers, only, zones })` is one `it` per edge. `fakeTimers`
  fakes `Date` at the edge and restores real timers even when `fn` throws.
- `zones: viewerTimeZones` (UTC, the club, both ends of the date line) also sets `process.env.TZ`
  per case; `forEachTimeZone` and `withTimeZone` do the same without the edges. Server project
  only — the browser has no settable zone, and the `client` project runs in the machine's.
- **Never assign `process.env.TZ` by hand mid-file.** `withTimeZone` restores it and resets
  `@internationalized/date`'s cached zone, which otherwise builds every club-time instant in
  whichever zone it saw first. That cache made a local LA machine fail where CI's UTC passed.
- Changeover days are 23 or 25 hours long: "tomorrow" is `addCalendarDays(clubDate, 1)`, not
  `at + 24h`. A spec of a relative window in milliseconds (the door, the reader) gains nothing.

## Locate and assert by structure, not wording

A test never matches on, or asserts, UI copy. Locate by `button[type=submit]` scoped to its dialog
or form, then `href`, input `name`, a role with no name inside a scoped container (dialog, form,
row), aria state, and `data-testid` last. `getByLabel` on a form field is allowed — the label is
the accessible contract. Assert URL, value, count, visibility or a DB row.
`custom/no-wording-locators` errors on the literal forms in specs and e2e (#2189).
[conventions.md#locate-and-assert-by-structure](../../docs/development/conventions.md#locate-and-assert-by-structure)

## e2e

- **Assertions get 15s and tests get 60s**, set once in `playwright.config.ts` — not Playwright's
  5s/30s. A new assertion needs no `{ timeout: 15000 }`; the ~110 that carry one are redundant but
  kept, because they record which assertions their author knew were slow.
- **Run with `--workers=1` locally.** `playwright.config.ts` sets no worker count, so a many-core
  machine fans out and the suite goes red on contention where CI's narrower runner passes.
  Re-running without `--workers=1` will not fix it.
- D1 setup happens in `e2e/prepare.ts`, before Playwright starts — `pnpm test:e2e` runs it first.
  It builds the suite's own state directory (`.wrangler/e2e-state`, see `e2e/state-dir.ts`), which
  the preview server then holds alone. Seeds go through `withPlatformDb`/`withPlatformEnv`
  (miniflare, prepare only); a read-back from inside a test goes through `readLocalDb`, which
  reads the same SQLite file without starting a second workerd over it.
- **After `goto`, wait for a rendered anchor (the `h1`) before a negative assertion.** An awaited
  page renders nothing at first, so `toBeHidden` passes vacuously. A poll needing fresh data does
  the `goto` inside the poll.
- **An assertion inside `toPass` takes a short explicit timeout** (`{ timeout: 1000 }`). The global
  15s spends the whole budget on one attempt.
- **Assert against the database through `expect.poll`, never a bare read.** `readLocalDb` opens
  the file the preview server is still writing through workerd, so a row the page has already
  stopped rendering can still read stale to a fresh reader. The UI assertion passing does not
  establish visibility for the next line. `suggestions.e2e.ts` and `volunteering.e2e.ts` keep a
  `DB_POLL` constant for this; a one-shot read is only safe once a poll in the same test has
  already seen the write.
- **Retries rescue nothing; they record.** `retries: 2` on CI exists for the trace of the failed
  attempt (`trace: 'on-first-retry'`). A test that passes on a retry is `flaky`, and
  `--fail-on-flaky-tests` makes that a red job. A mutating test that fails _after_ it writes has
  spent the fixture row it needs, so its retry fails differently — red either way.
  Per-test seeding is not the escape hatch: a mid-run write is a second writer on the files the
  preview server holds. See the note at `retries` in `playwright.config.ts`.
- A red run keeps `.wrangler/e2e-state` on purpose, and the next `e2e/prepare.ts` clears it — or
  rebuilds the directory outright when its schema and drizzle's journal disagree, the one state
  that used to need `rm -rf .wrangler/e2e-state` by hand (`journalDisagreesWithSchema`).
- Fixtures must reset KV rate-limit counters; they survive between runs, and the failure surfaces
  as unrelated state that nothing in the test ever touched.
- A spec that mutates a seeded row owns that row. The fixture seeds a disposable band per mutating
  spec (`SEED_RENAME_BAND_*` for the address change, `SEED_RETITLE_BAND_*` for the rename) rather
  than borrowing one another spec asserts on. Restoring at the end of the test is not a substitute:
  a success toast is often the _previous_ save's, so the assertion passes instantly and the restore
  can still be in flight when Playwright closes the page.
- **Ports are per-checkout.** The main checkout keeps :5173/:4173; a worktree gets its own pair,
  derived from its path by `scripts/lib/checkout-ports.ts` and bound with `strictPort` so a
  collision is loud rather than a silent bump to the next number. So an orphaned preview you need
  to kill is one in _this_ checkout — `reuseExistingServer` can no longer adopt a sibling
  worktree's server, because it is not on this checkout's port.
- **One suite per machine.** `e2e/lock.ts` refuses a second run before it builds, naming the
  checkout that holds the lock. Ports and state are isolated per checkout, but CPU is not, and
  these assertions are load-dominated: two overlapping suites redden whole spec files in both runs
  with failure sets that barely intersect. If a run died and left the lock, the error prints the
  `rm` for it.
- **A dead web server aborts the run, and says so.** Playwright stops watching `webServer` once
  the port is open, so a workerd that dies on its first request used to be reported as hundreds of
  failing tests against a closed port (#793). `e2e/supervise.ts` now watches the output the runner
  forwards and stops the run on `ERR_RUNTIME_FAILURE` or a fatal `kj::Exception`, printing "The
  e2e web server did not start". If you see that, no assertion failed — re-run `pnpm test:e2e`.
- `SENTRY_DO` in that crash text is **not** a Durable Object; this app declares none. It is
  workerd's redaction marker on the words "SQLite failed", so the crash never names the file that
  failed — which is why `checkpointE2eDatabase` sweeps every SQLite under the persist path, and
  why `e2e/global-setup.ts` makes the first request itself, before any worker holds a reader.
- `playwright.config.ts` spawns `npm run build && npm run preview` for its web server. That is
  fine — it only delegates to `package.json`. Leave it alone.
