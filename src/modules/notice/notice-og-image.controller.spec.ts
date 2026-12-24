import {
  NotFoundException,
  ServiceUnavailableException,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { NoticeArchiveService } from './notice-archive.service';
import { NoticeOgImageController } from './notice-og-image.controller';
import { NoticeOgImageService } from './notice-og-image.service';
import {
  ApiReadRateLimitException,
  ApiReadRateLimitService,
} from '../shared/api-read-rate-limit.service';

function createOgTestingModule() {
  const read = jest.fn(async () => ({
    detail: {
      notice: {
        subject: '개인정보 보호법 일부개정법률안',
        aiSummaryStatus: 'ready',
        aiSummary: '정보주체의 권리를 보장합니다.',
      },
      originalContent: {
        committee: '정무위원회',
        noticePeriod: '2026-12-01 ~ 2026-12-15',
        proposer: '홍길동의원 등 10인',
      },
    },
  }));
  const rate = { assertAllowed: jest.fn(async () => undefined) };
  return {
    read,
    rate,
    builder: Test.createTestingModule({
      controllers: [NoticeOgImageController],
      providers: [
        NoticeOgImageService,
        {
          provide: NoticeArchiveService,
          useValue: { getArchivedNoticeDetailWithRevision: read },
        },
        { provide: ConfigService, useValue: { get: () => true } },
        { provide: ApiReadRateLimitService, useValue: rate },
      ],
    }),
  };
}

describe('native OG HTTP endpoint', () => {
  let app: INestApplication;
  let fixture: ReturnType<typeof createOgTestingModule>;
  beforeAll(async () => {
    fixture = createOgTestingModule();
    const module = await fixture.builder.compile();
    app = module.createNestApplication();
    app.enableCors({ origin: ['http://localhost:5173'], credentials: true });
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => {
    fixture.read.mockClear();
    fixture.rate.assertAllowed.mockReset().mockResolvedValue(undefined);
  });
  it('serves real PNGs and coalesces a same-key HTTP burst', async () => {
    const rows = await Promise.all(
      Array.from({ length: 16 }, () =>
        request(app.getHttpServer()).get('/api/notices/2210004/og.png'),
      ),
    );
    for (const response of rows) {
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('image/png');
      expect(response.headers.vary).toContain('Origin');
      expect(response.body.equals(rows[0].body)).toBe(true);
      expect(response.body.subarray(0, 8).toString('hex')).toBe(
        '89504e470d0a1a0a',
      );
      expect(response.body.readUInt32BE(16)).toBe(1200);
      expect(response.body.readUInt32BE(20)).toBe(630);
    }
    expect(fixture.rate.assertAllowed).toHaveBeenCalledTimes(16);
  });
  it('preserves public PNG bytes while CORS metadata varies by origin', async () => {
    const anonymous = await request(app.getHttpServer()).get(
      '/api/notices/2210004/og.png',
    );
    const cors = await request(app.getHttpServer())
      .get('/api/notices/2210004/og.png')
      .set('Origin', 'http://localhost:5173');
    expect(cors.status).toBe(200);
    expect(cors.headers['access-control-allow-origin']).toBe(
      'http://localhost:5173',
    );
    expect(cors.headers['cache-control']).toBe('public, max-age=300');
    expect(cors.body.equals(anonymous.body)).toBe(true);
  });
  it.each(['0', '1suffix', '01', '9007199254740992'])(
    'rejects invalid identifiers before read work: %s',
    async (raw) => {
      const r = await request(app.getHttpServer()).get(
        `/api/notices/${raw}/og.png`,
      );
      expect(r.status).toBe(400);
      expect(r.headers['cache-control']).toContain('no-store');
      expect(fixture.read).not.toHaveBeenCalled();
    },
  );
  it('preserves real rate limiting and Retry-After', async () => {
    fixture.rate.assertAllowed.mockRejectedValueOnce(
      new ApiReadRateLimitException(5),
    );
    const r = await request(app.getHttpServer()).get('/api/notices/1/og.png');
    expect(r.status).toBe(429);
    expect(r.headers['retry-after']).toBe('5');
    expect(r.headers['cache-control']).toContain('no-store');
  });
  it('returns explicit retryable backpressure without cache storage', async () => {
    const spy = jest
      .spyOn(app.get(NoticeOgImageService), 'getImage')
      .mockRejectedValueOnce(new ServiceUnavailableException('busy'));
    try {
      const response = await request(app.getHttpServer()).get(
        '/api/notices/1/og.png',
      );
      expect(response.status).toBe(503);
      expect(response.headers['cache-control']).toContain('no-store');
      expect(response.headers['retry-after']).toBe('1');
    } finally {
      spy.mockRestore();
    }
  });
  it('does not cache missing archives or a recovered failure', async () => {
    fixture.read.mockRejectedValueOnce(new NotFoundException('missing'));
    const failed = await request(app.getHttpServer()).get(
      '/api/notices/1/og.png',
    );
    expect(failed.status).toBe(404);
    expect(failed.headers['cache-control']).toContain('no-store');
    const recovered = await request(app.getHttpServer()).get(
      '/api/notices/1/og.png',
    );
    expect(recovered.status).toBe(200);
  });
});
