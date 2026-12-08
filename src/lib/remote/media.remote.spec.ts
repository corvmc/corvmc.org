import { describe, it, expect, vi, beforeEach } from 'vitest';
import { type Capability, type Position } from '#lib/config.js';

/** The Media page reads every band's and event's files, so its guard is the whole story. */

let currentUser: { id: string } | null = { id: 'u-staff' };
let heldPositions: Position[] = ['staff'];

vi.mock('#lib/server/authorization.js', async () => {
	const config = await import('#lib/config.js');
	const holds = (cap: Capability) =>
		heldPositions.some((p) => config.grantsCapability(config.positions[p], cap));
	return {
		requireCapability: async (cap: Capability) => {
			if (!currentUser) throw new Error('401: Not authenticated');
			if (!holds(cap)) throw new Error(`403: Not permitted (${cap})`);
			return currentUser;
		}
	};
});

const listMediaLibrary = vi.fn(async (..._args: unknown[]) => ({
	rows: [],
	pagination: { page: 1, pageSize: 24, total: 0, totalPages: 0 }
}));
vi.mock('#lib/server/media/media-library-service.js', () => ({
	mediaSources: ['cmc', 'bands'],
	mediaStates: ['attached', 'removed'],
	listMediaLibrary: (...args: unknown[]) => listMediaLibrary(...args)
}));

vi.mock('$app/server', () => ({
	query: (
		schemaOrHandler: { parse: (v: unknown) => unknown } | (() => unknown),
		handler?: (v: unknown) => unknown
	) => {
		const wrapped = async (v: unknown) =>
			typeof schemaOrHandler === 'function'
				? schemaOrHandler()
				: handler!(schemaOrHandler.parse(v));
		(wrapped as unknown as Record<string, unknown>).__ = { type: 'query' };
		return wrapped;
	}
}));

const { getMediaLibrary } = await import('./media.remote');

beforeEach(() => {
	listMediaLibrary.mockClear();
	currentUser = { id: 'u-staff' };
	heldPositions = ['staff'];
});

describe('getMediaLibrary', () => {
	it('rejects a signed-out caller and a member with no position', async () => {
		currentUser = null;
		await expect(getMediaLibrary({})).rejects.toThrow(/401/);
		currentUser = { id: 'u-1' };
		heldPositions = [];
		await expect(getMediaLibrary({})).rejects.toThrow(/403/);
		expect(listMediaLibrary).not.toHaveBeenCalled();
	});

	it('rejects positions without media.manage', async () => {
		for (const p of ['content_editor', 'treasurer', 'auditor'] as const) {
			heldPositions = [p];
			await expect(getMediaLibrary({}), p).rejects.toThrow(/403/);
		}
		expect(listMediaLibrary).not.toHaveBeenCalled();
	});

	it('allows staff, admin and the site moderator', async () => {
		for (const p of ['staff', 'admin', 'site_moderator'] as const) {
			heldPositions = [p];
			await expect(getMediaLibrary({ source: 'cmc' }), p).resolves.toBeTruthy();
		}
		expect(listMediaLibrary).toHaveBeenCalledTimes(3);
	});

	it('refuses an unknown source and passes the filters through', async () => {
		await expect(getMediaLibrary({ source: 'nope' } as never)).rejects.toThrow();
		await getMediaLibrary({ source: 'bands', state: 'removed', page: 2 });
		expect(listMediaLibrary).toHaveBeenCalledWith(
			{ source: 'bands', state: 'removed' },
			{ page: 2 }
		);
	});
});
