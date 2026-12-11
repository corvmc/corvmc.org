import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { billableHours } from './reservation-credit-service';

/**
 * #3511: a new member's tour is a reservation of its own, linked to the booking,
 * and is never charged. A price or free-hours figure read off a stored window
 * has to go through `billableHours`, so every `x.endsAt - x.startsAt` in the
 * remotes and the reservation domain must name `x.tourForReservationId` too.
 */

const ROOTS = ['src/lib/remote', 'src/lib/server/reservation'];
// A series repeats the practice window as a length of time, not as hours charged.
const SERIES = new Set(['src/lib/server/reservation/generation-job.ts']);
const WINDOW = /(\w+(?:\.\w+)*)\.endsAt\.getTime\(\)\s*-\s*\1\.startsAt\.getTime\(\)([^;]*)/g;

function sources(): string[] {
	return ROOTS.flatMap((root) =>
		readdirSync(root, { recursive: true, encoding: 'utf8' })
			.filter((f) => f.endsWith('.ts') && !/\.(spec|test)\.ts$/.test(f))
			.map((f) => join(root, f))
	);
}

describe('billable hours', () => {
	it('charges the whole window of a booking, which holds no tour', () => {
		const startsAt = new Date('2026-07-17T19:00:00Z');
		const endsAt = new Date('2026-07-17T20:30:00Z');
		expect(billableHours({ startsAt, endsAt, tourForReservationId: null })).toBe(1.5);
	});

	it('charges nothing for a tour, which is a reservation of its own (#3511)', () => {
		const startsAt = new Date('2026-07-17T18:30:00Z');
		const endsAt = new Date('2026-07-17T19:00:00Z');
		expect(billableHours({ startsAt, endsAt, tourForReservationId: 'res-1' })).toBe(0);
	});

	it('is the only way a stored window becomes hours', () => {
		const offenders: string[] = [];
		for (const file of sources()) {
			for (const match of readFileSync(file, 'utf8').matchAll(WINDOW)) {
				const [, row, rest] = match;
				const statement = `${match.input!.slice(0, match.index).split(';').pop()}${match[0]}`;
				if (!`${statement}${rest}`.includes(`${row}.tourForReservationId`) && !SERIES.has(file)) {
					offenders.push(`${file}: ${match[0]}`);
				}
			}
		}
		expect(offenders, 'use billableHours(row) for a reservation row').toEqual([]);
	});
});
