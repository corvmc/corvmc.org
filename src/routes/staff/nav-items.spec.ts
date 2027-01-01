import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
	activeContentKey,
	activeNavKey,
	activeSystemKey,
	allStaffNavItems,
	contentNavItems,
	filterNavItems,
	filterNavSections,
	inContentPanel,
	inSystemPanel,
	sectionBadge,
	sectionHasKey,
	staffNavBottom,
	staffNavSections,
	staffNavTop,
	systemNavItems,
	type StaffNavItem,
	type StaffNavKey
} from './nav-items';
import { capabilities, positions, positionOrder, grantsCapability, surfaces } from '#lib/config.js';

/**
 * The staff sidebar's two long-standing defects were both invisible in the
 * template: `childHrefs` arrays that drifted from the routes they named, and an
 * exact-match `active` that lit no row at all on any detail page. Both are
 * assertable now that the nav is data, so this pins them.
 */

/** `/staff/members/[id]` → `/staff/members/x`, so a route can be fed to the matcher. */
function concrete(route: string): string {
	return route.replace(/\[[^\]]+\]/g, 'x');
}

function staffPageRoutes(): string[] {
	const root = join(process.cwd(), 'src/routes/staff');
	const routes: string[] = [];
	const walk = (dir: string, prefix: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				walk(join(dir, entry.name), `${prefix}/${entry.name}`);
			} else if (entry.name === '+page.svelte') {
				routes.push(prefix);
			}
		}
	};
	walk(root, '/staff');
	return routes.sort();
}

describe('activeNavKey', () => {
	const cases: [string, StaffNavKey][] = [
		['/staff', 'dashboard'],
		['/staff/', 'dashboard'],
		['/staff/inbox', 'inbox'],
		['/staff/inbox/abc', 'inbox'],
		['/staff/members', 'users'],
		['/staff/members/abc', 'users'],
		['/staff/ballots/abc', 'ballots'],
		['/staff/bands', 'groups'],
		['/staff/bands/abc', 'groups'],
		['/staff/clubs/abc', 'clubs'],
		['/staff/committees/abc', 'committees'],
		// Shifts owns the rest of the path (#2379, #2625).
		['/staff/volunteering', 'volunteer-schedule'],
		['/staff/volunteer', 'volunteer-schedule'],
		['/staff/members/volunteers', 'users'],
		['/staff/volunteer/roles', 'volunteer-schedule'],
		// Every task's page, and Recurring, are Tasks views (#2625).
		['/staff/tasks/abc', 'projects'],
		['/staff/tasks/recurring', 'projects'],
		['/staff/tasks/projects/abc', 'projects'],
		// `/staff/events/[id]` and everything under it is the general view, which
		// the Calendar row owns — including the production console, which is a
		// page you navigate to rather than a section of its own.
		['/staff/events/abc/check-in', 'calendar'],
		['/staff/events/abc/production', 'calendar'],
		// Venues is a Calendar view; a venue's page lights Calendar (#2766).
		['/staff/productions', 'productions'],
		['/staff/venues/abc', 'calendar'],
		['/staff/contacts', 'contacts'],
		['/staff/contacts/abc', 'contacts'],
		['/staff/funding', 'funding'],
		// A sponsor's page is its Contacts page now (#2764); old links redirect.
		['/staff/sponsors', 'contacts'],
		['/staff/sponsors/abc', 'contacts'],
		['/staff/grants', 'funding'],
		['/staff/grants/abc', 'funding'],
		['/staff/grants/funders', 'funding'],
		['/staff/inventory', 'gear'],
		['/staff/inventory/abc', 'gear'],
		['/staff/inventory/intake', 'gear'],
		// Supplies is an Equipment tab (#3112).
		['/staff/inventory/supplies', 'gear'],
		// Orders and Acquisitions are Gear's lists (#2767), with their records.
		['/staff/inventory/orders', 'gear'],
		['/staff/inventory/orders/abc', 'gear'],
		['/staff/inventory/spend', 'reports'],
		['/staff/inventory/acquisitions', 'gear'],
		['/staff/inventory/acquisitions/abc', 'gear'],
		['/staff/inventory/loans', 'gear'],
		['/staff/inventory/loans/abc', 'gear'],
		['/staff/reservations/abc', 'reservations'],
		['/staff/recurring/abc', 'reservations'],
		['/staff/inventory/problems', 'gear'],
		['/staff/inventory/problems/abc', 'gear'],
		['/staff/contractors', 'contacts'],
		['/staff/contractors/abc', 'contacts'],
		// Records keep their addresses under the row they moved to (#2393).
		['/staff/moderation', 'moderation'],
		['/staff/moderation/flags', 'moderation'],
		['/staff/flags/abc', 'moderation'],
		// Incidents are a Governance row (#3112).
		['/staff/money/expenses/abc', 'money'],
		['/staff/money/bills', 'money'],
		['/staff/incidents', 'incidents'],
		['/staff/incidents/abc', 'incidents'],
		['/staff/reports', 'reports'],
		['/staff/reports/annual', 'reports'],
		['/staff/reports/volunteering', 'reports'],
		['/staff/reports/inventory-spend', 'reports'],
		['/staff/volunteering/hours', 'volunteer-schedule'],
		['/staff/members/instructors', 'users'],
		['/staff/members/invites', 'users'],
		// Transactions is in the System panel (#3112).
		['/staff/system/transactions/payments', 'settings'],
		['/staff/content', 'content'],
		['/staff/help', 'content'],
		['/staff/marketing', 'outreach'],
		['/staff/marketing/campaigns', 'outreach'],
		['/staff/marketing/audiences/abc', 'outreach'],
		['/staff/marketing/campaigns/new', 'outreach'],
		['/staff/marketing/campaigns/abc/edit', 'outreach'],
		['/staff/help/create', 'content'],
		// Local resources is in the Content panel (#3119).
		['/staff/local-resources', 'content'],
		['/staff/local-resources/categories', 'content'],
		// The month's poster is a Print poster action on Events (#3112).
		['/staff/events/poster', 'calendar'],
		// The System row opens its own panel (#2763); module settings light their module.
		['/staff/system', 'settings'],
		['/staff/system/audit', 'settings'],
		['/staff/inbox/channels', 'inbox'],
		['/staff/volunteering/settings', 'volunteer-schedule']
	];

	it.each(cases)('lights exactly one row for %s', (path, key) => {
		expect(activeNavKey(path)).toBe(key);
	});

	it('never matches a sibling that merely shares a prefix', () => {
		// The whole reason for the `href + '/'` test rather than bare `startsWith`.
		// This used to expect 'dashboard', because `/staff` matched every path in
		// the panel as a prefix. That fallback was the #1237 bug — it lit the
		// Dashboard row on pages that are not the dashboard — so the root is now
		// `exact` and an unrecognised path lights nothing.
		expect(activeNavKey('/staff/membersomething')).toBeNull();
		expect(activeNavKey('/staffing')).toBeNull();
	});

	it('returns null outside the panel', () => {
		expect(activeNavKey('/member/reservations')).toBeNull();
	});
});

describe('the nav tree', () => {
	it('has unique keys and unique hrefs', () => {
		const items = allStaffNavItems();
		expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
		expect(new Set(items.map((i) => i.href)).size).toBe(items.length);
	});

	it('resolves every row to its own key, so no row is shadowed by another', () => {
		// The property `activeNavKey` actually needs. Note it holds without every
		// child sitting under its parent's path: Shifts' rows do, but
		// Reservations claims `/staff/recurring` through `also`.
		for (const item of allStaffNavItems()) {
			expect(activeNavKey(item.href)).toBe(item.key);
		}
	});

	it('folds the volunteer and instructor rosters into Members (#2074)', () => {
		const members = allStaffNavItems().find((i) => i.key === 'users')!;
		expect(filterNavItems([members], ['volunteer.read'])).toHaveLength(1);
		expect(filterNavItems([members], ['instructor.read'])).toHaveLength(1);
		expect(filterNavItems([members], ['band.read'])).toHaveLength(0);
	});

	it('keeps the volunteer badge and gate on Shifts (#2379, #2625)', () => {
		const schedule = allStaffNavItems().find((i) => i.key === 'volunteer-schedule')!;
		expect(schedule.badgeKey).toBe('volunteerPending');
		expect(filterNavItems([schedule], ['volunteer.read'])).toHaveLength(1);
		expect(allStaffNavItems().some((i) => i.href === '/staff/volunteer')).toBe(false);
	});

	// Two lists: Calendar in Community, Productions in Programs (#3112).
	it('lists Calendar and Productions apart, with Venues a Calendar view', () => {
		const owner = (key: StaffNavKey) => staffNavSections.find((s) => sectionHasKey(s, key))?.key;
		expect(owner('calendar')).toBe('community');
		expect(owner('productions')).toBe('programs');
		expect(allStaffNavItems().some((i) => i.href === '/staff/venues')).toBe(false);
	});

	it('lists bands, clubs and committees apart, each for its own capability (#3027)', () => {
		const shown = (held: string[]) =>
			filterNavItems(allStaffNavItems(), held)
				.map((i) => i.key)
				.filter((k) => ['groups', 'clubs', 'committees'].includes(k));
		expect(shown(['band.read'])).toEqual(['groups']);
		expect(shown(['group.read'])).toEqual(['clubs']);
		expect(shown(['committee.manage'])).toEqual(['committees']);
		expect(shown(['committee.reviewApplications'])).toEqual(['committees']);
	});

	it('reaches Project Templates through Tasks (#2385, #2625)', () => {
		expect(activeNavKey('/staff/tasks/templates')).toBe('projects');
		expect(activeNavKey('/staff/tasks/templates/abc')).toBe('projects');
	});

	// A section opens on landing in it, so the badge e2e reads stays shown there.
	it('puts Inbox first in Outreach (#3112)', () => {
		const outreach = staffNavSections.find((s) => s.key === 'outreach')!;
		expect(outreach.items[0].key).toBe('inbox');
		expect(staffNavTop.map((i) => i.key)).toEqual(['dashboard']);
	});

	// Submissions waiting on a decision are one badge, on the review feed (#2623).
	it('badges only the Dashboard, Inbox and Shifts', () => {
		const badged = allStaffNavItems()
			.filter((i) => i.badgeKey)
			.map((i) => [i.key, i.badgeKey]);
		expect(badged).toEqual([
			['dashboard', 'reviewWaiting'],
			['inbox', 'inboxUnread'],
			['volunteer-schedule', 'volunteerPending']
		]);
	});

	it('keeps Content a plain row that opens its panel (#3119)', () => {
		const content = allStaffNavItems().find((i) => i.key === 'content');
		expect(content?.children).toBeUndefined();
		expect(activeNavKey('/staff/help/abc')).toBe('content');
		expect(activeNavKey('/staff/local-resources/abc')).toBe('content');
	});

	// The four sections (#3112), with Reports and System below them.
	it('groups rows into the four sections', () => {
		const keys = (key: string) =>
			staffNavSections.find((s) => s.key === key)!.items.map((i) => i.key);
		expect(staffNavSections.map((s) => s.title)).toEqual([
			'Outreach',
			'Community',
			'Programs',
			'Governance'
		]);
		expect(staffNavTop.map((i) => i.key)).toEqual(['dashboard']);
		expect(keys('outreach')).toEqual(['inbox', 'contacts', 'funding', 'outreach', 'content']);
		expect(keys('community')).toEqual(['users', 'groups', 'calendar', 'moderation', 'classifieds']);
		expect(keys('programs')).toEqual(['reservations', 'gear', 'clubs', 'music', 'productions']);
		expect(keys('governance')).toEqual([
			'projects',
			'volunteer-schedule',
			'committees',
			'money',
			'incidents',
			'suggestions',
			'ballots'
		]);
		expect(staffNavBottom.map((i) => i.key)).toEqual(['reports', 'settings']);
		// Recurring work is a Tasks setting (#2087, #2767); Building access a
		// Practice space setting (#3102).
		expect(activeNavKey('/staff/tasks/recurring')).toBe('projects');
		expect(activeNavKey('/staff/reservations/settings/building-access')).toBe('reservations');
	});

	it('names rows by what they hold (#2763)', () => {
		const label = (key: StaffNavKey) => allStaffNavItems().find((i) => i.key === key)!.label;
		expect(label('gear')).toBe('Equipment');
		expect(label('music')).toBe('Music');
		expect(label('calendar')).toBe('Calendar');
		expect(label('outreach')).toBe('Marketing');
		expect(label('volunteer-schedule')).toBe('Shifts');
		expect(label('settings')).toBe('System');
		expect(systemNavItems.find((i) => i.key === 'payments')!.label).toBe('Transactions');
	});

	// A show's door takings are on its staff page (#1809); the till is reached from there.
	it('has no Door Sales row', () => {
		const hrefs = allStaffNavItems().map((i) => i.href);
		expect(hrefs.some((h) => h.includes('/member/volunteer/door'))).toBe(false);
		expect(allStaffNavItems().map((i) => i.key)).not.toContain('door-sales');
	});

	it('puts every row in exactly one place: the top, one section, or the bottom', () => {
		for (const item of allStaffNavItems()) {
			const outside = [...staffNavTop, ...staffNavBottom].filter((t) => t.key === item.key);
			const owners = staffNavSections.filter((s) => sectionHasKey(s, item.key));
			expect(outside.length + owners.length, item.key).toBe(1);
		}
	});

	it('keeps System rows out of the main sidebar', () => {
		const main = new Set(allStaffNavItems().map((i) => i.key));
		for (const item of systemNavItems) expect(main.has(item.key), item.key).toBe(false);
	});
});

describe('route coverage', () => {
	/**
	 * Pages that are deliberately not their own nav row. Each is reachable from
	 * the page that owns it, and each still resolves to a highlighted parent.
	 */
	const unlinked = new Set([
		// The full hour-log queue, reached from Shifts' header (#2765).
		'/staff/volunteering/hours',
		// Roles and clearances: reached from Shifts' header (#1791).
		'/staff/volunteer/roles',
		'/staff/tasks/projects', // a Tasks view (#2625)
		'/staff/tasks/templates', // a Tasks setting, from its header (#2767)
		'/staff/tasks/recurring', // a Tasks setting, from its header (#2767)
		// The Content panel's pages, in its own sidebar (#3119).
		'/staff/help',
		'/staff/help/create', // the create flow for Help Articles
		'/staff/local-resources',
		'/staff/media', // a Content panel page (#3319)
		'/staff/marketing/campaigns/new', // the create flow for Campaigns
		'/staff/inventory/locations', // reached from Gear and Supplies, beside Categories
		'/staff/inventory/intake', // a session started from Gear or Supplies, not a list (#1838)
		// Gear's lists (#2573, #2767).
		'/staff/inventory/loans',
		'/staff/inventory/problems',
		'/staff/inventory/orders',
		'/staff/inventory/acquisitions',
		'/staff/local-resources/categories', // reached from Local Resources' header, like inventory's
		'/staff/inventory/supplies', // an Equipment tab (#3112)
		'/staff/events/poster', // Events' Print poster action (#3112)
		'/staff/recurring', // a Practice space view (#2766)
		'/staff/reservations/settings', // reached from Practice space's header (#2586)
		'/staff/reservations/settings/building-access', // a settings tab (#3102)
		'/staff/inventory/settings', // reached from Gear's header (#2756)
		'/staff/contacts/settings', // reached from Contacts' header (#2940)
		'/staff/system/transactions/settings', // reached from Transactions' header (#2940)
		// Moderation views, reached from its tab bar (#2393).
		'/staff/moderation/flags',
		'/staff/moderation/blocklist',
		// Marketing views, reached from its tab bar (#2394).
		'/staff/marketing/campaigns',
		'/staff/marketing/audiences',
		// Transactions views, reached from its tab bar (#2395).
		'/staff/system/transactions/payments',
		'/staff/system/transactions/credits',
		'/staff/system/transactions/gifts',
		// Money views, reached from its tab bar (#3560).
		'/staff/money/expenses',
		'/staff/money/bills',
		// Reports views, reached from its tab bar (#2396).
		'/staff/reports/annual',
		'/staff/reports/volunteering',
		'/staff/reports/inventory-spend',
		'/staff/reports/music',
		// Started from the Inbox header, and only worth starting when the queue
		// has something in it. A nav row would offer a session that is empty most
		// of the day, from a place that cannot tell you whether it is.
		'/staff/inbox/daily',
		// Contacts' duplicate view (#2622), reached from the Contacts header.
		'/staff/contacts/duplicates',
		// The System panel's rows, in its own sidebar (#2763).
		'/staff/system/organization',
		'/staff/system/access',
		'/staff/system/audit',
		// Module settings, reached from their module's header (#2763).
		'/staff/inbox/channels',
		'/staff/volunteering/settings'
	]);

	it('leaves no staff page without a highlighted row', () => {
		const orphans = staffPageRoutes().filter((r) => activeNavKey(concrete(r)) === null);
		expect(orphans).toEqual([]);
	});

	it('gives every static staff page either a nav row or an explicit exemption', () => {
		const hrefs = new Set<string>(allStaffNavItems().map((i) => i.href));
		const missing = staffPageRoutes()
			.filter((r) => !r.includes('['))
			.filter((r) => !hrefs.has(r) && !unlinked.has(r));
		expect(missing).toEqual([]);
	});

	it('keeps the exemption list honest', () => {
		const routes = new Set(staffPageRoutes());
		for (const route of unlinked) expect(routes.has(route)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Capability filtering.
//
// Hiding a row is not a guard — `requireCapability` on the remote function is.
// This only stops someone being offered a link that would 403, which is the
// difference between a panel that is narrower for a treasurer and one that is
// visibly broken for them.
// ---------------------------------------------------------------------------

const everyCapability = Object.entries(capabilities).flatMap(([r, actions]) =>
	(actions as readonly string[]).map((a) => `${r}.${a}`)
);

describe('nav capability annotations', () => {
	it('names a real capability on every gated row', () => {
		// A typo here is not a type error at the call site — it is a nav row that
		// is hidden from everyone, forever, silently.
		for (const item of allStaffNavItems()) {
			if (!item.capability) continue;
			expect(everyCapability, `${item.key} names ${item.capability}`).toContain(item.capability);
		}
	});

	it('gates every row except the dashboard', () => {
		const ungated = allStaffNavItems()
			.filter((i) => !i.capability)
			.map((i) => i.key);
		expect(ungated).toEqual(['dashboard']);
	});

	it('leaves no row unreachable by every position at once', () => {
		// A row nobody can see is a page nobody can find. Checked against the union
		// of all positions rather than admin alone, so it still means something
		// after staff is narrowed.
		for (const item of allStaffNavItems()) {
			if (!item.capability) continue;
			const reachable = positionOrder.some((p) => grantsCapability(positions[p], item.capability!));
			expect(reachable, `${item.key} is unreachable`).toBe(true);
		}
	});
});

describe('filterNavItems', () => {
	const tree: StaffNavItem[] = [
		{ key: 'dashboard' as StaffNavKey, label: 'Dashboard', href: '/staff' },
		{
			key: 'equipment' as StaffNavKey,
			label: 'Inventory',
			href: '/staff/inventory',
			capability: 'inventory.read',
			children: [
				{
					key: 'inventory-orders' as StaffNavKey,
					label: 'Orders',
					href: '/staff/inventory/orders',
					capability: 'inventory.manageOrders'
				}
			]
		}
	];

	it('keeps an ungated row', () => {
		expect(filterNavItems(tree, []).map((i) => i.key)).toEqual(['dashboard']);
	});

	it('flattens a parent whose children all fail, when the parent passes', () => {
		// A Collapsible that opens onto nothing reads as broken rather than as
		// empty, but the parent's own page is still the viewer's.
		const out = filterNavItems(tree, ['inventory.read']);
		expect(out.map((i) => i.key)).toEqual(['dashboard', 'equipment']);
		expect(out[1].children).toBeUndefined();
	});

	it('keeps a parent with at least one usable child', () => {
		const held = ['inventory.read', 'inventory.manageOrders'];
		const out = filterNavItems(tree, held);
		expect(out.map((i) => i.key)).toEqual(['dashboard', 'equipment']);
		expect(out[1].children?.map((c) => c.key)).toEqual(['inventory-orders']);
	});

	it('does not mutate the source tree', () => {
		filterNavItems(tree, ['inventory.read', 'inventory.manageOrders']);
		expect(tree[1].children).toHaveLength(1);
	});
});

describe('filterNavSections', () => {
	it('drops a section once its last row goes', () => {
		expect(filterNavSections(staffNavSections, [])).toEqual([]);
	});

	it('gives admin the whole nav back', () => {
		const held = everyCapability;
		const kept = filterNavSections(staffNavSections, held);
		expect(kept.map((s) => s.key)).toEqual(staffNavSections.map((s) => s.key));
	});

	it('gives a treasurer a narrower panel, with Transactions in System', () => {
		const held = everyCapability.filter((c) => grantsCapability(positions.treasurer, c as never));
		const kept = filterNavSections(staffNavSections, held);
		const rows = kept.flatMap((s) => s.items.map((i) => i.key));
		expect(rows.length).toBeLessThan(staffNavSections.flatMap((s) => s.items).length);
		expect(filterNavItems(staffNavBottom, held).map((i) => i.key)).toContain('settings');
		expect(filterNavItems(systemNavItems, held).map((i) => i.key)).toContain('payments');
	});
});

describe('sectionBadge', () => {
	const counts = { inboxUnread: 3, volunteerPending: 2, reviewWaiting: 5 };
	const zero = { inboxUnread: 0, volunteerPending: 0, reviewWaiting: 0 };

	it('sums every badged row in a section, children included', () => {
		const leaf = (key: StaffNavKey, badgeKey?: keyof typeof counts): StaffNavItem => ({
			key,
			label: key,
			href: staffNavTop[0].href,
			badgeKey
		});
		const parent = {
			...leaf('projects', 'reviewWaiting'),
			children: [leaf('gear', 'volunteerPending')]
		};
		const section = {
			key: 'outreach' as const,
			title: 'S',
			items: [leaf('inbox', 'inboxUnread'), leaf('contacts'), parent]
		};
		expect(sectionBadge(section, counts)).toBe(10);
		expect(sectionBadge(section, zero)).toBe(0);
	});

	it("carries Inbox's unread count on Outreach", () => {
		const outreach = staffNavSections.find((s) => s.key === 'outreach')!;
		expect(sectionBadge(outreach, { ...zero, inboxUnread: 4 })).toBe(4);
	});
});

describe('surfaces switched off in code (#2116)', () => {
	const keys = () =>
		filterNavSections(staffNavSections, ['ballot.manage', 'listing.review']).flatMap((sec) =>
			sec.items.map((i) => i.key)
		);

	it('drops Ballots and Classifieds for everyone while off, and keeps them once on', () => {
		const saved = { ...surfaces };
		try {
			surfaces.ballots = false;
			surfaces.classifieds = false;
			expect(keys()).not.toContain('ballots');
			expect(keys()).not.toContain('classifieds');
			surfaces.ballots = true;
			surfaces.classifieds = true;
			expect(keys()).toEqual(expect.arrayContaining(['ballots', 'classifieds']));
		} finally {
			Object.assign(surfaces, saved);
		}
	});
});

describe('the System panel (#2763)', () => {
	it('holds only what spans modules', () => {
		expect(systemNavItems.map((i) => i.key)).toEqual([
			'organization',
			'access',
			'payments',
			'audit'
		]);
	});

	it.each(systemNavItems.map((i) => [i.key, i] as const))(
		'lights %s on its own page',
		(key, row) => {
			expect(activeSystemKey(row.href)).toBe(key);
			expect(activeSystemKey(`${row.href}/x`)).toBe(key);
			expect(inSystemPanel(row.href)).toBe(true);
		}
	);

	it('swaps the sidebar only inside the panel', () => {
		expect(inSystemPanel('/staff/system')).toBe(true);
		expect(inSystemPanel('/staff/systemic')).toBe(false);
		expect(inSystemPanel('/staff/settings')).toBe(false);
	});

	it('gates every row on a real capability someone holds', () => {
		for (const item of systemNavItems) {
			expect(everyCapability).toContain(item.capability);
			expect(positionOrder.some((p) => grantsCapability(positions[p], item.capability!))).toBe(
				true
			);
		}
	});

	it("offers the System row to a holder of any one of its rows' capabilities", () => {
		for (const item of systemNavItems) {
			const kept = filterNavItems(staffNavBottom, [item.capability!]).map((i) => i.key);
			expect(kept, item.key).toContain('settings');
		}
	});
});

describe('the Content panel (#3119)', () => {
	const contentPages = staffPageRoutes().filter((r) => inContentPanel(concrete(r)));

	it('holds Help articles, Local resources and Media', () => {
		expect(contentNavItems.map((i) => i.key)).toEqual(['help', 'local-resources', 'media']);
	});

	it('gates every row on a real capability someone holds', () => {
		for (const item of contentNavItems) {
			expect(everyCapability).toContain(item.capability);
			expect(positionOrder.some((p) => grantsCapability(positions[p], item.capability!))).toBe(
				true
			);
		}
	});

	it("offers the Content row to a holder of any one of its rows' capabilities", () => {
		const sections = staffNavSections.flatMap((s) => s.items);
		for (const item of contentNavItems) {
			const kept = filterNavItems(sections, [item.capability!]).map((i) => i.key);
			expect(kept, item.key).toContain('content');
		}
	});

	it('reaches every page under the panel from one of its rows', () => {
		expect(contentPages).toContain('/staff/help');
		expect(contentPages).toContain('/staff/local-resources/categories');
		const unlit = contentPages.filter((r) => activeContentKey(concrete(r)) === null);
		expect(unlit).toEqual([]);
	});

	it('swaps the sidebar only inside the panel', () => {
		expect(inContentPanel('/staff/content')).toBe(true);
		expect(inContentPanel('/staff/help/abc')).toBe(true);
		expect(inContentPanel('/staff/helpers')).toBe(false);
		expect(inContentPanel('/staff/local-resources-x')).toBe(false);
		expect(inContentPanel('/staff/marketing')).toBe(false);
	});

	it('keeps Content rows out of the main sidebar', () => {
		const main = new Set(allStaffNavItems().map((i) => i.key));
		for (const item of contentNavItems) expect(main.has(item.key), item.key).toBe(false);
	});
});
