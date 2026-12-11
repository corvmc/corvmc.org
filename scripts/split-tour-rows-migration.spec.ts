import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync, globSync } from 'node:fs';
import { migratedSqlite } from '../src/lib/server/testing/migrated-sqlite';

/**
 * The committed migration that gives each booking's stored tour a row of its own
 * (#3511), run over a booking in every state it can meet. Money and door access
 * hang off these rows, so the split must keep the practice window the member
 * pays for, add no charge, and change nothing the second time.
 */

const [file] = globSync('migrations/*_split_tour_rows/migration.sql');
const statements = readFileSync(file, 'utf8')
	.split('--> statement-breakpoint')
	.map((s) => s.trim())
	.filter(Boolean);

// The schema as it stood before this migration, so the rows below are ones
// production holds: a stored `tour_minutes` and no tour row.
const { sqlite } = migratedSqlite({ through: 'smooth_malcolm_colcord' });
const run = () => statements.forEach((s) => sqlite.exec(s));

const at = (minutes: number) => 1_900_000_000 + minutes * 60;

function seed(
	id: string,
	status: string,
	tourMinutes: number,
	opts: { starts?: number; ends?: number; linkTo?: string; cash?: number } = {}
) {
	sqlite
		.prepare(
			`insert into reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at,
				ends_at, tour_minutes, tour_for_reservation_id, cash_due_cents)
			 values (?, 'user', 'u-wren', 'u-wren', ?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			status,
			at(opts.starts ?? 60),
			at(opts.ends ?? 180),
			tourMinutes,
			opts.linkTo ?? null,
			opts.cash ?? null
		);
}

type Row = {
	id: string;
	status: string;
	starts_at: number;
	ends_at: number;
	tour_minutes: number;
	cash_due_cents: number | null;
	credits_used: number | null;
	tour_for_reservation_id: string | null;
	booker_type: string;
	created_by_user_id: string;
};

const all = () => sqlite.prepare('select * from reservation order by starts_at, id').all() as Row[];
const tourOf = (id: string) => all().filter((r) => r.tour_for_reservation_id === id);
const byId = (id: string) => all().find((r) => r.id === id)!;

describe('split tour rows migration', () => {
	beforeEach(() => {
		sqlite.exec('delete from reservation');
	});

	it('splits each live booking into a practice row and a free tour row', () => {
		seed('confirmed', 'confirmed', 30, { starts: 30, ends: 180, cash: 4500 });
		seed('completed', 'completed', 30, { starts: 30, ends: 180, cash: 0 });
		run();

		for (const id of ['confirmed', 'completed']) {
			const practice = byId(id);
			expect(practice.starts_at).toBe(at(60));
			expect(practice.ends_at).toBe(at(180));
			expect(practice.tour_minutes).toBe(0);
			const [tour] = tourOf(id);
			expect(tour).toMatchObject({
				status: practice.status,
				starts_at: at(30),
				ends_at: at(60),
				cash_due_cents: 0,
				credits_used: 0,
				booker_type: 'user',
				created_by_user_id: 'u-wren'
			});
			expect(tourOf(id)).toHaveLength(1);
		}
		// The price the member owes is the practice window's, untouched.
		expect(byId('confirmed').cash_due_cents).toBe(4500);
	});

	it('only re-times a cancelled or waitlisted booking', () => {
		seed('cancelled', 'cancelled', 30, { starts: 30 });
		seed('waitlisted', 'waitlisted', 30, { starts: 30 });
		run();

		for (const id of ['cancelled', 'waitlisted']) {
			expect(byId(id).starts_at).toBe(at(60));
			expect(byId(id).tour_minutes).toBe(0);
			expect(tourOf(id)).toEqual([]);
		}
	});

	it('leaves a booking with no tour, a split pair and a window shorter than the tour alone', () => {
		seed('plain', 'confirmed', 0);
		seed('pair', 'confirmed', 0);
		seed('pair-tour', 'confirmed', 0, { starts: 30, ends: 60, linkTo: 'pair' });
		seed('short', 'confirmed', 60, { starts: 30, ends: 90 });
		const before = all();
		run();
		expect(all()).toEqual(before);
	});

	it('changes nothing when it runs again', () => {
		seed('a', 'confirmed', 30, { starts: 30, ends: 180 });
		seed('b', 'cancelled', 30, { starts: 30 });
		seed('c', 'completed', 0);
		run();
		const once = all();
		expect(once).toHaveLength(4);
		run();
		expect(all()).toEqual(once);
	});

	it('does not add a second tour to a booking that has one', () => {
		seed('p', 'confirmed', 30, { starts: 30, ends: 180 });
		seed('p-tour', 'confirmed', 0, { starts: 30, ends: 60, linkTo: 'p' });
		run();
		expect(tourOf('p')).toHaveLength(1);
	});
});
