import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { directoryEntry } from '#lib/server/db/schema/directory.js';
import { mediaAttachment } from '#lib/server/db/schema/media.js';
import { rider, riderElement, riderInput } from '#lib/server/db/schema/rider.js';
import { liveRiderRequests } from '#lib/server/production/artifact-request-service.js';
import { riderDocuments, type RiderDocumentCounts } from '#lib/utils/rider-documents.js';
import type { RiderAskInput } from './band-dashboard.js';

/**
 * The counts `riderDocuments()` reads, for one band. Two reads: the structured
 * rider, and its uploaded files. The bill-wide version is in `rider-service`.
 */
export async function riderDocumentCountsFor(groupId: string): Promise<RiderDocumentCounts> {
	const [[rows], [files]] = await Promise.all([
		db
			.select({
				channels: sql<number>`count(${riderInput.id})`,
				elements: sql<number>`count(distinct ${riderElement.id})`,
				placed: sql<number>`count(distinct case when ${riderElement.x} is not null and ${riderElement.y} is not null then ${riderElement.id} end)`,
				techContact: sql<number>`max(case when ${rider.techContactUserId} is not null then 1 else 0 end)`
			})
			.from(rider)
			.leftJoin(riderElement, eq(riderElement.riderId, rider.id))
			.leftJoin(riderInput, eq(riderInput.elementId, riderElement.id))
			.where(eq(rider.groupId, groupId)),
		db
			.select({
				riderFiles: sql<number>`coalesce(sum(case when ${mediaAttachment.slot} = 'rider' then 1 else 0 end), 0)`,
				plotFiles: sql<number>`coalesce(sum(case when ${mediaAttachment.slot} = 'stage_plot' then 1 else 0 end), 0)`
			})
			.from(mediaAttachment)
			.where(
				and(
					eq(mediaAttachment.attachableType, 'group'),
					eq(mediaAttachment.attachableId, groupId),
					inArray(mediaAttachment.slot, ['rider', 'stage_plot'])
				)
			)
	]);
	return {
		channels: Number(rows?.channels ?? 0),
		elements: Number(rows?.elements ?? 0),
		placed: Number(rows?.placed ?? 0),
		techContact: Number(rows?.techContact ?? 0) > 0,
		riderFiles: Number(files?.riderFiles ?? 0),
		plotFiles: Number(files?.plotFiles ?? 0)
	};
}

/**
 * Upcoming shows where staff asked this band for its tech rider, each with how
 * far along the band's rider is. Empty when the band has no directory listing
 * (nobody can ask it) or no live ask, without reading the rider.
 */
export async function bandRiderAsks(groupId: string): Promise<RiderAskInput[]> {
	const [entry] = await db
		.select({ id: directoryEntry.id })
		.from(directoryEntry)
		.where(eq(directoryEntry.groupId, groupId))
		.limit(1);
	if (!entry) return [];

	const asks = await liveRiderRequests(entry.id);
	if (asks.length === 0) return [];

	const documents = riderDocuments(await riderDocumentCountsFor(groupId));
	return asks.map((ask) => ({ ...ask, documents }));
}
