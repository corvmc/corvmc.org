/**
 * The #3414 one-off that comps past unpaid bookings. Replays every migration into
 * real SQLite, seeds rows around each clause of its predicate, then runs the
 * waiver's SQL, and again, because a second run must match nothing. The audit
 * date and time are hand-written SQL, so they are checked against the helpers
 * `comp()` uses, on both sides of each DST change.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { migratedSqlite } from '#lib/server/testing/migrated-sqlite.js';
import { DEFAULT_TIMEZONE } from '#lib/config.js';
import { formatDateInTz, formatTimeInTz } from './timezone';

const migrationsFolder = join(import.meta.dirname, '..', '..', '..', '..', 'migrations');
const waiverDir = readdirSync(migrationsFolder).find((d) =>
	d.endsWith('_reservation_stale_unpaid_waiver')
)!;
const waiverSql = readFileSync(join(migrationsFolder, waiverDir, 'migration.sql'), 'utf8');

const { sqlite } = migratedSqlite();

const at = (...utc: [number, number, number, number, number]) =>
	Date.UTC(utc[0], utc[1] - 1, utc[2], utc[3], utc[4]) / 1000;

const PAST = at(2026, 7, 15, 19, 0);
const CUTOFF = 1795507200;

function runWaiver() {
	for (const statement of waiverSql.split('--> statement-breakpoint')) sqlite.exec(statement);
}

type Row = {
	status?: string;
	bookerType?: string;
	cashDue?: number | null;
	paidAt?: number | null;
	refundedAt?: number | null;
	startsAt?: number;
	endsAt?: number;
};

function insert(id: string, o: Row = {}) {
	const startsAt = o.startsAt ?? PAST;
	sqlite
		.prepare(
			`INSERT INTO reservation (id, booker_type, booker_id, created_by_user_id, status,
			  cash_due_cents, paid_at, refunded_at, starts_at, ends_at, created_at, updated_at)
			 VALUES (?, ?, 'member-1', 'member-1', ?, ?, ?, ?, ?, ?, 1, 1)`
		)
		.run(
			id,
			o.bookerType ?? 'user',
			o.status ?? 'confirmed',
			o.cashDue === undefined ? 4500 : o.cashDue,
			o.paidAt ?? null,
			o.refundedAt ?? null,
			startsAt,
			o.endsAt ?? startsAt + 7200
		);
}

const cashDue = (id: string) =>
	(
		sqlite.prepare(`SELECT cash_due_cents AS c FROM reservation WHERE id = ?`).get(id) as {
			c: number | null;
		}
	).c;

function audits(id: string) {
	return (
		sqlite
			.prepare(
				`SELECT actor_user_id, actor_name, actor_email, subject_type, subject_id, subject_label, details
				 FROM audit_log WHERE action = 'reservation.comped'
				   AND json_extract(details, '$.reservationId') = ?`
			)
			.all(id) as Record<string, string | null>[]
	).map((r) => ({ ...r, details: JSON.parse(r.details!) }));
}

const snapshot = () => ({
	reservations: sqlite.prepare(`SELECT * FROM reservation ORDER BY id`).all(),
	audits: sqlite.prepare(`SELECT id FROM audit_log ORDER BY id`).all()
});

const WAIVED = ['priced', 'unpriced'];
const UNTOUCHED = [
	'hold-production',
	'hold-event',
	'paid',
	'refunded',
	'completed',
	'cancelled',
	'zero',
	'after-cutoff'
];

// Seconds in [start, start + 2h) either side of each 2026 DST change, plus a
// booking whose local date differs from its UTC date.
const SLOTS: Record<string, number> = {
	'pdt-evening': PAST,
	'pdt-previous-local-day': at(2026, 7, 15, 5, 0),
	'before-spring-forward': at(2026, 3, 8, 9, 30),
	'after-spring-forward': at(2026, 3, 8, 10, 0),
	'before-fall-back': at(2026, 11, 1, 8, 30),
	'after-fall-back': at(2026, 11, 1, 9, 0),
	'pst-previous-local-day': at(2026, 11, 20, 3, 30)
};

beforeAll(() => {
	sqlite.exec(
		`INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
		 VALUES ('member-1', 'Mia Member', 'mia@example.com', 0, unixepoch(), unixepoch())`
	);
	insert('priced', { cashDue: 4500 });
	insert('unpriced', { cashDue: null });
	insert('hold-production', { bookerType: 'production' });
	insert('hold-event', { bookerType: 'event_listing' });
	insert('paid', { paidAt: PAST });
	insert('refunded', { refundedAt: PAST });
	insert('completed', { status: 'completed' });
	insert('cancelled', { status: 'cancelled' });
	insert('zero', { cashDue: 0 });
	insert('after-cutoff', { startsAt: CUTOFF - 3600 });
	for (const [id, startsAt] of Object.entries(SLOTS)) insert(id, { startsAt });
	runWaiver();
});

afterAll(() => sqlite.close());

describe('stale unpaid waiver', () => {
	it('zeroes what a past confirmed booking owed, priced or not', () => {
		for (const id of WAIVED) expect(cashDue(id)).toBe(0);
	});

	it('writes one System comped audit row on the booking member, with the amount waived', () => {
		for (const [id, waivedCents] of [
			['priced', 4500],
			['unpriced', 0]
		] as const) {
			const rows = audits(id);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				actor_user_id: null,
				actor_name: 'System',
				actor_email: '',
				subject_type: 'user',
				subject_id: 'member-1',
				subject_label: 'Mia Member'
			});
			expect(rows[0].details.waivedCents).toBe(waivedCents);
		}
	});

	it.each(UNTOUCHED)('leaves %s alone', (id) => {
		expect(cashDue(id)).toBe(id === 'zero' ? 0 : 4500);
		expect(audits(id)).toHaveLength(0);
	});

	it.each(Object.keys(SLOTS))(
		'records the slot of %s as formatDateInTz and formatTimeInTz do',
		(id) => {
			const startsAt = SLOTS[id];
			const start = new Date(startsAt * 1000);
			const end = new Date((startsAt + 7200) * 1000);
			expect(audits(id)[0].details).toMatchObject({
				date: formatDateInTz(start, DEFAULT_TIMEZONE),
				startTime: formatTimeInTz(start, DEFAULT_TIMEZONE),
				endTime: formatTimeInTz(end, DEFAULT_TIMEZONE)
			});
		}
	);

	it('changes nothing on a second run', () => {
		const before = snapshot();
		runWaiver();
		expect(snapshot()).toEqual(before);
	});
});
