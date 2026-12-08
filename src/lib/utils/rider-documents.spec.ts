import { describe, expect, it } from 'vitest';
import { riderDocFromSlug, riderDocuments, type RiderDocumentCounts } from './rider-documents';

const none: RiderDocumentCounts = {
	channels: 0,
	elements: 0,
	placed: 0,
	techContact: false,
	riderFiles: 0,
	plotFiles: 0
};

const docs = (over: Partial<RiderDocumentCounts>) => riderDocuments({ ...none, ...over });

describe('riderDocuments', () => {
	it('is missing everywhere for a band that has sent nothing', () => {
		expect(docs({})).toEqual({ inputList: 'missing', stagePlot: 'missing', details: 'missing' });
	});

	describe('input list', () => {
		it('is done with one channel', () => {
			expect(docs({ channels: 1 }).inputList).toBe('done');
		});

		it('is done by an uploaded rider alone', () => {
			expect(docs({ riderFiles: 1 }).inputList).toBe('done');
		});

		it('is missing when there are elements but no channels', () => {
			expect(docs({ elements: 3 }).inputList).toBe('missing');
		});
	});

	describe('stage plot', () => {
		it('is missing when nothing is placed', () => {
			expect(docs({ elements: 3, placed: 0 }).stagePlot).toBe('missing');
		});

		it('is started when only some elements are placed', () => {
			expect(docs({ elements: 3, placed: 1 }).stagePlot).toBe('started');
		});

		it('is done when every element is placed', () => {
			expect(docs({ elements: 3, placed: 3 }).stagePlot).toBe('done');
		});

		it('is done by an uploaded stage plot, however little is placed', () => {
			expect(docs({ elements: 3, placed: 1, plotFiles: 1 }).stagePlot).toBe('done');
		});

		it('is not done by an uploaded rider', () => {
			expect(docs({ elements: 3, placed: 0, riderFiles: 1 }).stagePlot).toBe('missing');
		});

		it('is missing with no elements at all', () => {
			expect(docs({ elements: 0, placed: 0 }).stagePlot).toBe('missing');
		});
	});

	describe('rider details', () => {
		it('is done once a tech contact is set', () => {
			expect(docs({ techContact: true }).details).toBe('done');
		});

		it('is done by an uploaded rider alone', () => {
			expect(docs({ riderFiles: 2 }).details).toBe('done');
		});

		it('is not done by channels', () => {
			expect(docs({ channels: 8 }).details).toBe('missing');
		});
	});

	it('reports each document on its own', () => {
		expect(docs({ channels: 4, elements: 4, placed: 2 })).toEqual({
			inputList: 'done',
			stagePlot: 'started',
			details: 'missing'
		});
	});
});

describe('riderDocFromSlug', () => {
	it('maps every document slug back to its key', () => {
		expect(riderDocFromSlug('input-list')).toBe('inputList');
		expect(riderDocFromSlug('stage-plot')).toBe('stagePlot');
		expect(riderDocFromSlug('details')).toBe('details');
	});

	it('is null for an unknown or missing slug, which prints the whole rider', () => {
		expect(riderDocFromSlug('everything')).toBeNull();
		expect(riderDocFromSlug('')).toBeNull();
		expect(riderDocFromSlug(null)).toBeNull();
	});
});

describe('a seat on the plot', () => {
	it('counts toward a done plot like any other element', () => {
		// Two pieces of gear and a chair: the plot is not done until the chair is placed.
		expect(docs({ elements: 3, placed: 2 }).stagePlot).toBe('started');
		expect(docs({ elements: 3, placed: 3 }).stagePlot).toBe('done');
	});
});
