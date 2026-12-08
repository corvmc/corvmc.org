import { sequence } from '@sveltejs/kit/hooks';
import * as Sentry from '@sentry/sveltekit';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { building, dev } from '$app/env';
import { auth } from '#lib/server/auth.js';
import { svelteKitHandler } from 'better-auth/svelte-kit';
import { registerListeners } from '#lib/server/event-bus/register-listeners.js';
import { initDb } from '#lib/server/db/index.js';
import { initStorage } from '#lib/server/storage.js';
import { initPrivateStorage } from '#lib/server/private-storage.js';
import { initKv } from '#lib/server/kv.js';
import { registerWaitUntil } from '#lib/server/after-response.js';
import { env as bindings, waitUntil } from 'cloudflare:workers';
import { resolvePendingInvites } from '#lib/server/group/group-invite-service.js';
import { resolveMemberInvite } from '#lib/server/user/member-invite-service.js';
import { captureException } from '#lib/server/sentry.js';
import { noteRequest } from '#lib/server/isolate.js';
import { captureSessionLookupError, trackRequest } from '#lib/server/auth-diagnostics.js';
import {
	auditImpersonatedRequest,
	impersonatorFor,
	refusedWhileImpersonating
} from '#lib/server/impersonation/impersonation-request.js';
import { SENTRY_DSN } from '#lib/sentry-dsn.js';
import { isLocalOrigin } from '#lib/sentry-local-origin.js';
import * as publicEnv from '$app/env/public';
import { bandSiteUrl, bandSlugFromHost, isAppDomain } from '#lib/utils/band-site-url.js';
import { groupPublicPath } from '#lib/utils/canonical-address.js';
import { resolveBandSubdomain } from '#lib/server/band/band-host-service.js';
import { resolveBandSlug } from '#lib/server/band/band-address-service.js';

/**
 * Sessions whose pending group invites have already been resolved.
 *
 * Module scope, so it survives between requests the way the isolate does —
 * which is the point, and was also the bug: nothing removed from it, and a
 * Worker isolate can live long enough to see a very large number of sessions.
 *
 * Cleared wholesale at a ceiling rather than evicted one at a time. An LRU
 * would be the careful answer if a miss were expensive, and it is not:
 * `resolvePendingInvites` selects invites that are still `pending` and not yet
 * expired, and returns 0 before touching anything when there are none. So the
 * worst a clear costs is one indexed SELECT per session still in flight, and
 * the whole structure stays four lines.
 */
export const RESOLVED_SESSIONS_MAX = 1000;
const resolvedSessions = new Set<string>();

/** Returns true the first time it sees a session id after each clear. */
function markSessionResolved(sessionId: string): boolean {
	if (resolvedSessions.has(sessionId)) return false;
	if (resolvedSessions.size >= RESOLVED_SESSIONS_MAX) resolvedSessions.clear();
	resolvedSessions.add(sessionId);
	return true;
}

function validateEnv() {
	const missing: string[] = [];
	if (!bindings.DB) missing.push('DB');
	if (!bindings.R2_BUCKET) missing.push('R2_BUCKET');
	if (!bindings.R2_PRIVATE) missing.push('R2_PRIVATE');
	if (!bindings.KV) missing.push('KV');
	if (missing.length > 0) {
		console.warn(`Missing platform bindings: ${missing.join(', ')}`);
	}
}

const handleRequestCount: Handle = async ({ event, resolve }) => {
	const done = trackRequest();
	try {
		return await resolve(event);
	} finally {
		done();
	}
};

type CfRequestProperties = { colo?: string; clientTcpRtt?: number; httpProtocol?: string };

/**
 * Tags each request with its isolate's state so Sentry can split cold from warm.
 * The first request of an isolate pays for script load and top-level evaluation
 * before `http.server` opens, so the span itself never shows it; this attribute
 * lets the browser's TTFB be grouped by `worker.cold_start`. Reads only
 * in-memory values: no I/O, and no IP address or user data.
 */
const handleIsolate: Handle = async ({ event, resolve }) => {
	const { cold, served, ageMs } = noteRequest();
	const cf = (event.request as Request & { cf?: CfRequestProperties }).cf;
	const span = Sentry.getActiveSpan();
	if (span) {
		span.setAttributes({
			'worker.cold_start': cold,
			'worker.isolate_requests': served,
			'worker.isolate_age_ms': ageMs,
			...(cf?.colo && { 'cf.colo': cf.colo }),
			...(cf?.clientTcpRtt !== undefined && { 'cf.client_tcp_rtt': cf.clientTcpRtt }),
			...(cf?.httpProtocol && { 'cf.http_protocol': cf.httpProtocol })
		});
	}

	const response = await resolve(event);
	response.headers.append('Server-Timing', `cold;desc="${cold ? 1 : 0}"`);
	if (cf?.clientTcpRtt !== undefined) {
		response.headers.append('Server-Timing', `rtt;dur=${cf.clientTcpRtt}`);
	}
	return response;
};

const handleBetterAuth: Handle = async ({ event, resolve }) => {
	if (bindings.DB) initDb(bindings.DB);
	if (bindings.R2_BUCKET) initStorage(bindings.R2_BUCKET);
	if (bindings.R2_PRIVATE) initPrivateStorage(bindings.R2_PRIVATE);
	if (bindings.KV) initKv(bindings.KV);
	registerWaitUntil(waitUntil);

	// Register domain event listeners once (inside request handler so
	// $app/env/private is available on Cloudflare)
	if (!building) {
		validateEnv();
		registerListeners();
	}
	let session: Awaited<ReturnType<typeof auth.api.getSession>>;
	try {
		session = await auth.api.getSession({ headers: event.request.headers });
	} catch (err) {
		captureSessionLookupError(err, event);
		throw err;
	}

	// Deactivated users (soft-deleted, `deletedAt` set) are treated as anonymous;
	// layout auth gates then redirect to login.
	//
	// This gate is no longer instantaneous. `session.cookieCache` (auth.ts) lets
	// better-auth answer from the signed cookie without a DB read, so a session
	// deactivateUser has already purged still resolves here until that cookie ages
	// out — up to its 60s maxAge, and `deletedAt` is cached along with it. That
	// window is the deliberate price of dropping a per-request read
	// (JAVASCRIPT-SVELTEKIT-2B); anything longer is not.
	if (session && !session.user.deletedAt) {
		event.locals.session = session.session;
		event.locals.user = session.user;

		// An admin viewing as this member (#2847): they are the actor, and some
		// account endpoints are theirs to refuse.
		const adminId = session.session.impersonatedBy;
		if (adminId) {
			event.locals.impersonator = await impersonatorFor(adminId);
			if (refusedWhileImpersonating(event.url.pathname)) {
				return Response.json(
					{ message: 'Not available while viewing the app as a member.' },
					{ status: 403 }
				);
			}
		}

		if (markSessionResolved(session.session.id)) {
			resolvePendingInvites(session.user.id, session.user.email).catch(captureException);
			resolveMemberInvite(session.user.id, session.user.email).catch(captureException);
		}
	}

	const response = await svelteKitHandler({ event, resolve, auth, building });
	await auditImpersonatedRequest(event, response.status);
	return response;
};

/**
 * Every band has `{slug}.corvmc.org`, but only premium bands have a microsite
 * to serve there. For everyone else the subdomain is an alias for their public
 * page, so the address a band hands out always resolves to something about that
 * band — free or not.
 *
 * Clubs and committees share the `group` table and therefore the same slug
 * namespace, so they hold a subdomain too. They have no microsite, and their
 * public page is `/groups/{slug}` rather than the band directory.
 *
 * This lives here rather than in `reroute` because the decision needs the
 * database, and `reroute` is a universal hook that also runs in the browser.
 * `reroute` has already mapped the request to /band-site/{slug} by this point;
 * all that is left is to decide whether to let it through.
 *
 * A band whose `directoryVisibility` is not public redirects to a profile that
 * 404s. That is deliberate: visibility is enforced once, in
 * `getPublicBandProfile`, instead of being duplicated per host.
 *
 * A subdomain no band currently holds may still be one a band released by
 * changing its address, in which case it forwards to wherever that band lives
 * now — until somebody else claims it. Otherwise it is a bare 404.
 */
const handleBandSubdomain: Handle = async ({ event, resolve }) => {
	const slug = bandSlugFromHost(event.url.hostname, publicEnv.PUBLIC_SITE_URL);
	if (!slug) return resolve(event);

	const host = await resolveBandSubdomain(slug);

	if (host?.servesSite) return resolve(event);

	// No band holds this subdomain — it may be an address one of them released.
	// The history lookup only runs on this miss, so the hot path is untouched.
	if (!host) {
		const moved = await resolveBandSlug(slug);
		if (moved?.kind === 'moved' && moved.slug !== slug) {
			// Point at the band's new subdomain rather than its custom domain: the
			// certificate for a custom hostname may still be pending. A free band
			// takes a second hop through this same hook to its directory profile.
			// 302, never 301 — another band may claim this address later, and a
			// cached permanent redirect could never be taken back.
			const target = new URL(
				event.url.pathname + event.url.search,
				bandSiteUrl(moved.slug, publicEnv.PUBLIC_SITE_URL)
			);
			return new Response(null, { status: 302, headers: { location: target.href } });
		}
		// Nobody holds it and nobody released it: answer 404 without rendering,
		// since any single-label host reaches this hook.
		return new Response(null, { status: 404 });
	}

	// Free tier or the feature switched off — send them to the public page for
	// the group holding the address. Band-site subpaths (/events, /epk) have no
	// directory equivalent, so everything lands on the page itself.
	//
	// Routed on `kind` because the slug lookup does not filter by one: clubs and
	// committees share the `group` table, and a club's page is /groups/{slug}.
	const siteUrl = publicEnv.PUBLIC_SITE_URL || 'https://corvmc.org';
	return new Response(null, {
		status: 302,
		headers: { location: new URL(groupPublicPath(host.kind, slug), siteUrl).href }
	});
};

// Bot/proxy clients probe paths we don't serve (e.g. /.well-known/traffic-advice),
// each producing a SvelteKit "Not found: <path>" 404. These aren't our bugs and
// drowned out real issues, so drop them before they reach Sentry. The matching
// 4xx guard in `handleError` covers our explicit captures; this catches anything
// captured by the request handler itself.
/**
 * Security response headers.
 *
 * Sits above `handleBetterAuth` in the sequence so it wraps every response the
 * app produces, including the two redirects `handleBandSubdomain` builds by
 * hand — those never call `resolve`, so a handler placed below it would let
 * them out bare.
 *
 * The CSP is deliberately not here. It lives in `csp` (kit.config.js),
 * because Kit has to nonce the inline hydration script it injects into every
 * rendered page and only the renderer can do that. Static assets are answered
 * by the assets binding before this worker runs and are covered by `_headers`.
 */
const handleSecurityHeaders: Handle = async ({ event, resolve }) => {
	const response = await resolve(event);

	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
	// The modern equivalent is `frame-ancestors`, which kit.csp enforces. This is
	// its companion for browsers that only understand the older header.
	response.headers.set('X-Frame-Options', 'SAMEORIGIN');

	// HSTS is a promise about a domain, not about a response, and the wildcard
	// zone route means this worker also answers premium bands' own domains as
	// Cloudflare for SaaS custom hostnames. Pinning an apex we do not own to
	// HTTPS would outlive the band leaving CMC, so it is scoped to our own
	// addresses. `includeSubDomains` covers band subdomains and media.corvmc.org,
	// which are HTTPS-only already. No `preload`: that is close to irreversible.
	if (
		event.url.protocol === 'https:' &&
		isAppDomain(event.url.hostname, publicEnv.PUBLIC_SITE_URL)
	) {
		response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
	}

	return response;
};

function isNotFoundError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error ?? '');
	return message.startsWith('Not found:');
}

// A local dev/preview server must never report to production Sentry. The
// primary gate is `enabled` below, which checks ORIGIN — that also silences
// transactions and logs, which never pass through beforeSend. This per-event
// check is the backstop for request-scoped events when ORIGIN looks
// production-like but the request URL says otherwise. Events with no request
// context fail open here (better a stray event than a dropped production
// error); the ORIGIN gate is what actually covers them.
export function isLocalOriginEvent(event: { request?: { url?: string } }): boolean {
	return isLocalOrigin(event.request?.url);
}

// On Cloudflare Workers, Sentry must be initialised per-request via
// initCloudflareSentryHandle. The Node-style `Sentry.init()` in an
// instrumentation file pulls in Node/OpenTelemetry APIs the Workers runtime
// can't bundle, which broke the Cloudflare Pages deploy.
export const handle: Handle = sequence(
	Sentry.initCloudflareSentryHandle({
		dsn: SENTRY_DSN,
		// The only way a worker event gets a release. This handle inits through
		// `wrapRequestHandler`, which passes these options to the Cloudflare SDK
		// untouched — it never runs `getFinalOptions`, so the CF_VERSION_METADATA
		// binding in wrangler.toml is not read here, and there is no
		// `globalThis.SENTRY_RELEASE` fallback as there is in the browser. The
		// constant comes from vite.config.ts, which hands the same string to the
		// Sentry vite plugin as its release name.
		release: __SENTRY_RELEASE_NAME__ ?? undefined,
		environment: process.env.SENTRY_ENVIRONMENT ?? (dev ? 'development' : 'production'),
		// Don't report from local dev or the Playwright/preview e2e run (env set in
		// playwright.config.ts). The env-var gate fails open when a preview server
		// is reused or hand-started outside Playwright, so also check ORIGIN, which
		// every local server has set (the preview refuses to boot without it) —
		// this silences transactions and logs too, which beforeSend never sees, and
		// covers request-less events (uncaught exceptions from background work)
		// that carry no URL to check. In production Workers, ORIGIN is either the
		// real domain or absent from process.env — isLocalOrigin fails open on
		// both, so reporting stays enabled.
		enabled: !dev && process.env.SENTRY_ENVIRONMENT !== 'ci' && !isLocalOrigin(process.env.ORIGIN),
		beforeSend(event, hint) {
			if (isLocalOriginEvent(event)) return null;
			if (isNotFoundError(hint?.originalException)) return null;
			return event;
		},
		// SDK 11 removed `sendDefaultPii` and `enableLogs`: `dataCollection`'s
		// defaults collect what the former did, and logs ship by default.
		tracesSampleRate: 1.0
	}),
	Sentry.sentryHandle(),
	handleIsolate,
	handleRequestCount,
	// Above everything below it, so it sees the final response whichever branch
	// produced it — including the redirects that never reach `resolve`.
	handleSecurityHeaders,
	// Must come after handleBetterAuth: that is where initDb() runs, and the
	// subdomain gate queries the band table.
	handleBetterAuth,
	handleBandSubdomain
);

export const handleError: HandleServerError = Sentry.handleErrorWithSentry(
	async ({ kind, error, event }) => {
		const status = kind === 'unknown' ? 500 : error.status;
		console.error(`[${status}] ${event.request.method} ${event.url.pathname}`, error);
		// 4xx are client errors, not our bugs — mostly bot/proxy probes for paths we
		// don't serve (e.g. /.well-known/traffic-advice). Only report genuine 5xx.
		if (status >= 500) captureException(error);
	}
);
