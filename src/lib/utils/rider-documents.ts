/**
 * The three documents a band's rider is made of, and how far along each is.
 *
 * One function so every surface gives the same answer. Not "every member has
 * channels": a non-playing member would block it forever. Not a redefinition
 * of `EventRiderSummary.empty`, because artifact requests treat `!empty` as
 * "the tech rider arrived".
 */
import {
	riderDocumentKeys,
	riderDocumentSlugs,
	type RiderDocKey,
	type RiderDocState
} from '#lib/config.js';

export interface RiderDocumentCounts {
	channels: number;
	elements: number;
	/** Elements with both coordinates set. */
	placed: number;
	techContact: boolean;
	/** Files in the `rider` slot. */
	riderFiles: number;
	/** Files in the `stage_plot` slot. */
	plotFiles: number;
}

export function riderDocuments(counts: RiderDocumentCounts): Record<RiderDocKey, RiderDocState> {
	const { channels, elements, placed, techContact, riderFiles, plotFiles } = counts;

	const stagePlot: RiderDocState =
		plotFiles > 0 || (elements > 0 && placed >= elements)
			? 'done'
			: placed > 0
				? 'started'
				: 'missing';

	return {
		inputList: channels > 0 || riderFiles > 0 ? 'done' : 'missing',
		stagePlot,
		details: techContact || riderFiles > 0 ? 'done' : 'missing'
	};
}

/** The document a `?tab=` or `?doc=` slug names, or null for anything else. */
export function riderDocFromSlug(slug: string | null | undefined): RiderDocKey | null {
	return riderDocumentKeys.find((key) => riderDocumentSlugs[key] === slug) ?? null;
}
