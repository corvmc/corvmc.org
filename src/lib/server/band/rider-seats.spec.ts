import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Seats (chair, music stand) against a real SQLite.
 *
 * The class: a scoped save deletes rows it does not show. Whether a gear save
 * leaves a member's chair alone is a `WHERE` on `kind`, and a mocked `db` would
 * agree with the save whether or not that clause were there.
 */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));

const { saveOwnElements, saveElementsFor, appendOwnElements, saveStageNeeds, savePlacements } =
	await import('./rider-service');
const { RiderNotPlaceableError, RiderSeatKindError } = await import('./rider-service');
const { riderElement } = await import('#lib/server/db/schema/rider.js');
const { groupMember } = await import('#lib/server/db/schema/group.js');
const { db } = await import('#lib/server/db/index.js');
const { RIDER_MAX_OUTLETS } = await import('#lib/config.js');

const member = { userId: 'u-1', isAdmin: false };
const admin = { userId: 'u-admin', isAdmin: true };

const rows = () =>
	db
		.select({
			userId: riderElement.userId,
			kind: riderElement.kind,
			label: riderElement.label,
			providedBy: riderElement.providedBy,
			outlets: riderElement.outlets,
			x: riderElement.x
		})
		.from(riderElement)
		.orderBy(riderElement.userId, riderElement.kind);

const kindsOf = async (userId: string) =>
	(await rows()).filter((r) => r.userId === userId).map((r) => r.kind);

beforeEach(async () => {
	sqlite.exec('delete from rider_input');
	sqlite.exec('delete from rider_element');
	sqlite.exec('delete from rider');
	sqlite.exec('delete from group_member');
	for (const userId of ['u-1', 'u-2']) {
		await db.insert(groupMember).values({
			groupId: 'band-1',
			userId,
			role: 'member',
			status: 'active'
		});
	}
});

describe('a gear save and the seats', () => {
	it('keeps the chair and music stand a member set on the stage plot', async () => {
		await saveStageNeeds('band-1', member, 'u-1', { chair: true, musicStand: true });

		await saveOwnElements('band-1', 'u-1', [
			{ kind: 'vocals', label: 'Lead vocal', inputs: [{ label: 'Vox', source: 'mic' }] }
		]);

		expect(await kindsOf('u-1')).toEqual(['chair', 'music_stand', 'vocals']);
	});

	it('keeps seats through an admin save of that corner and through a promotion', async () => {
		await saveStageNeeds('band-1', member, 'u-1', { chair: true, musicStand: false });

		await saveElementsFor('band-1', 'u-1', [{ kind: 'keys', label: 'Nord' }]);
		await appendOwnElements('band-1', 'u-1', [{ kind: 'vocals', label: 'Vocal' }]);

		expect(await kindsOf('u-1')).toEqual(['chair', 'keys', 'vocals']);
	});

	it('refuses a gear draft that names a seat', async () => {
		await expect(
			saveOwnElements('band-1', 'u-1', [{ kind: 'chair', label: 'Chair' }])
		).rejects.toThrow(RiderSeatKindError);
		await expect(
			saveElementsFor('band-1', 'u-1', [{ kind: 'music_stand', label: 'Stand' }])
		).rejects.toThrow(RiderSeatKindError);
	});
});

describe('saveStageNeeds', () => {
	it('adds seats asked of the venue, and takes them off again', async () => {
		await saveStageNeeds('band-1', member, 'u-1', { chair: true, musicStand: false });
		expect(await rows()).toEqual([
			expect.objectContaining({ kind: 'chair', label: 'Chair', providedBy: 'venue' })
		]);

		await saveStageNeeds('band-1', member, 'u-1', { chair: false, musicStand: true });
		expect(await kindsOf('u-1')).toEqual(['music_stand']);

		await saveStageNeeds('band-1', member, 'u-1', { chair: false, musicStand: false });
		expect(await rows()).toEqual([]);
	});

	it('does not duplicate a seat that is already there, or lose where it was placed', async () => {
		await saveStageNeeds('band-1', member, 'u-1', { chair: true, musicStand: false });
		await savePlacements('band-1', member, [
			{ elementId: (await db.select().from(riderElement))[0].id, x: 30, y: 40 }
		]);

		await saveStageNeeds('band-1', member, 'u-1', { chair: true, musicStand: true });

		const chairs = (await rows()).filter((r) => r.kind === 'chair');
		expect(chairs).toHaveLength(1);
		expect(chairs[0].x).toBe(30);
	});

	it('leaves another member’s seats alone', async () => {
		await saveStageNeeds('band-1', { userId: 'u-2', isAdmin: false }, 'u-2', {
			chair: true,
			musicStand: false
		});

		await saveStageNeeds('band-1', member, 'u-1', { chair: false, musicStand: false });

		expect(await kindsOf('u-2')).toEqual(['chair']);
	});

	it('refuses a member setting somebody else’s corner', async () => {
		await expect(
			saveStageNeeds('band-1', member, 'u-2', { chair: true, musicStand: false })
		).rejects.toThrow(RiderNotPlaceableError);
		expect(await rows()).toEqual([]);
	});

	it('lets an admin set a roster member’s, and refuses a stranger', async () => {
		await saveStageNeeds('band-1', admin, 'u-2', { chair: true, musicStand: false });
		expect(await kindsOf('u-2')).toEqual(['chair']);

		await expect(
			saveStageNeeds('band-1', admin, 'nobody', { chair: true, musicStand: false })
		).rejects.toThrow(RiderNotPlaceableError);
	});
});

describe('placement outlets', () => {
	const place = async (caller: typeof member, outlets: number) => {
		const [seat] = await db.select().from(riderElement);
		await savePlacements('band-1', caller, [{ elementId: seat.id, x: 10, y: 10, outlets }]);
		return (await rows())[0].outlets;
	};

	it('are saved on the element and clamped', async () => {
		await saveStageNeeds('band-1', member, 'u-1', { chair: true, musicStand: false });

		expect(await place(member, 3)).toBe(3);
		expect(await place(member, 500)).toBe(RIDER_MAX_OUTLETS);
		expect(await place(member, -4)).toBe(0);
	});

	it('follow the ownership rule of the position', async () => {
		await saveStageNeeds('band-1', { userId: 'u-2', isAdmin: false }, 'u-2', {
			chair: true,
			musicStand: false
		});

		await expect(place(member, 2)).rejects.toThrow(RiderNotPlaceableError);
		expect(await place(admin, 2)).toBe(2);
	});

	it('keep the stored count when a placement leaves them out', async () => {
		await saveStageNeeds('band-1', member, 'u-1', { chair: true, musicStand: false });
		await place(member, 4);

		const [seat] = await db.select().from(riderElement);
		await savePlacements('band-1', member, [{ elementId: seat.id, x: 50, y: 50 }]);

		expect((await rows())[0].outlets).toBe(4);
	});
});
