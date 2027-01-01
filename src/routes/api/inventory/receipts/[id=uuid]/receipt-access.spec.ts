import { describe, it, expect, beforeEach, vi } from 'vitest';

/** A receipt opens to whoever may read the record it is attached to. */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});
const auth = vi.hoisted(() => ({ held: [] as string[] }));
vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));
vi.mock('#lib/server/private-storage.js', () => ({
	getPrivateObject: async () => ({ body: 'pdf' })
}));
vi.mock('#lib/server/authorization.js', async () =>
	(await import('#lib/server/testing/mock-remote-guards.js')).guardsFor(() => auth.held)
);

const { GET } = await import('./+server');
const get = (id: string, user: object | null = { id: 'usr-1' }) =>
	(GET as unknown as (e: unknown) => Promise<Response>)({ params: { id }, locals: { user } });

beforeEach(() => {
	for (const t of ['media_attachment', 'media']) sqlite.exec(`delete from ${t}`);
	sqlite.exec(`
		insert into media (id, key, content_type, byte_size) values ('m', 'inventory/receipts/x/y', 'application/pdf', 3);
		insert into media_attachment (id, media_id, attachable_type, attachable_id, slot) values
			('on-expense', 'm', 'expense', 'e1', 'receipt'), ('on-purchase', 'm', 'acquisition', 'a1', 'receipt')`);
});

describe('receipt access', () => {
	it.each([
		['on-expense', 'finance.read', 'inventory.read'],
		['on-purchase', 'inventory.read', 'finance.read']
	])('%s opens to %s and not to %s', async (id, allowed, refused) => {
		auth.held = [allowed];
		expect((await get(id)).status).toBe(200);
		auth.held = [refused];
		await expect(get(id)).rejects.toMatchObject({ status: 403 });
	});

	it('refuses a visitor before looking anything up', async () => {
		await expect(get('missing', null)).rejects.toMatchObject({ status: 401 });
	});
});
