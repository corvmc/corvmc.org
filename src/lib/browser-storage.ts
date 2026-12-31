/**
 * `localStorage` and `sessionStorage` that never throw. With site storage blocked, Safari and
 * Chrome throw `SecurityError` on naming the global at all, `typeof` included, so the access
 * itself has to sit inside the `try` (#3545). Absent on the server, where a read is null.
 */
export type StorageArea = 'local' | 'session';

function area(kind: StorageArea): Storage | undefined {
	return kind === 'local' ? globalThis.localStorage : globalThis.sessionStorage;
}

/** The stored string, or null when there is none or storage is unavailable. */
export function readStored(kind: StorageArea, key: string): string | null {
	try {
		return area(kind)?.getItem(key) ?? null;
	} catch {
		return null;
	}
}

/** Stores a string, or removes the key for null. False when nothing could be stored. */
export function writeStored(kind: StorageArea, key: string, value: string | null): boolean {
	try {
		const storage = area(kind);
		if (!storage) return false;
		if (value === null) storage.removeItem(key);
		else storage.setItem(key, value);
		return true;
	} catch {
		return false;
	}
}
