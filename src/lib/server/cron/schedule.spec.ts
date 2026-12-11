import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { CRON_MONITORS, CRON_SCHEDULE, monitorSlug, runScheduledJobs } from './schedule';
import type { CronCheckIn } from './sentry-check-in';

const env = { ORIGIN: 'https://corvmc.test', CRON_SECRET: 'test-secret' };

const ALL_ENDPOINTS = [
	'/api/cron/auto-complete',
	'/api/cron/lock-job-requested',
	'/api/cron/cancel-stale-tickets',
	'/api/cron/expire-waitlisted',
	'/api/cron/wake-snoozed',
	'/api/cron/lift-lapsed-removals',
	'/api/cron/reminders',
	'/api/cron/generate-recurring-reservations',
	'/api/cron/lock-access',
	'/api/cron/lock-sync',
	'/api/cron/send-campaigns',
	'/api/cron/send-outbox',
	'/api/cron/complete-shifts',
	'/api/cron/sweep-media',
	'/api/cron/schedule-radio',
	'/api/cron/sweep-audio-purchases',
	'/api/cron/sweep-membership-gifts',
	'/api/cron/sweep-incidents',
	'/api/cron/sweep-contacts',
	'/api/cron/open-tasks',
	'/api/cron/expire-credits',
	'/api/cron/sweep-audit-log',
	'/api/cron/import-partner-calendars',
	'/api/cron/reconcile-ledger',
	'/api/cron/sweep-door-sales'
];

function okFetcher() {
	return vi.fn<(request: Request) => Promise<Response>>(
		async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
	);
}

function wranglerCrons(): string[] {
	const toml = readFileSync(new URL('../../../../wrangler.toml', import.meta.url), 'utf8');
	const block = /^crons\s*=\s*\[([\s\S]*?)^\]/m.exec(toml)?.[1] ?? '';
	return [...block.matchAll(/^\s*"([^"]+)"/gm)].map((m) => m[1]);
}

/** Cells of each body row of the markdown table whose header starts `| <first column>`. */
function docTable(doc: string, firstColumn: string): string[][] {
	const md = readFileSync(new URL(`../../../../docs/architecture/${doc}`, import.meta.url), 'utf8');
	const lines = md.split('\n');
	const start = lines.findIndex((l) => new RegExp(`^\\|\\s*${firstColumn}\\s*\\|`).test(l));
	const rows: string[][] = [];
	if (start === -1) return rows;
	for (const line of lines.slice(start + 2)) {
		if (!line.startsWith('|')) break;
		rows.push(line.split('|').slice(1, -1));
	}
	return rows;
}

const ticked = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

describe('CRON_SCHEDULE', () => {
	it('has exactly the triggers wrangler.toml registers', () => {
		const crons = wranglerCrons();
		expect(crons.length).toBeGreaterThan(0);
		expect(crons.toSorted()).toEqual(Object.keys(CRON_SCHEDULE).toSorted());
	});

	// Cloudflare numbers weekdays 1 = Sunday; Sentry, which receives the same
	// string as the monitor schedule, numbers them 1 = Monday. A name means one
	// day to both (#1328).
	it.each(Object.keys(CRON_SCHEDULE))('names its weekday rather than numbering it: %s', (cron) => {
		const dayOfWeek = cron.split(/\s+/)[4];
		expect(dayOfWeek).not.toMatch(/\d/);
	});

	it('reconciles the ledger on Mondays', () => {
		expect(CRON_SCHEDULE['0 17 * * MON']).toEqual(['/api/cron/reconcile-ledger']);
	});

	it('covers every cron endpoint exactly once', () => {
		const scheduled = Object.values(CRON_SCHEDULE).flat();
		expect(scheduled.toSorted()).toEqual(ALL_ENDPOINTS.toSorted());
	});

	it('runs the daily batch in dependency order (generation before locks)', () => {
		expect(CRON_SCHEDULE['0 16 * * *']).toEqual([
			'/api/cron/generate-recurring-reservations',
			'/api/cron/lock-access',
			'/api/cron/cancel-stale-tickets',
			'/api/cron/sweep-audio-purchases',
			'/api/cron/sweep-membership-gifts',
			// Seven-year incident retention (#1468). Owns no media.
			'/api/cron/sweep-incidents',
			'/api/cron/sweep-contacts',
			'/api/cron/open-tasks',
			'/api/cron/expire-credits',
			// 24-month audit retention (#1376), after the sweep that writes audit rows.
			'/api/cron/sweep-audit-log',
			'/api/cron/import-partner-calendars',
			// Last: it reaps what every job above may have deleted, and nothing
			// downstream reads its result.
			'/api/cron/sweep-media'
		]);
	});

	it('matches the operations manual table, row for row and in order', () => {
		const rows = docTable('operations-manual.md', 'Cron \\(UTC\\)');
		expect(rows.length).toBeGreaterThan(0);
		const table = Object.fromEntries(rows.map(([cron, paths]) => [ticked(cron)[0], ticked(paths)]));
		expect(table).toEqual(CRON_SCHEDULE);
	});

	it('matches the architecture overview table, endpoint for endpoint', () => {
		const rows = docTable('overview.md', 'Endpoint');
		expect(rows.length).toBeGreaterThan(0);
		const table = rows.map(([path, , cron]) => `${ticked(cron)[0]} ${ticked(path)[0]}`);
		const schedule = Object.entries(CRON_SCHEDULE).flatMap(([cron, paths]) =>
			paths.map((path) => `${cron} ${path}`)
		);
		expect(table.toSorted()).toEqual(schedule.toSorted());
	});

	it('drains reminders after complete-shifts, which decides what is owed', () => {
		const tick = CRON_SCHEDULE['*/15 * * * *'];
		expect(tick.indexOf('/api/cron/reminders')).toBeGreaterThan(
			tick.indexOf('/api/cron/complete-shifts')
		);
	});

	// door_code_ready keys on lockSyncedAt, so the notice goes out on the same
	// tick the code is confirmed rather than fifteen minutes later (#1495).
	it('confirms door-code sync before draining reminders', () => {
		const tick = CRON_SCHEDULE['*/15 * * * *'];
		expect(tick).toContain('/api/cron/lock-sync');
		expect(tick.indexOf('/api/cron/lock-sync')).toBeLessThan(tick.indexOf('/api/cron/reminders'));
	});
});

const RETIRE_STEP = 'docs/architecture/operations-manual.md#retiring-a-cron-job';

/** Every way `monitors` and `schedule` disagree, each phrased as the fix. */
function monitorProblems(
	schedule: Record<string, string[]>,
	monitors: typeof CRON_MONITORS
): string[] {
	const problems: string[] = [];
	const bySlug = new Map<string, string[]>();
	for (const path of Object.values(schedule).flat()) {
		const slug = monitorSlug(path);
		bySlug.set(slug, [...(bySlug.get(slug) ?? []), path]);
	}
	for (const [slug, paths] of bySlug) {
		const entry = monitors[slug];
		if (paths.length > 1) {
			problems.push(
				`${paths.join(' and ')} share slug ${slug}: two jobs would report to one monitor`
			);
		}
		if (entry === undefined) {
			problems.push(`add '${slug}': 'live' to CRON_MONITORS`);
		} else if (entry !== 'live') {
			problems.push(
				`${slug} was retired (${entry.ref}): a disabled monitor records no check-ins, so pick a new endpoint name`
			);
		}
	}
	for (const [slug, entry] of Object.entries(monitors)) {
		if (entry === 'live' && !bySlug.has(slug)) {
			problems.push(
				`mark ${slug} retired in CRON_MONITORS, and disable its Sentry monitor (${RETIRE_STEP})`
			);
		}
	}
	return problems;
}

describe('CRON_MONITORS', () => {
	it('agrees with CRON_SCHEDULE', () => {
		expect(monitorProblems(CRON_SCHEDULE, CRON_MONITORS)).toEqual([]);
	});

	it('keeps the four monitors #1198 merged away as retired', () => {
		for (const slug of [
			'shift-feedback',
			'reservation-reminders',
			'shift-reminders',
			'confirmation-reminders'
		]) {
			expect(CRON_MONITORS[slug]).toEqual({ retired: '2026-09-17', ref: '#1198' });
		}
	});

	it.each(Object.entries(CRON_MONITORS).filter(([, entry]) => entry !== 'live'))(
		'dates and cites the retirement of %s',
		(_slug, entry) => {
			expect(entry).toEqual({
				retired: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
				ref: expect.stringMatching(/^#\d+$/)
			});
		}
	);

	it('fails a live slug removed from the schedule without retiring it', () => {
		const problems = monitorProblems({ '* * * * *': ['/api/cron/a'] }, { a: 'live', b: 'live' });
		expect(problems).toEqual([
			`mark b retired in CRON_MONITORS, and disable its Sentry monitor (${RETIRE_STEP})`
		]);
	});

	it('fails a scheduled slug missing from the manifest', () => {
		const problems = monitorProblems(
			{ '* * * * *': ['/api/cron/a', '/api/cron/new'] },
			{ a: 'live' }
		);
		expect(problems).toEqual([`add 'new': 'live' to CRON_MONITORS`]);
	});

	it('fails two paths that share a slug', () => {
		const problems = monitorProblems(
			{ '* * * * *': ['/api/cron/a'], '0 * * * *': ['/api/other/a'] },
			{ a: 'live' }
		);
		expect(problems).toEqual([
			'/api/cron/a and /api/other/a share slug a: two jobs would report to one monitor'
		]);
	});

	it('fails a retired slug that is scheduled again', () => {
		const problems = monitorProblems(
			{ '* * * * *': ['/api/cron/old'] },
			{ old: { retired: '2026-01-01', ref: '#1' } }
		);
		expect(problems).toEqual([
			'old was retired (#1): a disabled monitor records no check-ins, so pick a new endpoint name'
		]);
	});
});

describe('monitorSlug', () => {
	it('is the endpoint basename', () => {
		expect(monitorSlug('/api/cron/send-campaigns')).toBe('send-campaigns');
	});
});

describe('runScheduledJobs', () => {
	it('POSTs each mapped endpoint at ORIGIN with the bearer secret', async () => {
		const fetcher = okFetcher();

		const results = await runScheduledJobs('*/15 * * * *', env, fetcher);

		expect(fetcher).toHaveBeenCalledTimes(9);
		const requests = fetcher.mock.calls.map(([request]: [Request]) => request);
		expect(requests.map((r) => r.url)).toEqual([
			'https://corvmc.test/api/cron/auto-complete',
			'https://corvmc.test/api/cron/complete-shifts',
			'https://corvmc.test/api/cron/expire-waitlisted',
			'https://corvmc.test/api/cron/wake-snoozed',
			'https://corvmc.test/api/cron/lift-lapsed-removals',
			'https://corvmc.test/api/cron/lock-sync',
			'https://corvmc.test/api/cron/reminders',
			'https://corvmc.test/api/cron/schedule-radio',
			'https://corvmc.test/api/cron/sweep-door-sales'
		]);
		for (const request of requests) {
			expect(request.method).toBe('POST');
			expect(request.headers.get('authorization')).toBe('Bearer test-secret');
		}
		expect(results.every((r) => r.ok)).toBe(true);
	});

	// Kit 3 answers a POST with no Origin and no content type 403, before hooks or
	// the route run. Only a production build applies the rule, so nothing else sees it.
	it('sends a content type, or kit refuses the job as a cross-site form post', async () => {
		const fetcher = okFetcher();

		await runScheduledJobs('*/15 * * * *', env, fetcher);

		for (const [request] of fetcher.mock.calls as [Request][]) {
			expect(request.headers.get('content-type')).toBe('application/json');
		}
	});

	it('awaits jobs sequentially, not in parallel', async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const fetcher = vi.fn(async () => {
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 0));
			inFlight--;
			return new Response('{}', { status: 200 });
		});

		await runScheduledJobs('0 16 * * *', env, fetcher);

		expect(fetcher).toHaveBeenCalledTimes(CRON_SCHEDULE['0 16 * * *'].length);
		expect(maxInFlight).toBe(1);
	});

	it('continues past a job that throws and reports the failure', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const fetcher = vi
			.fn<(request: Request) => Promise<Response>>()
			.mockRejectedValueOnce(new Error('boom'))
			.mockImplementation(async () => new Response('{}', { status: 200 }));

		const results = await runScheduledJobs('*/15 * * * *', env, fetcher);

		expect(fetcher).toHaveBeenCalledTimes(9);
		expect(results).toEqual([
			{ path: '/api/cron/auto-complete', ok: false, error: 'boom' },
			{ path: '/api/cron/complete-shifts', ok: true, status: 200 },
			{ path: '/api/cron/expire-waitlisted', ok: true, status: 200 },
			{ path: '/api/cron/wake-snoozed', ok: true, status: 200 },
			{ path: '/api/cron/lift-lapsed-removals', ok: true, status: 200 },
			{ path: '/api/cron/lock-sync', ok: true, status: 200 },
			{ path: '/api/cron/reminders', ok: true, status: 200 },
			{ path: '/api/cron/schedule-radio', ok: true, status: 200 },
			{ path: '/api/cron/sweep-door-sales', ok: true, status: 200 }
		]);
	});

	it('marks non-2xx responses as failed without stopping the batch', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const fetcher = vi
			.fn<(request: Request) => Promise<Response>>()
			.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
			.mockImplementation(async () => new Response('{}', { status: 200 }));

		const results = await runScheduledJobs('*/15 * * * *', env, fetcher);

		expect(results.map((r) => ({ ok: r.ok, status: r.status }))).toEqual([
			{ ok: false, status: 401 },
			{ ok: true, status: 200 },
			{ ok: true, status: 200 },
			{ ok: true, status: 200 },
			{ ok: true, status: 200 },
			{ ok: true, status: 200 },
			{ ok: true, status: 200 },
			{ ok: true, status: 200 },
			{ ok: true, status: 200 }
		]);
	});

	it('brackets each job with paired in_progress → ok check-ins', async () => {
		const fetcher = okFetcher();
		let n = 0;
		const checkIn = vi.fn(async ({ status }: { slug: string; status: string }) =>
			status === 'in_progress' ? `ci-${++n}` : undefined
		);

		await runScheduledJobs('*/15 * * * *', env, fetcher, checkIn);

		const opened = checkIn.mock.calls.filter(([opts]) => opts.status === 'in_progress');
		expect(opened.map(([opts]) => opts.slug)).toEqual(
			CRON_SCHEDULE['*/15 * * * *'].map(monitorSlug)
		);
		expect(checkIn.mock.calls.map(([opts]) => opts)).toEqual([
			{ slug: 'auto-complete', status: 'in_progress', cron: '*/15 * * * *' },
			{ slug: 'auto-complete', status: 'ok', checkInId: 'ci-1' },
			{ slug: 'complete-shifts', status: 'in_progress', cron: '*/15 * * * *' },
			{ slug: 'complete-shifts', status: 'ok', checkInId: 'ci-2' },
			{ slug: 'expire-waitlisted', status: 'in_progress', cron: '*/15 * * * *' },
			{ slug: 'expire-waitlisted', status: 'ok', checkInId: 'ci-3' },
			{ slug: 'wake-snoozed', status: 'in_progress', cron: '*/15 * * * *' },
			{ slug: 'wake-snoozed', status: 'ok', checkInId: 'ci-4' },
			{ slug: 'lift-lapsed-removals', status: 'in_progress', cron: '*/15 * * * *' },
			{ slug: 'lift-lapsed-removals', status: 'ok', checkInId: 'ci-5' },
			{ slug: 'lock-sync', status: 'in_progress', cron: '*/15 * * * *' },
			{ slug: 'lock-sync', status: 'ok', checkInId: 'ci-6' },
			{ slug: 'reminders', status: 'in_progress', cron: '*/15 * * * *' },
			{ slug: 'reminders', status: 'ok', checkInId: 'ci-7' },
			{ slug: 'schedule-radio', status: 'in_progress', cron: '*/15 * * * *' },
			{ slug: 'schedule-radio', status: 'ok', checkInId: 'ci-8' },
			{ slug: 'sweep-door-sales', status: 'in_progress', cron: '*/15 * * * *' },
			{ slug: 'sweep-door-sales', status: 'ok', checkInId: 'ci-9' }
		]);
	});

	it('reports error check-ins for thrown and non-2xx jobs', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const fetcher = vi
			.fn<(request: Request) => Promise<Response>>()
			.mockRejectedValueOnce(new Error('boom'))
			.mockImplementationOnce(async () => new Response('nope', { status: 500 }))
			.mockImplementation(async () => new Response('{}', { status: 200 }));
		const checkIn = vi.fn(async ({ status }: { status: string }) =>
			status === 'in_progress' ? 'ci-x' : undefined
		);

		await runScheduledJobs('*/15 * * * *', env, fetcher, checkIn);

		const closes = checkIn.mock.calls
			.map(([opts]) => opts as { status: string; checkInId?: string })
			.filter((o) => o.status !== 'in_progress');
		expect(closes.map((o) => o.status)).toEqual([
			'error',
			'error',
			'ok',
			'ok',
			'ok',
			'ok',
			'ok',
			'ok',
			'ok'
		]);
		expect(closes.every((o) => o.checkInId === 'ci-x')).toBe(true);
	});

	// JAVASCRIPT-SVELTEKIT-21: the close must carry the id the open used, or it
	// creates a second check-in and the first times out as a phantom outage.
	it('closes with the id the opening check-in reported', async () => {
		const fetcher = okFetcher();
		const checkIn = vi.fn<CronCheckIn>(async () => 'ci-generated');

		await runScheduledJobs('*/5 * * * *', env, fetcher, checkIn);

		// An opening and a closing check-in per job on this trigger.
		expect(checkIn).toHaveBeenCalledTimes(2 * CRON_SCHEDULE['*/5 * * * *'].length);
		expect(checkIn.mock.calls[1][0]).toEqual({
			slug: 'send-campaigns',
			status: 'ok',
			checkInId: 'ci-generated'
		});
	});

	it('runs nothing for an unmapped cron expression', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const fetcher = okFetcher();

		const results = await runScheduledJobs('59 23 * * *', env, fetcher);

		expect(fetcher).not.toHaveBeenCalled();
		expect(results).toEqual([]);
	});
});
