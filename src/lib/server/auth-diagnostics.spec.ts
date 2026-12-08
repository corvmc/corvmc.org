import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCaptureException = vi.fn();
vi.mock('#lib/server/sentry.js', () => ({
	captureException: (...args: unknown[]) => mockCaptureException(...args)
}));

const { captureSessionLookupError, trackRequest } = await import('./auth-diagnostics');

function makeEvent(init?: { signal?: AbortSignal; method?: string }) {
	return {
		request: new Request('http://localhost/events', {
			method: init?.method ?? 'GET',
			signal: init?.signal
		}),
		url: new URL('http://localhost/events'),
		route: { id: '/(public)/events' }
	};
}

function lastCapture() {
	const [err, context] = mockCaptureException.mock.calls.at(-1)!;
	return { err: err as Error, context: context as Record<string, unknown> };
}

beforeEach(() => mockCaptureException.mockReset());

describe('captureSessionLookupError', () => {
	it('captures an Error with its stack and the request and isolate context', () => {
		const thrown = new Error('promise created by a request that has since ended');
		const ctrl = new AbortController();
		ctrl.abort();
		const end = trackRequest();

		captureSessionLookupError(thrown, makeEvent({ signal: ctrl.signal }));

		const { err, context } = lastCapture();
		expect(err).toBe(thrown);
		expect(context).toMatchObject({
			stage: 'auth.get_session',
			route: '/(public)/events',
			path: '/events',
			method: 'GET',
			aborted: true,
			thrownType: 'Error',
			thrownHadStack: true
		});
		expect(context.thrownStack).toContain('auth-diagnostics.spec');
		expect(context.requestsSinceStart).toBeGreaterThanOrEqual(1);
		expect(context.inFlight).toBeGreaterThanOrEqual(1);
		expect(typeof context.isolateAgeMs).toBe('number');
		end();
	});

	it('wraps a thrown string so the report has a stack and keeps the original as cause', () => {
		captureSessionLookupError('boom', makeEvent());

		const { err, context } = lastCapture();
		expect(err).toBeInstanceOf(Error);
		expect(err.cause).toBe('boom');
		expect(err.stack).toContain('auth-diagnostics');
		expect(context).toMatchObject({ thrownType: 'string', thrownHadStack: false });
		expect(context.thrownStack).toEqual(expect.any(String));
	});

	it('supplies a catch-site stack when an Error arrives without one', () => {
		const stackless = new Error('no frames');
		stackless.stack = '';

		captureSessionLookupError(stackless, makeEvent());

		const { err, context } = lastCapture();
		expect(err).toBe(stackless);
		expect(context.thrownHadStack).toBe(false);
		expect(context.thrownStack).toContain('captureSessionLookupError');
	});
});

describe('trackRequest', () => {
	it('counts in-flight requests down once, however often the end is called', () => {
		const inFlightNow = () => {
			captureSessionLookupError(new Error('x'), makeEvent());
			return lastCapture().context.inFlight as number;
		};
		const base = inFlightNow();
		const end = trackRequest();
		expect(inFlightNow()).toBe(base + 1);
		end();
		end();
		expect(inFlightNow()).toBe(base);
	});
});
