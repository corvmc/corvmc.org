# The domain model

What the app is made of, above the level of individual features. Read
[overview.md](overview.md) for how the system is wired — remote functions, auth, the
event bus, cron; this document is about what the tables _mean_ and which shapes recur.

## Three verticals over three horizontals

**Verticals** — a thing the collective does, with its own screens and its own lifecycle:

| Vertical               | What it is                                         | Modules                                                                                                                                                                                                                                                    |
| ---------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Asset management**   | Physical resources: reserve, loan, service, retire | `reservation`, `recurring_series`, `closure`, lock codes, `instructor`, `inventory_*`, `stock_movement`, `acquisition`, `purchase_order`, `contractor_job` (repair), `media`                                                                               |
| **Project management** | Work that has to get done, by someone, by a time   | `project`, `work_order`, `volunteer_shift`, `work_order_assignee`, `work_order_dependency`, `volunteer_signup`, `work_task`, `duty_list*`, `volunteer_hour_log`, certifications, `contractor_job` (commissioned), `event_listing` (CMC-produced), `ticket` |
| **Social**             | People and the connections between them            | `user`, `directory_entry`, `group`, `group_member`, `band_site`, `suggestion`, `content_flag`, `member_standing`, `user_block`, `event_listing` (band and community)                                                                                       |

**Horizontals** — services every vertical emits into:

- **Comms** — `inbox`, `notification`, `marketing`, direct messages, group announcements
- **Money** — `finance`, Stripe, `credit_transaction`, `payment_cache`
- **Publishing** — what faces the public: the gig guide (`event_listing`), `band_site`,
  the directory, local resources, recaps, posters, radio, the help manual; with `media`,
  public-content moderation and page composition as its shared tools

Money is horizontal for the same reason comms is: credits settle both room bookings and
gear loans (assets), ticket revenue comes off shows (projects), and dues come off
membership (social). No vertical owns it.

Publishing is horizontal the same way. A closure notice (assets), a produced show
(projects) and a band's page (social) all reach the public through the same upload,
image, moderation and page machinery; none of the three verticals owns the public site.

### Two things the taxonomy makes obvious

**A reservation is a loan.** `reservationStatuses`, `loanStatuses` and
`contractorJobStatuses` are three spellings of one custody machine — see Model 1. The
room, the amp, and the amp at the repair shop are the same flow over different
resources, which is why they are one vertical rather than "space" and "gear."

**A show is a project.** `duty_list` stamps tasks (`work_order`) onto a listing anchored at
`doors|start|end`; `work_task` is the checklist. A task's times are its shifts
(`volunteer_shift`, #2518): `volunteer_signup` is who signed up for a shift, and
`work_order_assignee` is who staff put on the task. `work_order` holds no time and no places;
`pending_capacity` is the count for a shift not yet opened.
A task can wait on others (`work_order_dependency`, a graph with no cycles, #2625); Blocked is
derived from the open tasks it waits on, and a template's `duty_list_item_dependency` edges are
copied onto the tasks it stamps.
`eventKinds` includes `work_party`, which is a project outright. Volunteering is not a
separate vertical — it is how a work order gets answered.

## Where `event_listing` sits

**`event_listing` is the advertisement.** One row is one entry on the calendar — the
thing a member, band or staffer puts on the gig guide. That is the whole of what the
table is for, and it is why the table is named for it.

The name settles a question the old name `event` kept reopening. A CMC show is a
listing, _and_ it is a body of work, _and_ it has a back-of-house; the row you are
looking at is only ever the first of those. A work party or monthly deep clean needs
advertising as much as a show does, so it gets a listing too, and the home page's
hero posters, "show tonight" and past strip take every `kind` alike. Not "shows
only", because a published work party or class is as worth a visitor's attention as
a gig, and the calendar views already list every kind (#3513). A work party gets a
row here for exactly the reason a gig does, not because the table models occasions
in general.

The surfaces read it that way: Productions (`/staff/productions`) lists `production` rows at
every status, each linking to its listing, and Calendar (`/staff/events`) lists every
`event_listing` staff may see, each with a production linking back (#3112).

Three layers, not two:

| Layer           | What it is                                                      | Cardinality               |
| --------------- | --------------------------------------------------------------- | ------------------------- |
| `project`       | A body of work with a budget and an owner                       | 0, 1 or many listings     |
| `event_listing` | The public advertisement: one entry on the calendar             | The common case           |
| `production`    | A show's back-of-house — the room hold, run of show, settlement | Only `source='cmc'` shows |
| `ticket_sale`   | What is on sale for a listing, and whose money it is            | Listings with sale terms  |

Every listing is public; only its status hides it. Not a per-listing visibility, because no
listing needed one (#3266).

Doors stay on the listing: a community submission has doors and can never have a
production. Doors is the one time the public needs; load-in, soundcheck, first set, curfew
and load-out are internal. Ticketing is neither announcement nor back-of-house, so it is
its own row, `ticket_sale`, keyed to the listing: a band gig will sell tickets without a
production (#1203). A null `group_id` means the collective is the seller.
A guest of an act is an ordinary free `ticket` with `event_band_id` set to that act's credit,
not a separate guest table, so it is counted, emailed and checked in like any other (#3274).

A listing announces a production by sitting on that production's project
(`event_listing.project_id` = `production.project_id`); there is no second edge (#2076).
A production project takes one listing, held by the services rather than the database. A
production with no listing is a show being built before it is announced. See #1202.

A festival or a run of nights is a parent project over its show projects:
`project.parent_project_id`, one level deep, checked in `project-service.ts`. Each night
stays its own production. The parent's burn is its own plus its children's (#2543).

- Not one production with several listings, because a production is one night's
  back-of-house and its settlement and door take are per night (#2543).
- Not deeper nesting, because no case needs it and a one-level sum needs no recursive query
  (#2543).

Three of the app's columns store this table's _name_ as data, and so they read
`'event_listing'` too: `reservation.booker_type`, `media_attachment.attachable_type`
and `recurring_series.prototype_type`.

A listing's room hold is booked to its production when it has one, else to the group
running it, else to the listing itself (#2004). Holding the room never opens a
production: a CMC workshop with no back-of-house can still take the room.

- Not a project as a kind of event, because a facility job has no event and a festival has
  many (#822).
- Not deal columns on `event_band`, because the public gig guide joins that table and about nine
  rows in ten are not CMC shows. The deal is on `production_slot` (#822, #1133).
- Not recurring work materialized ahead, as `recurring_series` does, because a window
  materializer can pile up unclosed duplicates. Recurring work is generated on close (#822).

## The seam

Asset management and project management join at exactly two columns, and they are the
two worth knowing:

- **`work_request.workOrderId`** — a work request raises the work that answers it.
- **`work_order_link.asset_id`** — the work is done to a unit. A task with no unit link is
  building work. A contractor's engagement (`contractor_job`) reads it through its work order.

### What a task is about: `work_order_link`

A task links to the records it is about through `work_order_link` (#2622): one row per link,
one nullable column per kind of record (`organization_id`, `contact_id`, `asset_id`,
`reservation_id`, `item_id`, `incident_id`, `inbox_thread_id`), exactly one set, each a cascading foreign key with its own partial index. A
new kind of target is one nullable column and its index. Columns that code acts on stay on
`work_order`: `project_id`, `event_id`, `volunteer_role_id`, `group_id`, `duty_list_id`,
`maintenance_schedule_id`. Reads go through `src/lib/server/task/work-order-link.ts`, and the
related-tasks registry finds an organization's, contact's, unit's, item's, booking's, incident's
or Inbox thread's tasks with it. A task made from an incident or a thread also links the people
it names (#2758); the record and the task keep independent status.

## Inside the social vertical

The other two verticals are organized by what they act on — resources, work. Social is
organized by **role**: what a piece of it is _for_. Six of them, and the comparables for
each are in
[social-prior-art.md](../reports/social-prior-art.md).

| Role                         | Where it lives                                                     |
| ---------------------------- | ------------------------------------------------------------------ |
| Member directory and profile | `directory_entry`, `directory_tag`, the four intent signals        |
| The organization             | `group`, `group_member`, `group_invite`, ownership as a roster row |
| Governance                   | Committees, chairs, committee positions, `by_application`, ballots |
| Self-published presence      | `band_site`, `band_page_config`, custom domains                    |
| Identity and claiming        | External acts: `directory_entry` with both FKs null                |
| Member-to-member contact     | DMs as request/accept/decline, `user_block`                        |

`directory_tag.kind` is `genre`, `instrument`, `seeking_instrument` or `skill`. A member lists what
they play and, as `skill`, what else they do (sound engineer, photographer); a band lists what it
needs as `seeking_instrument`. Values are free text, lower-cased, with suggestions drawn from what
members have already typed.

### The scope ladder

`directory_entry`, `group` and `band_site` look like three peers and are not. They sit at
three different widths, and the nullability of each link is what says so.

| Table             | Link                                     | Can exist unowned?                              | Enforced where            |
| ----------------- | ---------------------------------------- | ----------------------------------------------- | ------------------------- |
| `directory_entry` | `userId` **or** `groupId`, both nullable | **Yes** — both null is an external act          | Service layer, on purpose |
| `group`           | it _is_ the owner                        | n/a                                             | —                         |
| `band_site`       | `groupId` **NOT NULL**                   | **No** — a site cannot exist for a bare listing | The schema                |

They also make opposite calls on _where_ to enforce, each with a stated reason.
`directory_entry`'s "both set is illegal" stays in the service layer because "violating it
is odd rather than corrupting, since there is still exactly one name." `band_site`'s
constraint is in the schema precisely so no service rule is needed.

And `band_site` mostly holds what a band **buys**, not what it **is** — which is why `tier`
lives there rather than on `group`: every band has the row, so reading a tier needs no
fallback. The row is never deleted while the band lives, because `band_page_config` and
`band_media` cascade from it and a lapsed card must not take a band's content with it.

**`epk` is the exception, and it is deliberate.** Every band has a press kit, free, so that
column is not something bought. It sits in this table because the row already has the
property a free-for-everyone column needs — one per band, created with the band, never
deleted — and moving it would buy a migration and nothing else. The table's name is a
naming debt from before that split; it is not a gate. Which half of `epk` a given reader
may see is decided in `src/lib/server/band/press-kit.ts`, the one module that projects it.

### Two opposite id decisions, one migration

Worth knowing because the reasoning generalizes:

- **`group` deliberately reuses `band.id`.** It is the `band` table renamed, so every
  foreign key still points at the same row and no band→group id map has to thread through
  the later phases.
- **`directory_entry` deliberately refuses to reuse `group.id`.** Seeding from it would
  make `entry.id == entry.groupId` true for every migrated band and false for every new
  one, so code passing a group id where an entry id belongs would work against old rows
  and fail only on records created later — "the worst failure shape available here."

Reuse an id to keep references cheap; refuse to reuse one when the coincidence would make
a bug invisible on exactly the rows you test with.

### Ownership is a roster row

`group.ownerId` was removed in phase 3c. The `group_member` row with `role = 'owner'` _is_
the ownership, capped by a partial unique index that permits zero. The second copy drifted
once: five of sixteen production bands had no usable owner row behind it.

Only a band has an owner. Programs (`club`, `committee`) are ownerless by design and have
zero or more **chairs**. A club's chairs are its `admin` rows. A committee's chair is
whoever holds its chair position (below). Staff add and remove chairs from the program's
staff page (`setChairRole`); nothing on the program side writes an `owner` row, and a
program with no chairs is legal. Positions on a program roster are set by its chairs or
staff, never by the member themselves.

A committee acts as a department, and its positions are rows (#2988). `group_position`
names a standing role in one committee, unique by name within it; `group_position_holder`
says who holds it, keyed on the holder's `group_member` row, so leaving the committee
vacates it. A position may have several holders or none. A band's or club's seat title
stays the free-text `group_member.position`, which for a band is the instrument line on
its site and press kit.

Operations is the staff department (#2992): a committee with the fixed id `operations` and
one position per job in the matrix, its `job` column naming it. Holding one is what grants
that job's capabilities; `positionsFor` reads the seats, and `admin` alone stays a
`model_has_roles` row. Its chair position carries `operations_chair`, which holds
`committee.manage`. A job seat is filled on the Access page under `user.setRole`, never
from the committee's own position editor, and nothing outside Operations sets `job`.
`scripts/position-assignment-reads.spec.ts` keeps the role tables to the files that also
read the seats.

One position per committee has `is_chair` set, enforced by a partial unique index, and
holding it makes someone chair (#3009). Every committee has one from creation, and it
cannot be removed. A committee row's stored `group_member.role` is always `member`.
Leadership is read through `src/lib/server/group/chair.ts`: `isCommitteeChair` for one
person, `leadsGroup()` for recipient lists, and `rosterRole()` where a role goes to the
UI. Guards keep the `owner > admin > member` tiers, and `getUserRole` reports a committee
chair as `admin`. `scripts/committee-chair-guard.spec.ts` fails on a stored-role leader
test anywhere else. Staff oversight of committees (positions, chair, grants) is
`committee.manage`; `group.manage` covers clubs.

A duty grants the duty (#2983). `canActOnTask` in
`src/lib/server/task/can-act.ts` admits a task's assignee, the holder of the position it is tagged
for, an active seat on its committee, or a holder of `volunteer.manageShifts` scoped to the row,
and returns which. `waitingOn` is the "Your tasks" list, a subset of that. The reason is shown
from the same functions: `explainAccess` (`src/lib/server/access/why-can-act.ts`) lists a
person's positions, committee seats and live shift roles with what each gives, and
`waitsOnTask` and `explainTaskAct` say who a task waits on and why a viewer can or cannot act.
Each spec checks the explanation against its guard, so a new way of holding a capability has to
be added to both.

A committee's `'owned'` grants reach a project it is on: named in `project_committee`, or owning
a live task in it (#2959). On a show that reach covers
`production.run`, the show's own work. What binds CMC to someone outside it (the deal, the
lineup, cancelling) is `production.book`, which is org-wide. `explainAccess` lists each
committee's projects and how it is on them.

A volunteer role reaches it too: an assignee on a show's Event lead task holds `production.run` on that
show's project (`roleGrantAllowsOnProject`), from assignment until `graceDays` after the show (#3274).

- Not responsibility stored as permission, such as `volunteer.manageShifts` granted to every
  committee, because that reaches every task the committee touches, not the ones it owns
  (#2983).
- Not a separate department table, because committees already carry rosters, grants, chairs
  and projects (#2983).
- Not a written explanation of access beside the guards, because it drifts from what the guards
  admit. The explanation calls the guards' own functions (#2983).
- Not a `project_committee` row written when a committee is given a deliverable, because it
  drifts when the task is cancelled or reassigned. The reach is derived (#2959).
- Not show work for every committee on a show without a grant, because it would bypass the
  grant allowlist (#2959).
- Not `owner` for a chair, because `owner` carries transfer and delete, which belong to staff
  for a committee (#607).

## Seven models that recur

Naming these is the point of the document: each is implemented more than once, and
knowing which is which stops the next implementation being one more.

### 1. Resource custody `[assets]`

The largest duplication in the app. One shape: a resource, a holder, a window, a custody
state machine, credit settlement, a cancel.

|                         | agreed      | committed   | in custody    | returned    | abandoned               |
| ----------------------- | ----------- | ----------- | ------------- | ----------- | ----------------------- |
| `reservationStatuses`   | —           | `confirmed` | —             | `completed` | `no_show` / `cancelled` |
| `loanStatuses`          | `requested` | `scheduled` | `checked_out` | `returned`  | `cancelled`             |
| `contractorJobStatuses` | `asked`     | `booked`    | —             | `completed` | `no_show` / `cancelled` |

Satellites line up too: `closure` ≡ `assetStatus='maintenance'` (the resource is
unavailable and it is not a booking), `recurring_series` ≡ a standing loan, the lock code
≡ checkout, `reservation.bookerType` ≡ the loan's borrower. "Late" is stored in none, but
it is not derived alike: a JS predicate for loans, a SQL condition for contractor jobs, and
not at all for reservations (#1559).

A reservation's stored status is not what is shown. Every surface shows the track derived from
it and the payment columns (`reservationTrack`, #2861): Waitlisted, Booked, Paid, Payment due,
Covered, No-show, Cancelled, Refunded.

What does _not_ unify: the room has capacity 1 and a calendar, gear has units and a tag.
Availability genuinely differs. The state machine and the settlement do not.

### 2. A request raises work `[assets → projects]`

Someone notices, staff triage, work is raised, the work closes the request. This is the
industry-standard **work request → work order** pattern; `work_request` is the request and
`work_order` is the order.

The order is the task: the work, its owner and whether it is done. A `volunteer_shift` is a time
volunteers sign up for on it, and a `work_order_assignee` is a person staff assigned to it. A
task has zero or more of each, and marking it done is what closes its reports. An hour log may
name a shift, a task (`volunteer_hour_log.work_order_id`) or neither.

`content_flag` is the same lifecycle in social, where the "work" is a moderation decision
rather than a repair — which is why `work_request` shares `flagStatuses` verbatim and
copies six columns. **They stay separate tables** (see below) with separate guards; the
triage table is shared — `/staff/flags` and `/staff/inventory/problems` render one table
component over both. The repeat-report rule is deliberately **not** shared: a repeat flag
collapses without re-notifying, a repeat equipment report is kept as its own row.

### 3. Template → instance `[projects, assets]`

Three mechanics, and choosing between them has a rule:

| Shape                 | When                                                       | Example                                     |
| --------------------- | ---------------------------------------------------------- | ------------------------------------------- |
| Real table            | Instances are edited after the fact                        | `duty_list` — a roster changes constantly   |
| Prototype row         | Instances are not edited after the fact                    | Recurring events — nobody edits a past show |
| **Generate-on-close** | The next occurrence should not exist until this one closes | Monthly deep clean, quarterly PA check      |

A real table's instance is a task, plus one shift when the item names a window: a duty-list
item with an offset and a duration stamps both, and one with only a deadline stamps a task with
a `due_at` (#2518). An item stamped before its anchor has a time keeps its offsets on the task,
and the shift is made once the time is known.

All three exist. Generate-on-close is `maintenance_schedule` (#1385): resolving or calling
off an occurrence writes the next in the same `db.batch`, due an interval after the close,
with a partial unique index allowing one open occurrence per schedule. Cleaning schedules,
committee checklists and CMC's own permit, license and insurance renewals run on it. `recurring_series` still materializes 2.5 weeks ahead,
which suits bookings, where the future slots must be held.

### 4. The append-only ledger `[one per vertical, plus money]`

`stock_movement` (assets) · `volunteer_hour_log` (projects) · `credit_transaction` and
`payment_cache` (money). Four ledgers, four sum-to-a-balance reads, four
backdating-and-correction stories. That each vertical grew its own is a point _for_ the
taxonomy.

**Derived balances, never stored counters.** Project burn is a `sum()` across these. A member's
free hours are the same: the `credit_transaction` rows replayed into lots, each with the origin
and expiry it arrived with, and `user.credit_free_hours` is only a cache of that replay (#3512).
`getProjectBurn` in `project-service.ts` reads cash spend (contractor engagements on the
project's work orders, purchase orders when placed, acquisitions, a show's expenses and guarantee
top-ups) and contributed value apart. Volunteer time carries two valuations that are never
added: impact value over every approved minute at `volunteer.hourValueCents`, and recognizable
contributed services over specialized-skill minutes at each role's market rate. A specialized
role with no rate counts as zero and is reported as unpriced. A parent project's burn adds
its children's to its own, and `parts` lists each one's cash spend.

- Not a stored burn total, because something would have to keep it right (#822).
- Not one combined value for volunteer time, because the two valuations overlap by
  construction and the sum double-counts (#822).

`financial_entry` is the collective's accounting ledger: what was earned, spent, given and
held for others. Stripe stays the record of settlement. Each row has a signed `amountCents`, a
`kind` (`earned` · `spent` · `in_kind` · `pass_through`), a `category` from
`financialCategories` in `src/lib/config.ts`, a `settlement` (`stripe` · `cash` · `credit` ·
`none`) and a `subjectType`/`subjectId` with no foreign key, so an entry outlives what it
describes. `occurredAt` is when the money moved. Writers go through
`src/lib/server/finance/financial-entry-service.ts`; a refund is a reversing entry, a free sale
still writes a $0 row, and `in_kind` is never summed with `earned`. `pass_through` rows share a
`settlementGroup`, and a pool that does not net to zero is an anomaly to read, not a constraint.
The `reconcile-ledger` cron compares the `stripe`-settled sum with Stripe's balance transactions
(`reconciliation.ts`).

`membership_gift` (`pending` → `held` → `paid` → `refunded`, keyed on the checkout session) records
what someone paid toward a member's contribution (#3464, #3514). Every row carries the
`recipientEmail` it was sent to; `recipientUserId` stays null while the gift is `held`, until a
verified account holds that address. `membership_gift_reminder` records the 7- and 30-day
reminders sent for a held gift. The credit itself lives on the Stripe
customer balance, and a gift is booked as `earned`/`membership` with `subjectId` the gift's id.
A gift has one `kind` (#3522): `membership` (the amount above) or `hours`, whole practice hours
priced at the member booking rate. An hours gift is a ledger lot of origin `gift` with no expiry
(`sourceId` the gift id), booked as `earned`/`gift`, and refunded only while the lot is whole.

`expense` is something CMC paid for outside intake, shows and contracted work: rent, utilities,
insurance, software (#3560). `paidBy` says who paid. `cmc` and `owed` post one `spent` entry, and
`reimbursedAt` marks an `owed` payer repaid and posts nothing, because the cost is already booked.
`gift` posts an `earned`/`donation` entry and the `spent` one in the same batch, sharing a
`settlementGroup`. Editing or removing one reverses its entries on their own dates.
A show cost carries the same `paidBy`, posted when the show is settled, and a purchase carries
`paidByUserId` with `paidAsGift`.
`bill` is a cost that comes back every month and posts nothing itself: each month is an `expense`
naming the bill and the `YYYY-MM` it settles, and a month with none is unrecorded. A unique index
allows one live expense per bill and month. `listSpending` (`finance/spending.ts`) is the expense
list, read from the ledger, so purchases, show costs and contractor invoices appear in it too.

- Not a correction dated the day it is made, because the month of the mistake would keep the wrong
  amount (#3560). A refund is dated when the money came back, because that is when it moved.
- Not a bill posted on its due date by a cron, because the ledger would then hold payments nobody
  made (#3560).
- Not equipment or show costs on the expense form, because intake and the show already post them
  and each would count twice (#3560).
- Not a local mirror of each Stripe charge, because Stripe holds a charge's lifecycle. The
  ledger records purpose (#825).
- Not double-entry bookkeeping, because an account tree, period closing and statements are more
  than the reports need (#825).
- Not a categories table, because a category added as a row would not reach the reports that
  read categories (#825).
- Not a `spent` entry for a post-settlement loss, because it would count money that left once as
  two losses (#825).

### 5. Container membership `[social, projects, comms]`

`group_member` · `volunteer_signup` · `audience_member` · `inbox_participant` ·
`event_rsvp` · `event_attendance` · `member_certification`. All are (container, person, status,
joined_at).

`event_rsvp` is who said they would come; `event_attendance` is who a program lead marked as
having come. They are two tables because a walk-in has no RSVP, and writing one for them would
count them in RSVP totals and RSVP-built audiences. A ticketed show's check-in is
`ticket.checkedInAt`, not either of these.

One certification has a job in code: **Practice space** (`PRACTICE_SPACE_CLEARANCE_ID`, id
`practice-space`) says a member has been shown around the room. Completing or waiving their
orientation grants it, and without a current grant their own booking needs 3 days' notice.
Code finds the clearance by id, so staff can rename it.

- Not a count of prior bookings, because a member shown around before the app tracked it would
  still wait, and a cancelled first booking would make the next one look like a repeat visit
  (#2565).
- Not a flag on `member_orientation`, because the clearance already has grant history and
  revocation (#2565).
- Not a lookup by name, because a rename would switch the rule off without warning (#2565).

The repeated hard part is the per-membership notification preference:
`group_member.notifyAnnouncements` exists precisely because the global
`notification_preference` cannot express it, and the next container hits the same wall.

**Membership is also how permission flows.** Two containers grant capabilities as data,
checked against an allowlist (`grantableCapabilities`): a committee's grants
(`group_capability`) apply to its active members, and a volunteer role's grants
(`volunteer_role_capability`) apply to a member with a confirmed signup, scoped to that
event and to a window around the shift (recap uploads, incident filing, door payments).
Positions stay the org-wide layer underneath. A new "who may do X here" question should
start from a membership plus a grant, not a new role check.

### 6. Group ownership: an empty owner means the collective `[all three verticals]`

One shape: a **nullable owner column**, where a group id means that group's and null means
the collective's. Nothing else marks a row as CMC's, so there is no second column to drift.

| Column                     | Null means                                               |
| -------------------------- | -------------------------------------------------------- |
| `inbox_thread.group_id`    | the thread is in the staff inbox                         |
| `directory_entry.group_id` | with `user_id` null too, a staff-kept external act       |
| `ballot.group_id`          | a member-wide ballot, where set it is a committee ballot |

A project's committees are rows in `project_committee`, each with a role, and a project with none
is staff's, the same as a null above. `project` itself has no committee column. A committee that
owns a live task in the project is on it too, for its grants' reach (#2959).

Group announcements (`group_announcement`, posted to the group's one Announcements thread) and `event_group` are the same
idea without the null: a band posting to its roster and a committee posting to its members
are the same act on one table. Because the
null is the collective, every query for an owner LEFT joins, and a guard reads the column
off the row, never off the request.

**When to group-scope a tool.** Most of `/staff` is a tool scoped to an organization that
happens to be the collective. Once a tool is genuinely group-scoped, a band, a club and a
committee can all have one; the inbox was the clearest case, and band chat
(#487,
[workflow](../development/business-workflows.md#10-messaging-portal-threads-direct-messages-and-band-enquiries))
is what it became. Three conditions, all of which band chat demonstrates:

- **Internal notes must not leak.** `/member/messages` runs member↔staff on the same
  tables and never exposes a note.
- **Participants are people.** `inbox_participant.userId` is a user FK. A group cannot be a
  participant, so ownership and participation are two columns.
- **Not every tool generalizes.** Marketing's consent, suppression and unsubscribe are
  per-`subscriber`, and a band's list is not the collective's, so the compliance question
  changes rather than scaling. Inventory and volunteering describe things the collective
  owns, and fit poorly for the same reason.

### 7. Idea → decision → work `[social → projects]`

A member raises an idea, the collective decides, and the decision becomes owned, budgeted
work. Each step is a row, and each link is a nullable column, so a project can exist with
neither and a ballot can stand alone:

| Column                  | Says                                                                     |
| ----------------------- | ------------------------------------------------------------------------ |
| `ballot.suggestion_id`  | the suggestion this ballot decides                                       |
| `ballot.project_id`     | an existing project this ballot decides (no FK; the service checks)      |
| `project.suggestion_id` | the suggestion the project answers; one project per suggestion           |
| `project.ballot_id`     | the ballot whose certified, passing result authorised it; one per ballot |

The path is predictable because the suggestion's status follows the links. Opening a ballot
from a suggestion moves it from `open` to `in_ballot`; cancelling that ballot moves it back.
Whether a certified result passed is the certifier's call, stored on `ballot.passed` at
certification and never inferred from the tally. A ballot marked passed offers **Start
project**, which writes the project with both links and moves the suggestion to `planned`
in one `db.batch`, as the direct suggestion → project path already did for decisions that
need no vote. From there the project's status is what the suggestion reports. A ballot
marked not passed declines a suggestion still `in_ballot`, with the certified result as the
response.
`src/lib/server/project/decision-chain.ts` holds the writes and the reads.

Each page shows the chain under its own visibility rules: a project's staff page has "Why
this exists" (suggestion → ballot → project), a suggestion's page lists its non-draft
ballots and its project, and a ballot's page says what it decides. A ballot appears on
another page as its question and status and, once certified, its published counts; a live
tally, and anything about who chose what, never leaves the ballot's own page.

This is a flow across two verticals, not a third: suggestions and ballots are social,
projects are project management, and committees are social containers that hold powers
over work. The staff nav groups them as **Planning** because staff work the flow together;
a nav section follows the work, this document follows the data.

## Outside parties

Every organization CMC deals with but does not contain is one `organization` row: a funder, a
sponsor, a contractor, a supplier, a market vendor, an outside act (`performer`, linked to its
hidden `directory_entry`), or a partner. What it is to CMC is
a `party_role` row, so one business can sponsor a season and service the PA in the same year. A
record that names an organization in a role (`grant_application`, `sponsorship`,
`contractor_job`, `purchase_order`, `market_vendor`) is checked for the role by its service, since SQLite cannot,
and `ORGANIZATION_RECORDS` in `organization-service.ts` lists them for merging. A band that was
an outside act names it in `group.from_organization_id`, which has no FK because `organization`
already reaches `group` through `directory_entry`. The people are `contact` rows, read only
through `contact-service.ts`; a show's per-set contact is one of them
(`production_slot.contact_id`). See #2622.

Removing a role removes that `party_role` row only. An organization with no role stays, with its
people, threads and records, and is archived rather than deleted. The one delete is the explicit
Delete on a sponsor or funder, and it removes the organization only when it has no people, no act listing, and nothing in
`ORGANIZATION_RECORDS` or `ORGANIZATION_LINKS` names it (#2784).

Pursuing money is project work. A `grant_application` or a `sponsorship` is a 1:1 side table on a
project of kind `grant` or `sponsorship`, as `production` is on a show's: the side table holds the
money and the dates, and the project holds the tasks.

## Duplications to leave alone

A list like the above invites merging everything. These four are deliberate:

- **`content_flag` vs `work_request` as tables.** Argued in the schema, and the argument
  holds: gear must not queue beside a harassment report, `reason` there is
  moderation-shaped, and neither `blocksUse` nor `workOrderId` means anything to
  moderation.
- **`volunteer_signup` vs `contractor_job`.** Both are one party's engagement on a
  `work_order`, with opposite economics: volunteer labour is claimed and credited in
  hours, contractor labour is commissioned and paid in cents.
- **The four ledgers.** A shared table would put credits, gear and hours in one row type
  to save a `sum()`.
- **`recurring_series` vs `maintenance_schedule`.** One holds bookings ahead on a calendar
  rule, the other raises the next work when the last closes (Model 3). Not one `recurrence`
  table with two modes, because both work and the merge would rework the booking generator.

## Already-unified references

The bar for what "worked out" looks like, and the thing to imitate rather than reinvent:

- **Entity references.** `entityTypes` in [config.ts](../../src/lib/config.ts) +
  `entityLabels` in [terms.ts](../../src/lib/terms.ts), [`refs.ts`](../../src/lib/server/entity/refs.ts)
  for the href, [`registry.ts`](../../src/lib/components/ui/entity/registry.ts) for
  icons, avatars and chips. One polymorphic reference over 17 kinds, split server/client
  so Svelte icon components never reach server code, kept honest by `registry.spec.ts`.
- **Scoped restriction.** `member_standing` over `standingScopes` — one table serving
  three surfaces, merged from three per-domain tables.
- **Polymorphic booking.** `reservation.bookerType` over
  `['user','group','event','instructor']`.
- **Polymorphic attachment.** `media` / `media_attachment` over `attachableTypes`. No write
  path deletes an R2 object: a row detaches, and `/api/cron/sweep-media` reaps objects nothing
  points at, after a grace window. Every detach also writes a `media_removal` row, and the
  sweep keeps the object for `MEDIA_RETENTION_MS` (30 days) from its newest removal, not from
  its upload. Not a `removedAt` column on `media_attachment`, because every reader would have
  to filter it (#3319). A count across parents goes through
  `liveAttachmentCondition()` (#289). Not a typed foreign key per parent, because the parent
  set is open and each new consumer would migrate the table. Not inline reference counting,
  because two concurrent detaches both read zero and both delete, and D1 has no transaction.
  Not private documents in `media`, because an unattached private file has no owner to
  authorize against.
- **One vocabulary file.** [config.ts](../../src/lib/config.ts), imported by schema _by
  relative path_ — a `$lib` alias breaks `db:generate`.

## Further reading

- [project-management-prior-art.md](../reports/project-management-prior-art.md) — the
  comparable products and why these decisions were made
- [social-prior-art.md](../reports/social-prior-art.md) — the same, per social role, and
  what those products do better
