import { describe, expect, it } from 'vitest';

// A boundary with pending UI server-renders the spinner instead of what it wraps
// (ErrorToastBoundary.ssr.spec.ts). Around a layout's `children()` that is every
// page below it, which then paints only after its JavaScript, hydration and a
// second round trip for its queries (#3158). Pages may still opt in for their own.
const layouts = import.meta.glob<string>('./**/+layout.svelte', {
	query: '?raw',
	import: 'default',
	eager: true
});

// A public page is read before it hydrates, so a pending boundary there leaves the
// HTML without its form (#3452). These four still do and are tracked in #3456;
// none may be added to this list.
const pages = import.meta.glob<string>('./**/+page.svelte', {
	query: '?raw',
	import: 'default',
	eager: true
});
const publicPages = Object.keys(pages).filter((f) => f.startsWith('./(public)/'));
const PENDING_PUBLIC_PAGES = [
	'./(public)/confirm-email/[token]/+page.svelte',
	'./(public)/contribute/pledge/[token]/+page.svelte',
	'./(public)/forgot-password/+page.svelte',
	'./(public)/reset-password/+page.svelte'
];

const PANELS = [
	'./staff/+layout.svelte',
	'./member/+layout.svelte',
	'./band/[slug]/+layout.svelte'
];

const boundaryTags = (source: string) => source.match(/<ErrorToastBoundary\b[^>]*>/g) ?? [];
const rendersSpinner = (source: string) =>
	boundaryTags(source).some((tag) => !tag.includes('showPending={false}')) ||
	/\{#snippet pending\(/.test(source) ||
	/<svelte:boundary\b[^>]*\bpending=/.test(source);

describe('layout boundaries', () => {
	it('finds the panel layouts', () => {
		expect(Object.keys(layouts)).toEqual(expect.arrayContaining(PANELS));
		for (const panel of PANELS) expect(boundaryTags(layouts[panel])).not.toHaveLength(0);
	});

	it.each(Object.keys(layouts))('%s server-renders what its boundary wraps', (file) => {
		expect(rendersSpinner(layouts[file])).toBe(false);
	});
});

describe('public page boundaries', () => {
	it('finds the public pages', () => {
		expect(publicPages).toContain('./(public)/login/+page.svelte');
	});

	it.each(publicPages.filter((f) => !PENDING_PUBLIC_PAGES.includes(f)))(
		'%s server-renders what its boundary wraps',
		(file) => {
			expect(rendersSpinner(pages[file])).toBe(false);
		}
	);

	it('lists only pages that still render a spinner', () => {
		for (const file of PENDING_PUBLIC_PAGES) expect(rendersSpinner(pages[file])).toBe(true);
	});
});
