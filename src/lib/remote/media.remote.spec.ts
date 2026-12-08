import { describe, it, expect, vi, beforeEach } from 'vitest';

// Restoring and removing staff media (#3319): the capability comes first, and a
// change writes one audit row naming the parent. A restore over a filled slot
// is allowed and its row carries the file it replaced.

const requireCapability = vi.fn(async (_cap: string) => ({ id: 'staff-1' }));
vi.mock('#lib/server/authorization.js', () => ({
	requireCapability: (cap: string) => requireCapability(cap),
	requireUser: vi.fn(async () => ({ id: 'staff-1' }))
}));

const recordAuditEntry = vi.fn(async (_entry: unknown) => undefined);
vi.mock('#lib/server/audit/audit-service.js', () => ({ recordAuditEntry }));

const restoreRemoval = vi.fn();
const removeAttachment = vi.fn();
vi.mock('#lib/server/media/media-service.js', () => ({
	restoreRemoval: (...a: unknown[]) => restoreRemoval(...a),
	removeAttachment: (...a: unknown[]) => removeAttachment(...a)
}));
vi.mock('#lib/server/media/media-library-service.js', () => ({
	mediaSources: ['cmc', 'bands'],
	mediaStates: ['attached', 'removed'],
	listMediaLibrary: vi.fn()
}));

vi.mock('$app/server', () => ({
	form: (_schema: unknown, handler: (...args: any[]) => any) => {
		(handler as any).__ = { type: 'form' };
		return handler;
	},
	query: (...args: unknown[]) => {
		const handler = (typeof args[0] === 'function' ? args[0] : args[1]) as (...a: any[]) => any;
		(handler as any).__ = { type: 'query' };
		return handler;
	}
}));

const { restoreMedia, removeMedia } = (await import('./media.remote')) as any;

const parent = { type: 'event', id: 'event-1', label: 'Open mic' };

beforeEach(() => {
	vi.clearAllMocks();
});

describe('the guard', () => {
	it('refuses a caller without media.manage before touching a file', async () => {
		requireCapability.mockRejectedValueOnce(new Error('forbidden'));
		await expect(restoreMedia({ removalId: 'r-1' })).rejects.toThrow('forbidden');

		requireCapability.mockRejectedValueOnce(new Error('forbidden'));
		await expect(removeMedia({ attachmentId: 'a-1' })).rejects.toThrow('forbidden');

		expect(requireCapability).toHaveBeenCalledWith('media.manage');
		expect(restoreRemoval).not.toHaveBeenCalled();
		expect(removeAttachment).not.toHaveBeenCalled();
		expect(recordAuditEntry).not.toHaveBeenCalled();
	});
});

describe('restoreMedia', () => {
	it('audits a restore over an empty slot with no replaced file', async () => {
		restoreRemoval.mockResolvedValue({
			mediaId: 'm-1',
			slot: 'poster',
			filename: 'poster.jpg',
			parent,
			replacedMediaId: null
		});

		await restoreMedia({ removalId: 'r-1' });

		expect(restoreRemoval).toHaveBeenCalledWith('r-1', 'staff-1');
		expect(recordAuditEntry).toHaveBeenCalledWith({
			action: 'media.restored',
			subject: parent,
			details: { mediaId: 'm-1', slot: 'poster', filename: 'poster.jpg', replacedMediaId: null }
		});
	});

	it('warns by recording, not refusing, when the slot was filled', async () => {
		restoreRemoval.mockResolvedValue({
			mediaId: 'm-1',
			slot: 'poster',
			filename: null,
			parent,
			replacedMediaId: 'm-2'
		});

		await expect(restoreMedia({ removalId: 'r-1' })).resolves.toEqual({ success: true });

		expect(recordAuditEntry).toHaveBeenCalledWith(
			expect.objectContaining({
				action: 'media.restored',
				details: expect.objectContaining({ replacedMediaId: 'm-2' })
			})
		);
	});

	it('writes no row when the restore is refused', async () => {
		restoreRemoval.mockRejectedValue(new Error('boom'));

		await expect(restoreMedia({ removalId: 'r-1' })).rejects.toThrow('boom');
		expect(recordAuditEntry).not.toHaveBeenCalled();
	});
});

describe('removeMedia', () => {
	it('detaches as the staff member and audits the removal', async () => {
		removeAttachment.mockResolvedValue({
			mediaId: 'm-1',
			slot: 'hero',
			filename: null,
			parent: { type: 'band', id: 'band-1', label: 'Sour Cherry' },
			replacedMediaId: null
		});

		await removeMedia({ attachmentId: 'a-1' });

		expect(removeAttachment).toHaveBeenCalledWith('a-1', 'staff-1');
		expect(recordAuditEntry).toHaveBeenCalledWith({
			action: 'media.removed',
			subject: { type: 'band', id: 'band-1', label: 'Sour Cherry' },
			details: { mediaId: 'm-1', slot: 'hero', filename: null }
		});
	});
});
