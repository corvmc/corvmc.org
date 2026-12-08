import { z } from 'zod';
import { query } from '$app/server';
import { form } from './_remote';
import { requireGroupRole } from '#lib/server/group/group-context.js';
import { mapDomainError } from '#lib/server/errors.js';
import { getMembers } from '#lib/server/band/band-service.js';
import { getPackingList } from '#lib/server/band/packing-service.js';
import { listFor } from '#lib/server/media/media-service.js';
import { resolveImageUrl } from '#lib/server/storage.js';
import {
	getRider,
	saveOwnElements,
	saveElementsFor,
	saveRiderSettings,
	savePlacements,
	saveStageNeeds
} from '#lib/server/band/rider-service.js';
import { riderElementsDraftSchema } from '#lib/types/rider.js';
import {
	riderMonitorFormats,
	RIDER_MAX_ELEMENTS,
	RIDER_MAX_OUTLETS,
	RIDER_NOTES_MAX
} from '#lib/config.js';
import { config } from '#lib/server/site-config/site-config-service.js';

/**
 * The band tech rider — see `/band/[slug]/rider`.
 *
 * **Two save functions, not one with a flag.** `saveMyRiderElements` takes no
 * owner at all and writes against the guard's user; `saveMemberRiderElements`
 * names one and is guarded at `admin`. That is the split `updateMyBandMembership`
 * and `updateMemberRemote` already draw over `group_member`, and the reason is
 * written there: keying a mutation on a caller-supplied id when the guard
 * already knows the row is how one member ends up editing another. A single
 * function taking an optional `userId` would be exactly that mistake with a
 * flag in front of it.
 */

const bandIdField = z.string().min(1);

/**
 * The rows arrive as JSON in one hidden field, the shape `LineupEditor`
 * established: a remote form's `FormData` cannot express an array of objects,
 * and a request per row is a round-trip explosion. Malformed JSON is a 422
 * rather than a 500 — the parse is inside the handler, not the schema, because
 * a `.transform()` in a `form()` schema breaks `fields` inference.
 */
const elementsField = z.string();

function parseElements(raw: string) {
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return null;
	}
	const parsed = riderElementsDraftSchema.safeParse(json);
	return parsed.success ? parsed.data : null;
}

/**
 * The rider page's one load-bearing query.
 *
 * Everything the page needs resolves here, where the caller's role is already
 * known — `custom/no-concurrent-remote-queries` rules out fanning several
 * queries out of the component, and past kit 2.64 doing so stops the page
 * rendering at all.
 *
 * `staff` because a staffer advancing a show has to be able to read a
 * rider for a band they are not in. It comes back as `role: 'staff'`, so
 * `canManage` is false and every control renders read-only.
 */
export const getBandRiderPage = query(bandIdField, async (bandId) => {
	const {
		user,
		group: band,
		role
	} = await requireGroupRole({ id: bandId }, 'member', {
		staff: 'band.read'
	});
	const canManage = role === 'owner' || role === 'admin';

	const [rider, members, uploads, consoleChannels, packing] = await Promise.all([
		getRider(band.id),
		getMembers(band.id),
		// Both slots in one statement. These are the band's own uploaded rider and
		// stage plot — the path for a band that would rather hand over the PDF it
		// already has, which stays first-class beside the structured editor.
		listFor('group', band.id, ['rider', 'stage_plot']),
		// What the room can take. The band is told when it asks for more than
		// that, which is the "flag what the room cannot do" half of the Production
		// user story — and far better found out here than at load-in.
		config<number>('venue.consoleChannels'),
		// The step before the rider: the viewer's own stage gear on the packing
		// list, which the page offers to promote or points back to.
		getPackingList(band.id)
	]);

	return {
		bandId: band.id,
		bandName: band.name,
		rider,
		roster: members
			.filter((m) => m.status === 'active')
			.map((m) => ({
				userId: m.userId,
				// `title` is the band's word for who this is — the member's alias when
				// they set one, their account name otherwise. `getMembers` already made
				// that choice, and `getRider` coalesces the same pair for the owner
				// name it returns; re-deriving it anywhere is how the two drift.
				name: m.member.title ?? 'Member',
				role: m.role
			})),
		// `resolveImageUrl`, not `getPublicUrl`: the latter **throws** when
		// `R2_PUBLIC_URL` is unset, which is every local checkout — so one band
		// with an uploaded rider took the whole page down with a 500 rather than
		// rendering the file without a link. A missing URL is a degraded row, not
		// a failed page.
		uploads: uploads.map((u) => ({
			attachmentId: u.attachmentId,
			slot: u.slot,
			url: resolveImageUrl(u.key),
			filename: u.filename,
			contentType: u.contentType
		})),
		canManage,
		viewerId: user.id,
		isStaffViewer: role === 'staff',
		consoleChannels: Number(consoleChannels) || 0,
		packingItems: packing.items.filter((i) => i.userId === user.id && i.riderKind)
	};
});

/**
 * A member replacing their own corner of the rider.
 *
 * No owner field, deliberately — see the module comment.
 */
export const saveMyRiderElements = form(
	z.object({ bandId: bandIdField, elements: elementsField }),
	async (data) => {
		const { user, group: band } = await requireGroupRole({ id: data.bandId }, 'member');
		const elements = parseElements(data.elements);
		if (!elements) return { success: false, message: 'That rider could not be read.' };

		try {
			await saveOwnElements(band.id, user.id, elements);
		} catch (err) {
			mapDomainError(err);
		}
		await getBandRiderPage(band.id).refresh();
		return { success: true };
	}
);

/**
 * An owner or admin replacing somebody else's corner, or the band's shared
 * items.
 *
 * An empty `targetUserId` means the shared set — gear that belongs to the band
 * rather than to a person, which is why it is admin-only: there is no member
 * whose own corner it is.
 */
export const saveMemberRiderElements = form(
	z.object({
		bandId: bandIdField,
		targetUserId: z.string().optional(),
		elements: elementsField
	}),
	async (data) => {
		const { group: band } = await requireGroupRole({ id: data.bandId }, 'admin');
		const elements = parseElements(data.elements);
		if (!elements) return { success: false, message: 'That rider could not be read.' };

		try {
			await saveElementsFor(band.id, data.targetUserId || null, elements);
		} catch (err) {
			mapDomainError(err);
		}
		await getBandRiderPage(band.id).refresh();
		return { success: true };
	}
);

/**
 * The band-level half: who an engineer should call, the monitor format, and the
 * notes that are not an element.
 *
 * Admin-guarded because none of it belongs to one member.
 */
export const saveRiderDetails = form(
	z.object({
		bandId: bandIdField,
		techContactUserId: z.string().optional(),
		monitorFormat: z.enum(riderMonitorFormats).optional(),
		notes: z.string().trim().max(RIDER_NOTES_MAX).optional()
	}),
	async (data) => {
		const { group: band } = await requireGroupRole({ id: data.bandId }, 'admin');
		try {
			await saveRiderSettings(band.id, {
				techContactUserId: data.techContactUserId || null,
				monitorFormat: data.monitorFormat ?? null,
				notes: data.notes ?? null
			});
		} catch (err) {
			mapDomainError(err);
		}
		await getBandRiderPage(band.id).refresh();
		return { success: true };
	}
);

/**
 * Where things stand.
 *
 * Guarded at `member` and then **per element in the service**, because the rule
 * is not a role: you may move your own gear, an owner or admin may move
 * anything. A single guard cannot express that, and the plot only offers you
 * what you may move — so a rejection here is a forged payload, not a user
 * mistake, and it fails loudly rather than dropping half the save.
 *
 * One field of JSON for the whole stage rather than a request per item: a drag
 * ends in one save, and twelve round trips for one gesture is the round-trip
 * explosion the editor's hidden-field shape exists to avoid.
 */
export const saveRiderPlacements = form(
	z.object({ bandId: bandIdField, placements: z.string() }),
	async (data) => {
		const { user, group: band, role } = await requireGroupRole({ id: data.bandId }, 'member');

		let parsed: unknown;
		try {
			parsed = JSON.parse(data.placements);
		} catch {
			return { success: false, message: 'That layout could not be read.' };
		}

		const schema = z
			.array(
				z.object({
					elementId: z.string().min(1),
					x: z.number().nullable(),
					y: z.number().nullable(),
					outlets: z.number().int().min(0).max(RIDER_MAX_OUTLETS).optional()
				})
			)
			.max(RIDER_MAX_ELEMENTS);

		const placements = schema.safeParse(parsed);
		if (!placements.success) return { success: false, message: 'That layout could not be read.' };

		try {
			await savePlacements(
				band.id,
				{ userId: user.id, isAdmin: role === 'owner' || role === 'admin' },
				placements.data
			);
		} catch (err) {
			mapDomainError(err);
		}

		await getBandRiderPage(band.id).refresh();
		return { success: true };
	}
);

/**
 * A member's chair and music stand, from the stage plot tab.
 *
 * Guarded at `member`, with the target checked in the service: your own corner,
 * or any roster member's if you are an owner or admin. It writes only the seat
 * rows, so it cannot reach a channel.
 */
export const saveRiderStageNeeds = form(
	z.object({
		bandId: bandIdField,
		targetUserId: z.string().min(1),
		chair: z.boolean().default(false),
		musicStand: z.boolean().default(false)
	}),
	async (data) => {
		const { user, group: band, role } = await requireGroupRole({ id: data.bandId }, 'member');

		try {
			await saveStageNeeds(
				band.id,
				{ userId: user.id, isAdmin: role === 'owner' || role === 'admin' },
				data.targetUserId,
				{ chair: data.chair, musicStand: data.musicStand }
			);
		} catch (err) {
			mapDomainError(err);
		}

		await getBandRiderPage(band.id).refresh();
		return { success: true };
	}
);
