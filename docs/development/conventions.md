# Codebase Conventions

The rules this codebase follows — some enforced by tooling, some by discipline. This is the
human-maintained companion to [ui-patterns.md](ui-patterns.md) (read that before touching
any page) and the [architecture overview](../architecture/overview.md).

## The feature checklist

When building a new feature, work through these phases in order:

0. **Branch** — decide where the work lands before writing any of it. **Search the tracker first**
   (`gh issue list --state open --search '<terms>'`): if an issue already covers this, open the
   draft PR with `Fixes #<n>` **before** writing the code, so the next session sees the work in
   flight rather than starting it again. The branch push is what makes that a claim — a second
   session pushing the same ref is rejected non-fast-forward by the server, which no assignee,
   label or project-board field can do, all being last-write-wins. Anything member-facing or
   public that takes more than one PR to become usable goes on a long-lived
   [feature branch](#long-lived-feature-branches); phases are PRs into that branch and `main` sees
   the feature once, working. Staff-only surfaces, schema, and refactors still go straight to
   `main` — a half-built admin page is a normal intermediate state. `/feature-branch start <slug>`
   sets one up.
1. **Design** — understand the domain and map the workflows before proposing models. For
   anything that touches multiple files or introduces schema, write the proposal on the issue,
   as its body or a comment, and settle it there. A proposal is never committed. Read the
   living doc section for the area first: its "Not X" lines say what was already rejected.
   [Working out what to build](feature-analysis.md) covers the pass before it.
2. **Schema** — add columns/tables in `src/lib/server/db/schema/`, then generate the
   migration yourself with `pnpm db:generate` and **review the SQL** before committing.
   Add shared types to `src/lib/types/` if the feature introduces new structures (JSONB
   shapes, enums). If the migration rebuilds a table, read
   [table rebuilds on D1](#table-rebuilds-on-d1) below.

   **Drops ship last (expand/contract).** Removing a table or column takes two PRs: the first
   stops every read and write and deploys; the second removes it from the schema and generates
   the drop, and changes nothing else under `src/`. `ci-migrate --check-pr` fails a PR that
   does both. Not a grep for remaining references, because table names collide with ordinary
   words and it cannot see the release already serving (#3411).

   **Extend the seed in the same change.** A feature owns one file in `scripts/seed/`,
   one call in `main()` (`scripts/seed-dev.ts`) placed where its inputs already exist, and
   one line in the summary block. Every surface built between the
   schema landing and the seed being written is developed and reviewed against _no rows_ —
   a staff queue, an empty state, a listing all render the zero case and nothing else, and
   the browser-preview step cannot verify anything until the end, which is when it is least
   useful. Cover each value the enums allow, including the awkward ones: a returned
   application, a paused grant, a record excluded for two different reasons. Those are the
   screens that otherwise only ever get looked at empty, and empty is the case that is
   already obviously right.

3. **Services** — server logic in `src/lib/server/<domain>/`. Keep query functions and
   mutation functions separated. Validate inputs in the service layer with explicit limits
   (max lengths, max item counts).
4. **Routes & UI** — build pages using [ui-patterns.md](ui-patterns.md). Data access via
   remote functions (`query()`/`form()` in `src/lib/remote/`). Add nav links in the
   relevant layout (member / band / staff). A create flow asks only for what the record needs
   to exist and then lands on its edit page —
   [ui-patterns](ui-patterns.md#create-forms-ask-only-for-what-the-record-needs).
5. ~~**Seed data**~~ — **do this with step 2, as soon as the schema settles.** Kept numbered
   here only so the steps below keep their numbers.
6. **Tests** — write tests that describe **intended behavior**, not the current
   implementation. Service-level mocks where direct DB access isn't practical. A failing
   test that reflects unfinished business logic is acceptable. Choose each test's level from
   [the ladder](#the-ladder-cheapest-first), cheapest first.
7. **Verify** — the **blast radius** of what you changed, not the files you edited: for anything
   under `src/lib/server/<domain>/`, run the whole directory
   (`pnpm vitest --run --project=server src/lib/server/<domain>`), plus `pnpm lint:changed`. That
   is the floor and the ceiling — the whole-tree gates are CI jobs that run on the PR and again on
   the queue ref, and `scripts/claude/block-whole-tree-gate.sh` blocks them here. `pnpm check` is
   still worth running when you have a specific type question; it is a required CI check either
   way, so it is not a step to perform out of habit.
8. **Document** — add the feature's file under `docs/reports/features/<panel>/` (format in its
   [README](../reports/features/README.md)), written in the final phase; update/add help
   articles and run the docs checks (see
   [Docs workflow](#docs-workflow-when-you-change-routes-or-help-content) below). Where the
   feature rejected a plausible alternative, the living doc says so — see
   [Living docs](#living-docs).
9. **Land** — descriptive message summarizing what the feature adds. **No co-author lines.**
   `Fixes #<n>` in the PR body if it answers an issue, so the queue's merge closes it.
   A phase PR targets its feature branch and merges with `gh pr merge --squash`; the finished
   feature targets `main` and is queued with `gh pr merge --auto`. See
   [Long-lived feature branches](#long-lived-feature-branches).

### Living docs

The repo documents what the app does now and why it was built that way. What is planned lives on
the issue. Not specs in the repo, because a shipped spec still reads as a description of the app
and no check keeps it current (#2524).

**Each build PR updates the docs that describe current behaviour**, in the same PR as the code:

- [domain-model.md](../architecture/domain-model.md) — what the tables mean.
- [overview.md](../architecture/overview.md) — how the system is wired.
- [business-workflows.md](business-workflows.md) — a section for anything with a code path worth
  tracing: the story, the code path, data touched, where it breaks.
- [operations-manual.md](../architecture/operations-manual.md) — what staff and operators run.
- Help articles for anything a member or staffer touches.

The update rides with the code so a reviewer reads both together.

**Where a PR rejects a plausible alternative, the doc that states the rule gains one line**
beside it: "Not X, because Y (#n)", citing the issue or PR where the choice was made. The line
is there so a later reader does not undo the choice; the discussion stays on the issue. Keep only
alternatives someone would plausibly reach for. There are no separate decision files, and
`scripts/no-decision-records.spec.ts` fails on a reference to one (#3161).

## Long-lived feature branches

Feature flags used to be how a half-built feature reached `main` without members seeing it. They
were not a kill switch and not a rollout tool — the staff panel ignored them deliberately — so a
branch does the same job without the registration, the toggle, the guard at every call site, and the
404 that hides a bug as effectively as it hides a feature.

A feature that is built but not launched is switched off in code instead: `surfaces` in
`src/lib/config.ts` (#3117). Turning one on is a PR, and there is no staff toggle or KV key behind
it; `src/lib/server/feature-flags.spec.ts` fails on any code that reads or writes a `feature.*`
site-config key. See
[feature switches in the overview](../architecture/overview.md#feature-switches). Not KV flags
kept beside `surfaces`, because a runtime toggle can launch an unfinished feature without
review. Not e2e specs skipped for a switched-off feature, because its journeys would lose their
only end-to-end coverage until launch (#3117).

The shape: `feature/<slug>` cut from `main`, phases are PRs **into** that branch squash-merged as
they pass, and one PR merges the finished feature into `main` through the queue. `/feature-branch`
carries the sequences; what follows is why they are what they are.

**Not everything needs a branch.** Instructors shipped six phases straight to `main` with no flag
and no branch, ordering the work so nothing advertised a capability that did not exist yet
(#2540). That is the better default
when it is available:

- Staff-only surfaces land on `main` directly.
- Schema and refactors land on `main` when they are safe standing alone.
- The branch is for member-facing and public surfaces that need more than one PR to work.

### What the branch costs

The queue squashes, so `main` gets **one commit per feature** rather than one per phase. `git
bisect` resolves to the whole feature and a revert is all-or-nothing — which is the point, since a
half-shipped feature is the thing being eliminated. The phase commits stay reachable after the
branch is deleted, because GitHub keeps `refs/pull/<n>/head` indefinitely:
`git fetch origin refs/pull/353/head`.

### What protects the branch

A `feature/*` branch is protected, by a **ruleset** rather than by classic branch protection. It
carries three rules — and, unlike `main`, no `pull_request` rule and no merge queue:

```bash
gh api repos/corvmc/corvmc.org/rules/branches/feature%2F<slug> --jq '[.[].type]'
# ["deletion","non_fast_forward","required_status_checks"]
```

`gh api repos/corvmc/corvmc.org/branches/feature%2F<slug>/protection` answers
`404 Branch not protected`. That is not a finding — the endpoint reads classic branch protection,
which this repo does not use for either `main` or `feature/*`. Only `rules/branches/<ref>` sees a
ruleset. Read that one, and URL-encode the slash.

What the three rules mean in practice:

- **A phase PR cannot be merged with CI red.** The five checks are required, so the earlier advice
  to "read the checks before merging" was describing a hazard that does not exist.
- **The branch cannot be force-pushed or deleted.** `non_fast_forward` and `deletion` cover the
  thing "never rebase a feature branch" asks for; the server refuses it now.
- **A direct push is allowed.** Protected here means _checks are required_, not _changes must go
  through a PR_ — the two get conflated, and only the second would forbid a push. A fast-forward
  push whose head SHA already has green checks is accepted.

That last one is what makes landing a merge from `main` possible at all; see below.

The required set on both `main` and `feature/*` is `E2E`, `Unit tests`, `Schema drift`,
`Svelte Check`, `Lint (changed)` and `Docs integrity`. `Lint (full)` is not required: it runs only on
pushes to `main`, in its own workflow (`lint-full.yml`), and opens a `ci-failure` issue when red.

### Merging `main` in is a push, not a PR

The repo allows **squash only** (`allow_merge_commit` and `allow_rebase_merge` are both false), and
squashing a merge-`main` PR is actively wrong. It collapses the merge commit into a single new
commit, so `main`'s commits never enter the branch's ancestry: `merge-base(main, feature)` stays at
the old fork point, and the eventual landing PR renders every one of `main`'s commits as though the
branch had authored them, conflicting against anything `main` touched in between. That is the exact
outcome "merge `main` in, never rebase" exists to prevent, and squash-only leaves the PR route
unable to honour it.

So the merge PR exists to **run the checks**, not to be merged:

```bash
git merge origin/main                       # a real merge commit, on a merge/ branch
git push -u origin HEAD
gh pr create --base feature/<slug> ...      # CI runs; the checks report on this head SHA
# wait for green, then, from the worktree that owns the branch:
git switch feature/<slug> && git merge --ff-only merge/main-into-<slug>
git push origin HEAD                        # fast-forward. No force, ever.
```

The push satisfies `required_status_checks` because the checks are already green on that SHA, and
GitHub marks the PR `MERGED` on its own once the base contains its head. Confirmed on #727
(`feature/uloc-rework`) and #735 (`feature/band-packing-list`); both branches carry a real merge
commit with `main` as a second parent.

**Phase PRs are different and unaffected.** They add new work, so `gh pr merge --squash` is right
and loses nothing.

### `gh pr merge --auto` does not work against a feature base

```
$ gh pr merge <n> --auto            # base: feature/<slug>
--merge, --rebase, or --squash required when not running interactively
```

`merge_queue` is a rule on `main` alone. Without a queue, auto-merge needs an explicit method, and
`gh` will not guess one. On a phase PR pass `--squash`; on a merge-`main` PR do not open the
question — fast-forward push it, per the previous section.

**None of this changes `main`.** A finished PR into `main` is still queued with a bare
`gh pr merge --auto` — no merge method, never `--admin`, never `gh pr update-branch`.

### Migrations on a branch that outlives a merge from `main`

Git does not conflict on a **migration** under `migrations/` — each is its own directory, so both
sides coexist. It does conflict on the **snapshot**, and the two facts get conflated.

`scripts/db/prune-snapshots.mjs` keeps only the newest `snapshot.json`, so a branch that generates
a migration both adds one and deletes the base one. Do that on either side of a fork and git pairs
each side's delete with that side's add, reporting a rename of the base snapshot to two different
destinations. `-X no-renames` does not suppress it (tried three ways on git 2.44).

**Delete the branch's own migration directory first, as its own commit, then merge.** With no new
snapshot on your side there is nothing for git to pair main's rename against. This **downgrades the
conflict, it does not remove it** — the branch has already pruned the base snapshot, so your side
still shows a delete and you get:

```
CONFLICT (rename/delete): migrations/<base>/snapshot.json renamed to
  migrations/<main's newest>/snapshot.json in origin/main, but deleted in HEAD.
```

That one has a single right answer — `git checkout --theirs` on main's snapshot, leaving
`migrations/` byte-identical to `main` — where the rename/rename it replaces does not. Regenerate
on top with `pnpm db:generate` afterwards.

Verify with the **bare command CI runs**, not with `db:generate`'s summary: `pnpm exec drizzle-kit
generate` and then `git status --porcelain migrations/`, which must be **empty**. `db:generate`
printing "No schema changes" does not prove the gate passes — it runs three post-processing scripts
that can themselves write.

Snapshots carry **`prevIds`** — plural. The chain is a DAG, and `drizzle-kit generate` merges forks
by itself: `20260831171927_lame_hydra` lists both #341's and #342's snapshots as parents, and
nobody hand-edited anything. `drizzle-kit check` fails only when the two branches' statement
footprints **overlap**; disjoint schema changes are commutative and legal.

So after `git merge origin/main` on a branch that owns migrations, run `pnpm exec drizzle-kit check`
and believe it:

- **Exit 0** — change nothing. The next real `pnpm db:generate` closes the fork. `main` itself
  shipped with an open fork between #342 and #353.
- **Non-zero** — collapse this branch's own migrations into one:

  ```bash
  git log --oneline --diff-filter=A --name-only origin/main..HEAD -- migrations/
  git rm -r <only the directories that listing names>
  pnpm db:generate && pnpm db:check-migrations
  ```

  Collapse regardless of what `check` says if the branch owns a `d1-safe-rebuild` migration whose
  detach set includes a table `main` has since altered: `rebuildBlock` renders each detached child
  from _that migration's own snapshot_, so it has to meet the database in the state its snapshot
  describes.

  This is safe only because a feature branch's migrations have never run anywhere but a local D1 —
  `scripts/ci-migrate.mjs` migrates for `main` and `gh-readonly-queue/main/*` only, so a branch
  build uploads a version and skips the migrate entirely.
  `scripts/claude/block-shipped-migration-delete.sh` refuses to delete anything `origin/main` has.

Either way, finish with **`pnpm db:reset`** in every worktree holding the branch, with nothing
serving. Not `db:migrate:local`: `getMigrationsToRun()` selects by migration _name_ with no
timestamp watermark, so an incremental run applies `main`'s older migrations _after_ yours and
leaves a schema no other machine will reproduce. `db:reset` replays from empty in directory order,
which is the order a fresh production uses.

CI's **Schema drift** job catches a non-commutative fork — both `check` and `generate` run the same
`checkHandler` — and correctly ignores a benign one. The feature PR's `merge_group` run is the
first place both chains coexist, so a real conflict is caught there and the queue rejects.

### Conflicts that recur

A branch that merges `origin/main` repeatedly hits the same conflicts each time. Turn on
`git config rerere.enabled true` once per clone (it is not committed, and the common `.git` shares
it across worktrees) and it replays the resolutions.

| File                                | How it conflicts, and what to do                                                                                                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/d1-table-order.mjs`        | **Position is semantic** — a table must follow everything it references. Taking both sides produces a file that lints clean and breaks the seed at runtime. Re-derive placement from the foreign-key graph.                                                         |
| `scripts/seed-dev.ts`               | The orchestrator: `main()` and nothing else. It is now the only hot spot, and a feature touches one line of it. Seeders live one-per-file in `scripts/seed/`, so two features no longer conflict at all.                                                            |
| `src/lib/server/db/schema/index.ts` | Chronological `export *` lines. Append; never reorder. Take both sides.                                                                                                                                                                                             |
| `src/routes/*/nav-items.ts`         | Ordered arrays where the order is cosmetic. Take both sides, then run the adjacent `nav-items.spec.ts`, which asserts the list. The staff panel's rows are one file per section in `src/routes/staff/nav-items/`, so only PRs that touch the same section conflict. |
| `pnpm-lock.yaml`                    | Never hand-resolve: `git checkout --theirs pnpm-lock.yaml && pnpm install`.                                                                                                                                                                                         |
| `migrations/`                       | The migrations never conflict; the pruned `snapshot.json` does. Delete this branch's own migration first, then merge, then take `--theirs`. See above.                                                                                                              |

Never rebase a feature branch and never force-push one. Other worktrees hold it and open phase PRs
would redisplay every merged phase as new commits. The `non_fast_forward` rule now refuses the push
server-side, so this is enforced rather than merely asked for — but it fails _after_ you have
rewritten your local history, which is the expensive half. Commit rather than stashing, too: the
stash lives in the common `.git` and every worktree in this repo shares it.

## Table rebuilds on D1

Some schema changes can't be expressed as `ALTER TABLE` — relaxing `NOT NULL`, changing a
foreign-key action, adding a check. For those, drizzle-kit emits a **table rebuild**:
create `__new_x`, copy the rows, `DROP TABLE x`, rename. It wraps that in
`PRAGMA foreign_keys=OFF` so the drop doesn't cascade.

**That pragma does nothing on D1.** D1 runs each migration inside a transaction, and
SQLite treats `PRAGMA foreign_keys` as a no-op inside one — the statement succeeds and the
value never changes (it reads back `1` immediately after being set to `OFF`). So
`DROP TABLE x` performs its implicit delete: every `ON DELETE CASCADE` child loses its
rows and every `ON DELETE SET NULL` child is nulled, silently and without an error.

No pragma avoids this. `defer_foreign_keys` delays _reporting of violations_ but doesn't
stop FK _actions_; `legacy_alter_table` does register on D1, but preserving child
references through a rename also needs `foreign_keys=OFF`. This is
[drizzle-orm#4089](https://github.com/drizzle-team/drizzle-orm/issues/4089), open with no
fix, so assume it stays.

**You don't need to do anything special** — `pnpm db:generate` runs
`scripts/db/d1-safe-rebuild.mjs`, which rewrites an unsafe rebuild into
detach → rebuild → reattach: each cascade child is rebuilt with its FK demoted to
`NO ACTION` (deepest descendants first), then the real table is rebuilt, then the children
are restored with their actions intact. `defer_foreign_keys` holds the transient violation
until commit.

Dropping a table also drops its triggers, and the snapshot does not record triggers. So the script
replays every migration into an in-memory SQLite database, finds each trigger the new migration
drops without naming it in a `DROP TRIGGER`, and appends its `CREATE TRIGGER` to the end of the
migration. `pnpm db:check-migrations` fails on a migration that loses one.

What this means in practice:

- **Review the rewritten SQL.** It's longer than drizzle's output and rebuilds tables your
  change didn't mention. That's expected — those are the cascade children.
- **CI enforces it.** `pnpm db:check-migrations` runs in the Schema drift job and fails on
  an unsafe rebuild — one generated with plain `drizzle-kit generate`, or hand-written.
- **Dropping a parent table is also caught.** Any `DROP TABLE` on a table with foreign-key
  children fails the check, since it cascades the same way. If you really are removing the
  table for good, say so in the migration and the check will allow it:

  ```sql
  -- d1-safe-rebuild: intentional drop `band`
  ```

- **One migration can change a child and rebuild its parent.** The detach blocks run before
  drizzle's statements, so they describe each child _without_ the columns the migration adds
  with `ALTER TABLE ... ADD`, the FKs and indexes on those columns, and the indexes it creates;
  the reattach blocks restore the full new shape. A child whose only FK to the rebuilt table is
  one added here is not detached at all — every existing row holds `NULL` in it. Any other
  `ALTER TABLE` on a child that needs detaching (a column rename or drop) cannot be modelled from
  the snapshot, and `db:generate` stops with a message to split the migration: make that change
  and generate, then make the rebuild and generate again.
- **Never edit an applied migration.** The three pre-existing rebuilds are grandfathered in
  the script; that list is closed. Fix a new migration with `pnpm db:fix-migrations`.
- **Verify against local D1** for anything touching a table with children:
  `pnpm db:reset`, then check row counts in the child tables.

### Snapshots are pruned

drizzle-kit writes a full schema snapshot into every migration directory. Ours are ~270KB each,
against a median `migration.sql` of well under a kilobyte, so `migrations/` was 12MB of which
12.38MB was snapshots — and it grew by another 270KB every time anyone touched the schema.

Almost none of that is ever read again. Checked against drizzle-kit 1.0.0-rc.3 and drizzle-orm
1.0.0-rc.3 rather than assumed:

| Command                | Snapshots it reads                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `drizzle-kit generate` | **one** — `snapshots[snapshots.length - 1]`, the newest by path. It is the diff base for the schema |
| `drizzle-kit check`    | all, to validate each one's shape and find two migrations generated from the same parent            |
| `drizzle-kit migrate`  | **none**                                                                                            |
| `d1-safe-rebuild`      | the snapshot of each migration it rewrites, for the foreign-key graph                               |

The one that surprises people is `migrate`. It selects work by directory **name** —
`getMigrationsToRun` is `localMigrations.filter((lm) => !dbNamesSet.has(lm.name))` — and the
`hash` and `created_at` columns it writes into `__drizzle_migrations` are never read back. No
snapshot is consulted, so pruning cannot change what is or isn't applied to a database.

So `pnpm db:generate` ends by running `scripts/db/prune-snapshots.mjs`, which **keeps the newest
snapshot plus any migration not yet on `origin/main`** and deletes the rest. The second half is
what keeps a PR that generates two migrations checkable: `d1-safe-rebuild` needs the older one's
snapshot, and until it merges, it is still being authored. If `origin/main` can't be resolved the
script prunes nothing — failing open costs disk, failing closed deletes something in use.

`drizzle-kit check` still catches two branches that generated from the same parent, which is the
property worth protecting: it looks at a parent only when that parent has more than one child, and
it explicitly tolerates the parent's own snapshot being absent. Both children survive a prune,
because neither is on `origin/main` while it is still in flight.

### A table can go missing from the schema and the snapshot at once

`generate` diffs the schema files against the snapshot, so when both forget a table on the same
day, they agree and there is nothing left to generate. `product_config` did exactly that: its
schema file was deleted when the product catalogue moved to KV, the snapshot stopped declaring it
between `material_spiral` and `keen_warbound`, and no migration ever emitted the `DROP`. The
table sat in production, in every local D1 and in every e2e state directory for three months, and
the Schema drift job was always going to report no drift.

`scripts/migration-replay.spec.ts` is the check that can see it: it replays every migration's SQL
statement by statement and compares the surviving tables to the newest snapshot. Statement-level
because a table rebuild drops the table it is rebuilding, which a file-wide regex misreads as a
deletion.

Fixing one takes `pnpm exec drizzle-kit generate --custom`, which prepares an empty migration
directory with a correctly-parented snapshot for hand-written SQL. That is the one supported way
to author migration SQL yourself, and it does not break the "migrations come only from
`db:generate`" rule. Keep every `--> statement-breakpoint` chunk non-empty: `drizzle-kit migrate`
rejects a chunk that holds only a comment.

## Layering rules

```
+page.svelte → src/lib/remote/*.remote.ts → src/lib/server/<domain>/ → db
```

- Components never import from `$lib/server/` directly; they call remote functions.
- Every remote function starts with a **guard** (`requireUser`, `requireCapability`,
  `requireGroupRole`, `requireFeature`, ...) and validates its input with a **Zod
  schema**. A guard in the layout is not a guard on the data — the remote function is the
  security boundary. `scripts/remote-guard.spec.ts` checks that each one reaches a guard before
  it touches `db`; a remote meant to answer anyone goes in `scripts/remote-guard.public.json`
  with its reason.
- A remote keyed on an event id guards with `requireListingReader`/`requireListingWriter`
  (`src/lib/server/event/listing-guard.ts`), which also admit the show's committee. A bare
  `requireCapability('event.*')` refuses them; `scripts/listing-guard.spec.ts` fails on one
  unless `scripts/listing-guard.json` says why it is staff-only.
- A group-scoped guard takes the group as an **argument**, never from `params`. A remote
  function's `params` describe the page the client says it is on; the slug or id is a
  lookup key that the guard resolves before checking the caller's role on what it
  resolved.
- Business logic lives in services; remotes are thin (guard + validate + orchestrate).
- A page that shows what a person may do reads it from `explainAccess`
  (`src/lib/server/access/why-can-act.ts`), never from the capability matrix in the browser.
  `no-restricted-imports` refuses `positions`, `grantsCapability` and `positionsGranting` in a
  `.svelte` file.
- Services throw typed domain errors; remotes map them via `mapDomainError()`
  (`src/lib/server/errors.ts`).
- Prefer DTO-shaped return values over passing raw rows to the UI; never return
  string-indexed grab-bag objects from services.
- Side effects (emails, notifications, cascades) go through the event bus
  (`src/lib/server/event-bus/`) and must be idempotent.

## Where a file goes

Layering says which _tier_ a file belongs to. This says which _folder_.

Import from `src/lib` through `#lib`, with the file's extension: `#lib/utils/format.js` for a `.ts`
file, `#lib/components/ui/Button.svelte`, and `#lib/components/ui/entity/index.js` for a folder.
`#lib` is a Node subpath import (`imports` in `package.json`). Kit 3 drops `$lib` and requires the
extension, and `no-restricted-imports` refuses either mistake.

### Components

**Route-local by default.** A component used by one page lives next to that page's
`+page.svelte` — `src/routes/staff/events/CreateEventModal.svelte`, not a lib folder. Move it
into `src/lib/components/` only when a second route actually imports it. Fifty-odd components
live this way and it is the SvelteKit convention, not a shortcut.

For everything that is genuinely shared, `src/lib/components/` has exactly four kinds of
folder:

| Folder      | What belongs there                                                  |
| ----------- | ------------------------------------------------------------------- |
| `ui/`       | Design-system primitives. Domain-free, prop-driven, used anywhere.  |
| `layout/`   | The app frame a `+layout.svelte` mounts around pages.               |
| `actions/`  | The `*Action.svelte` family — one flat registry of the one pattern. |
| `<domain>/` | Everything else, filed under the domain it serves.                  |

The decision, in order:

1. Does it import `$lib/remote`, `$lib/server`, or a domain type? **No → `ui/`.** This is
   enforced: `custom/no-domain-imports-in-ui` errors on a `$lib/remote` or `$lib/server`
   import under `ui/`, including a type-only one.
2. Is it the persistent frame — mounted once by a `+layout.svelte`, and aware of the current
   route, the nav tree, or the signed-in user? **→ `layout/`.** Both halves must hold.
   `ErrorToastBoundary` is mounted by every layout but is prop-driven and route-blind, so it
   stays a `ui/` primitive; `RecordNav` is page-level despite the name.
3. Is it an `*Action.svelte`? **→ `actions/`.** They span every domain but are one repeated
   pattern, and the flat list is what makes "does an action for this already exist?"
   answerable at a glance.
4. Otherwise **→ `<domain>/`**, the same domain word the service uses.

There is no `shared/`. That folder was both the design system and a second feature bucket,
which meant two plausible homes for every domain component and no rule to pick between them.
If a new component does not obviously fit one of the four, that is a signal about the
component, not a reason for a fifth folder.

### Tests

Specs are colocated with what they test and named `.spec.ts` — never `.test.ts`. The vitest
`include` globs only match `*.spec.*`, so a misnamed file does not fail, it silently never
runs.

Remote-function specs are `<module>.remote.spec.ts`, and a spec covering one slice of a large
module appends the scenario: `events.remote.validation.spec.ts`, not
`events-validation.remote.spec.ts`. The point is that every spec sorts directly beneath the
module it covers in a directory listing.

Do not merge two spec files just because they cover the same module. Sibling specs carry
different `vi.mock` preambles, and unioning those quietly guts whatever the stricter one was
testing.

#### Do not assert on copy

A test must not pin the wording of anything a person reads. Rewording an empty state, a toast, an
error message or a marketing paragraph is a copy edit; it should not also be a test edit, and a
suite that makes it one is a suite that discourages fixing the copy.

Assert the thing the wording stands for:

| Instead of                                             | Assert                                                                    |
| ------------------------------------------------------ | ------------------------------------------------------------------------- |
| `getByText('Pickup scheduled')`                        | `expectSuccessToast(page)` (`e2e/toast.ts`)                               |
| `getByText('This is off the board while…')`            | `getByRole('alert')`                                                      |
| `getByPlaceholder('Search by name or email…')`         | `getByRole('combobox')` / `getByRole('searchbox')` / `input[name]`        |
| `getByText('Out for repair')`                          | `stockReasonLabels.repair_out` from `#lib/config.js`                      |
| `rejects.toThrow('Reservation not found')`             | `rejects.toThrow(ReservationNotFoundError)`                               |
| `expect(result.error).toContain('Minimum duration')`   | `expect(result.code).toBe('MIN_DURATION')`                                |
| `expect(subject).toBe('Reservation reminder: May 21')` | `expect(subject).toContain('May 21')` — the interpolation is the contract |

When a service throws a bare `Error` and there is no class to assert, add one: a `DomainError`
subclass needs no registration in `errors.ts`, because `mapDomainError()` already branches on the
base — and it upgrades a 500 into the status the case deserves.

#### Locate and assert by structure

A locator does not match on copy either. In order of preference:

1. `button[type=submit]` scoped to its dialog or form;
2. `href`;
3. input `name`;
4. a role with no name, when it is unique inside a scoped container (dialog, form, row, card);
5. aria state (`aria-current`, `aria-expanded`, `checked`);
6. `data-testid`, last, when nothing above is unique.

`getByLabel` on a form field stays: a field's label is its accessible contract, not prose.
Assert URL, field value, count, visibility or a DB row. `custom/no-wording-locators` errors on
the literal-name forms in `*.spec.ts` and `e2e/` (#2189). Copy the app does not own, such as a card
processor's decline message, takes an `eslint-disable-next-line` with the reason.

What is **not** copy, and stays:

- **Fixture echo** — a spec passing `title: 'X'` in and asserting `X` comes back. `SEED_*`
  constants are fixture data, not copy.
- **Render gates** — `e2e/inventory.e2e.ts`'s `visit()` waits on an `h1` by name to know an awaited
  remote query has committed. That is synchronisation, not an assertion.
- **Deliberate copy tests** — `e2e/staff-events-split.e2e.ts` asserts `Posted by` is present and
  `Created by` is absent; `e2e/band-subscription.e2e.ts` asserts premium no longer advertises a
  subdomain. These exist _because_ of the wording. Say so in a comment.
- **Short field and column labels** used as keys (`Date`, `Total`, `Reason`) — they behave like an
  API, not like prose.
- **Framework crash guards** — `not.toContainText('effect_update_depth_exceeded')` and friends.

`e2e/j-directory-url-state.e2e.ts`, `e2e/panel-nav.e2e.ts`, `e2e/staff-nav.e2e.ts` and
`e2e/create-band-modal.e2e.ts` are the model e2e specs; `src/lib/server/errors.spec.ts` and
`src/lib/enum-labels.spec.ts` are the model unit specs.

#### Do not assert on layout

A test must survive any layout change that keeps the behaviour. Moving a card into a sidebar,
renaming a tab or reordering sections is a design edit; it should not also be a test edit. Name the
class of behaviour the test guards, such as "a show's unscheduled task is reachable from that
show", and assert that.

Where something sits on a page is not behaviour. A test must not:

- scope an assertion to a card, panel, tab or section that exists only for layout, whether by
  `data-testid`, a heading, a CSS class or a DOM path;
- assert order, adjacency or position ("beside the shifts", "first row", "above the form") unless
  the order is the feature, such as a sorted list or a queue;
- click through a tab or disclosure only to reach the thing under test, when the thing has an
  address (`?tab=`, a route) or an entity `href` to reach it.

Assert instead:

- **reachability**: a link to the entity (`a[href="/staff/tasks/<id>"]`) is visible on the page,
  scoped to `main`, not to the container that holds it;
- **presence or absence** for a role or state: the control is offered, or it is not;
- **a result**: URL, field value, count, a DB row, a toast.

What stays: a dialog, a form or a table row scoped by entity identity (rule 4 above) is the
control the user works in, not layout. A test of a layout component (`PageHeader`, `Table`,
`ListDetailShell`) may assert its own structure; that structure is what it exists for. A
deliberate placement test, such as "the destructive action is not in the row menu", says so in a
comment.

A `data-testid` is a last-resort handle on one control. A testid on a container invites the
coupling above, so name the control, not the box around it.

Not an e2e test of the discard prompt, because `Action.svelte.spec.ts` owns it for every form
(#3346).

#### One full suite per machine

`pnpm test:unit -- --run` takes a machine-wide lock (`scripts/lib/unit-lock.ts`) and **waits**
if another one-shot suite is already running, printing who holds it. `vite.config.ts` halves
`maxWorkers` off `availableParallelism()` for the same reason, but that is a per-process guess:
on eight cores one suite takes four workers as intended and two suites take all eight, plus a
headless-chromium pool each for the `client` project.

This is the sibling of `e2e/lock.ts`, with the difference that matters: **e2e refuses a second
run, this one queues it.** e2e refuses because its runs share database state and its assertions
are load-dominated, so a queued run would still be worth nothing. Unit tests share no state —
two of them give the same answers as one, only far slower — so waiting is lossless and refusing
would turn "a colleague is testing" into a red suite.

Watch mode and CI both skip the lock: watch mode would hold it all afternoon and idles between
runs anyway, and a CI runner has the machine to itself. If a wait ever exhausts its 15 minutes
the run proceeds regardless — overlapping is slow, never wrong, so the worst case is today's
behaviour rather than a new way to fail.

## Tests catch classes

The aim is a suite that catches classes of error, so nobody has to check the finished product by
hand, and integration time goes down. A test earns its place by the class it rules out, not by how
closely it follows one screen.

### A bug fix names its class

A fix PR says what class the bug belongs to, greps for everything else with that shape, and adds
the cheapest guard against the whole class. The rule that a regression check fails before the fix
still holds; the check sits at the class level, and a point test is the fallback when no class
guard fits.

### The ladder, cheapest first

Pick the level by what the test proves:

1. **Types**: shapes that must line up.
2. **Lint rule**: a pattern that is always wrong. See [Custom ESLint rules](#custom-eslint-rules).
3. **Invariant spec**: walk a list the code already has and assert "every X has Y".
   `scripts/remote-domain-error.spec.ts` is the model.
4. **Real SQLite**, through `migratedSqlite()`: anything whose answer depends on SQL. It runs
   behind drizzle's D1 driver, so a failed statement throws production's `DrizzleQueryError` with
   the driver text on `cause`, `db.batch` is one transaction, and a statement over 100 bound
   parameters is refused (#2704, #2715).
5. **Remote spec**: behaviour, guards, what gets written, who is refused.
6. **Component spec**: what a user sees or decides. Form wiring belongs to the types and the remote.
7. **E2E**: journeys across systems, such as money, auth, and one per main workflow. It never
   restates copy or wiring.

### Keep the system walkable

Remotes, routes, statuses and capabilities stay discoverable, from one place or by a directory glob
plus a parse, so an invariant spec has a list to walk. A new subsystem that adds a list adds the
spec that walks it.

### Mock less

Services are tested against real SQLite. `vi.mock` is for outside services: Stripe, Postmark, the
U-tec lock, R2. A partial `drizzle-orm` mock is a second copy of drizzle's export list, and every
new operator a service imports breaks the sibling specs that hold one.
`scripts/no-drizzle-orm-mock.spec.ts` fails on any `vi.mock('drizzle-orm'…)`.

### Time code runs at its edges

A date or time spec runs at a fixed set of instants: a Pacific evening after UTC midnight, both DST
changeover days, and a month end. CI runs in UTC and Workers do too, so a spec that only runs at
noon proves nothing about the day boundary. `#lib/test/clock-edges.js` names those instants and runs a
spec body across them, and across viewer zones (`.claude/rules/testing.md`).

### Worked examples

| Bug                                                                               | Class                                        | Guard                        |
| --------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------- |
| UTC dates shown as the club's day (#1984, #1985)                                  | untimezoned date formatting                  | lint rule (#2000)            |
| A listing remote checked the wrong permission (#2002, #2031)                      | a listing remote outside the listing guards  | invariant spec               |
| Hold times reachable only through a rebook                                        | a service option no form reaches             | invariant spec (allowlist)   |
| Sibling specs broke after a service imported a new drizzle operator               | partial `drizzle-orm` mocks                  | real SQLite + invariant spec |
| `getByRole('button', { name: 'Edit' })` broke when "Edit Hold" appeared           | inexact role locators                        | lint rule                    |
| Service functions left with no caller after their pages moved (#2903)             | a service export only its spec calls         | invariant spec (allowlist)   |
| A reservation's status and payment state read differently per surface (#2861)     | two definitions of one derived state         | real SQLite + invariant spec |
| Two overlapping get-or-creates inserted twice, or the second threw (#2621, #2681) | select-then-insert without conflict handling | lint rule                    |
| A card became a sidebar and a spec asserting the task inside it failed (#3332)    | a test scoped to a layout container          | rule, reviewed (#3332)       |
| A repeated tag or achievement stopped its list rendering (#3275, #3284)           | a free-text list keyed by its own value      | lint rule (types)            |

## Forms: no raw elements

Every form in a route file uses the shared components from
`$lib/components/ui/Form/` — `Form`, `FormField`, `SubmitButton` — never raw `<form>`,
`<input>`, or `<select>` elements, even for small inline forms. `SubmitButton` takes a `label` or
children naming its action; its props type refuses neither. Mutations use `form()` from
`$app/server` in a `.remote.ts` file so `<Form>` wires up validation and dirty tracking
automatically. Full patterns and component API: [ui-patterns.md](ui-patterns.md).

## Terminology

What the interface calls things — member, band, reservation, production, the group kinds —
lives in one place: the Paraglide message catalog, `messages/en.json`. Each term is a
`term_*` message with a `count` selector, so the singular and plural both come from the
message and nothing at a call site appends an `s`. Paraglide compiles the catalog into typed
functions in `src/lib/paraglide/` (gitignored; the vite plugin writes it on dev/build/vitest,
and `pnpm messages:compile` — run by `prepare` and `check` — writes it everywhere else).
English only: `project.inlang/paraglide.config.ts` sets the `baseLocale` strategy alone, so
there is no locale cookie, URL prefix or reroute.

Code reads terms through `#lib/terms.js`, not the generated module directly: `entityLabels`
(capitalised `one`/`many` per entity type), `groupKindLabels` (lower-case, for prose), and
`one(m.term_x)` / `many(m.term_x)` for anything else. `config.ts` stays free of the import
because drizzle-kit loads it through jiti, which has no `$lib` alias.

**To change a term**, edit its value in `messages/en.json` and read each call site of that
message to confirm the new word fits there. The key names the concept (`term_band` is the
`band` entity type and the band group kind), so a relabel never renames a key.

**Not reached by the catalog:** Postmark templates (`postmark/templates/`, Mustachio, pushed
by `pnpm email:push`) and help articles (`src/content/help/`, markdown synced to D1) are not
compiled by Vite, so a relabel still edits them by hand. Text a server module passes _into_ a
template — `groupKindLabels` in the invitation email, for one — does come from the catalog.

`custom/prefer-term-messages` flags a whole label that is a catalogued term typed out
(`<th>Band</th>`, `title="Members"`). It is registered but not yet enabled, because the tree
still has ~256 such labels and lint runs with `--max-warnings 0`; `pnpm lint:terms` lists them.
Enable it in `eslint.config.js` once they are cleared (#2099).

## Interface copy

Every interface string lives in the catalog (#2099), so copy is reviewed and trimmed in
one place: one file per area under `messages/en/` (`ui`, `layout`, `actions`, `components`,
`band`, `member`, `staff`, `public`), each listed in `project.inlang/settings.json`; terms stay
in `messages/en.json`. A key is prefixed by its area and then the feature or file it serves
(`ui_`, `layout_`, `actions_cancel_reservation_`, …), and it is not renamed when its wording
changes. Read one as `m.ui_close_label()` from `#lib/paraglide/messages.js`; an interpolated
string takes named inputs (`m.ui_pagination_range_text({ from, to, total })`).

**A key ends with its role** (#2513), so the catalog can be checked against the rubric for that
role in [writing.md](writing.md). `term_*` keys are concepts and are exempt.

| Suffix         | Passed to                                                                                                               |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `_title`       | `title`, `*Title` (`modalTitle`, `documentTitle`, `emptyTitle`), `emptyLabel`, `heading`, `legend`; `h1`–`h4` text      |
| `_label`       | `label`, `*Label` (`submitLabel`, `actionLabel`, …), `aria-label`, a native element's `title`; `th`, button, badge text |
| `_checkbox`    | `checkboxLabel`                                                                                                         |
| `_body`        | `description`, `subtitle`, `empty`, `note`, `tip`, `hint`, `message`, `confirm`; `Alert` text                           |
| `_toast`       | `successToast`, `*Toast`, `toast.*()`                                                                                   |
| `_placeholder` | `placeholder`, `searchPlaceholder`                                                                                      |
| `_error`       | `error`, a thrown or returned error, a variable named for one                                                           |
| `_text`        | inline prose, a message's inputs, anything else                                                                         |

A string used in two roles is two keys, even with the same text: a button's "Delete band" and its
modal's "Delete band?" are different strings. `custom/message-key-role` fails lint when a copy prop
receives a key with the wrong suffix. `pnpm messages:roles` renames keys from their call sites,
splits a two-role key and deletes an unused one; it is idempotent, so after a rebase that conflicts
over keys, take either side and re-run it. `scripts/message-copy.spec.ts` runs the rubric's mechanical
checks by suffix, with `scripts/message-copy.allow.json` listing what failed when it landed; that
list only shrinks.

A sentence with inline markup stays one message: the markup goes in as `{#strong}…{/strong}`, and
`<ParaglideMessage message={m.key} inputs={…}>` from `@inlang/paraglide-js-svelte` renders it,
taking one snippet per tag (`{#snippet strong({ children })}<strong>{@render children?.()}</strong>{/snippet}`).
Splitting the sentence into fragment messages leaves pieces that can't be reviewed as a sentence.
A word that depends on a count is a plural message (`local countPlural = count: plural`, as the
`term_*` messages do), never `n === 1 ? 'x' : 'xs'` at the call site; a choice between two
wordings is two whole messages, picked with `(cond ? m.a : m.b)(inputs)`.

`custom/no-literal-ui-text` fails lint on literal copy in a shipped `.svelte` file, and
`pnpm ui-string-census` lists it by directory. Its `allow` list in `eslint.config.js` is for
strings that look like copy but are not (CSS shown as an example). Glyphs, numbers, entities, `<code>`/`<kbd>` and `aria-hidden` text are
not copy. Moving a string is not a licence to add one; a sweep notes redundant copy in its PR.

## Custom ESLint rules

Project-specific rules live in `eslint-rules/` and are registered once as the
`custom` plugin in `eslint.config.js` (note the comment there: registering the plugin in
more than one config object crashes eslint with "Cannot redefine plugin custom").

| Rule                                       | Severity / scope                                                                                                          | What it flags → what to do instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `custom/no-db-transaction`                 | **error** on `src/lib/server/**/*.ts` (excluding specs)                                                                   | Any `.transaction()` call — broken on D1. Use `db.batch([...queries])` for atomic writes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `custom/stable-created-at-order`           | **error** on `src/lib/server/**/*.ts` (excluding specs)                                                                   | An `orderBy` whose **last** key is `created_at`. The column defaults to `(unixepoch())` — whole seconds — so two rows written in the same second tie and the order is whatever the plan gives (#1196). Autofixes by appending `asc(table.id)`: the id is a random UUID, which is the point, since the order only has to be the same twice rather than mean anything.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `custom/no-check-then-insert`              | **error** on `src/lib/server/**/*.ts` (excluding specs)                                                                   | A get-or-create by select-then-insert: a `.from(t)…limit()` read, an `if` on its result that returns (or wraps the insert), then `.insert(t)` with no `onConflictDo*`. Two overlapping callers both read nothing and both insert, so the key gets a duplicate or the second caller a UNIQUE error (#2681). Back the key with a unique index and insert with `.onConflictDoNothing()` then re-read, or `.onConflictDoUpdate()`. A check-then-throw (`if (taken) throw`, then the insert) is flagged too: the second caller gets a raw UNIQUE error, so the insert uses `.onConflictDoNothing()` and throws the domain error when nothing returns, or sits in a `try` that maps `isUniqueConstraintError` to it (#2695). Not seen: a read in a helper, a renamed table binding, or an unlimited read. |
| `custom/no-driver-message-match`           | **error** on `src/**/*.ts` (excluding specs and `constraint-errors.ts`)                                                   | A regex or string match on driver error text (`constraint`, `SQLITE_`, `D1_ERROR`). On D1 a single statement's error is drizzle's `DrizzleQueryError`, whose message is the SQL; the driver text is on `cause`, so a match on `err.message` never fires (#2704). Use `isUniqueConstraintError` or `isForeignKeyConstraintError` from `#lib/server/db/constraint-errors.js`.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `custom/booking-terms-by-booker`           | **error** on `src/lib/remote/**/*.ts` (excluding specs)                                                                   | `hourlyRateCents`, `minDurationHours`, `maxAdvanceDaysOneoff` or `maxAdvanceDaysRecurring` read straight off a reservation config object. A teaching booking has its own values, and `validateBooking` reads them through `termsFor`, so a direct read offers a teacher the member's (#2957). Use `termsFor(bookerType, config)`, or `minSlotsFor` for a picker's floor.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `custom/no-unqualified-correlation`        | **error** on `src/lib/server/**/*.ts` (excluding specs)                                                                   | A select field whose `sql` holds a subquery and refers to a column of a table the subquery does not name after `from` or `join`, on a `db.select()` chain with no join. With no join drizzle renders a top-level select field's columns unqualified, so the outer `"id"` resolves to the subquery's own table and a count reads 0 (#2788). Wrap it in a nested `sql`, which drizzle qualifies. Not seen: a join added to the query in a later statement.                                                                                                                                                                                                                                                                                                                                            |
| `custom/no-raw-form-elements`              | **warn** on all `+page.svelte` files                                                                                      | Raw `<form>` elements in pages. Use the `<Form>` component.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `custom/no-utility-soup`                   | **warn** on `+page.svelte`, excluding `src/routes/band-site/**`                                                           | Hand-written utility-class soup where a component or semantic utility exists: >5 **non-layout** classes on one element (`flex`/`grid`/`gap-*` and the alignment family `items-*`/`justify-*`/`self-*`/`place-*` are not counted — they are how you put things in a row, not a component in disguise), a raw `btn`/`card`/`badge`/`alert`/`stat`/`table` where a component owns it, the dead `*-bordered` classes, `text-sm opacity-60` instead of `text-muted`, or an inline `style` reaching a `var(--…)`. A `card` that supplies its own surface (a `bg-*/N` tint or the `surface` token) is exempt — `Card`'s `tone` cannot express it. See `template-audit.md`.                                                                                                                                 |
| `custom/no-duplicate-field-names`          | **error** on all `*.svelte`                                                                                               | Two fields submitting the same `name` within one `<Form>` (statically resolvable names only) — the later value silently wins on submit. Rename one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `custom/no-concurrent-remote-queries`      | **error** on all `*.svelte`                                                                                               | Two or more remote queries fanned out at once — `Promise.all`/`allSettled`/`race`/`any` over calls imported from a `*.remote` module, in script or template. A page gets one load-bearing query: assemble them in a single remote query on the server, or move what the first paint does not need behind its own boundary to load lazily. Past kit 2.64 this shape also renders the page as `effect_update_depth_exceeded`.                                                                                                                                                                                                                                                                                                                                                                         |
| `custom/refresh-the-composed-query`        | **error** on `src/lib/remote/**/*.remote.ts`                                                                              | `.refresh()` on a query that is composed into another query in the same file — nothing reading the wrapper repaints from it, so a save appears to do nothing. Refresh the wrapper too, or instead if nothing reads the constituent directly any more.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `custom/no-domain-imports-in-ui`           | **error** on `src/lib/components/ui/**` (excluding specs)                                                                 | A `#lib/remote` or `#lib/server` import — including a type-only one — inside the design system. The component belongs in `components/<domain>/`, or `components/layout/` if a `+layout.svelte` mounts it to frame pages. See [Where a file goes](#where-a-file-goes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `custom/no-direct-financial-entry-writes`  | **error** everywhere, specs included                                                                                      | An `.insert()` of `financialEntry` outside `src/lib/server/finance/` or `scripts/seed/`, or an `.update()`/`.delete()` of it anywhere. The table is append-only — a correction is a reversing entry — and the chart of accounts lives in one module so a new transaction cannot invent its own `kind` and `category` at a call site. Reads are unrestricted. See [Money columns declare themselves](#money-columns-declare-themselves).                                                                                                                                                                                                                                                                                                                                                             |
| `custom/no-unwrapped-remote-mutation`      | **error** on `src/lib/remote/**/*.ts` (excluding `_remote.ts`)                                                            | An import of `form` or `command` from `$app/server`. They must come from `./_remote`, which wraps kit's originals in the catch that maps a domain error to the status it declares — without it a business rule reaches the caller as a 500 and Sentry files it as a crash. Autofixes, except for a renamed specifier, whose call sites would have to move too. `scripts/remote-domain-error.spec.ts` is the whole-program half of the same check.                                                                                                                                                                                                                                                                                                                                                   |
| `custom/audit-declared`                    | **error** on `src/lib/remote/*.remote.ts`                                                                                 | A staff `form` or `command` (its handler calls `requireCapability` or `can`) that changes money, a clearance, a setting, a visibility or a record's existence with a bare handler. Wrap it in `audited(...)` (the wrapper writes the row with the fields that changed), `writesAudit('<action>', ...)` (a service writes it) or `unaudited('<why>', ...)` from `#lib/server/audit/declared.js`. `scripts/audit-coverage.spec.ts` is the whole-program half: it follows guards that ask the capability for the handler and checks each declaration against what the handler reaches.                                                                                                                                                                                                                 |
| `custom/no-clipped-row-action`             | **error** on all `*.svelte`                                                                                               | A table row's action that will not survive the layout. Either it sits in a `<td>` carrying `col-support`/`col-extra` — a visibility tier, so the action disappears below its breakpoint — or it is in a `<div class="flex">` with no `w-max`, which under `table-layout: auto` has no intrinsic width, so the column collapses and the last button is **clipped** rather than truncated. Give the action its own `<td class="w-px">`, and `w-max` to any flex row of buttons in a cell.                                                                                                                                                                                                                                                                                                             |
| `custom/no-contact-schema-imports`         | **error** on all `*.ts` and `*.svelte`                                                                                    | An import of `contact`, `contactSources`, `Contact` or `ContactSource` from any schema module, outside `contact-service.ts` and the two files that define the table. `contact` holds the private booking details of people who are **not** members — a manager's phone number, notes about a night that went wrong — and it is a separate table precisely because this codebase splats with `select()` and `getTableColumns()`, so a private column on a public row is one refactor away from being serialized. Read through `contact-service.ts`, whose every export guards itself. Matched on the **symbol**, not the path: the table has to be re-exported from `schema/index.ts` or `drizzle-kit` generates no migration for it.                                                                |
| `custom/no-dead-daisyui-classes`           | **error** on all `*.svelte`                                                                                               | daisyUI 4 spellings that emit **no CSS at all** in daisyUI 5: `input-bordered`, `select-bordered`, `textarea-bordered`, `file-input-bordered` (the border is the default — delete it), `form-control` (use `fieldset`), `label-text` (use `fieldset-legend`), `label-text-alt` (use `text-muted text-sm`). Split out of `no-utility-soup`, which only warns and only reads `+page.svelte` — a dead class is a defect, not a style preference, and `form-control` was written in twenty components that rule never looked at.                                                                                                                                                                                                                                                                        |
| `custom/no-clamped-tiered-table`           | **error** on all `*.svelte`                                                                                               | A `PageContent width="…"` on a page whose table uses `col-support`/`col-extra`. Those are container queries on `PageContent`'s `@container`, so a fixed `max-w-*` pins the container at one size and the tiers stop tracking anything — `3xl` is exactly 48rem, which renders every `col-extra` column in the narrowest container the app allows, and `2xl` hides them at every width instead. Drop the width prop. Ten detail pages are grandfathered in the rule; #1218 decides each.                                                                                                                                                                                                                                                                                                             |
| `custom/no-inline-alert-action`            | **error** on all `*.svelte`                                                                                               | A `<Button>` or `<Action>` loose in an `<Alert>`'s children. `Alert` renders `action` as a sibling of its prose; written inline the button joins the text flow, and `.btn` is `inline-flex` with a fixed height taller than the line box, so it overlaps the text as soon as the sentence wraps. Use `{#snippet action()}`. A button inside a layout element the page owns — its own flex row — is fine and not reported.                                                                                                                                                                                                                                                                                                                                                                           |
| `custom/page-header-width-matches-content` | **error** on all `*.svelte`                                                                                               | A page whose `PageHeader` and `PageContent` declare different `width`s. The header is full-bleed and sticky so its border runs edge to edge, so a header that does not repeat the content's clamp puts the `h1` outside the column it titles — 232px left of it at `2xl`. Give `PageHeader` the same `width`. A dynamic width on either side is the page's own business and is not reported.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `custom/definite-action-labels`            | **error** on all `*.svelte`                                                                                               | An indefinite word (someone, something, anyone, somebody, anything, anybody) in a literal `label`, `modalTitle` or `submitLabel` on `Button`, `Action`, `SubmitButton` or any `*Action` component, or in the literal default a `*Action.svelte` file gives one of those props. An action label names the act and its object; the form says who or what (#1829). Labels built at runtime are not seen.                                                                                                                                                                                                                                                                                                                                                                                               |
| `custom/no-raw-file-input`                 | **error** on all `*.svelte` except `ui/Form/FileUpload.svelte`                                                            | An `<input type="file">`, or a spread of `field.as('file')`. Use `FileUpload` from `$lib/components/ui/Form/` — or `FormField type="file"` inside a form — which owns the picker, preview, in-flight state, error and multipart enctype. Immediate uploads pass `upload` (or `uploadAll` for several files); deferred ones pass a remote `field`.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `custom/no-tracked-command-in-effect`      | **error** on `*.svelte` and `*.svelte.ts`                                                                                 | A remote `command()` called inside `$effect`/`$effect.pre` outside `untrack`. Kit's client command reads and writes its own `$state` pending count on every call, so the effect re-runs itself until `effect_update_depth_exceeded` (#1956). The rule reads the imported `.remote` module to tell a command from a query; queries in effects are fine.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `custom/no-svelte-element`                 | **error** on all `*.svelte`                                                                                               | A `<svelte:element>`. Svelte 5.57 hydrates one below a top-level `await` by re-inserting the server-rendered node, which blurs anything focused inside it (#2224, #2300). Branch over literal elements with `{#if}`. The one exception, `FormField`'s text-only label/legend, carries an inline disable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `custom/no-asserted-route-param`           | **error** on all `*.svelte`                                                                                               | `page.params.x!`. `page.params` is global and changes while the outgoing page is still mounted, so a query re-run from that page is sent with no argument (#2472). Use `routeParams()` from `#lib/route-params.svelte.js`. A read that handles the missing value, `page.params.id ?? null`, is allowed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `custom/no-interactive-await`              | **error** on all `*.svelte`                                                                                               | A form, input, dialog or `*Action` inside an `{#await}` block. The block re-pends on every new promise, and a remote query hands one out on each `refresh()`/`refreshAll()`, so the subtree is destroyed and rebuilt, along with any open dialog and typed input (#2352). Render from `new Latest(() => promise).current ?? (await promise)` (`#lib/latest.svelte.js`), as `DataList` does, so the server still sends the first result. The 21 sites left over carry an inline disable naming a sub-issue of #2355.                                                                                                                                                                                                                                                                                 |
| `custom/require-await-catch`               | **error** on all `*.svelte`                                                                                               | An `{#await}` block with no `{:catch}`. A rejection renders nothing and Svelte rethrows it as an unhandled rejection no `<svelte:boundary>` sees, so a failed query reads as an empty section (#2453, #2459). Use a top-level `await` to reach the panel boundary when nothing else on the page is worth keeping; a `{:catch}` with an alert when the rest still works; a `{:catch}` holding only a comment saying why when blank is the right failure, as for a count or a badge.                                                                                                                                                                                                                                                                                                                  |
| `custom/club-time-dates`                   | **error** on `*.svelte` and `src/**/*.ts` (excluding specs)                                                               | A `toLocaleDateString`/`toLocaleTimeString` or `Intl.DateTimeFormat` with no `timeZone`, a date `toLocaleString` (on `new Date(…)`, a `Date`-typed receiver, or with date options) with none, `toISOString().slice(0, 10)`/`.split('T')`, ``new Date(`${date}T${time}`)`` with no `Z` or offset, or `z.coerce.date()`, which stores a date input as UTC midnight (#2538). Each renders in the runtime's zone — UTC during SSR, the viewer's after hydration — or gives the UTC day (#2000). Use `#lib/utils/format.js` for an instant, `clubToday()` for today, `addIsoDays()` for date arithmetic, `utcCalendarDate()` for a stored UTC-midnight date, `clubInstant()` to build an instant from a club date and time, and `clubInstant(date, '12:00')` to store a date input.                      |
| `custom/each-key-unique`                   | **error** on `*.svelte`                                                                                                   | `{#each list as x (x)}` where `x` is typed `string`: a repeat throws `each_key_duplicate` and the block stops rendering (#3275, #3284). Pass the list through `uniqueTags()` (type `UniqueTags`, kept by `sliceTags()`) when a repeat means nothing, or key by index or id when it is the user's data. Uses type information; literal unions and object rows pass.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `custom/prefer-term-messages`              | **off**; `pnpm lint:terms` runs it on `*.svelte`                                                                          | A template text node, user-facing attribute or `label`/`title` property whose whole string is a form of a `term_*` message. Read it from `#lib/terms.js` instead. See [Terminology](#terminology).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `custom/no-wording-locators`               | **error** in `*.spec.ts` and `e2e/`; `pnpm test-wording-census` reports by file                                           | A literal `name:` in `getByRole`, a literal `getByText`, or a literal `toHaveTextContent`/`toContainText`/`toHaveText`. See [Locate and assert by structure](#locate-and-assert-by-structure).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `custom/no-literal-ui-text`                | **error** on `src/**/*.svelte` (not `*.test.svelte` or harnesses)                                                         | A template text node with a letter in it, a copy attribute (`label`, `title`, `note`, `confirm`, `*Label`, `*Toast`, …) or property, a literal branch of a `{…}` tag, a `toast.*()` message, or the literal a script variable rendered by any of those was declared with. Add it to `messages/en/<area>.json` and read `m.<key>()`. See [Interface copy](#interface-copy).                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `custom/message-key-role`                  | **error** on `src/**/*.{svelte,ts}` (not specs or `paraglide/`)                                                           | An `m.<key>` passed straight to a copy prop, property, prop default or `toast.*()` whose key does not end in that role's suffix. Run `pnpm messages:roles`. See [Interface copy](#interface-copy).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `custom/no-manual-field-name`              | **error** on `src/**/*.svelte`; `pnpm field-name-census` also lists name-only controls in files with no form of their own | A `name` on a control (`FormField`, `Select`, `MoneyField`, `SearchSelect`, a raw `input`/`select`/`textarea`/`button`, …) inside a `<Form remote>`, a remote `Action`'s `form` snippet, or a `<form>` spread from `.enhance()`. Kit 3 rejects such a submission at runtime (#2196). Pass `field={fields.x}`, or spread `fields.x.as('hidden', value)` / `.as('submit', value)`. A `<Form action>` keeps `name`.                                                                                                                                                                                                                                                                                                                                                                                    |

### Money columns declare themselves

A `financial_entry` cannot be derived from a column: a $10 ticket is four entries whose kinds and
categories come from `fees.ts` and the checkout metadata, not from any row. The relationship
cannot be automated — but the _question_ can be, and that is what
`src/lib/server/finance/money-map.ts` is.

`money-map.spec.ts` walks the drizzle schema, collects every `*_cents` column (plus
`credit_transaction.amount`), and fails on any that the map does not classify. **The schema is the
list**, so adding a money column anywhere turns the suite red until somebody says what it means.
Each column is one of three things:

| State                    | Means                                                                          |
| ------------------------ | ------------------------------------------------------------------------------ |
| `{ movement, writer }`   | A `financial_entry` is written, by that file. The spec checks the path exists. |
| `{ notAccounting }`      | Nothing moved — a rate, a price, a plan, an estimate. Needs a real reason.     |
| `{ unaccounted, issue }` | Money moves and no writer exists. Names the issue that owes it one.            |

The third state is the point. Without it every gap becomes a `notAccounting` with a plausible
sentence and the map degrades into the checklist it replaced; with it the map doubles as the live
gap register.

A column map only catches money that lands in a local column. Membership revenue has none — it
exists in Stripe and in `payment_cache` — which is how #1172 survived. So the same file carries the
other direction: every value in `financialCategories` is written by something, or declared in
`manualOnlyCategories` (a grant cheque, rent — it arrives outside the app) or in
`unwrittenCategories` with the issue that owes it a writer. Both lists are claims about the present,
and the spec fails once a writer lands without the claim being withdrawn.

Other lint posture (see `eslint.config.js`): `no-explicit-any` and
`svelte/no-navigation-without-resolve` are downgraded to warnings; unused vars error unless
prefixed with `_`.

**The tree is at zero warnings, and both lint gates enforce it.** `pnpm lint` and
`pnpm lint:changed` both run `eslint --max-warnings 0`. There is no grandfathered allowance,
because there is no backlog left to grandfather — so any warning is one the change introduced, and
`Lint (changed)` catches it on the PR rather than after the merge. A change to a formatter input
(`package.json`, `pnpm-lock.yaml`, `.prettierrc`, `.prettierignore`, `scripts/lint-changed.sh`)
makes `Lint (changed)` run prettier across the whole tree, because a formatter bump reformats files
no PR touched (#3407). ESLint stays per file. A change to a `messages/**/*.json` catalog runs
`message-copy.spec.ts` and `message-key-roles.spec.ts` (about 15 seconds), the two specs that fail
the unit shard on a key without its role suffix or an unused key (#3435).

Two consequences worth knowing before you add a rule or a disable:

- **An unused `eslint-disable` is a warning, and therefore now a failure.** That is deliberate: a
  disable outlives its reason silently otherwise. Several in this repo document a genuine type-system
  limitation (see `template-audit.md`), so a dependency upgrade that fixes one turns the directive
  red — delete it and the comment together.
- **Downgrading a rule to `warn` no longer parks it.** A warning fails the same build an error does.
  If a rule cannot be satisfied, turn it off with the reason written down, or narrow it with its own
  options — do not leave it warning as a way of half-enforcing it, which is how the count reached 628.

## Git hooks

Installed by `pnpm install` (via `prepare` → `lefthook install`), defined in `lefthook.yml`:

- **pre-commit** — prettier `--write` on staged files, auto-restaged. Warn-only: it formats what
  it can and never blocks the commit. The glob mirrors `scripts/lint-changed.sh`'s formattable
  list, so `.md`, `.json`, `.css`, `.html`, `.yml` and `.yaml` are covered too — keep the two in
  step, or an unformatted file passes the hook and reddens CI.
- There is no pre-push hook.

**Local hooks format; CI gates. Nothing local starts a TypeScript program.** That second
sentence is the operative constraint, because a worktree per agent means eight hooks can fire
at once on one 8-core machine. ESLint looks per-file but isn't: `parserOptions.projectService`
builds a program over the whole project on every invocation — ~10s of fixed startup whether you
lint one file or eight, which `--cache` cannot fix (see the note in `ci.yml`). `pnpm check` is
worse at ~60s. Both used to run in hooks; both are required CI checks, so the local copies were
pure duplication that a commit could not bypass anyway.

**The same argument, made to agent sessions.** Git hooks were never where the hour went — a
session choosing to run the suite before pushing was. `scripts/claude/block-whole-tree-gate.sh` is
a `PreToolUse` guard that refuses the whole-tree gates (`pnpm test:e2e`, `pnpm test`, `pnpm lint`,
`pnpm test:unit -- --run`, an unscoped `vitest`/`eslint`) and names the CI job that already covers
each one. The matcher turns on a single question — does the command name a path? — so a scoped
run, which is the only local check that finds something CI would find later, always passes:
`pnpm test:server src/lib/server/bands` runs, `pnpm test:server` does not. It shares its command
parsing with `block-bare-npm.sh` via `scripts/claude/lib/command-segments.mjs`, which is what keeps
a heredoc body or a commit message that merely _names_ a gate from tripping either guard.

`CMC_FULL_GATE=1` as a command prefix passes through. It means a human asked for that run in that
turn — deliberately not keyed to a session's role, because a role-keyed escape becomes the thing
that role types by reflex. `pnpm check`, `pnpm lint:changed`, `pnpm test:changed` and `pnpm format`
are not blocked at all; run them yourself when you want them.

## Style

- Interfaces/UI: **no gradients**.
- Match the surrounding code's naming and idioms.
- Prettier (with the svelte + tailwind plugins) is the formatter; don't hand-format.
  Not pinning a formatter plugin to keep the old output, because the files lefthook already
  reformatted go red under the old version (#3407).

### Comments

**A comment states a constraint the code can't show. It is not a record of how the code got
here.** That second sentence is the one this repo kept getting wrong: it reached 24% comment by
line and 28.4% by byte, most of it in blocks long enough to be essays, because the instruction
that used to live here was "match the surrounding comment density" — which is an instruction to
reproduce whatever is already there.

- **Eight lines per block, capped and enforced.** `scripts/comment-budget.spec.ts` reddens the
  **Unit tests** job on a longer block in any file not listed in `scripts/comment-budget.json`.
  When the reasoning genuinely needs more room it goes in `docs/` or in the PR that made the
  change, and the code keeps a one-line pointer.
- **No historical narration.** "This used to delete the object outright", "it was
  `Record<string, …>` until #527" — that is what git is for, and nothing reddens when a comment's
  account of the past stops matching the present. If the old behaviour matters, assert the current
  one in a spec; that version fails when it stops being true.
- **No PR numbers, phase numbers, or dependency versions** as load-bearing context. They date
  immediately and cannot be checked from the file that carries them.
- **Rationale earns its lines only where a reader would otherwise undo the decision**, and gets one
  or two of them rather than a section. The test to apply: would deleting this comment cause
  someone to make the change it argues against? If not, delete it.

`comment-budget.json` lists the files that predate the cap, and it only shrinks: prune a file
below the cap and the gate fails until you delete its line, so the next change cannot quietly spend
what a prune freed.

**It is a path list rather than a line count, and that is load-bearing in a merge-queue repo.** A
count is a whole-tree snapshot — any PR merging alongside yours changes the totals, so your branch
passes its own checks and then fails on the queue's rebased ref for a change that did nothing
wrong. That happened once and cost a queue slot. Two PRs editing a path list conflict in git
instead, where a human sees it.

## pnpm script reference

Every script in `package.json`:

| Script                      | What it does                                                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev`                       | Vite dev server on :5173 (a worktree gets its own port — `scripts/lib/checkout-ports.ts`)                                                                  |
| `build`                     | `vite build` (output: `.svelte-kit/cloudflare/`)                                                                                                           |
| `preview`                   | Serve the production build on :4173 (a worktree gets its own port)                                                                                         |
| `prepare`                   | (auto on install) svelte-kit sync + `messages:compile` + lefthook install                                                                                  |
| `messages:compile`          | Compile `messages/en.json` into `src/lib/paraglide/` (see [Terminology](#terminology))                                                                     |
| `messages:roles`            | Rename message keys to end with their role, from their call sites (see [Interface copy](#interface-copy))                                                  |
| `check` / `check:watch`     | svelte-check `--tsgo`: TS 7's native compiler (the `@typescript/native` alias); `typescript` stays on 6                                                    |
| `test:unit`                 | Vitest (watch mode; `--run` for one-shot, which queues behind any other full suite)                                                                        |
| `test:components`           | One-shot client (browser) vitest project                                                                                                                   |
| `test:e2e`                  | Migrate + seed a local D1, then run Playwright `e2e/**/*.e2e.ts`                                                                                           |
| `test:e2e:prepare`          | Just the migrate + seed half (CI runs it as its own step)                                                                                                  |
| `test:e2e:run`              | Just the Playwright half — takes its flags, e.g. `-- --workers=1`                                                                                          |
| `test`                      | Full suite: unit one-shot + e2e (what CI runs)                                                                                                             |
| `test:report`               | Vitest with JSON output → `test-results.json`                                                                                                              |
| `lint`                      | prettier `--check` + eslint over everything                                                                                                                |
| `lint:changed`              | Lint only files changed vs `BASE_REF` (default `origin/main`; PR CI passes the PR's base); prettier checks the whole tree if a formatter input changed     |
| `lint:terms`                | Report catalogued terms typed out as labels (`custom/prefer-term-messages`)                                                                                |
| `test-wording-census`       | Count tests that locate or assert by UI copy (`custom/no-wording-locators`), by directory                                                                  |
| `form-reachability`         | Print the service keys no `form()`/`command()` passes (#2049); gated by its `.spec.ts`                                                                     |
| `ui-string-census`          | Count literal interface strings in `.svelte` (`custom/no-literal-ui-text`), by directory; `--list`                                                         |
| `field-name-census`         | List hand-written names on remote-form controls (`custom/no-manual-field-name`), including name-only controls in files with no form of their own; `--list` |
| `format`                    | prettier `--write` everything                                                                                                                              |
| `db:generate`               | drizzle-kit: generate a migration from schema changes, then make any table rebuild D1-safe                                                                 |
| `db:fix-migrations`         | Rewrite unsafe table rebuilds (run automatically by `db:generate`)                                                                                         |
| `db:check-migrations`       | Fail if any migration has an unsafe table rebuild (runs in CI)                                                                                             |
| `db:migrate`                | drizzle-kit: apply pending migrations to **remote** D1                                                                                                     |
| `db:migrate:local`          | Apply pending migrations to the local D1 (tracked; a no-op when current)                                                                                   |
| `db:seed`                   | Run `scripts/seed-dev.ts` against local D1                                                                                                                 |
| `volunteer:seed-roles`      | Seed the volunteer role catalogue (`scripts/seed-volunteer-roles.ts`)                                                                                      |
| `db:reset`                  | Wipe local D1 + migrate + seed                                                                                                                             |
| `db:studio`                 | drizzle-kit studio GUI (**remote** D1 — needs `CLOUDFLARE_*` vars)                                                                                         |
| `ci:migrate`                | Remote migrate on `main` only; drop-only batches wait for `--after-publish`; `--before-publish`, `--check-pr` (ops manual §1)                              |
| `stripe:sync-webhooks`      | Sync the Stripe webhook endpoint's event list to the code registry                                                                                         |
| `help:sync`                 | Upsert `src/content/help/**` articles into local D1; `--remote` writes production (deploys run it)                                                         |
| `docs:routes`               | Regenerate the route snapshot `docs/manual/route-inventory.json`                                                                                           |
| `docs:check`                | Docs integrity + route-drift check (CI gate)                                                                                                               |
| `email:push` / `email:pull` | Sync Postmark transactional templates repo ↔ Postmark                                                                                                      |
| `email:preview`             | Render the templates to `.email-preview/` for eyeballing                                                                                                   |
| `email:validate`            | Check template syntax and required variables                                                                                                               |

## Docs workflow (when you change routes or help content)

Before opening a PR that adds/removes/moves a route or touches help articles:

1. Update or add the help article(s) in `src/content/help/` and the manifest in
   `docs/manual/README.md`.
2. `pnpm docs:routes` — regenerate and commit `docs/manual/route-inventory.json`.
3. `pnpm docs:check` — must pass; CI fails the PR on integrity errors.
4. New feature shipped? Add its file under `docs/reports/features/<panel>/` (checklist phase 8)
   and index any new doc in `docs/README.md`.

Keeping the docs honest is a manual step in every PR that changes behaviour — nothing
watches for drift on your behalf. The full procedure is in the
[operations manual §7](../architecture/operations-manual.md#7-keeping-the-docs-healthy).

## Working with Claude Code

Agent-facing instructions are split by cost: `CLAUDE.md` (always loaded), `.claude/rules/`
(path-scoped), `.claude/skills/` (on demand), and two `PreToolUse` hooks in `scripts/claude/` that
block `npm`/`npx` and edits to committed migrations. The reasoning, and where a new rule belongs,
is in [working-with-claude.md](working-with-claude.md).

## Dependency posture

Prefer existing libraries and managed services over new bespoke code — the goal is to
minimize _maintained_ code, not just initial build effort. Lean on Stripe, Postmark, and
Cloudflare primitives rather than re-creating vendor features in app code. When adding a
dependency, note it in [`docs/reports/library-candidates.md`](../reports/library-candidates.md)
if it's broadly useful.

### Patched dependencies

`pnpm.patchedDependencies` in `package.json`, sources in `patches/`. Three of them:

- **`yargs@17.7.2`** — drops `"type": "module"` so its CJS entry resolves.
- **`@sveltejs/kit@3.2.0`** — `flushSync` around the first `apply_navigation_result` in
  `initialize` (`src/runtime/client/client.js`). Kit writes the render tree into `$state` and mounts
  in the same tick, so under `experimental.async` the write's batch is still open when Root first
  renders. A boundary's contents rendered in a later batch then read the tree's `child` as
  undefined, and the page dies with "Cannot read properties of undefined (reading 'child')". A page
  that starts a non-awaited remote query on hydration hits it every time (`/staff/reservations`,
  `/staff/reports/volunteering`). Drop the patch once upstream commits the tree before mounting.

  The same patch stops a redirected query from counting as loaded. When a remote `query` (or
  `query.batch`) answers with `redirect()` — an access gate, `requireUser` — kit follows the
  redirect and the fetch resolves with no value; unpatched, `Query#run` then marks the entry ready
  with `undefined`. Entries are evicted only on garbage collection, so the next page to await the
  same query read `undefined` without refetching: `/member/volunteer` after its onboarding redirect
  (#3276). The fetch now returns `QUERY_REDIRECTED` and the entry fetches again on the next await.
  `src/remote-query-redirect.svelte.spec.ts` runs kit's `Query` directly. Still unfixed upstream in
  3.3.1.

- **`svelte@5.57.3`** — a two-line fix in `Boundary#resolve`
  (`src/internal/client/dom/blocks/boundary.js`). Under `experimental.async`, a
  `<svelte:boundary>` with a `pending` snippet parks `$effect`s created while it is pending, then
  hands them back to the `Batch` that `increment_pending()` captured when the awaited work
  started. If that batch was merged into another and discarded in the meantime, the effects land
  in an unlinked batch — and `Batch#decrement` refuses to flush one, so they never run again. The
  patch transfers them to a live batch instead.

  Observed as the create-band modal dying after a client-side navigation into `/member/bands`
  during the turbulent post-login window: `bits-ui`'s `Dialog.Portal` mounts itself from a
  `$effect`, so a stranded effect means no dialog in the DOM at all, permanently — the button is
  dead for the life of the page, and a second click does nothing either. ~10% of runs, in CI and
  locally. `e2e/create-band-modal.e2e.ts` is the regression test; it went from 2/20 failures to
  40/40 clean with the patch. Nothing in page code triggers or avoids it, so the fix has to be
  here.

  A `pnpm install` after a Svelte bump will fail loudly if the patch stops applying. When it does,
  check whether upstream has fixed it before re-rolling the patch. As of 5.57.3 it has not:
  `Boundary#resolve` still hands its parked reactions (now one `#dirty_reactions` map, moved by
  `transfer_reactions`) to the captured batch unconditionally, and `Batch#merge` still unlinks
  the batch it absorbs.

- **`svelte@5.57.3`, second hunk** — `each()` (`src/internal/client/dom/blocks/each.js`) reads
  whether the server rendered its `{:else}` from `node`. When the `{#each}` sits under `$.async`
  (it reads an awaited declaration or an `await` expression), `node` is the async wrapper's `[`
  comment, not the block's own `[!`, so an empty list always reads as a mismatch: hydration
  removes the server's fallback and renders it again. On `/member/reservations` that replaced
  paragraph was the LCP element, holding it at about 3.9 s with server rendering on (#3183). The
  patch reads the marker from `hydrate_node`, as `if()` does. Unfixed upstream as of 5.57.3.

### Analytics and reporting tools

Which vendor owns which question, so this is not re-litigated per feature. The governing rule
(#825): **a report belongs in the app only when it joins data no single vendor holds.** How
in-app reports are built is in the [overview](../architecture/overview.md).

| Question                                                              | Where it is answered                                                                    | Notes                                                             |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Anything over our own records — members, hours, reservations, tickets | **D1, in app**                                                                          | Module-owned `*-report-service.ts` over drizzle aggregates        |
| Revenue totals, payouts, reconciliation                               | **Stripe** — dashboard reports, or the Reporting API for the same CSVs programmatically | Sigma is a paid add-on and is not warranted at this volume        |
| Email delivery, opens, clicks, bounces                                | **Postmark Stats API** — filterable by stream, tag and date                             | Not yet read by any code; `campaign` stores only `recipientCount` |
| Site traffic, referrers, Core Web Vitals                              | **Cloudflare Web Analytics** — free, cookieless, on all plans                           | Not enabled yet. Prefer it over adding PostHog, GA or Plausible   |
| Errors, traces, cron check-ins                                        | **Sentry**                                                                              | Already wired, including Cloudflare native OTLP traces and logs   |
| A one-off question nobody has asked twice                             | **`wrangler d1 export --remote`** → SQLite → DuckDB, Metabase, a spreadsheet            | Reach for this before building a page                             |

Three Cloudflare products look like they fit application reporting and do not:

- **Workers Analytics Engine** stores custom events, but retains them for 90 days and downsamples
  at volume — aggregates use `SUM(_sample_interval)`, not `COUNT()`. An annual report needs more
  than a year of history and a number a funder can rely on, so neither property is survivable.
  It remains the right tool if a concrete "how often is feature X used?" question ever arrives;
  there is deliberately no `analytics_engine_datasets` binding in `wrangler.toml` until one does.
- **The GraphQL Analytics API** reports Cloudflare product metrics, not application data. Its own
  docs warn it is not accurate enough for Cloudflare's billing.
- **Workers Logs** is developer observability with days of retention, and is already forwarded to
  Sentry via `[observability.logs]`.

Full-fat BI — Cube, Evidence, Metabase, Superset — is rejected for in-app reporting: none runs in
a Worker or reads D1, each is a second deployment to operate, and the ad-hoc case they would serve
is covered by the D1 export above.

## Where a status enum lives

Two homes, and the split is deliberate:

- **`src/lib/config.ts`** — enums that client code (routes, components) imports.
- **`src/lib/server/db/schema/*.ts`** — enums only server code needs.

The constraint is bundling, not taste: `$lib/server` cannot be imported from the browser, so an
enum a `.svelte` file needs _cannot_ live in a schema file. Schema files import the client-side
enums from `config.ts` when they need to build a column constraint, which is why the dependency
runs config → schema and never the other way.

If you see a schema-defined enum with what looks like a client importer, check the file: spec files
run in the **server** vitest project, where `$lib/server` is reachable. `StatusBadge.spec.ts` is the
example that makes the split look inconsistent when it isn't.

Label and colour maps for these values live in `StatusBadge.svelte` (`labels`, `badgeClass`,
`variants`), and `StatusBadge.spec.ts` asserts every enum value is covered. Domain-specific wording
— "Waiting on DNS" rather than a generic "Pending" — belongs at the call site, not in the shared
registry.

## Sending something back is not rejecting it

Where staff review a submission, declining it returns it rather than ending it:

- The status is `rejected` with a required `reviewNotes` reason. Nothing is deleted.
- The submitter sees the reason, edits, and resubmits into the same queue.
- A repeat submission is the same row, not a new one.

It is a policy, not a data model, so it lives here rather than in the domain model. It
applies to instructor applications, community listings, volunteer hours, suggestion edits,
resource tips and market vendor applications. The queue, approve, send-back and resubmit
screens are hand-rolled in each; a shared review-queue component is the obvious next step,
and a new queue should start from an existing one rather than a blank page.

## Workflow gates

**Warn, record, allow.** A workflow step is always available to whoever holds the capability for it.
Ordering, completeness and "this step is done" are _warnings_, not refusals: the UI says what is
off, the user confirms with a reason, and the override is written to the audit log.

Only four things refuse outright:

1. **Permission** — the capability guard in the remote function.
2. **Integrity** — a write that would corrupt data: DB constraints, missing records, non-integer
   money, malformed input (Zod).
3. **Money already moved** — a recorded payout or a posted ledger entry is never edited in place. It
   is undone by an explicit reversing action, and then recorded again.
4. **Terminal states are the past.** A record in a terminal state (closed, cancelled, …) is
   read-only, and leaving that state is a distinct **Reopen** action guarded by an admin-only
   `<domain>.reopen` capability — never an option in the ordinary status menu. Reopening asks for a
   reason and is audited. This is what keeps flexibility from rewriting history by accident.

Between the first state and a terminal one, anything else that blocks is a bug against this rule.

A room booked or moved over another booking or a closure writes `reservation.conflict_overridden`
through `recordConflictOverride`. `scripts/conflict-override-audited.spec.ts` fails a module that
honours `overrideConflicts` without calling it (#3405).

**Named owner exceptions.** Refusals outside the four, each an owner decision recorded on its issue:

- **An outstanding fee refuses a member's own booking and withholds their door code messages**
  (#2748, #2859). One practice space session that ended still payment due, counted from the cutoff
  in Practice space settings, refuses a new booking at the reservation remote and drops the
  member's `door_code_ready` reminder until it is paid. Member-facing remotes return no door code
  or break-glass code for that member's bookings (#2874); `door-code-readers.spec.ts` holds every
  remote returning a code to staff-only or this check. Staff booking on a member's behalf see the
  fees and are never refused; the code is still minted. `src/lib/server/reservation/outstanding-fees.ts`.

**The override is an escape hatch, not a feature.** The UI is designed for the usual path. Overrides
live behind an overflow menu or a confirm step, never as a peer of the normal action, and nothing
in the UI invites them. Because every non-terminal step can be repeated or walked back, a step's
side effects must be idempotent, and reversible where they touch money.

Productions are the first workflow brought in line: `src/lib/production/status.ts` computes the
warnings, `transitionProduction` returns them unmoved until they are acknowledged with a reason,
`reopenProduction` is behind `production.reopen`, and `assertNotTerminal` in
`src/lib/server/production/production-scope.ts` is the one read every write path makes first.

Contractor jobs (`reopenJob`, behind `contractor.reopen`), purchase orders (`reopenOrder`) and
inventory assets (`reopenAsset`, both behind `inventory.reopen`) have the same Reopen, through the
quiet `ReopenAction`. None reverses money: a reopened job keeps its ledger rows and a re-completion
books only the difference; a reopened asset's ledger is brought back with an `adjust` movement.

Publishing an event follows the same shape: `publish` in `src/lib/server/event/event-service.ts`
returns its missing fields (`title`, `startsAt`, `description`, every source) when the staff dialog
asks for them (`checkListing`), unpublished until
acknowledged with a reason, and writes `event.published_over_warnings` when it goes ahead over
them. Not poster or production status at publish, because the owner set the three missing fields
(#3271).

So do approving a returned volunteer hour log (`approveHourLog`, which writes
`volunteer_hours.approved_over_return`) and checking out a requested equipment loan without
scheduling it (`checkoutLoan`, which writes `equipment_loan.checked_out_unscheduled`), and
requesting a loan of an item whose clearance the member did not hold on the pickup date
(`requestLoan`, which writes `equipment_loan.requested_without_clearance`). Some
refusals look like ordering but are kept on purpose, and each says why at the throw. Opening a
ballot whose certifier's account is gone is one: the reference is broken, and the draft edit is
the fix. Editing or sending a scheduled campaign is another: unscheduling is the reversal, and the
cron sender claims it at most once. So is staff putting somebody on a shift that has already
ended: past work is recorded as an hour log, not a signup.
