import { afterEach, describe, expect, it, vi } from 'vitest';
import { readStored, writeStored } from './browser-storage';
import { readWidgetState, writeWidgetState } from './components/radio/radio-dismiss';
import { readCollapsed, writeCollapsed } from './components/layout/Nav/nav-collapse';
import { readStarred, toggleStarred } from './components/layout/Nav/nav-stars';

const NAMES = ['localStorage', 'sessionStorage'] as const;

/** What a browser does with site storage blocked: reading the global throws. */
function blockStorage() {
	for (const name of NAMES) {
		vi.spyOn(window, name, 'get').mockImplementation(() => {
			throw new DOMException('The operation is insecure.', 'SecurityError');
		});
	}
}

afterEach(() => {
	vi.restoreAllMocks();
	localStorage.clear();
});

describe('with storage blocked', () => {
	it('reads null and reports a failed write', () => {
		blockStorage();
		for (const kind of ['local', 'session'] as const) {
			expect(readStored(kind, 'k')).toBeNull();
			expect(writeStored(kind, 'k', 'v')).toBe(false);
			expect(writeStored(kind, 'k', null)).toBe(false);
		}
	});

	it('leaves every saved preference at its default', () => {
		blockStorage();
		expect(readWidgetState()).toBe('open');
		expect(() => writeWidgetState('hidden')).not.toThrow();
		expect(readCollapsed('staff', 'events')).toBe(false);
		expect(() => writeCollapsed('staff', 'events', true)).not.toThrow();
		expect(readStarred('staff')).toEqual([]);
		expect(toggleStarred('staff', 'events')).toEqual(['events']);
	});
});

it('stores, reads back and removes a value', () => {
	expect(writeStored('local', 'k', 'v')).toBe(true);
	expect(readStored('local', 'k')).toBe('v');
	expect(writeStored('local', 'k', null)).toBe(true);
	expect(readStored('local', 'k')).toBeNull();
});
