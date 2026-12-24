import { AppConfigService, DemoConfig } from '../../config/config.service';
import { TURNSTILE_VERIFY_URL, TurnstileClient } from './turnstile.client';

function makeClient(secret = 'test-secret'): TurnstileClient {
  const config = {
    getDemoConfig: () => ({ turnstileSecretKey: secret }) as DemoConfig,
  } as unknown as AppConfigService;
  return new TurnstileClient(config);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('TurnstileClient', () => {
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('posts secret, token and remote IP form-encoded to siteverify', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ success: true }));

    const result = await makeClient().verify('tok-123', '203.0.113.7');

    expect(result).toEqual({
      success: true,
      errorCodes: [],
      unavailable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(TURNSTILE_VERIFY_URL);
    expect(init.method).toBe('POST');
    const body = init.body as URLSearchParams;
    expect(body.get('secret')).toBe('test-secret');
    expect(body.get('response')).toBe('tok-123');
    expect(body.get('remoteip')).toBe('203.0.113.7');
    expect(init.signal).toBeDefined();
  });

  it('reports a rejected token with Cloudflare error codes', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        success: false,
        'error-codes': ['invalid-input-response'],
      }),
    );

    await expect(makeClient().verify('bad')).resolves.toEqual({
      success: false,
      errorCodes: ['invalid-input-response'],
      unavailable: false,
    });
  });

  it('treats Cloudflare internal-error as unavailable', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ success: false, 'error-codes': ['internal-error'] }),
    );
    const result = await makeClient().verify('tok');
    expect(result.success).toBe(false);
    expect(result.unavailable).toBe(true);
  });

  it('never calls Cloudflare without a secret', async () => {
    const result = await makeClient('').verify('tok');
    expect(result).toEqual({
      success: false,
      errorCodes: ['missing-input-secret'],
      unavailable: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never calls Cloudflare without a token', async () => {
    const result = await makeClient().verify('');
    expect(result.errorCodes).toEqual(['missing-input-response']);
    expect(result.unavailable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns unavailable on a network error or timeout', async () => {
    fetchMock.mockRejectedValue(new Error('The operation was aborted'));
    await expect(makeClient().verify('tok')).resolves.toEqual({
      success: false,
      errorCodes: ['network-error'],
      unavailable: true,
    });
  });

  it('returns unavailable on a 5xx and a plain failure on a 4xx', async () => {
    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 502 }));
    const five = await makeClient().verify('tok');
    expect(five).toEqual({
      success: false,
      errorCodes: ['http-502'],
      unavailable: true,
    });

    fetchMock.mockResolvedValueOnce(new Response('no', { status: 400 }));
    const four = await makeClient().verify('tok');
    expect(four.unavailable).toBe(false);
  });

  it('treats a non-JSON body as unavailable', async () => {
    fetchMock.mockResolvedValue(new Response('<html>', { status: 200 }));
    const result = await makeClient().verify('tok');
    expect(result.errorCodes).toEqual(['invalid-json']);
    expect(result.unavailable).toBe(true);
  });

  it('omits remoteip when the IP is unknown', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ success: true }));
    await makeClient().verify('tok');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.body as URLSearchParams).has('remoteip')).toBe(false);
  });
});
