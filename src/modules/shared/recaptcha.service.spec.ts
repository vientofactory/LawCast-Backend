import { ConfigService } from '@nestjs/config';
import { RecaptchaService } from './recaptcha.service';

describe('RecaptchaService', () => {
  let fetchMock: jest.SpyInstance;
  let service: RecaptchaService;
  let result: Record<string, unknown>;
  let config: Record<string, unknown>;
  beforeEach(() => {
    config = {
      'recaptcha.secretKey': 'test-secret',
      'recaptcha.hostnames': ['law.viento.me'],
      'recaptcha.minScore': 0.5,
    };
    service = new RecaptchaService({
      get: (key: string) => config[key],
    } as unknown as ConfigService);
    result = {
      success: true,
      score: 0.9,
      action: 'discussion_thread',
      hostname: 'law.viento.me',
      challenge_ts: new Date().toISOString(),
    };
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify(result)));
  });
  afterEach(() => jest.restoreAllMocks());
  const verify = (service: RecaptchaService) =>
    service.verifyProof('token', '203.0.113.10', 'discussion-thread');
  it('posts secret, token and client IP to Google using a bounded form request', async () => {
    expect(await verify(service)).toBe(true);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://www.google.com/recaptcha/api/siteverify');
    expect(options.body.toString()).toBe(
      'secret=test-secret&response=token&remoteip=203.0.113.10',
    );
    expect(options.method).toBe('POST');
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.redirect).toBe('error');
  });
  it.each([
    { success: false },
    { success: 'true' },
    { score: 0.49 },
    { score: '0.9' },
    { score: null },
    { score: 1.1 },
    { action: 'discussion_comment' },
    { hostname: 'evil.test' },
    { hostname: 'law.viento.me.evil.test' },
    { challenge_ts: 'invalid' },
    { challenge_ts: new Date(Date.now() - 130000).toISOString() },
    { challenge_ts: new Date(Date.now() + 60000).toISOString() },
  ])('rejects invalid response claims %p', async (claims) => {
    Object.assign(result, claims);
    expect(await verify(service)).toBe(false);
  });
  it.each([
    'webhook-registration',
    'webpush-subscription',
    'discussion-thread',
    'discussion-comment',
  ])('binds the expected action %s', async (context) => {
    result.action = context.replaceAll('-', '_');
    expect(await service.verifyProof('token', '203.0.113.10', context)).toBe(
      true,
    );
  });
  it('accepts the configured score boundary', async () => {
    result.score = 0.5;
    expect(await verify(service)).toBe(true);
  });
  it.each(['', ' ', undefined, 12, 'x'.repeat(4097)])(
    'rejects invalid input without contacting Google (%p)',
    async (token) => {
      expect(
        await service.verifyProof(
          token as string,
          '203.0.113.10',
          'discussion-thread',
        ),
      ).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['recaptcha.secretKey', ''],
    ['recaptcha.hostnames', []],
    ['recaptcha.minScore', NaN],
    ['recaptcha.minScore', -1],
    ['recaptcha.minScore', 2],
  ])('fails closed for invalid configuration %s', async (key, value) => {
    config[key as string] = value;
    expect(await verify(service)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(['network', 'timeout', 'json', 'status'])(
    'fails closed on %s errors',
    async (mode) => {
      if (mode === 'network' || mode === 'timeout')
        fetchMock.mockRejectedValue(new Error(mode));
      if (mode === 'json') fetchMock.mockResolvedValue(new Response('invalid'));
      if (mode === 'status')
        fetchMock.mockResolvedValue(new Response('{}', { status: 503 }));
      expect(await verify(service)).toBe(false);
    },
  );
});
