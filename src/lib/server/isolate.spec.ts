import { describe, it, expect, vi, beforeEach } from 'vitest';

describe('noteRequest', () => {
	beforeEach(() => {
		vi.resetModules();
	});

	it('tags the first request cold and later ones warm', async () => {
		const { noteRequest } = await import('./isolate.js');

		expect(noteRequest()).toMatchObject({ cold: true, served: 0 });
		expect(noteRequest()).toMatchObject({ cold: false, served: 1 });
		expect(noteRequest()).toMatchObject({ cold: false, served: 2 });
	});

	it('starts over in a fresh isolate', async () => {
		const first = await import('./isolate.js');
		first.noteRequest();
		vi.resetModules();
		const second = await import('./isolate.js');

		expect(second.noteRequest().cold).toBe(true);
	});

	it('reports the isolate age from module load', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000);
		const { noteRequest } = await import('./isolate.js');
		vi.setSystemTime(4_500);

		expect(noteRequest().ageMs).toBe(3_500);
		vi.useRealTimers();
	});
});
