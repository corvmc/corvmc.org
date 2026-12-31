# UI Patterns Reference

When building or modifying pages in this app, use the shared components and patterns described here. Every page should compose from these building blocks so the UI stays consistent.

> Testing these components in isolation (specs, mocking the server)? See [component-testing.md](./component-testing.md).

> Reducing the raw utility classes still left in page templates? See
> [template-audit.md](./template-audit.md) for the census, the findings, and the migration phases.

## Page structure

Every page under a panel layout (staff, member, or band) follows this shape:

```svelte
<PageHeader title="Page Title" subtitle="Panel">
	<!-- optional right-side actions (SubmitButton, links, etc.) -->
</PageHeader>
<PageContent width="full">
	<!-- page body -->
</PageContent>
```

Always use `<PageHeader>` for the page title. Never write a bare `<h1>`.

Header actions are one size. `PageHeader` makes `sm` the default for every `Button`, `Action` and
`SubmitButton` in its actions slot, so leave `size` off there; a dialog an action opens gets its
normal sizes back.

### PageContent

Wraps the page body with consistent vertical spacing (`space-y-6`) and optional width constraint. PageHeader always sits **outside** PageContent so it keeps full-bleed behavior.

```svelte
import PageContent from '#lib/components/ui/PageContent.svelte';
```

Props:

- `width` — `'full'` (default), `'md'`, `'2xl'`, or `'3xl'`. Adds `max-w-*` + `mx-auto`.
- `class` — extra classes on the wrapper div.

#### Standard page (full-width)

```svelte
<PageHeader title="Users" subtitle="Staff" />
<PageContent>
	<FilterBar ... />
	<DataList {result} onpage={(p) => (page = p)}>
		{#snippet children(rows)}
			<Table>...</Table>
		{/snippet}
	</DataList>
</PageContent>
```

#### Constrained detail page

```svelte
<PageHeader title={item.name} />
<PageContent width="3xl">
	<InfoCard title="Details">...</InfoCard>
</PageContent>
```

#### Form-wrapping page (save button in header)

When `<Form>` must wrap both the header (for SubmitButton) and the body fields, place PageContent inside the Form:

```svelte
<Form remote={updateItem} successToast="Saved">
	<PageHeader title={item.name}>
		<SubmitButton label="Save" />
	</PageHeader>
	<PageContent width="3xl">
		<InfoCard title="Info">
			<Field name="name" ... />
		</InfoCard>
	</PageContent>
</Form>

<!-- Non-form content gets its own PageContent -->
<PageContent width="3xl">
	<InfoCard title="History">...</InfoCard>
</PageContent>
```

### Loading and error states

The panel layouts (`member/+layout.svelte`, `staff/+layout.svelte`, `band/[slug]/+layout.svelte`) wrap `{@render children()}` in `ErrorToastBoundary`, with a failed snippet (Alert with Retry) for client-side errors. Pages **do not** need to add their own boundary or failed snippet — the layout handles it.

All three panel layouts pass `showPending={false}`, so the server awaits the page's queries and sends its content, and an error during the server render reaches `+error.svelte` with its status (#3158). `src/routes/layout-boundary-ssr.spec.ts` fails a layout or a public page that brings the spinner back.

The server sends only what the page awaits. An `{#await}` block sends its pending branch, and `new Latest(() => promise)` resolves in an effect the server never runs, so both send a placeholder that hydration replaces (#3183). Await page content in the script or the template instead. Where `Latest` keeps rows mounted across a refresh, read `latest.current ?? (await promise)`, as `DataList` does. `src/await-block-ssr.spec.ts` lists the components that still send a placeholder; the list only shrinks.

A page the server renders is parsed by the browser before it hydrates, so its HTML must be valid as written. A link inside a link is split apart by the parser and the page fails to hydrate. `EntityCard`, `EntityIdentity` and `EntityChip` draw their own link: do not wrap them in `<a>` or `<button>`. Inside one, give `EntityIdentity` `link={false}`. `src/no-nested-entity-links.spec.ts` enforces this. A form inside a form is dropped the same way: the page editor's canvas sits inside the editor's form, so the band site's contact form joins it only once mounted.

If a page needs a custom boundary (e.g. wrapping only a subsection), it can still use `<svelte:boundary>` locally — the innermost boundary wins.

A card with its own query beside the page's main one shows its failure in place, as an `Alert` with Retry, and does not rethrow it: a rethrow reaches the layout's boundary and replaces the whole page. The band billing card is the example (#3140). `src/routes/await-failure.svelte.spec.ts` lists the blocks that keep a failure in place; add a new card there. `scripts/secondary-query-rethrow.spec.ts` fails any component that rethrows, and any page that rethrows beside a query it awaits, unless it lists the component as rendering a page's main query (#3199).

## Page shapes

Every page is one of twelve shapes. Name the shape before building the page: it decides what the
page opens with and how it folds on a phone. Eight shapes are in the signed-in app:

| Shape         | What it is                                                   | Example                                   |
| ------------- | ------------------------------------------------------------ | ----------------------------------------- |
| A · List      | Filters, a true count, column tiers, a pager                 | `staff/reservations`                      |
| B · Detail    | Header, meta row, fact grid, related sections                | `staff/events/[id]`                       |
| C · Desk      | Sections by job, state answered first                        | `/staff`, `staff/instructors`             |
| D · Console   | One record across many sections; reading never needs editing | `staff/events/[id]?tab=production`        |
| E · Card list | Only where a clause earns it                                 | `staff/events/[id]/check-in`              |
| F · Dashboard | `StatCard`s; exempt from the list rule, not from hierarchy   | `staff/reports/volunteering`              |
| G · Form      | One question at a time, and what submit will do              | `member/volunteer/start`                  |
| H · Thread    | A list of conversations, and one conversation                | `member/messages`, `member/messages/[id]` |

Four are on the public site:

| Shape             | What it is                                | Example                |
| ----------------- | ----------------------------------------- | ---------------------- |
| J · Browse        | Art-directed; exempt from the panel rules | `(public)/events`      |
| K · Public record | Art above, the detail grammar below       | `(public)/events/[id]` |
| L · Marketing     | No records behind it                      | `(public)/programs`    |
| N · Transact      | Money or identity, one way through        | `checkout/[id]`        |

Calling a staff page a list, desk or console is a judgement from its structure, and a few pages
could go either way. The rules for each shape are in its own section: lists in "Lists and tables",
desks in "Section dashboards" and "The dashboard review feed", card lists in "A table, unless the
row earns a card", detail pages in "The detail tier".

### The staff panel: one list, one detail, its actions

**Each object type has one list, one detail page and its action pages** (#2762). The dashboard is
the queue of work, and each item on it links to the page where the work is done.

- **One list per type.** A view that narrows a type (status, role, kind) is a filter on its list,
  kept in the URL. A second page listing the same type folds in, and its URL redirects.
- **One detail page per record**, whatever roles the record plays.
- **Rows sit in four sections, each one question** (#3112): Outreach (outward, to the
  public and outside parties), Community (members and what they post), Programs (what CMC
  offers) and Governance (how CMC runs itself), with Dashboard above and Reports and System
  below. Rows and sections are data, one file per section in `src/routes/staff/nav-items/`; a new
  module joins the section whose question it answers by adding its row and key to that file.
  Not Equipment split in two, because items and supplies share the stock ledger, intake and
  orders. Not Inbox above the sections, because Inbox is outward correspondence and its badge
  shows when its section opens (#3112).
- **Bands, clubs and committees are listed apart**, each in the section its work belongs to
  (#3027). Not one Groups list, because it places clubs and committees outside those sections.
  Not committees renamed to departments, because the name is in use with members and on the
  public site (#3027).
- **A module's settings live on its row**, behind a Settings button in its header, or a view such
  as Inbox's Channels. The System panel (`/staff/system`) has its own sidebar and holds only what
  spans modules: organization, features, access, transactions and the audit log. The Content
  panel (`/staff/help`, `/staff/local-resources`, `/staff/media`) works the same way, with one row per page.
  Not a Settings tab bar, because it cannot hold Access and the audit log at the width they
  need, and it kept module settings where the module's staff do not look (#2763).
- **A moved page keeps its old URL as a redirect**, with a spec that names it.

### Consoles

**A console opens with what is done and what is not.** It is a staff page that edits one record
across many sections: a show's Production tab (`staff/events/[id]?tab=production`) and the settings pages (System, a module's Settings) are the examples. Built as a
long detail page, a console hides facts behind its forms; #1068 was the show time, visible only in
edit mode.

1. **Reading never requires editing.** Every fact a section owns is legible without opening its
   form. The production console states the date, doors, show time and room in a read-only line
   above its tabs, and leaves changing them to the listing.
   Not an Edit mode, because a fact behind an Edit button is hidden (#3271): the Listing tab is
   one always-open form with one Save.
2. **A section states its own state** — done, empty or blocked — in its heading, so the page can
   be scanned. Pass it to `InfoCard`'s `state` prop. A console split into tabs puts the same
   state on each tab with `TabBar`'s `badge`, since a closed tab's headings are not on screen;
   each console derives both from one `section-state.ts`, so a tab says what its headings say.
3. **Order by the work, not the schema.** An empty section that is not due yet sits below one that
   is.
4. **The rows inside obey the list rule.** A lineup, a shift board or a ticket table is a list.

A desk and a console are different shapes. A desk's sections are queues of other people's records,
sorted by what is waiting. A console's sections are parts of one record, sorted by the order the
work is done in.

### How each shape folds at 390px

- **A list** sheds columns by tier, merging before hiding. Its action goes full width.
- **A detail page** only restacks. Artwork is the one element that may scale.
- **A desk** stacks its sections in urgency order. It may merge quiet sections into one counted
  line, but never one that hides a deadline.
- **A console** sorts unset sections above set ones.
- **A card list** barely changes. That is the sign the card was earned.
- **A dashboard**, and a public record's fact band, go two-up, not one-up, so figures stay
  comparable: every `StatCard` group sits in `StatGrid`, which is two-up at phone width.
- **A form** drops its running summary, keeps its progress bar, and moves submit to the bottom.
- **A marketing page's** order becomes a recommendation when stacked, so set the stacked order on
  purpose rather than inheriting the grid's reading order.
- **A transaction** keeps its total visible, in a sticky footer or on the button. `checkout/[id]`
  puts it on the button (`Pay $20.00`).
- **A thread's** two panes become two screens.

### Open questions

- The three-fact budget for a folded card is unmeasured at 390px.
- Relative time ("in 2 days") suits a queue worked today, not an archival list.
- A browse grid that is mostly generated plates, in a week with little artwork, may read worse than
  small cards.
- A true count needs a `count(*)` that some list services do not run. Where it is expensive, the
  fallback is "8 of many".

## Remote functions (data.remote.ts)

Pages that have forms or dynamic queries use a colocated `data.remote.ts` file with SvelteKit's `query()` and `form()` from `$app/server`. This replaces `+page.server.ts` load/actions for pages that use the `Form` component.

```typescript
import { z } from 'zod';
import { query, form, getRequestEvent } from '$app/server';

// Read-only data
export const getItems = query(z.string(), async (param) => {
	// ...
	return { items };
});

// Mutations with validation
export const saveItem = form(schema, async (data) => {
	// getRequestEvent() for auth/params
	// return result (client gets it via remote.result)
});
```

When rendering multiple forms from the same remote form function, use `.for(key)` to create separate instances:

```svelte
{#each items as item (item.id)}
  {@const instance = saveItem.for(item.id)}
  <Form remote={instance} ...>
```

## Form component

> **Rule:** All forms in route files (`+page.svelte`) must use `Form`, `FormField`, and `SubmitButton`. Never use raw `<form>`, `<input>`, `<select>`, or manual submit handlers directly in page files — even for small inline forms.

`Form` wraps a remote form with dirty tracking, status management, and toast notifications. It replaces `use:enhance`. Unsaved-changes protection is on by default: leaving a dirty form asks first. Pass `guard={false}` only where leaving mid-entry loses nothing worth asking about (sign-in, password reset). An editor not built on `Form` renders `<FormGuard dirty={() => …} />` itself.

```svelte
<Form
	remote={saveItem}
	successToast="Saved"
	onfailure={() => toast.error('Save failed')}
	onsuccess={(result) => {
		/* navigate, refresh, etc. */
	}}
>
	<FormField name="name" type="text" value={item.name} />
	<FormField name="email" type="email" value={item.email} />
	<SubmitButton label="Save" class="btn-primary" />
</Form>
```

Props:

- `remote` — a remote form from `data.remote.ts`
- `guard` — unsaved-changes protection, default `true` (blocks navigation when the form is dirty)
- `successToast` — toast message shown after a successful submit
- `onsuccess` / `onfailure` — callbacks
- `flashDuration` — how long the success/error flash sticks before the button
  returns to its idle state (default 1500ms)
- `updates` — `() => RemoteQueryUpdate[]`, read at submit: the queries this submit refreshes in
  place of all of them. Pass `query(arg).withOverride(fn)` to show the change before the server
  answers; kit drops the override when the submit settles, so a refusal restores the old state and
  the error shows as usual. The server handler must refresh or set each query named, or kit fails
  that query. Specs hold the submit with `heldRemoteForm()` and `fakeQuery()` from
  `#lib/test/fake-remote.svelte.js`.
  Not for an answer someone acts on at once: the door's check-in shows admitted only once the
  server has said the ticket is valid and not already in.

There is **no `errorToast` prop.** Passing one does nothing visible — it falls
through the rest spread onto the `<form>` element. The default error handling is
built in: a validation failure toasts "Please fix the highlighted fields and try
again.", and a thrown error is reported to Sentry via the nearest
`ErrorToastBoundary`. Supply `onfailure` to replace that with your own message —
note that doing so suppresses the default toast.

Toasts are rendered by the `<Toaster>` inside `AppShell`, so they only appear on
panel routes (member/staff/band). A `toast.*` call from a `(public)` route or the
login page is silently dropped.

### How dirty tracking works

Dirty tracking is bottom-up. Each `FormField` listens for `input` and `change` events (via event delegation on its wrapper) and notifies the `FormContext`; the `<form>` element listens too, so a raw input or custom editor counts. A control that changes without an input event (a chip added by a button) calls `getFormContext()?.changed()`. The Form's status moves from `idle` → `dirty` when any field fires a change. `SubmitButton` is disabled until the form is dirty, and `FormGuard` blocks navigation while there are unsaved changes.

Fields are disabled while a submit is pending, which drops focus. After the submit, `Form` moves focus to the first `aria-invalid` field on failure, back to where it was on success, or to the `role="alert"`/`role="status"` message when a success replaced the form with one.

This means any input nested inside a `FormField` — whether it's a built-in type or custom markup via the `children` snippet — participates in change tracking automatically. No extra wiring needed.

## FormField component

Wraps the label + error + input triple that repeats on every form. Use this instead of manually writing `div.form-control > label + error loop + input`.

### Built-in input mode (preferred)

When FormField knows the input type, it renders the input itself:

```svelte
<FormField name="email" type="email" label="Email address" value={item.email} />
<FormField name="bio" type="textarea" value={item.bio} />
<FormField name="role" type="select" options={roleOptions} value={item.role} />
<FormField name="active" type="toggle" value={item.active} checkboxLabel="Active" />
```

### Custom input mode

For inputs FormField can't render (date pickers, file uploads, compound inputs), pass markup as children. Event delegation on the wrapper handles change tracking automatically — no manual wiring needed:

```svelte
<FormField name="startDate" label="Start date">
	<MyDatePicker name="startDate" value={item.startDate} />
</FormField>
```

`FormField` with `type="textarea"` spreads only its own input props, so `rows`, `placeholder` and `maxlength` are **silently dropped** on that branch. Use custom input mode for a textarea that needs any of them.

**`type="select"` is the exception to "children replace the input".** Children win over
every other built-in type, but a select renders them _inside_ the control, after any
`options`. That order is deliberate and load-bearing: while children came first, a
`type="select"` field with `<option>` children emitted bare options with no `<select>`
around them — unstyled text that submitted nothing, which is how the item Category field
and `CreateLoanAction` both shipped broken. Prefer `options` for a plain list; use
children when the options come from a component that owns its own query (`CategoryOptions`,
`RoleOptions`), and pass the empty choice as `placeholder` rather than a hand-written
`<option value="">`.

### MoneyField

Money is stored in integer cents everywhere, so a form that asks for cents directly
invites the operator to type `45` for a $45 cable. `MoneyField` shows a `$` input in
dollars and submits cents from a hidden sibling registered as a number:

```svelte
<MoneyField field={fields.unitValueCents} label="Unit cost" value={item.unitValueCents} />
```

`value` is in **cents**, matching what the record holds. An emptied box submits nothing at
all rather than zero — an absent price and a price of zero are different claims. Use it
for every amount; do not hand-roll the dollars/cents pair.

### DateTimeField

A date and a start time in one field: a calendar and a time box in one popover, shown as
"Fri, Nov 13, 2026 · 7:00 PM". It posts two hidden fields, `YYYY-MM-DD` and `HH:MM`, so a
schema that already takes a date and a time needs no change. Use it in place of
`datetime-local`, which Firefox renders differently. Give the caption's id through the
`input` snippet:

```svelte
<FormField field={fields.eventDate} label="Date and start time" required>
	{#snippet input(id)}
		<DateTimeField
			{id}
			date={fields.eventDate}
			time={fields.eventStartTime}
			dateValue="2026-11-13"
			timeValue="19:00"
			timeLabel="Start time"
		/>
	{/snippet}
</FormField>
```

`FileUpload` with `orientation="zone"` is one dashed drop zone that is the picker and holds
the preview, with `hint` for the file limits under the empty label.

**A remote form encodes its field names**, so a component's own `name="foo"` prop does not reach it. Take the attributes from the form instead — `<input {...myForm.fields.foo.as('hidden', value)} />` — or the field arrives as `undefined` and fails Zod with nothing on screen to show for it. This bites hardest with `SearchSelect`, whose `name` prop emits a plain attribute: bind its value and render the hidden input from the remote form yourself.

### SplitBar

A total divided between two parties, with a third fixed slice — card processing — taken off
the top and not draggable. Humble Bundle's slider: showing a buyer where their money goes
reframes the question from _what do I owe_ to _what do they get_, and a cut you can refuse is
an ask rather than a rake.

```svelte
<SplitBar
	{totalCents}
	value={split.collectiveCents}
	onchange={(c) => (override = c)}
	fixedCents={split.stripeFeeCents}
	fixedLabel="Card processing"
	valueLabel="The collective"
	otherLabel={actsLabel}
/>
```

`value` + `onchange` rather than `$bindable`, because callers hold it as a `$derived` that
falls back to a suggestion until the user touches it — and a derived cannot be bound to.
Domain-free by construction, so the arithmetic lives beside it in `#lib/finance/split.js`
and its two adapters (`audio-split.ts`, `ticket-split.ts`), which are client-importable on
purpose: the same module has to render the preview and produce what the server records.

**Do not pass `otherFloorCents` a price floor.** It is the _other party's_ floor within the
bar, not the sale's minimum — passing the price consumed the whole amount, clamped the
movable share's maximum to zero, and the suggested position never appeared. The other
party's real protection is the total the buyer named.

### Key props

- `name` — **required inside a Form**. Must match the field name in the remote form's Zod schema. This is how FormField looks up validation issues from the Form context and how the value is submitted.
- `label` — field label text. Auto-derived from `name` if omitted.
- `type` — input type for built-in rendering: `text`, `email`, `tel`, `number`, `password`, `textarea`, `select`, `tags`, `checkbox`, `toggle`
- `value` — current value (for built-in inputs)
- `description` — help text shown below the label when there are no validation errors
- `readonly` — disables the input and shows a read-only display
- `class` — extra classes on the wrapper fieldset
- `issues` — only needed when using FormField **outside** a `<Form>`. Inside a Form, issues are pulled from the form context automatically using `name`.

## Button

Variant, size and shape are **props**, never class strings. `class` is reserved for genuine
one-offs — positioning, a `join-item`, a bespoke skin.

```svelte
<Button variant="ghost" size="sm">Cancel</Button>
<Button variant="error" outline size="sm">Delete</Button>
<Button variant="ghost" size="sm" shape="square" title="Edit"><IconPencil size={16} /></Button>
<Button href="/staff/members">All users</Button>
```

Props:

- `variant` — `primary` (default), `secondary`, `accent`, `neutral`, `info`, `success`, `warning`,
  `error`, `ghost`, `link`, or `default` for the plain uncoloured `btn` surface.
- `size` — `xs`, `sm`, `md` (default), `lg`
- `shape` — `square`, `circle`, `wide`, `block`
- `outline` — boolean; stacks on top of `variant`, so `variant="error" outline` is an outlined
  destructive button. It is not a variant of its own.
- `href` — renders an `<a>` instead of a `<button>`
- `type` — `button` by default, so a `Button` never submits a form it happens to sit in (an `Action`
  inside a page's edit form posted that form on every click, #2651). Pass `type="submit"` to
  submit; `svelte/button-has-type` holds raw `<button>` elements to the same rule.
- `title` — tooltip text, merged onto the button itself rather than a wrapper (nesting a button
  inside the tooltip trigger drops the control out of the accessibility tree — pinned by
  `Button.svelte.spec.ts`)
- `class` — escape hatch. A daisyUI colour passed here still wins over the `primary` default, so an
  escape hatch can never collide with it, but reach for `variant` instead.

`Action`, `SubmitButton` and every `shared/actions/*Action.svelte` wrapper take the same
`variant`/`size`/`shape`/`outline` props and forward them here.

### Sign-in interrupt

An action that needs an account takes `requiresAuth` on `Button` or `Action` (a string names
the intent, e.g. `requiresAuth="RSVP to {title}"`). Where the layout provides the viewer's state —
`SignedInProvider`, mounted by the public layout — a signed-out viewer gets a link to `/login` that
returns to this page; signed in, it is the ordinary control. A `Form` whose remote answers 401 takes
the same route on its own, as does an `Action` whose callback throws one, so a session that lapsed
mid-page needs no per-action code.

Build any other sign-in link with `signInHref()` from `#lib/utils/sign-in.js` rather than by hand: it
accepts only a same-origin return path, and `/login` re-validates whatever arrives. The return is
where the visitor taps again — nothing is replayed and nothing writes on the way back. That covers
server redirects too: `redirect(302, signInHref({ returnTo: here(url) }))`. #1999.

## SubmitButton

Status-aware submit button that reads from `FormContext`. Shows spinner while pending, checkmark on success, X on error.

```svelte
<SubmitButton
	label="Save"
	successLabel="Saved"
	errorLabel="Error"
	variant="primary"
	disabled={!isValid}
	shortcut="mod+s"
/>
```

Place inside a `<Form>`. `variant` sets the idle colour; the success/error flash overrides it while
it lasts, so a destructive `variant="error"` submit still reads as success once it lands.

Every `SubmitButton` names its action: `label` or children is required, and there is no default
text. "Save" fits an edit form; a submit that sends, books or withdraws says so (#2804, #2839).

Children replace `label` as the idle and pending text: `<SubmitButton>Send</SubmitButton>`. Every
`Form` component either renders the children it is given or refuses them in its props type;
`Form/children.svelte.spec.ts` checks each export. A submit that deletes or withdraws something
goes through an `Action` with `confirm` instead, so it asks first.

For standalone async actions outside a form — and for anything needing a confirmation step or a
form modal — use `Action`.

## Action

A single component that handles four patterns depending on its props: direct async action, confirmation dialog, callback modal, or form modal. Detects the mode from the `action` prop and presence of `body`/`confirm`.

**Labels and modal titles are definite**: a verb and its object ("Log hours", "New suggestion",
"Ask an act"), never "someone", "something" or "anyone". The form inside says who or what.
`custom/definite-action-labels` enforces it on literal labels.
Every title and label is scored against [writing.md](writing.md).

### Direct action

Runs an async callback on click. Same behavior as `AsyncButton`.

```svelte
<Action action={() => archive(item.id)} label="Archive" successToast="Archived" size="sm" />
```

### With confirmation

When `confirm` is set (and no `body`), an alert dialog is shown before firing the callback:

```svelte
<Action
	action={() => deleteItem(item.id)}
	label="Delete"
	variant="error"
	size="sm"
	confirm="This will permanently delete the item. Are you sure?"
	successToast="Deleted"
/>
```

### Callback modal

When `action` is a callback and `body` is provided, clicking the button opens a modal with custom content and a submit button that calls the callback. Use this for create flows backed by `command()` or any async function that needs user input first.

```svelte
<Action
	action={() => createAudience({ name, slug, description })}
	label="New Audience"
	modalTitle="Create Audience"
	canSubmit={!!name.trim()}
	successToast="Created"
	onsuccess={(result) => goto(`/staff/marketing/audiences/${result.id}`)}
>
	{#snippet body({ close })}
		<FormField name="name" label="Name" type="text" bind:value={name} />
		<FormField name="slug" label="Slug" type="text" bind:value={slug} />
	{/snippet}
</Action>
```

The body snippet receives `{ close }` so the parent can programmatically close the modal if needed. The `canSubmit` prop gates the submit button.

### Form modal

When `action` is a `RemoteForm` (from a `form()` remote), clicking the button opens a modal with a `<Form>` wrapper. Provide the fields via the **`form`** snippet. The modal includes a built-in `SubmitButton` and closes on success.

> **Use `form`, not `body`, whenever `action` is a RemoteForm.** `Action` checks
> `{#if body}` _before_ the RemoteForm branch, so a `body` snippet renders your
> fields bare — no `<Form>` wrapper, no submit button, nothing posts. `body` is
> for the callback-modal mode only.

```svelte
<Action action={updateItem} label="Edit" size="sm" modalTitle="Edit Item" successToast="Updated">
	{#snippet form()}
		<FormField name="name" type="text" value={item.name} />
		<FormField name="description" type="textarea" value={item.description} />
	{/snippet}
</Action>
```

For `.for()` instances (per-row actions in a list). The row id has to travel with the submission, so include it as a hidden input matching the schema's field name:

```svelte
{#each items as item (item.id)}
	<Action action={updateItem.for(item.id)} label="Edit" modalTitle="Edit {item.name}" ...>
		{#snippet form()}
			<input type="hidden" name="id" value={item.id} />
			<FormField name="name" type="text" value={item.name} />
		{/snippet}
	</Action>
{/each}
```

### Mode detection

| `action` type | `body`  | `form`  | `confirm` | Mode                                |
| ------------- | ------- | ------- | --------- | ----------------------------------- |
| callback      | —       | —       | —         | Direct action                       |
| callback      | —       | —       | string    | Confirmation dialog                 |
| callback      | snippet | —       | —         | Callback modal                      |
| RemoteForm    | —       | snippet | —         | Form modal                          |
| RemoteForm    | snippet | —       | —         | ⚠️ broken — fields render unwrapped |

### Props

- `action` — async callback `() => Promise<any>` or a `RemoteForm` from `form()`
- `label` — button text (also used as default submit label in modals)
- `icon` — optional icon snippet on the trigger button
- `confirm` — string message for the confirmation dialog (callback mode, no body)
- `modalTitle` — title for the modal (callback modal and form modal modes)
- `body` — snippet rendered inside the modal, as-is. **Callback-modal mode only** — it takes precedence over the RemoteForm branch, so passing it alongside a RemoteForm action silently breaks the form.
- `form` — snippet rendered inside the `<Form>` wrapper in form-modal mode. Receives `{ close }`.
  The `<Form>` is keyed on `action`, so a different remote form remounts its steps and fields.
- `lead` — snippet above the `<Form>` and outside it, in form-modal mode. For a choice that picks
  which remote form the dialog submits, such as **For** on `BookingDialog`: outside the form it
  posts nothing, and kit refuses a name the remote did not hand out.
- `submitLabel` — override the submit button label in the modal (defaults to `label`)
- `submitVariant` — colour of the modal's submit button (defaults to the trigger's `variant`)
- `canSubmit` — boolean that gates the submit button in callback modal mode (default `true`). Ignored in form-modal mode where Zod handles validation.
- `maxWidth` — modal width class (default `'max-w-lg'`)
- `successToast` / `errorToast` — toast messages
- `onsuccess` / `onfailure` — callbacks
- `updates` — form-modal mode only: passed to `Form` (see its `updates`). An override that
  unmounts the `Action` itself also closes its dialog, so a form whose server issues render under
  a field keeps the dialog until the server answers.
- `variant` / `size` / `shape` / `outline` — forwarded to `Button`; `variant` defaults to `primary`
- `class` — escape hatch, forwarded to `Button`
- `disabled` — disables the trigger button

## StatusBadge

Renders a daisyUI badge colored by status string. Handles underscore-to-space conversion automatically.

```svelte
<StatusBadge status={reservation.status} />
<!-- renders: <span class="badge badge-warning">scheduled</span> -->
```

With `label` it is a labelled badge. Adding `responsive` keeps the label at the `col-extra` tier
(48rem container) and up and shows the glyph alone below it. A focused link in an enclosing
`group/row` opens the glyph's tooltip, so put `group/row` on the `<tr>`. The staff reservations table
uses it.

Built-in variants: `scheduled` (warning), `confirmed` (info), `completed` (success), `no_show` (error), `cancelled` (ghost), `active` (success), `pending` (warning), `error` (error). Unknown statuses fall back to `badge-ghost`.

## Alert

DaisyUI alert banner for inline messages, errors, and warnings. Not to be confused with Bits UI's AlertDialog (which is used inside the `Action` component for confirmation dialogs).

```svelte
<!-- Simple message -->
<Alert type="success">You've been subscribed!</Alert>

<!-- Inline error -->
<Alert type="error" class="text-sm">{errorMsg}</Alert>

<!-- With action button -->
<Alert type="warning">
	Member not found.
	{#snippet action()}
		<a href="/member/directory" class="btn btn-sm">Back to directory</a>
	{/snippet}
</Alert>

<!-- As a link -->
<Alert type="info" href="/member/bands" class="shadow-sm">
	You have 3 pending band invitations.
</Alert>

<!-- With retry (used by layout boundary) -->
<Alert type="error" {reset}>Failed to load: {String(error)}</Alert>
```

Props: `type` (`info`, `warning`, `error`, `success`), `href` (renders as `<a>` instead of `<div>`), `reset` (adds a Retry button), `action` (snippet for custom action content), `class`.

## Entity tiers — chip / row / card / detail

Four ways to show one record, in `$lib/components/ui/entity/`. Every reference to a record in
the staff and member panels should be one of them.

| Tier   | Component                                 | Use                                                                      |
| ------ | ----------------------------------------- | ------------------------------------------------------------------------ |
| chip   | `EntityChip`                              | mentioning a record mid-sentence, in a `Fact`, or in a column of its own |
| row    | `EntityIdentity`                          | `size="sm"` is the table primary cell, `md` a list row                   |
| card   | `EntityCard`                              | one record as a card — a related record, or a row in a card list         |
| detail | `PageHeader` + a meta row + `RelatedList` | see below — **not** an identity strip                                    |

All of them take a single `ref: EntityRef` (`#lib/types/entity.js`) and nothing about presentation.

**The card tier covers list cards too** (#1035). It was documented as "a
related record on someone else's detail page" and used on one route, while
~15 pages hand-rolled `Card`/`CardBody` to draw the same thing — and those
re-implementations drifted into real defects: a poster hidden when absent so
the grid went ragged (#1047), an identity hand-written two sections below one
that used `EntityIdentity` (#1050), a title fallback recomputed in different
words from the one the query already returned (#1042). The card a list draws
and the card a detail page draws are one object; a page that needs `EntityCard`
and does not use it is the defect, not the exception.

What that costs is a `ref` on the query. `eventRefColumns`/`toEventRef` and
`toReservationRef` already exist; several list queries simply do not project
one yet, and adding it is the work.

`EntityIdentity` covers three of the four tiers because a table cell, a list row and the strip at
the top of a record's own page are one object at three scales:

| Size | Media                      | Title     | Status             | Links |
| ---- | -------------------------- | --------- | ------------------ | ----- |
| `sm` | none, or `avatar` for 24px | plain     | only with `avatar` | yes   |
| `md` | 40px avatar/glyph tile     | plain     | rides the media    | yes   |
| `lg` | 64px avatar/glyph tile     | `text-lg` | rides the media    | no    |

`sm` is the only structurally different one: it renders the anchor and subline as **two sibling
roots with no wrapper**, because that is what `cell-primary` needs. The other two are a flex row.

That is also why a bare `sm` cell draws **no status at all**, and passing `status` without `avatar`
is silently a no-op: a status element would have to be a third sibling, and the wrapper needed to
place it is the one thing this mode cannot have. A cell that must show status has two options —
keep the status in its own `w-px` column, which is what ~30 staff tables already do, or pass
`avatar` and let it ride the 24px avatar or glyph tile like every other size.
`EntityIdentity.svelte.spec.ts` pins both.

`lg` does not link by default and takes `email`/`phone` for its subline. It is for a **related**
record shown large on someone else's page — the member at the top of `staff/reservations/[id]`,
say — **not** for the record the page is about. See "The detail tier" below; that distinction is
#1063. `heading` puts the name in a heading element, for a card whose title is the record; leave it
off in lists, since fifty headings in a table are not an outline.

#### The detail tier

A record's own page is `PageHeader` with a `{#snippet leading()}` for the avatar, a meta row of
contact or identity facts beneath it, then `InfoCard` sections with `DefinitionList`/`Fact` grids,
and `RelatedList` for related records.

`staff/users/[id]` is the reference — 35 `Fact`s and 22 `RelatedList`s across its `panels/`, and
not one box whose body is a single sentence. It is also where `RelatedList` was promoted from. The
comment at `staff/users/[id]/+page.svelte:121-124` states the rule this section is generalising:

> One identity block, not two. The avatar rides in the header rather than in a strip below it,
> because the strip's only reason to restate the name was to have something to put beside the
> picture.

Three things follow:

- **One sentence is never a card.** A box with a border, a title and a single paragraph inside is
  chrome charging rent — it becomes a line in the fact grid or a note under the header (#1078).
- **Don't hand-roll the fact grid.** `<dl class="grid …" style="grid-template-columns: auto 1fr">`
  with `opacity-60` labels is `DefinitionList` + `Fact`, retyped. Fifteen detail pages did this
  (#1079).
- **A detail page is a superset of its row.** Every fact, badge and action the row carried is on
  the page, the detail query reuses the list query's ref and label helpers, and a status that is a
  tinted rail on the row is not a plain sentence here (#1064).
- **A record's tasks are `RelatedTasks`** (`$lib/components/task/`), given `subject={{ type, id }}`.
  How each type finds its tasks is `src/lib/server/task/related-tasks.ts`, one resolver per type;
  a page does not write its own task list (#2630). The card's View all opens `/staff/tasks?about=`.
- **A record's shifts are `RelatedShifts`** (`$lib/components/volunteer/`), the same subject and
  relations joined to `volunteer_shift`. Its rows are Volunteering's `ShiftRow` in compact form;
  View all opens `/staff/volunteering?about=`. A page adds its own controls through `actions`.
- **On a member page, both cards take `member`** and read `member-related.remote.ts`: the
  viewer's own tasks, and the board's open shifts with Sign up. Each card is left off when empty.
  Only the group and event pages use it (#2630). Not the staff remotes on member pages, because
  their guards are capabilities a plain member does not hold. Not every task on the record listed
  read-only, because members could read staff work they have no part in (#2630).

It was briefly split into `EntityRow` plus an `EntityHeader`. Two implementations meant two places
for the avatar convention, the subtype glyph and the status rule to drift apart — and one had
already drifted before they were merged.

`EntityCard` composes it rather than redrawing it, and owns only what is genuinely card-shaped: the
full-bleed portrait poster, its ring, and the facts/actions structure. Its actions are slot 3 of
"Card grammar", drawn by `CardActions`.

**Scope: the panels only.** The public site and the directory profiles keep their own art-directed
set (`PosterCard`, `VinylCard`, `IdCard`, `GigList`, `directory/profile/*`). That line cuts across
`member/` too: `member/events/**` and `member/directory/**` are art-directed routes. Don't
"consistency-fix" one into the other — they optimise for different things.

### A detail page is a superset of its row

Whatever a record's row shows, its own page shows too — the same facts, the same labels, the same
actions, and then more. A row is a preview of a page, so a fact that survives the trip _down_ to a
`cell-primary` and is then missing from the page it links to is always a bug.

This is easy to get wrong because the two are written apart and nothing compares them. The usual
mechanism is that **the list service computes the presentation and the detail service does not**:

```ts
// recurring-series-service.ts — listAll(), :468
booker: toBookerRef(…),
frequencyLabel: describeFrequency(r.rrule),

// recurring-series-service.ts — get(), :251  …neither. Same file.
```

The page then renders what it was given, so the row says "Every Tuesday" and links to a page saying
`FREQ=WEEKLY;BYDAY=TU`.

Three rules:

- **Project the ref in both queries.** A row rendering an `EntityChip` and a page rendering a bare
  `<a>` for the same person is the commonest form of this, and usually needs only
  `memberRefColumns()` adding to the detail select.
- **A row action is a page action.** If the row can cancel, confirm or pay, the page can too. The
  row is the shortcut; the page is not allowed to be the long way round to less.
- **Status is a fact, not a control.** Rendering a status only inside an edit form means reading it
  costs opening a form and cancelling out of it.

The audit in `docs/reports/card-surface-inventory.md` found twelve pages breaking this, which is
what the rule is for. #1064 tracks the rest.

### Refs come from the query, not the page

`src/lib/server/entity/refs.ts` projects a record into its ref: `memberRefColumns()` drops into a
drizzle `.select()` under one key and `toMemberRef()` maps the row back out.

```ts
.select({ id: reservation.id, member: memberRefColumns() })
// …
rows.map((r) => ({ ...r, member: toMemberRef(r.member) }));
```

That is where the admin/staff/sustaining precedence lives, and it is why it is now applied once
rather than at each call site — three staff queries used to read the role and not the subscription,
so their sustaining members drew as ordinary ones.

Two rules:

- **A ref may only use columns from joins the query already makes.** One that would need a new join
  gets a `null` image, not a query per row.
- **Keep it out of module scope.** `memberRefColumns()` reaches `subscription-service`, which cycles
  back through `payment-service`; a `const baseSelect = {…}` evaluated at import time throws
  `Cannot access '__vite_ssr_import_2__' before initialization`. Make the select object a function.

The correlated helpers (`primaryRoleFor`, `isSustainingMemberSql`) take any user id column, so
`memberRefColumns(alias(user, 'approver'))` correlates to the alias — that is what lets one query
project two different people. `refs.spec.ts` pins the rendered SQL, which is the only thing that
catches a subquery binding to the wrong table.

### Links are derived, never passed

No component takes an `href`. `entityHref(ref, viewer)` picks the one canonical page for this
record _and this viewer_: **stay in the panel you are already in, otherwise take the richest page
they are entitled to** (staff → band → member → public). A staff user who is also in a band, clicking
that band from inside its own panel, gets `/band/[slug]` rather than the staff record.

`null` — no reachable page — is normal, not a failure: the components render unlinked but still
visible, so a list keeps its length and a sentence keeps its subject.

The viewer comes from `<EntityViewer panel=… >`, mounted once per panel layout. It is a separate
synchronous component because the layouts already `await`, and context must be set during init.
With no provider the viewer is anonymous, so links degrade to public routes — the harmless
direction.

This is display logic, not authorization. Remote functions remain the security boundary, so a
mis-derived link is a 403, never a leak.

### Everything visual is exception-only

The same rule three times over, and it is the thing to preserve when extending any of this:

- **Subtypes** — a glyph marks a member as `sustaining`, a listing as `community`, a booking as a
  band's. The ordinary case (`member`, `cmc`, `user`) is deliberately absent from the registry and
  gets no marker.
- **Status** — `ordinaryStatuses` covers the expected resting states (all of `StatusBadge`'s success
  tone, plus `confirmed` and `valid`). Only the rest are drawn at all.
- **Identity vs qualifier** — `entityIcon()` is what kind of record this is, used where the glyph
  stands alone (a chip's leading icon, a card's no-image fallback). `entityGlyph()` is which variant,
  used only beside a name that already says what the record is.

A marker on every row marks nothing, and the record that actually needs attention stops standing
out — which is the only reason the marker exists.

### Status rides the media

One treatment, so the same record does not report its state one way in a list and another on a card.
Where there is media — an avatar, a glyph tile, a poster — a noteworthy status draws a **ring in its
tone plus the glyph in the corner**. Status becomes its own element only where there is nothing to
ride: the labelled badge at `lg` with no media, and a tinted trailing region on a chip.

Where there is no media _and_ no room for an element — the bare `sm` cell — there is no status.
Give it an `avatar` if it needs one; see the size table above.

Ring, fill, border and hover-border all come from one `statusTone` record keyed by `StatusBadge`'s
own `variants[...].color`, so a chip cannot end up with an error region and a neutral outline. Tone
classes are literal strings — Tailwind emits only what it can see in source, so a computed
`text-` → `ring-` swap produces no CSS at all.

### Chip previews

`EntityChip` shows the record's `md` identity on hover, on keyboard focus, or on first tap, built on
bits-ui's `LinkPreview`. On a coarse pointer the first tap opens the preview instead of following the
link, so the preview carries an arrow button — without it a phone could reach the preview and never
the record. Pass `preview={false}` where the surroundings already show the same thing.

Note that bits-ui's trigger sets `role="button"`, which is dropped for the anchor: a link that
navigates must not be announced as a button.

### Registry

Per-type facts live in `entity/registry.ts` (glyph, avatar shape, subtypes) `#lib/config.js`
(`entityTypes`) and `#lib/terms.js` (`entityLabels`, from the message catalog). Components must not branch on `ref.type`; a branch means the
registry is missing a field. `registry.spec.ts` enforces coverage: every type drawn and named, no
stale keys, identity glyphs unique across the registry, subtype glyphs unique within a type, every
flag entity type mapped, and no success-toned status escaping `ordinaryStatuses`.

### Things that will bite

- **`truncate` does nothing on `<h1>`–`<h6>` or `<p>`.** `layout.css` sets `text-wrap: balance` and
  `pretty` on them _unlayered_, and unlayered CSS beats every `@layer`, so `overflow` and `ellipsis`
  apply but `white-space: nowrap` does not. Put the `truncate` on an inner `<span>`, or use a `<div>`.
- **`EntityIdentity` at `sm` renders two sibling roots with no wrapper.** `cell-primary` is
  `width:100%; max-width:0`, and truncation only resolves when the anchor is a direct block child.
  Wrapping it silently un-truncates every list in the app; `EntityIdentity.svelte.spec.ts` pins it.
- **A card's actions go in `CardActions`** (`$lib/components/ui/Card/`). It draws every button in it
  full width at 44px whatever `size` the caller passed, so an `xs` button there is still 44px.

## BookerTypeIcon

Maps a `bookerType` string to the appropriate icon (user or event).

```svelte
<BookerTypeIcon type={reservation.bookerType} size={16} class="text-base-100" />
```

Change the icon mapping here when the icon set changes.

## TabBar

Tab navigation supporting both URL-driven (links) and client-state (buttons) modes.

```svelte
<!-- URL-driven -->
<TabBar
	tabs={[
		{ key: 'upcoming', label: 'Upcoming', badge: 12, href: '/reservations?tab=upcoming' },
		{ key: 'all', label: 'All', badge: 50, href: '/reservations?tab=all' }
	]}
	active={data.tab}
/>

<!-- Client-state -->
<TabBar
	tabs={[
		{ key: 'upcoming', label: 'Upcoming' },
		{ key: 'past', label: 'Past' }
	]}
	active={activeTab}
	onchange={(key) => (activeTab = key)}
/>
```

Tabs with `href` render as `<a>` tags; without, they render as `<button>` tags and call `onchange`.

Tabs that choose what the whole page shows go in the `PageHeader`'s action slot, above anything
that depends on the chosen tab; that tab's own actions go down with its content, in `FilterBar`'s
`actions` (`/staff/moderation/*`), or `Roster`'s `toolbar`, which passes through to it (`/staff/members/*`).
An action that is the same on every tab stays in the header (`/staff/reservations`).

Two ways to survive a bar that outgrows its space. `collapse` folds the set into a dropdown below
`md` — for bars that outrun a phone. `dense` shrinks every tab but the active one to its `icon`,
keeping the counts visible — for bars in a narrow _pane_, where the viewport is wide and `collapse`
therefore never fires:

```svelte
<TabBar
	dense
	tabs={[
		{ key: 'open', label: 'Open', badge: 4, icon: IconInbox },
		{ key: 'resolved', label: 'Resolved', badge: 11, icon: IconInboxOff }
	]}
	active={view}
	onchange={(key) => (view = key)}
/>
```

An icon-only tab takes its accessible name from an `aria-label` carrying the label and the count;
the active tab keeps its word and its own text. A tab with no `icon` is unaffected.

## CopyableId

Truncated ID display with a clipboard copy button. Useful for Stripe IDs, record IDs, etc.

```svelte
<CopyableId value={record.stripePaymentRecordId} label="Stripe record" />
```

IDs longer than 16 characters are automatically truncated to `first10...last4`.

## RecordNav

Prev/next navigation arrows with keyboard shortcuts (← →). Includes `<svelte:window>` listener.

```svelte
<RecordNav
	prevHref={data.prevId ? `/staff/reservations/${data.prevId}` : undefined}
	nextHref={data.nextId ? `/staff/reservations/${data.nextId}` : undefined}
	endLabel="Last of the day"
/>
```

When `nextHref` is absent, shows `endLabel` (if provided) or a disabled button.

## Section dashboards

**A section's root page answers "what needs me today". Its children are the tables.**

The default for a staff section root is a filtered table of its main entity, and for most
sections that is right — the entity _is_ the work. It stops being right as soon as a
section's work is spread across several tables, because then no page holds it: the
coordinator's version of "what needs me" lives one row in each of five places, and finding
it means already knowing where to look.

One section does it the other way and should be copied rather than re-derived:

- **`/staff/instructors`** — one query, three cards, and Applications first, with the
  reason in the source: _"the only rows on this page waiting on staff. Everything below is
  either settled or waiting on the member."_

Volunteering had one too, until #2379 folded it into the Schedule: when every card's rows are
already rows of one table, the cards become that table's filters, each with a count, and the
cards about people become counts that link to the page holding them.

The rules, so the next one does not have to re-invent them:

1. **One load-bearing query for the page**, per `custom/no-concurrent-remote-queries`. The
   cards take props; they do not each own a query. A card that needs its own key — a
   paginated list, something keyed by a date — is a sign it belongs on a page instead.
2. **Order by who is being waited on.** Waiting on staff first, waiting on a member second,
   settled not at all. Not by importance, which nobody agrees on, and not by entity.
3. **Hide a card when it is empty.** An empty dashboard is the correct rendering of a clear
   queue, and it is what makes a card on screen mean something. Give the whole page a real
   empty state so "nothing waiting" and "this page is broken" cannot look the same.
4. **Put the action on the row**, in an `Action` modal. Navigating away to finish a task is
   the thing the dashboard exists to remove.
5. **End every card with a link to the table it summarises.** The dashboard is a summary,
   never a replacement — the moment it grows a filter bar or pagination it has become the
   table, and the table is still there.

The nav row keeps its own `href` alongside its children: `Nav.Collapsible` treats the
parent as clickable and holds the group open while you are on it, so the dashboard is one
click from anywhere and each table is one click from the dashboard.

## Sidebar and panel navigation

`AppShell` → `Sidebar` → `<ul class="menu">` → the `Nav.*` primitives from
`$lib/components/layout/Nav/`. Three components: `Nav.Item` (a row), `Nav.Collapsible` (a row with
children, held open by the URL), `Nav.Group` (a titled section).

**Every panel's rows are data — add features there, not in the template.** `staff/nav-items/`
(one file per section, assembled by `staff/nav-items.ts`), `member/nav-items.ts`, `band/[slug]/nav-items.ts`. Each layout holds only a `key → Icon` map and, if
it has badges, a `badgeKey → count` map, which is what makes a renamed field on the layout query a
type error instead of a badge that quietly stops. Anything conditional — a feature flag, a role —
belongs in the data module, where a spec can assert it; `band/[slug]/nav-items.ts` records that
gating expressed as nested `{#if}`s was silently wrong twice.

**A staff row sits with what owns its work.** Volunteering pairs existing work with volunteers
from the roster. A surface that defines or generates work (recurring work, project templates)
sits with the module that owns that work, not under Volunteering (#1796).

The panel switcher's tabs come from `#lib/components/layout/panel-tabs.js`, not hand-built per
layout.

```svelte
<Nav.Group title={section.title} collapsible persistKey={section.key} containsActive={…}>
	<Nav.Item href={item.href} label={item.label} badge={…} active={activeKey === item.key} />
</Nav.Group>
```

**Active state.** `Nav.Item` matches the pathname exactly on its own, which lights no row at all on
a detail page. Pass `active` to override it. The rule lives once, in
`#lib/components/layout/Nav/active-nav.js`: `activeNavKey(items, pathname)` picks the item with the
longest matching href, and each panel wraps it (`activeNavKey`, `activeMemberNavKey`,
`activeBandNavKey`). Two details it encodes — match on `path === href || path.startsWith(href + '/')`,
because a bare `startsWith` lets `/staff/members` claim `/staff/membersomething`; and skip any row whose
href does not start with `/`, because a band's "View Live Site" is filled in by the layout and an
empty href is a prefix of everything.

A page that resolves to the panel root lights Dashboard, which is the signal that it has no home in
the nav. `member/nav-items.spec.ts` asserts against that with a commented exemption list — that is
how you find a surface that shipped without a way in.

**The band panel** (`band/[slug]/nav-items.ts`, #3127) groups its rows the way the staff nav does:
Dashboard on top; Schedule (Reservations, Events), Band (Members, Messages), Profile (Profile,
Press kit, Page editor), Stage (Tech rider, Packing list) and Music (Releases,
Payouts, behind `bandAudio`); Subscription and Settings at the foot. A section the viewer can see no
row of is dropped. `nav-items.spec.ts` places every row in exactly one zone for every role.

- Messages is one row for the band chat and its enquiries, badged with this band's open, unread
  chat threads plus, for owners and admins, its open, unread enquiries. Not a separate Enquiries
  row, because both lists are one page and a second row would be a second link to it (#3136).
- Every active member reads Profile and Press kit; only owners and admins edit. The read
  queries take `member` and return `canEdit`; every write remote and upload route keeps `admin`, and
  the page disables the form for anyone else (`band-profile-access.spec.ts`). Not owner/admin-only
  rows, because every member hands out the band's address and answers for its profile (#3127). The
  address and QR card are on the profile page.
- A new band sees every row at full weight. Not dimmed or collapsed for a band of one, because the
  rows a new band needs should look like the rest (#3127).
- The dashboard is one query, `getBandDashboard`, and a to-do list: pending actions, then upcoming
  reservations and events together, then a four-step setup checklist, then the press kit progress
  once setup is done (#3128). Setup's invite step is done once an invite is sent or once a
  one-person project dismisses it (`group.invite_step_dismissed_at`).

**Collapsible groups.** `collapsible` turns the title into a disclosure `<button>`; `persistKey`
remembers the choice, namespaced by `persistScope` (default `staff`). Groups always render open on
the server and on the first client paint — the stored state is read in `onMount` — because a
collapsed group is `display: none`, and e2e selects staff nav links by role. Storage holds the
_collapsed_ set, so a group added later defaults open with no migration. Navigating into a collapsed
group opens it and keeps it open. A collapsed group shows its `badge` on the header; the staff
layout passes `sectionBadge(section, badges)`, the sum of its rows' counts, so Inbox's unread count
stays visible under a collapsed Outreach.

**Starred rows.** `Nav.Item` and `Nav.Collapsible` take `starred` and `onstar`; passing `onstar`
adds a star toggle over the end of the row, shown on hover or focus. `nav-stars.ts` stores the keys
per device under `cmc:nav-starred:<scope>`, and `resolveStarred(keys, items)` turns them into rows
in nav order. Resolve against the tree _after_ capability filtering, so a star on a hidden or
renamed row drops silently. The staff layout reads storage in `onMount`, as collapse state does,
and renders the rows in a plain `Nav.Group title="Starred"` above the top rows. They also stay in
their home sections. The button is named "Star" alone, with the row label as its description:
Playwright matches names by substring, and "Star Credits" would answer `{ name: 'Edit' }`.

Group titles are buttons, not headings, deliberately: `getByRole('heading', …)` is how pages assert
their own titles, and a sidebar full of headings collides with that.

**daisyUI facts this depends on**, each of which will otherwise be rediscovered the hard way:

- `.menu` is `flex-flow: column wrap`. Constrain its height without `flex-nowrap` and the rows wrap
  into a second column past the sidebar's edge, clipped and unreachable rather than scrolling.
- A flex child needs `min-h-0` to scroll at all; `overflow-y-auto` alone does nothing, because
  `min-height: auto` keeps the item at content size.
- `.menu :where(li ul)` indents and draws a guide rule, so a collapsible group cancels it with
  `ms-0 ps-0 before:content-none`. `NavGroup`'s plain branch renders a bare `<ul>` sibling with no
  `<li>` wrapper for exactly this reason — do not "fix" it.
- `.menu-title` on a `<button>` gets the header look for free, and `.menu-dropdown-toggle` supplies
  the chevron; neither gets daisyUI's hover treatment, so `NavGroup` adds its own.

## Card

The panel surface. `Card` + `CardBody` + `CardTitle`, from
`$lib/components/ui/Card/`. Most sections want `InfoCard` (below) instead — reach for these
directly only when the section has no title, or when the body needs a non-default layout.

```svelte
<Card>
	<CardBody>
		<CardTitle>Schedule</CardTitle>
		…
	</CardBody>
</Card>

<Card bordered>
	<!-- border instead of shadow, for a nested card -->
	<CardBody row>…</CardBody>
	<!-- label left, control right -->
</Card>
```

- `Card` — `tone` (`base-100` default, `base-200`, `base-300`), `bordered`. The shadow is not
  optional and not configurable: `shadow` and `shadow-sm` were both in circulation, and this is
  where that got settled.
- `CardBody` — `padding` (`md` default, `sm`), `row` (label/control row instead of a column),
  `center`.
- `CardTitle` — `size` (`sm`, `base`, `lg`; omit for daisyUI's own), `level` (`2`/`3`/`4`, default
  `3`). **`level` is the page outline, `size` is how loud it looks** — pick `level` from where the
  card sits under `PageHeader`'s `<h1>`, never from how big you want the text.

Not everything with a `card` class should become one: a clickable card is an `<a>`, a list card is
an `<li>`, and tinted one-offs (`bg-warning/10 border-warning/40`) stay hand-written.

## InfoCard

Titled card — the default section on a detail page. Thin composition over `Card`/`CardBody`/`CardTitle`.

```svelte
<InfoCard title="Payment">
	<p class="text-2xl font-medium">$24.00</p>
</InfoCard>
```

Pass extra classes on the outer card via `class`:

```svelte
<InfoCard title="Cancelled" class="border-l-4 border-error">
	<p>Reason: scheduling conflict</p>
</InfoCard>
```

`state` puts what the section amounts to after the title — a count, "1 of 4 unfilled", "Not
written" — so a page of sections can be scanned without reading them. A console section always
passes it (see "Consoles"), and `scripts/console-section-state.spec.ts` holds both consoles to
that. `action` puts a control beside the title; `header` replaces the whole heading, so it takes
no `state` and shows its own.

```svelte
<InfoCard title="Recap" state={text ? 'Published' : 'Not written'}>…</InfoCard>
```

## DefinitionList / Fact

The label/value grid on staff detail pages. Replaces the hand-written
`<dl class="grid gap-x-4 gap-y-2 text-sm" style="grid-template-columns: auto 1fr;">`
that was copy-pasted into nine files.

```svelte
import DefinitionList from '#lib/components/ui/DefinitionList/DefinitionList.svelte'; import Fact
from '#lib/components/ui/DefinitionList/Fact.svelte';

<DefinitionList>
	<Fact label="Status"><StatusBadge status={item.status} /></Fact>
	<Fact label="ID" mono>{item.id}</Fact>
	<Fact label="Category" value={item.category.name} />
	{#if item.notes}
		<Fact label="Notes" wrap>{item.notes}</Fact>
	{/if}
</DefinitionList>
```

`Fact` props:

- `label` — the `<dt>` text.
- `value` — plain-text `<dd>`. Ignored when children are supplied.
- `mono` — `font-mono text-xs`, for IDs and provider record keys.
- `wrap` — `whitespace-pre-wrap`, for free-text notes.
- `class` — extra classes on the `<dd>`.

`DefinitionList` takes `layout="strip"` for a folded card's facts: label above value, one fact per
column, still bare `<dt>`/`<dd>` children.

**`Fact` renders a bare `<dt>` + `<dd>` with no wrapper, and it must stay that
way.** The two columns are a CSS grid declared on the `<dl>`, which only aligns
when the `<dt>`s and `<dd>`s are direct children of it. Wrapping them in a
`<div>` collapses every detail page's label gutter, and nothing throws —
`DefinitionList.svelte.spec.ts` asserts the structure for exactly that reason.

Use a `class` prop rather than a `class:` directive for conditional styling:
`class:` directives do not forward from a component to its inner element.

Not every `<dl>` belongs here — `member/equipment/loans` puts icons and tooltips
in its `<dt>`s, which `Fact`'s string `label` deliberately doesn't support.

## DayTimeline

Horizontal bar showing a day's reservations from 9am–10pm. Highlights one "current" slot in primary and shows others in secondary.

```svelte
<DayTimeline
	current={{ id: 'abc', startsAt: '...', endsAt: '...', bookerType: 'user' }}
	others={[
		{
			id: 'def',
			startsAt: '...',
			endsAt: '...',
			bookerType: 'event_listing',
			label: 'Band Practice',
			href: '/staff/reservations/def'
		}
	]}
/>
```

The `others` array is optional. Each slot's `href` makes it clickable; `label` shows on hover.

## ActivityFeed

Every staff history card — a record's audit entries, and any other per-record log merged with
them — is `ActivityFeedCard` from `#lib/components/ui/ActivityFeed/index.js`. Do not hand-build another
"summary / actor · time" row.

```svelte
<ActivityFeedCard
	title="History"
	query={(limit) => getUserHistory(limit ? { userId: id, limit } : { userId: id })}
	toRow={feedItemRow}
	empty={{ title: 'No recorded changes' }}
/>
```

- The query returns a `FeedPage` (`#lib/types/activity.js`): newest first, `hasMore` exact. On the
  server, `listAuditEntriesForSubject` is the one audit read, and `mergeFeed` combines it with
  another source's rows. The first page is read with no `limit` so a write can refresh it.
- The card loads behind its own `pending` boundary, beside the page's one load-bearing query.
- `toRow` maps an item to `{ summary, actor, href, context }`; a `trailing` snippet carries a
  source's own figure at the row's end. A row from an earlier venue year shows its year.

### The dashboard's own tasks

**Your tasks** heads `/staff` (#2768) and `/member/volunteer`: open tasks assigned to the viewer
and not marked done by them, plus unassigned tasks tagged for a position they hold or of a
committee they sit on whose tagged position is vacant (#2990). Both lists filter
on `waitingOn` in `src/lib/server/task/can-act.ts`, the list form of `canActOnTask` (#2989), so a
row is always one its remotes accept. Overdue first, then by date. A row opens the record its
`work_order_link` names when the viewer can open it, else the staff task page, else
`/member/volunteer/tasks/[id]`. It comes from `getStaffDashboard` like every other section, with
no section gate, and is hidden when empty. A source that should reach staff as work opens a task, and the
dashboard alert list for it is retired once it does (low stock, #2756).

### The dashboard review feed

Everything waiting on a staff decision is one `ActivityFeed` on `/staff`, read oldest first from
the registry in `src/lib/server/review/review-registry.ts` (#2623). A new kind of review is a
registry entry, not a page section or a nav badge.

- Not a badge per queue in the nav, because staff would have to add the counts up (#2623).
- Not a review page apart from the dashboard, because the dashboard is the page staff open
  first (#2623).
- Not a decision endpoint of the feed's own, because a second guard and a second service call
  could drift from the kind's page (#2623).

- **One query.** The feed, its counts and the filter chips come from `getStaffDashboard`; the
  Dashboard nav badge is `countReviewFeed`, so the two cannot disagree. Chips appear only for kinds
  with something waiting, and the filter is `?review=<kind>` in the URL.
- **A row links to the page where the kind is decided** through `entityHref`.
- **A row decides in place** when its kind is in `rowDecisions` (`#lib/types/review.js`). Each
  decision binds, in `src/routes/staff/review-decisions.ts`, to the remote form the kind's own page
  submits, so the guard and the service are that page's. The binding's type requires an entry for
  every declared decision. A refusal is named `return` where the record goes back to be edited and
  resubmitted (tips, volunteer hours) and `decline` where it is final; the row uses the same word
  as the kind's own page. A form that refuses without a written reason is asked through `Action`
  with one reason field; the rest submit in one click. After either, the page refreshes its query
  and `getStaffLayout`, so the row leaves and the badge drops.
- **A kind stays link-only** when its decision needs a written reply or more than two outcomes:
  content reports, appeals, vendor and group applications, suggestions to answer, reported
  problems.

## EmptyState

Consistent empty-state message for lists and tables. Prefer it over a bare
`<p class="opacity-60">`, and give it a next action wherever one exists.

```svelte
{#if items.length === 0}
	<EmptyState
		title="No reservations yet"
		description="Book a room to get started."
		actionLabel="Book a session"
		actionHref="/member/reservations"
	/>
{/if}
```

Props:

- `title` — bold line above the message
- `description` — the message (preferred; `message` is an older alias for the same slot)
- `actionLabel` + `actionHref` — renders a link. **Both are required**; passing
  only one renders nothing. Skip them when the only sensible action is a button
  already visible on the page.
- `children` — when provided, replaces the entire default body (title, message,
  and action are all ignored)
- `class` — useful inside a grid, e.g. `class="col-span-full"`

## Lists and tables

Three small presentational components. **None of them owns columns or fetches
data** — that coupling is what took down the old `DataTable` when the app moved
from `+page.ts` loaders to `query()`, and it is not coming back. Pages write
their own `<th>`/`<td>`, because every staff table has bespoke cells.

### DataList

The async envelope: pending state, empty state, pagination. Pass it the promise
a paginated `query()` returned.

```svelte
<DataList {result} empty="No users found" onpage={(p) => (page = p)}>
	{#snippet children(users)}
		<Table>...</Table>
	{/snippet}
</DataList>
```

- `result` — `Promise<{ rows, pagination }>`. Never fetched here.
- `empty` / `emptyTitle` / `actionLabel` + `actionHref` — passed to `EmptyState`.
- `onpage` — omit for un-paginated lists and no `Pagination` renders.

### Roster

A list of _people_ is a `Roster` (`$lib/components/roster/`, #1994): any query whose rows extend
`RosterPerson` (`toRosterPerson()` in `#lib/server/roster/roster.js`). It owns search, paging, Clear,
CSV export, "Copy emails" and the row-click side panel; the page owns its query, its filters
(`rosterState()`, URL-backed) and its columns (`lead`, `detail`, `columns` + `cells`, `actions`,
`panel`). The export is a guarded `+server.ts` built on `rosterCsv()`. `/staff/members?role=volunteer`
is the first.

**One list, several rosters.** Members is one list (#2765) whose role and status filters
(`?role=volunteer`, `?role=teacher`, `?status=invited`) choose a roster with its own columns,
actions and remote. The page renders the roster the URL names (`members/views.ts`) inside a
`{#key}`, and each roster's `rosterState()` path carries that fixed query, so its own filters are
appended to it. The role filter is a `Select` offering only the roles the viewer can read.

A short list inside a card — a band's members, a club's or committee's roster, an event's RSVPs —
is a `RosterTable` with the same rows and snippets but no toolbar, plus a `CopyEmailsButton` in
the card's `action`. It takes `rows`, not a promise, and has no search or paging: a list that
needs either is a `Roster` page. Without `panel`, a row opens the viewer's own page for the person
(`entityHref`). People with no account behind them (an email invite, a guest ticket) are not
`RosterPerson`s and stay plain tables.

### A table, unless the row earns a card

A row earns a card by passing **at least one** of four tests. Each has a check you
can run against the source, because the previous version of this rule was a
judgement call and the three pages it cited as precedents all failed it (#1034).

1. **Unbounded prose.** The primary content has no schema cap and routinely wraps
   past two lines.
   _Check: grep the Zod schema for `.max(`. A cap means a table._
2. **The artwork is the content.** Somebody made an image for this record and
   choosing between records depends on seeing it.
   _A poster, a sleeve, a face — not an avatar beside a name._
3. **Three or more always-visible actions**, each needing its own target.
   _Count them. A conditional action counts as zero; a dropdown holds them._
4. **The phone is the primary case.** All three checks must hold:
   1. Name who uses it and what is in their hands.
   2. Phone sessions outnumber desktop ones on the route. A page that works on a phone is not
      enough.
   3. The task is done in the room — at a door, beside a shelf — not at a desk afterwards.

   _56px targets, one row per screen-third, no hover-only affordance._

A card list passing none of the four is a table that lost its columns.

Clause 4 justifies the event check-in list (`staff/events/[id]/check-in`): a volunteer at the
door, phone in one hand, wristbands in the other. The open shifts on `member/volunteer` are not
settled. They are browsed on phones, but not in the room with full hands; route analytics decide
it, by whether phone sessions outnumber desktop ones, and the list stays as cards until then.
Clause 2 is how the art-directed exemption above is stated, not a change to it.

**A page can be both.** When its rows pass clause 4 only on a phone — the staff
reservations list is worked at a desk, and checked at the door — render the
table with `wide-only` and a card list with `narrow-only`. Both switch at a
`44rem` container width, where the reservations table stops being usable, which
is wider than any `col-*` tier. The card list carries what the
hidden columns held, payment state included, and no hover-only tooltips (#1837).
Beside an open record the list is at a desk, so it keeps the table and sheds columns by
`col-*` tier instead (#2852); only the phone with nothing open gets the cards.

Two rules hold whichever you pick:

- **A list states its true total, always.** It paginates when that total can
  exceed one screen. A list with no count cannot be told apart from a truncated
  one, which is what #1039 and #1040 each were.
- **Do not set `width` on a `PageContent` whose main content is a table.**
  The column tiers are container queries — `col-support` below `32rem`,
  `col-extra` below `48rem` — and `max-w-3xl` **is** `48rem`, so a clamped list
  renders its widest tier set in the narrowest container the app allows (#1216).

### Table

Chrome only: the `overflow-x-auto` wrapper, the daisyUI modifiers, and
`thead`/`tbody`.

A table wider than its container scrolls inside the wrapper, never the page.
The wrapper shows an inset shadow on each edge that has columns past it
(`data-overflow-start` / `data-overflow-end` on the frame), so a clipped column
reads as scrollable (#1965). It is still a fallback: tier or merge columns first.

```svelte
<Table>
	{#snippet head()}
		<th class="w-px"><span class="sr-only">Status</span></th>
		<th>Member</th>
		<th class="col-support cell-num">Amount</th>
	{/snippet}
	{#each rows as row (row.id)}
		<tr class="hover cursor-pointer" use:rowLink={resolve(`/staff/members/${row.id}`)}> ... </tr>
	{/each}
</Table>
```

- `size` — `'xs' | 'sm' | 'md'`, default `'sm'`. Leave it alone; `sm` is the
  density the panel is designed around.
- `zebra` — default on. Turn it **off** on tables with `bg-base-200` group-header
  rows (reservations, events), where striping muddies the grouping.

### FilterBar

Toolbar layout, not filter state — pages keep their own `$state`. Nothing collapses:
search, the `children` filters and Clear stay visible at every width, and on a narrow
container they wrap onto further rows, each control sized to its content (#2614).
Secondary filters go in a `menu` snippet, behind a "Filters" popover whose badge is
`menuCount`; reach for it when a page's filters would fill more than a couple of rows
on a phone, not to hide the primary ones.
`actions` sits at the row's end, for what belongs to the current view rather than
the page — a tabbed page's per-tab create button (`/staff/inventory/loans`).

```svelte
<FilterBar activeCount={activeFilterCount} onclear={clearFilters}>
	{#snippet search()}
		<SearchInput
			bind:value={searchText}
			placeholder="Search members..."
			onsearch={(q) => {
				searchQuery = q;
				page = 1;
			}}
		/>
	{/snippet}
	<Select size="sm" aria-label="Role" bind:value={roleFilter}>…</Select>
	{#snippet menu()}
		<label class="flex flex-col gap-1">
			<span class="text-muted text-xs">Status</span>
			<Select size="sm" bind:value={statusFilter}>…</Select>
		</label>
	{/snippet}
</FilterBar>
```

`SearchInput` (`$lib/components/ui/Form/`) owns the 300ms debounce, so a page keeps only the
value it queries on. `bind:value` is the immediate text, for Clear; setting it from outside also
cancels any search still in flight.

Name the page's search state `searchText`, not `search` — the `search` snippet
shadows a same-named script binding.

**Do not write `input-bordered`, `select-bordered`, `textarea-bordered` or `file-input-bordered`.** They are daisyUI 4
spellings that emit no CSS in daisyUI 5, where the border is the default.

### Column slots

Every list row is built from the same four slots, in this order:

0. **Status glyph** — optional, `w-px`, one icon-only `StatusBadge`. Never hidden.
1. **Primary cell** — `cell-primary`, two lines. Strong line is what the list is
   _of_ (or its ordering key); subline is its single closest qualifier. The only
   cell allowed to carry two facts. Never hidden.
2. **Middle columns** — one fact each, one visibility tier each.
3. **Actions** — `w-px`, right-aligned, icon-only via `<Action iconOnly>` so the
   label moves to a tooltip. Three or more actions collapse to a
   `dropdown dropdown-end`. Never hidden.

**Merge before you hide.** If a column repeats or merely qualifies the primary
cell, delete it and make it the subline — don't tier it. `EntityIdentity` already
renders the email and the admin/staff/sustaining glyph, so a list showing a
member never needs separate Email or role columns.

**But another record is not a qualifier.** A fact about the row merges into the
subline; a _different record_ the row points at — the booker of a reservation,
the borrower on a loan — gets its own column with an `EntityChip` in it. Chips
down a column scan as a column; the same chips scattered under each primary cell
do not, and they cost the primary cell its second line. `staff/reservations`,
the recurring-series modal and `staff/equipment/loans` all read this way. Reserve the
subline for what genuinely qualifies the record: a series' time range, an
equipment loan's category.

**Let the chip carry its glyph when the column's type varies.** A reservation's
booker is a member, a band or an event, so `toBookerRef()` returns whichever it
is and the chip's own glyph tells them apart — no column of icons beside it, and
no branch on the page. Where every row in a column is the same type (a loan's
borrower is always a member), pass `icon={false}`: a glyph on every row marks
nothing, which is the same rule the registry states for subtypes.

**Column budget:** 6 at ≥896px, 4 at ≥512px, 3 at 327px. Wanting a 7th means the
fact belongs on the detail page.

### Card grammar

**A card is the table's four slots, folded.** The fold is a container query (`narrow-only` /
`wide-only`), so a list folds when the sidebar narrows it, not only when the window does. A list
beside an open record does not fold: it keeps the table with its `col-*` tiers hidden. `src/routes/staff/reservations/ReservationList.svelte` is the folded list in the app, and
`ReservationCard.svelte` beside it is its card.

| Slot        | In a card                                                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 · status  | One mark, exception-only. It rides the media (see "Status rides the media"), or sits beside the title when there is none. Never a second badge. |
| 1 · primary | Title and subline, unchanged. Still the only slot with two facts.                                                                               |
| 2 · facts   | A labelled strip, label above value, since no header row names it.                                                                              |
| 3 · actions | Full width, 44px, with labels, since there is no tooltip to carry them.                                                                         |

Three table rules carry over: merge before you hide; another record gets its own slot as a chip;
the budget is six facts wide and **three** folded.

The facts strip is `DefinitionList layout="strip"` with `Fact`s: each label above its value, one
fact per column.

The actions are `CardActions`: equal columns, two to a row until the card is too narrow for two,
each button full width at 44px. `EntityCard` and `ReservationCardShell` render their `actions`
inside it. `src/card-actions.spec.ts` checks that no card's actions shrink back to `xs` or `sm`.

**A card's height does not track its content.** A browse grid of records with no artwork draws a
generated plate in the fixed tile: `PosterCard` (`$lib/components/events/`) sets the title and
date on a pattern in the same 8.5:11 figure a poster fills, so `(public)/events` stays an even grid.

### Visibility tiers

Defined in `src/routes/layout.css` as container queries. `PageContent` is an
`@container`, so they track the content column, not the viewport, and keep
working when the sidebar opens at `lg`. Apply the same class to a column's `<th>`
and every one of its `<td>`s.

| Class         | Appears at | For                                                   |
| ------------- | ---------- | ----------------------------------------------------- |
| _(none)_      | always     | status, primary cell, actions — plus at most one more |
| `col-support` | ≥512px     | money, counts, secondary dates                        |
| `col-extra`   | ≥768px     | resource IDs, provider record IDs, created-at         |

`cell-primary` (`width: 100%; max-width: 0`) is what makes `truncate` work
inside a cell: under `table-layout: auto` a column sizes to its content, so
without it long text widens the table until the last column is clipped. Exactly
one cell per row gets it. It also carries a floor, `min-width: min(10rem, 40cqw)`,
because the browser sizes every other column to its content first: a nowrap
sentence in a secondary cell would otherwise take the row and leave the primary
cell a few characters wide (#1797).

That holds below the `col-extra` tier. From 48rem up, `Table` packs instead
(`table-packed`, #1925): the primary cell sizes to its content on one line,
capped at `24rem` and truncated past it, and a trailing pseudo-cell takes the
spare width — so the slack collects after the last column, not between the
primary cell and the rest.

**`truncate` or prose outside the primary cell needs `cell-text`.** It caps the
cell at `24rem`, so its content width is bounded and cannot starve the row. Put
it on any secondary `<td>` holding a description, notes, a name or availability.
A secondary cell with neither is a single short fact and needs nothing.

`cell-num` right-aligns, applies tabular figures, and prevents wrapping. Use it
on every currency, count, quantity, and balance column.

### Dates

Date cells always get `whitespace-nowrap`, and lists use the short formatters —
the weekday is noise in a date-sorted list and it is what makes cells wrap.

- `formatDateShort` — "May 13", when the year is obvious from context
- `formatDateShortYear` — "May 13, 2026", for durable facts like a join date
- `formatDateTimeShort` — "May 13, 2:30 PM"
- `relativeDay` — "2 days ago", best for recency columns (last message, updated)

Keep `formatDate` / `formatDateTime` for detail pages and group headers, where
the weekday earns its space.

### Row navigation

```svelte
<tr class="hover cursor-pointer" use:rowLink={resolve(`/staff/members/${row.id}`)}>
```

`rowLink` (`#lib/actions/row-link.js`) navigates with `goto`, ignores clicks that
land on an interactive element, respects modifier-clicks, and doesn't hijack a
click that ended a text selection — so cells no longer need their own
`onclick={(e) => e.stopPropagation()}`.

A row that previews its record instead of leaving the list passes a function:
`use:rowLink={() => openPanel(row)}`, with a `<Modal placement="end">` side panel holding the
whole entry and a link on to the full record. The primary cell's control is then a `<button>`
that opens the same panel. The Members rosters are the example: each opens
`MemberRecordPanel`, the full member record, on its own default tab.

Rows are deliberately **not** focusable: a focusable `<tr>` announces the whole
row as one button. The accessible path is the real `<a>` in the primary cell,
which every clickable row must have.

### List and detail

For a list whose records are read while scanning it, the record opens in a pane beside the list
from `lg` up, and as its own page below `lg`. `ListDetailShell` (`#lib/components/ui/`) is the
frame. Mount it from the list's `+layout.svelte` with the list in the `list` snippet and the routed
`[id]` page as its children, so the URL still names the open record and links, back and forward
work unchanged. `open` is whether the route is the record's.

- **`mode="panes"`** (default): both panes always from `lg`, in a padded frame; the index page
  fills the right pane. The inboxes use it.
- **`mode="pages"`**: each pane is a whole page — `PageHeader` plus `PageContent` — scrolling
  itself. With nothing open the list is the full width and there is no detail pane; open, the list
  narrows to a column beside the record, where a table keeps only its untiered columns (`col-*`
  hides the rest) rather than switching to cards.
  `/staff/reservations` uses it.

What the list owes, in `pages` mode (`src/routes/staff/reservations/` is the example):

- **Filters live in the layout**, in a class seeded from the URL and shared through context, so the
  record's close control returns to the same view. Row links carry the filter query
  (`withQuery`), and the list mirrors it onto the current pathname, not the index path.
- **The open row** carries `aria-current="page"` and `bg-base-200`, and is scrolled into view.
- **Keys**: Escape closes, Up and Down open the previous and next record in the list. The handler
  stands down for a focused input, an open menu or an open dialog.
- **The list header passes `documentTitle={null}`** while a record is open, so the record's header
  names the tab. The record's close control is `lg`-only; a phone has the back crumb.
- **One awaited query per view**: the list's query stays un-awaited, so the layout adds nothing for
  the record's route to wait on.

### Sorting

Rare, and never in `Table`: a `Table` that knows about sorting is the first step
back toward the component this replaced. A page that needs it adds `sort` to
_its own_ query's schema and URL state, and the query sorts before it pages.
The header control is `SortHeader` (`#lib/components/ui/`), a `<th>` with
`aria-sort` that reads and writes one token — the column key, `-` prefixed for
descending (`#lib/utils/sort-token.js`). `/staff/contacts` is the example: a
sort on a column the viewer may not see falls back to name on the server.

## StatCard

Single stat display for dashboards.

```svelte
<StatCard title="Total Users" value={stats.userCount} />
<StatCard title="Members" value={band.memberCount} size="sm" />
<StatCard title="Your Role" value={role} size="sm" valueClass="capitalize" />
```

Props: `title`, `value`, `size` (`'sm'` renders the value at `text-2xl`, `'md'`
keeps daisyUI's default), `class` (outer card), `valueClass` (value line).

Use `size="sm"` rather than hand-rolling the raw `stat` markup — the default
value size overflows a narrow panel column once three sit in a row, and that is
exactly why two pages rebuilt the card by hand before the prop existed.

**A group of them sits in `StatGrid`**, never a hand-written grid:

```svelte
<StatGrid cols={4} class="mb-6">
	<StatCard title="Channels" value={rider.channelCount} size="sm" />
	…
</StatGrid>
```

It is two-up at phone width; `cols` (2, 3, 4, 5 or 7) is the count from `lg` up, and 5 or 7
step through three at `sm`. `scripts/stat-grid.spec.ts` fails on a `StatCard` whose nearest grid
is not `StatGrid`. A `flex` row of two check-in counts is not a grid and is left alone.

**One layer of card.** A page commits to card sections or to stat cards, never one
inside the other. A figure inside an `InfoCard` or `Card` is `<StatCard bare …/>`,
which drops the card chrome and keeps the stat typography.

## ShareButton

Copies the current page URL and flashes a checkmark.

```svelte
<ShareButton title="Copy link to this event" />
```

Props: `title` (tooltip — name the thing being shared), `class` (defaults to
`btn btn-ghost btn-sm btn-square`).

The clipboard write can reject on permissions or a non-secure context; the
failure is deliberately silent, because a convenience affordance failing loudly
is worse than the checkmark not appearing.

## Pagination

Page navigation for lists. Spread the `pagination` object a paginated `query()`
returns; `onpage` receives the requested page number.

```svelte
<Pagination {...pagination} onpage={(p) => (page = p)} />
```

Page buttons are windowed with ellipses, so a 40-page list renders a handful of
buttons rather than 40. The `Showing X–Y of Z` line renders even for a single
page, so every list states its size. `DataList` renders this for you — reach for
`Pagination` directly only outside a `DataList`.

## Tag inputs: TagSelect vs FreeformTagInput

Two components, two different contracts. Pick by whether the user is allowed to
invent a tag that did not already exist.

`Form/TagSelect` — **option list in, ids out.** A multi-select combobox over an
`{id, label}` list; the value can only ever be ids that were passed in, so it
cannot coin a new tag. Usually reached through `FormField type="tags"` rather
than directly. The selection is serialised as JSON into a hidden input.

```svelte
<TagSelect
	options={roleOptions}
	value={selectedRoleIds}
	name="roles"
	placeholder="Search roles..."
/>
```

`FreeformTagInput` — **free text in, new tags out.** Whatever is typed becomes a
tag, lowercased. `suggestions` only autocompletes; it never constrains, so a
value that is not on the list is still accepted.

```svelte
<FreeformTagInput bind:value={genres} suggestions={knownGenres} name="genres" />
```

They are not interchangeable: neither can do the other's job.

## PageHeader

Page title with breadcrumbs, optional subtitle, and right-side action slot.

```svelte
<PageHeader title="Edit user">
	<SubmitButton label="Save" shortcut="mod+s" />
</PageHeader>
```

**More actions than a phone row holds go behind •••.** Pass the rarely-used ones as a `menu`
snippet and the one that matters as `primary`; `PageHeader` owns the ••• dropdown. Below `sm`,
a header with a `menu` folds its `children` into that dropdown too, so a phone shows the title,
`primary` and ••• only. Every `Button` and `Action` inside the dropdown renders as a ghost,
left-aligned row whatever variant it was given, and a modal action still opens its modal from
there. A header without a `menu` never folds; its actions wrap onto their own line instead.

```svelte
<PageHeader title={project.name} menuLabel="More project actions">
	<Button variant="default" href={budgetHref}>Budget</Button>
	{#snippet primary()}<Action action={updateProjectForm} label="Edit project" />{/snippet}
	{#snippet menu()}<Action action={setProjectStatusForm} label="Archive" />{/snippet}
</PageHeader>
```

`OverflowMenu` is the same ••• dropdown on its own, for an overflow anywhere else.

**Breadcrumbs are derived, not written.** Each panel layout (`staff`, `member`,
`band/[slug]`) passes `navTrail()` from `#lib/components/layout/nav-trail.js` into
context, built from its own nav tree, and `PageHeader` appends the page's title as the
last crumb (`crumb` overrides it). `/staff/members/abc` reads "People / Users / Jordan
Martinez" without the page naming any of it. There is no back button and no `backHref`.

Only when the URL cannot place a page does it name what sits between, with `parent`:
a production under its event, a shift under the schedule. A parent the nav already
shows is dropped, so naming one is safe. Outside a panel there is no nav trail, so a
public page that wants crumbs passes `parent` alone. A trail with no link renders
nothing. At phone width the trail collapses to "… / Parent / Leaf".

```svelte
<PageHeader
	title={evt.title}
	crumb="Production"
	parent={{ label: evt.title, href: resolve('/staff/events/[id]', { id }) }}
/>
```

## Public site sections

The marketing pages (`(public)/`) compose from `$lib/components/public/`:

```svelte
<Hero title="Programs">Practice spaces, performances, meetups & clubs for the music community</Hero>

<Section tint="success" class="program-block">…</Section>
<Section tint="primary">
	<SectionHeading title="Two Ways to Belong">Everyone starts with a free account.</SectionHeading>
	…
</Section>
```

- `Section` — `tint` (`none`, `primary`, `secondary`, `success`, `warning`, `info`), `pad`
  (`sm`/`md`/`lg`), `width` (the inner measure: `2xl`, `3xl`, `5xl`, `full`), `center`, `sunburst`.
  Alternating the brand tints down a page is what gives the marketing site its rhythm.
- `Hero` — the page masthead. Takes `title`; children are the subtitle line.
- `SectionHeading` — centred title block, with an optional `eyebrow` snippet (usually a
  `sticker-badge`) and a lede as children.

Brand ink is `text-cmc-navy` / `text-cmc-teal` / `text-cmc-orange` — never an inline
`style="color: var(--cmc-navy)"`.

## Counts, paired pages and shortcuts

- **A count never stands alone.** A badge or "N waiting" shows its items or links to exactly
  them, and derives from the same predicate as those rows (#1828).
- **Overlapping pages can be an on-ramp.** The packing list leads to the rider and the profile
  feeds the press kit. Show the step in both directions; do not merge the pages (#3133, #3130).
- **Shortcuts leave common browser keys alone.** Never `mod+r`, and no `mod+a` on a screen with a
  text field. A rarer collision, such as Firefox's `⌘J`, is acceptable.

## Create forms live in modals

"Create" flows (new reservation, new event, etc.) should open in a modal on the list page, not navigate to a separate `/new` route. This keeps the user in context and avoids a full page transition for what's usually a short form. The modal is a sibling component to the list page (e.g. `CreateModal.svelte`) and is toggled by a button in the `PageHeader`.

Edit/detail views remain full pages at `[id]/`.

### Create forms ask only for what the record needs

The create modal carries only the fields the record cannot exist without, and on success it
redirects to the record's edit or detail page, where every other field lives. "Cannot exist
without" means two things:

- what the remote's schema refuses to accept it without, and
- any field the edit form marks `required`. Leaving one of those out of creation makes the
  member's first save on the edit page fail on a field they were never asked for.

Never front-load optional enrichment — description, tags, lineup, poster, pricing, recurrence —
into creation. Whether a minimally created record is visible straight away is the domain's call;
a draft or a staff-only record makes the question moot.

| Flow                 | Asks for                         | Lands on                       |
| -------------------- | -------------------------------- | ------------------------------ |
| Staff Create Listing | title, kind, run by, date, times | `/staff/events/[id]` (Listing) |
| Group New show       | name, date, starts, ends         | `/staff/events/[id]` (Listing) |
| Band Create Event    | title, date, start time          | `/band/[slug]/events/[id]`     |
| Member Add a show    | title, date, start time, venue   | `/member/events/[id]/manage`   |

## CSS conventions

- Buttons are `<Button variant size>` — never a raw `<button class="btn …">` or a `class="btn-ghost btn-sm"` string. The same goes for `Action`, `SubmitButton` and the `*Action` wrappers.
- Supporting text is `text-muted` (the `text-sm` tier) or `text-subtle` (the `text-xs` tier), not `text-sm opacity-60`. `text-fg-2` / `text-fg-3` / `surface` reach the tokens directly when the size is already set.
- Otherwise use bare daisyUI component classes. Extra Tailwind overrides are fine for spacing on parents but avoid overriding component internals.
- A daisyUI component the plugin block in `src/routes/layout.css` lists under `exclude` (`tab`, `hero`, `list`, `toast`, …) has no CSS: delete it from the list before you use its classes. The list keeps the render-blocking stylesheet small, and `scripts/bundle-budgets.mjs` caps that stylesheet per area (#3158). Not "ship everything, tree-shake later", because daisyUI emits each component whole and nothing downstream removes it.
- Cards: `card bg-base-100 shadow` (use `shadow` not `shadow-sm`).
- Form inputs: `input input-bordered` (standard size). Use `input-sm` only on dense settings-style forms, and be consistent within a page.
- Page content width: constrain with `max-w-md` (forms), `max-w-2xl` (settings), or let it fill (tables/dashboards).
- Spacing between sections: `space-y-6` on the page content wrapper.

## Component locations

All shared components live in `src/lib/components/`. Panel-specific layout components are in subdirectories (`staff/`, `member/`). Feature-specific components that are only used on one page live alongside that page or in a feature subdirectory under `member/`.

## Directory profiles

Member and band profiles — public (`/directory/...`) and authenticated (`/member/directory/...`) — are all built from **one parameterised component set** in `src/lib/components/directory/profile/`. Member vs. band and public vs. authenticated are prop differences, never separate designs. The four `+page.svelte` files are thin assemblers: `await` the profile query (+ a shows query), map data to props, compose.

Components:

- `ProfileHeader` — avatar + name + subtitle + status pills + a single email-backed primary action + a copy-link share button. Pills are exception-only (omitted when absent).
- `QuickFacts` — a 4-up key/value strip; empty facts are dropped.
- `ProseBlock` — bio/about markdown via `sanitizeBio`; hidden when empty.
- `ListenStrip` — service tabs + one switchable in-page embed (Spotify/YouTube/etc.).
- `ShowsBox` — Upcoming/Past toggle with a past-show count, rendering both tabs with the public gig guide's `GigList` rows. Past shows page in 20 at a time behind a "Show more" button. Bands show their own events (byline suppressed — every row is that band); members show shows aggregated across their active bands. Pass `eventBase`/`bandBase` to point row links at the member routes.
- `CrossRefList` — the relational spine: a member's Bands ↔ a band's Members. Private members render as locked, unlinked rows in the public view so the count stays honest.
- `TagCloud` — instrument/genre chips (`sticker-badge`).
- `LinksBox` — streaming services as an icon ribbon, web/social as labelled rows. Distinct from `ListenStrip` (play here vs. go elsewhere).
- `ContactBox` — Contact (member) / Booking (band); all CTAs resolve to `mailto:`.
- `ProfileSection` (titled box), `ProfileGrid` (main/side two-column layout), `EntityAvatar` (shared avatar) are the layout primitives.

**Avatar shape convention:** a member avatar is always **round**, a band avatar always **square** — use `EntityAvatar shape="round|square"` (or `Avatar` for members) anywhere one represents these entities.

Pure display logic (link partitioning, embeddable-service ordering, the private-row rule) lives in `src/lib/utils/directory-display.ts` and is unit-tested — keep DB/Svelte concerns out of it.

## Inbox

`/member/messages` and `/staff/inbox` are the same two-pane interface: a conversation list beside the open conversation. Both mount `ListDetailShell` (see [List and detail](#list-and-detail)) from a `+layout.svelte`, so the list survives navigating between threads and every `/…/[id]` URL keeps working — `/staff/inbox/[id]` is deep-linked from notification emails, the in-app bell and the staff user record.

Components in `src/lib/components/inbox/`:

- `ListDetailShell` (in `ui/`) — the two-pane frame, in its default `panes` mode. Each pane scrolls its own overflow, so a conversation and a list of conversations never share a scrollbar. Every link in that flex chain needs `min-h-0`.
- `ThreadHeader` — title, subtitle, trailing actions, and an optional disclosure below. Its back button is `lg:hidden` and is the only way out of a conversation on a phone.
- `ThreadTimeline` — messages (and staff-only notes) on one chronological spine. Orients on `viewerUserId` when given, on direction otherwise (#204). Takes the thread's `channel`, which decides each body's format.
- `MessageBody` — the only place a message body becomes HTML. On the in-app channels (`direct`, `group`, `portal`) it renders markdown through `renderMessageMarkdown`: typed HTML shows as text, images as their alt text, external links open in a new tab. Email, SMS and form channels stay plain text. `src/message-body.spec.ts` fails a component that prints or `{@html}`s a body any other way.
- `ThreadComposer` — the reply box. `noteForm` is **optional**: omit it and the Reply/Internal note tabs disappear, which is the member side, since notes are staff-private.
- `channels.ts` — `channelLabel` / `channelIcon`, the single source of truth for how a channel is named and drawn. Use it rather than a local ternary on `channel`.

**A list pane that mirrors filter state into the URL must write onto the current pathname**, not a hard-coded index path. It lives in the layout, so it keeps running while a thread is open — pinned to the index it navigates straight back out of whatever was just opened.
