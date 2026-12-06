import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import request from 'supertest';
import { RecaptchaService } from './recaptcha.service';
import { DiscussionsController } from '../discussions/controllers/discussions.controller';
import { DiscussionsService } from '../discussions/discussions.service';
import { DiscussionsRateLimitService } from '../discussions/discussions-rate-limit.service';

describe('reCAPTCHA HTTP contract', () => {
  let upstream: Server;
  let app: INestApplication;
  const nativeFetch = globalThis.fetch;
  let unavailable = false;
  let sequence = 0;
  const subject = '203.0.113.10';
  const tokens = new Map<string, { context: string; used: boolean }>();
  const writes = { createThread: jest.fn(), addComment: jest.fn() };
  const assertions: Record<string, unknown>[] = [];

  beforeAll(async () => {
    upstream = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const data = Object.fromEntries(new URLSearchParams(body));
      assertions.push(data);
      if (unavailable) {
        res.writeHead(503).end('{}');
        return;
      }
      const token = tokens.get(data.response);
      const valid = !!token && !token.used && data.secret === 'test-secret';
      if (valid) token.used = true;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          success: valid,
          score: 0.9,
          action: token?.context.replaceAll('-', '_'),
          hostname: 'law.viento.me',
          challenge_ts: new Date().toISOString(),
        }),
      );
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((_url, options) => nativeFetch(baseUrl, options));
    const module = await Test.createTestingModule({
      controllers: [DiscussionsController],
      providers: [
        RecaptchaService,
        {
          provide: ConfigService,
          useValue: {
            get: (key: string, fallback: string) =>
              ({
                'recaptcha.secretKey': 'test-secret',
                'recaptcha.hostnames': ['law.viento.me'],
                'recaptcha.minScore': 0.5,
              })[key] ?? fallback,
          },
        },
        { provide: DiscussionsService, useValue: writes },
        {
          provide: DiscussionsRateLimitService,
          useValue: { assertAllowed: jest.fn() },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
  });

  beforeEach(() => {
    unavailable = false;
    writes.createThread.mockClear();
    writes.addComment.mockClear();
    writes.createThread.mockResolvedValue({ thread: { id: 1 } });
    writes.addComment.mockResolvedValue({ id: 2 });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
    await new Promise<void>((resolve) => upstream?.close(() => resolve()));
  });

  const path = '/api/notices/1/discussions';
  const payload = { title: 'Thread', password: 'password', content: 'Content' };

  async function proof(context = 'discussion-thread') {
    const token = `token-${++sequence}`;
    tokens.set(token, { context, used: false });
    return token;
  }

  it('allows each token exactly once over the verification HTTP contract', async () => {
    const token = await proof();
    await request(app.getHttpServer())
      .post(path)
      .set('x-lawcast-client-ip', subject)
      .send({ ...payload, proof: token })
      .expect(201);
    await request(app.getHttpServer())
      .post(path)
      .set('x-lawcast-client-ip', subject)
      .send({ ...payload, proof: token })
      .expect(400);
    expect(writes.createThread).toHaveBeenCalledTimes(1);
    expect(assertions.at(-1)).toEqual({
      secret: 'test-secret',
      response: token,
      remoteip: subject,
    });
  });

  it('rejects a cross-action token before storage and accepts a fresh correct action', async () => {
    await request(app.getHttpServer())
      .post(path)
      .set('x-lawcast-client-ip', subject)
      .send({ ...payload, proof: await proof('discussion-comment') })
      .expect(400);
    expect(writes.createThread).not.toHaveBeenCalled();
    await request(app.getHttpServer())
      .post('/api/discussions/threads/1/comments')
      .set('x-lawcast-client-ip', subject)
      .send({
        password: 'password',
        content: 'Content',
        proof: await proof('discussion-comment'),
      })
      .expect(201);
    expect(writes.addComment).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['numeric', 123],
    ['oversized', 'x'.repeat(4097)],
  ])(
    'rejects an invalid proof field before storage (%s)',
    async (_label, token) => {
      const count = assertions.length;
      await request(app.getHttpServer())
        .post(path)
        .set('x-lawcast-client-ip', subject)
        .send({ ...payload, proof: token })
        .expect(400);
      expect(assertions).toHaveLength(count);
      expect(writes.createThread).not.toHaveBeenCalled();
    },
  );

  it('fails closed when token state is unavailable', async () => {
    const token = await proof();
    unavailable = true;
    await request(app.getHttpServer())
      .post(path)
      .set('x-lawcast-client-ip', subject)
      .send({ ...payload, proof: token })
      .expect(400);
    expect(writes.createThread).not.toHaveBeenCalled();
  });
});
