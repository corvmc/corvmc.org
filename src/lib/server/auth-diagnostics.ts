import { captureException } from '#lib/server/sentry.js';

// Module scope, so these describe the isolate rather than one request. In workerd
// `Date.now()` only advances across I/O, so the age is approximate.
const isolateStartedAt = Date.now();
let requestsSinceStart = 0;
let inFlight = 0;

/** Counts a request in; call the returned function when its handler settles. */
export function trackRequest(): () => void {
	requestsSinceStart += 1;
	inFlight += 1;
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		inFlight -= 1;
	};
}

interface RequestEvent {
	request: Request;
	url: URL;
	route?: { id: string | null };
}

function describeThrown(value: unknown): string {
	if (value instanceof Error) return value.constructor.name;
	return value === null ? 'null' : typeof value;
}

// #3462: workerd's "promise created by a request that has since ended" reached
// Sentry with no frames. Records where and when it happened, and keeps a stack
// even when the thrown value has none. The caller rethrows the original.
export function captureSessionLookupError(err: unknown, event: RequestEvent): void {
	const thrown = err instanceof Error ? err : undefined;
	const reported =
		thrown ?? new Error(`Session lookup threw ${describeThrown(err)}`, { cause: err });
	captureException(reported, {
		stage: 'auth.get_session',
		route: event.route?.id ?? null,
		path: event.url.pathname,
		method: event.request.method,
		aborted: event.request.signal.aborted,
		isolateAgeMs: Date.now() - isolateStartedAt,
		requestsSinceStart,
		inFlight,
		thrownType: describeThrown(err),
		thrownHadStack: Boolean(thrown?.stack),
		thrownStack: thrown?.stack || new Error('catch site').stack
	});
}
