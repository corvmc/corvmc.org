// Per-isolate state: module scope lives as long as the Worker isolate, so the
// first request after a deploy or eviction is the only one that sees served === 0.
const loadedAt = Date.now();
let requestsServed = 0;

export type IsolateRequest = { cold: boolean; served: number; ageMs: number };

/** Count a request and say whether it is the isolate's first. No I/O. */
export function noteRequest(): IsolateRequest {
	const served = requestsServed++;
	return { cold: served === 0, served, ageMs: Date.now() - loadedAt };
}
