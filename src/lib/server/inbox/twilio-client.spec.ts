import { beforeEach, describe, expect, it, vi } from 'vitest';

// Signatures and verdicts below came from twilio 6.3.1's getExpectedTwilioSignature
// and validateRequest, token '12345'. The first case is the vector in Twilio's
// security docs. A change to the fixtures needs the SDK's verdict, not ours.
const VECTORS: {
	token: string;
	cases: {
		name: string;
		url: string;
		params: Record<string, string>;
		signature: string;
		valid: boolean;
	}[];
} = {
	token: '12345',
	cases: [
		{
			name: 'docs vector',
			url: 'https://mycompany.com/myapp.php?foo=1&bar=2',
			params: {
				Digits: '1234',
				To: '+18005551212',
				From: '+14158675310',
				Caller: '+14158675310',
				CallSid: 'CA1234567890ABCDE'
			},
			signature: 'GvWf1cFY/Q7PnoempGyD5oXAezc=',
			valid: true
		},
		{
			name: 'plain https',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'Tq7FaGEiUSGa/V43uHmt5tbdSqY=',
			valid: true
		},
		{
			name: 'signed with :443, received without',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'wdCh9odliNXWp0Aale1xVpur0Fw=',
			valid: true
		},
		{
			name: 'signed without port, received with :443',
			url: 'https://corvmc.org:443/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'Tq7FaGEiUSGa/V43uHmt5tbdSqY=',
			valid: true
		},
		{
			name: 'signed with :80, received without',
			url: 'http://localhost/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'SP1LqfhsH3PqKGYXXfION9jk1hA=',
			valid: true
		},
		{
			name: 'custom port 8080',
			url: 'http://localhost:8080/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'SJ/Uk0qeSEnFI488pvP2WMAIfyA=',
			valid: true
		},
		{
			name: 'custom port signed without it',
			url: 'http://localhost:8080/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'VnZx2AVr2ma14wXNHA4pd9AoklY=',
			valid: true
		},
		{
			name: 'query signed raw quote, received escaped (SDK rejects)',
			url: 'https://corvmc.org/api/inbox/twilio?a=it%27s&b=x+y',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 's0Bv/+6N4t4aWhnoe9FiRHjEe1U=',
			valid: false
		},
		{
			name: 'query signed escaped, received raw',
			url: "https://corvmc.org/api/inbox/twilio?a=it's",
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'w4eI00z5R0EGc3czmVMYWACzGOY=',
			valid: true
		},
		{
			name: 'query with repeated key (SDK rejects)',
			url: 'https://corvmc.org/api/inbox/twilio?a=1&a=2&b=',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'wdLDPo/R7mu/0qdYxLm5sjthj10=',
			valid: false
		},
		{
			name: 'empty query',
			url: 'https://corvmc.org/api/inbox/twilio?',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'V1yd+nNH+em31c+4h9PUabNRQzw=',
			valid: true
		},
		{
			name: 'unicode body',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {
				From: '+15415550100',
				Body: 'café 🎸 & more=ok',
				MessageSid: 'SM2'
			},
			signature: 'RMk4hlZR2YW/3yW7SmdzMmnCyxo=',
			valid: true
		},
		{
			name: 'no params',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {},
			signature: '2wvE493+J/ZU3Nza2SPBVsKbuPM=',
			valid: true
		},
		{
			name: 'other host',
			url: 'https://evil.example/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'Tq7FaGEiUSGa/V43uHmt5tbdSqY=',
			valid: false
		},
		{
			name: 'other path',
			url: 'https://corvmc.org/api/inbox/other',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'Tq7FaGEiUSGa/V43uHmt5tbdSqY=',
			valid: false
		},
		{
			name: 'tampered signature',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'Aq7FaGEiUSGa/V43uHmt5tbdSqY=',
			valid: false
		},
		{
			name: 'truncated signature',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'Tq7FaGEiUSGa/V43uHmt5tbdSqY',
			valid: false
		},
		{
			name: 'trailing character',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'Tq7FaGEiUSGa/V43uHmt5tbdSqY=A',
			valid: false
		},
		{
			name: 'empty signature',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: '',
			valid: false
		},
		{
			name: 'tampered value',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there!',
				MessageSid: 'SM1',
				NumMedia: '0'
			},
			signature: 'Tq7FaGEiUSGa/V43uHmt5tbdSqY=',
			valid: false
		},
		{
			name: 'added param',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1',
				NumMedia: '0',
				Extra: 'x'
			},
			signature: 'Tq7FaGEiUSGa/V43uHmt5tbdSqY=',
			valid: false
		},
		{
			name: 'removed param',
			url: 'https://corvmc.org/api/inbox/twilio',
			params: {
				From: '+15415550100',
				To: '+15415550199',
				Body: 'hi there',
				MessageSid: 'SM1'
			},
			signature: 'Tq7FaGEiUSGa/V43uHmt5tbdSqY=',
			valid: false
		}
	]
};
const mockEnv: Record<string, string | undefined> = {};
vi.mock('$app/env/private', async () =>
	(await import('#lib/testing/env-mock.js')).envMock(mockEnv)
);

const { sendSms, validateTwilioSignature } = await import('./twilio-client');

beforeEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	for (const key of Object.keys(mockEnv)) delete mockEnv[key];
	mockEnv.TWILIO_AUTH_TOKEN = VECTORS.token;
});

describe('validateTwilioSignature against the twilio SDK', () => {
	it.each(VECTORS.cases)('$name', async ({ url, params, signature, valid }) => {
		expect(await validateTwilioSignature(url, params, signature)).toBe(valid);
	});

	it('accepts at least the vectors the SDK accepted, so the table is not all rejections', () => {
		expect(VECTORS.cases.filter((c) => c.valid).length).toBeGreaterThanOrEqual(10);
		expect(VECTORS.cases.filter((c) => !c.valid).length).toBeGreaterThanOrEqual(8);
	});

	it('rejects a valid signature under a different token', async () => {
		const [vector] = VECTORS.cases;
		mockEnv.TWILIO_AUTH_TOKEN = 'another-token';
		expect(await validateTwilioSignature(vector.url, vector.params, vector.signature)).toBe(false);
	});

	it('rejects when no token is configured', async () => {
		const [vector] = VECTORS.cases;
		mockEnv.TWILIO_AUTH_TOKEN = undefined;
		expect(await validateTwilioSignature(vector.url, vector.params, vector.signature)).toBe(false);
	});

	it('rejects a url that cannot be parsed', async () => {
		expect(await validateTwilioSignature('not a url', {}, 'abc=')).toBe(false);
	});
});

describe('sendSms', () => {
	beforeEach(() => {
		mockEnv.TWILIO_ACCOUNT_SID = 'AC123';
		mockEnv.TWILIO_AUTH_TOKEN = 'secret';
		mockEnv.TWILIO_PHONE_NUMBER = '+15415550199';
		vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	it('posts form-encoded To, From and Body with basic auth, and returns the sid', async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ sid: 'SM42' })));
		vi.stubGlobal('fetch', fetchMock);

		expect(await sendSms('+15415550100', 'see you at 7 & bring a cable')).toBe('SM42');

		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json');
		expect(init.method).toBe('POST');
		expect(init.headers).toMatchObject({
			Authorization: `Basic ${btoa('AC123:secret')}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		});
		expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
			To: '+15415550100',
			From: '+15415550199',
			Body: 'see you at 7 & bring a cable'
		});
	});

	it('throws with the status and body on a 4xx', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('{"message":"Invalid To"}', { status: 400 }))
		);
		await expect(sendSms('bad', 'hi')).rejects.toThrow(/400.*Invalid To/);
	});

	it('throws before any request when credentials are missing', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		mockEnv.TWILIO_ACCOUNT_SID = undefined;
		await expect(sendSms('+15415550100', 'hi')).rejects.toThrow(/must be configured/);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
