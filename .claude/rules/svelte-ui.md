---
paths:
  - 'src/**/*.svelte'
---

# Svelte components

> Before changing a page here, check what is already known about it:
> `gh issue list --state open --label area:staff`. The backlog is GitHub Issues, not a
> markdown file.

`docs/development/ui-patterns.md` is the component reference — read it before building a page.
Compose the existing shared primitives rather than inventing new ones.

- **Forms**: pages use `Form` / `FormField` / `SubmitButton` from
  `$lib/components/ui/Form/`. The only raw `<select>` elements in the codebase live inside
  those shared components; a page that needs one is a page that should be using `FormField`.
- **`FormField` with `type="textarea"` drops the rest props** — `rows`, `placeholder`, and
  `maxlength` are ignored. Use the custom-input mode instead.
- **daisyUI 5**: the `.select` class belongs on a wrapping element, not on the bare `<select>`.
- **Bits UI** is the headless base layer. Docs: <https://bits-ui.com/docs/llms.txt> (per-component
  pages follow the same `.../llms.txt` pattern).
- **No gradients**, anywhere.
- **`Alert`'s `href` is a typed route.** A link with a query string goes in its `action` snippet
  as a `Button`.
- **Type a component's extra props** with `svelte/elements` attribute types, never
  `[key: string]: unknown`, which hides misspelt props.
- **A dialog opened from inside a bits-ui `Modal` cannot be clicked.** Render the second step
  inside the same modal and hide the form with `hidden` (#876).

## SSR traps

- A `pending` snippet on `<svelte:boundary>` makes the boundary skip its contents server-side. To
  keep SSR, pass `pending` as a nullable attribute rather than defining the snippet.
- A JS-only form with no `method` submits its fields into the URL as a GET before hydration
  finishes. `/login` stays client-mounted for exactly this reason.
- Declarations after a top-level `await` are async-gated. On Svelte < 5.56.4 their async blocks
  could stay uncommitted after an SPA navigation, producing dead modals.
- **A `$effect` created inside a pending boundary could be stranded forever** — a separate Svelte
  scheduler bug with the same symptom (a dead modal, because `bits-ui`'s `Dialog.Portal` mounts
  from a `$effect`). Svelte 5.60 reworked how a merged batch inherits pending work, and we dropped our
  5.57.3 patch for it (#2414). `e2e/create-band-modal.e2e.ts` is the guard: if
  dead-UI-after-navigation returns, run it before reading page code.
- **`<svelte:window>` listeners are not gated.** They are attached synchronously during setup, so a
  component that awaits at the top and binds a window handler leaves that handler live — for one
  round trip — while the state it reads is still `undefined`. Reading an absent signal throws
  `undefined is not an object (evaluating 'e.f')`. A `destroyed`-style guard flag does not help:
  it is gated too, reads falsy, and waves the event through. Declare anything a listener touches
  _above_ the awaited derived, leaving only genuinely derived values below.
  `src/async-gated-listener.spec.ts` fails the build on this shape.

- **`page.params` is global, so it changes while the outgoing page is still mounted.** A query
  re-run from that page goes out with `undefined`, or with the next route's same-named value. Read
  params through `routeParams()` from `#lib/route-params.svelte.js`;
  `custom/no-asserted-route-param` rejects `page.params.x!`.

## Filter state in the URL

`replaceState()` from `$app/navigation` updates neither `page.url` nor the router's own state. Back
a filter with local `$state` and `goto(url, { replaceState: true })`.

## Tooling

`mcp__svelte__svelte-autofixer` is available when a component won't compile or the rune semantics
are unclear. Reach for it when it helps — it is not a required step on every edit.
