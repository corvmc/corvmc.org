import * as env from '$app/env/private';

const messagesUrl = (sid: string) =>
	`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;

export function getTwilioPhoneNumber(): string {
	const number = env.TWILIO_PHONE_NUMBER;
	if (!number) throw new Error('TWILIO_PHONE_NUMBER is not configured');
	return number;
}

export async function sendSms(to: string, body: string): Promise<string> {
	const from = getTwilioPhoneNumber();

	try {
		const accountSid = env.TWILIO_ACCOUNT_SID;
		const authToken = env.TWILIO_AUTH_TOKEN;
		if (!accountSid || !authToken) {
			throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must be configured');
		}

		const response = await fetch(messagesUrl(accountSid), {
			method: 'POST',
			headers: {
				Authorization: `Basic ${base64(new TextEncoder().encode(`${accountSid}:${authToken}`))}`,
				'Content-Type': 'application/x-www-form-urlencoded'
			},
			body: new URLSearchParams({ To: to, From: from, Body: body })
		});
		const text = await response.text();
		if (!response.ok) throw new Error(`Twilio responded ${response.status}: ${text}`);
		return (JSON.parse(text) as { sid: string }).sid;
	} catch (err) {
		console.error('[twilio] Failed to send SMS:', { to, error: err });
		throw err;
	}
}

function base64(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/** Compares every byte of equal-length strings, with no early exit. */
function constantTimeEqual(a: string, b: string): boolean {
	const x = new TextEncoder().encode(a);
	const y = new TextEncoder().encode(b);
	if (x.length !== y.length) return false;
	let diff = 0;
	for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
	return diff === 0;
}

// splitUrl, addPort, removePort and withLegacyQuerystring mirror twilio 6.3.1's
// webhooks.js so the same URL forms are tried. Trying more forms never accepts
// a request without the HMAC matching one of them.
function splitUrl(url: string) {
	const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)/i.exec(url);
	if (!match) return null;
	const [prefix, scheme, authority] = match;
	const userInfoEnd = authority.lastIndexOf('@');
	const hostAndPort = authority.slice(userInfoEnd + 1);
	const portStart = hostAndPort.indexOf(':', hostAndPort.lastIndexOf(']') + 1);
	return {
		scheme,
		userInfo: authority.slice(0, userInfoEnd + 1),
		host: portStart === -1 ? hostAndPort : hostAndPort.slice(0, portStart),
		port: portStart === -1 ? '' : hostAndPort.slice(portStart),
		rest: url.slice(prefix.length)
	};
}

function addPort(url: string): string {
	const parts = splitUrl(url);
	if (!parts || parts.port) return url;
	const port = parts.scheme.toLowerCase() === 'https://' ? ':443' : ':80';
	return parts.scheme + parts.userInfo + parts.host + port + parts.rest;
}

function removePort(url: string): string {
	const parts = splitUrl(url);
	if (!parts) return url;
	return parts.scheme + parts.userInfo + parts.host + parts.rest;
}

/** Node's legacy `querystring` parse then stringify, for back ends that signed an escaped query. */
function withLegacyQuerystring(url: string): string {
	const queryStart = url.indexOf('?');
	if (queryStart === -1 || queryStart === url.length - 1) return url;
	const unescape = (s: string) => {
		const spaced = s.replace(/\+/g, ' ');
		try {
			return decodeURIComponent(spaced);
		} catch {
			return spaced;
		}
	};
	const parsed = new Map<string, string[]>();
	for (const pair of url.slice(queryStart + 1).split('&')) {
		if (!pair) continue;
		const eq = pair.indexOf('=');
		const key = unescape(eq === -1 ? pair : pair.slice(0, eq));
		const value = eq === -1 ? '' : unescape(pair.slice(eq + 1));
		parsed.set(key, [...(parsed.get(key) ?? []), value]);
	}
	const query = [...parsed]
		.flatMap(([key, values]) =>
			values.map((v) => `${encodeURIComponent(key)}=${encodeURIComponent(v)}`)
		)
		.join('&');
	return `${url.slice(0, queryStart)}?${query}`;
}

async function expectedSignature(
	authToken: string,
	url: string,
	params: Record<string, string>
): Promise<string> {
	const data = Object.keys(params)
		.sort()
		.reduce((acc, key) => acc + key + params[key], url);
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(authToken),
		{ name: 'HMAC', hash: 'SHA-1' },
		false,
		['sign']
	);
	const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
	return base64(new Uint8Array(mac));
}

/**
 * HMAC-SHA1 over the URL plus the sorted params, as twilio's `validateRequest`
 * computes it: the URL as received with and without its port, then the
 * `new URL()` form with the legacy query re-encoding.
 */
export async function validateTwilioSignature(
	url: string,
	params: Record<string, string>,
	signature: string
): Promise<boolean> {
	// Nothing can verify against an unset token, which is a failed check, not a crash.
	const authToken = env.TWILIO_AUTH_TOKEN;
	if (!authToken || !signature) return false;

	let normalized: string;
	try {
		normalized = new URL(url).toString();
	} catch {
		return false;
	}
	const bare = removePort(normalized);
	const ported = addPort(normalized);
	const candidates = new Set([
		removePort(url),
		addPort(url),
		bare,
		ported,
		withLegacyQuerystring(bare),
		withLegacyQuerystring(ported)
	]);

	let valid = false;
	for (const candidate of candidates) {
		const expected = await expectedSignature(authToken, candidate, params);
		if (constantTimeEqual(signature, expected)) valid = true;
	}
	return valid;
}
