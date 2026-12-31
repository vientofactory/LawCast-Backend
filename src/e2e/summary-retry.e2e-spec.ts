import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Cache } from 'cache-manager';
import { CACHE_MANAGER, CacheModule } from '@nestjs/cache-manager';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { AiSummaryModule } from '../modules/ai-summary/ai-summary.module';
import { AiSummaryService } from '../modules/ai-summary/ai-summary.service';
import { SummaryGenerationService } from '../modules/crawling/summary-generation.service';
import { CrawlingCoreService } from '../modules/crawling/crawling-core.service';
import { NoticeArchiveService } from '../modules/notice/notice-archive.service';
import type { CachedNotice } from '../types/cache.types';

const notice: CachedNotice = {
  num: 1,
  subject: '입법예고',
  proposalReason: '이에 지원 대상을 확대하려는 것임.',
  contentId: null,
  proposerCategory: '의원',
  committee: '',
  link: '',
  attachments: { hwpFile: '', pdfFile: '' },
};
const valid = '{"passageId":1,"summary":"지원 대상을 확대한다."}';

describe('Summary retry policy through the crawler and Ollama HTTP boundary', () => {
  let app: TestingModule;
  let server: ReturnType<typeof createServer>;
  let calls: number;
  const getContent =
    jest.fn<() => Promise<{ title: string; proposalReason: string }>>();
  async function start(responses: (string | number)[]) {
    calls = 0;
    getContent.mockReset();
    server = createServer((req, res) => {
      req.resume();
      if (req.url !== '/api/generate') {
        res.writeHead(404).end();
        return;
      }
      const raw = responses[calls++];
      res
        .writeHead(typeof raw === 'number' ? raw : 200, {
          'content-type': 'application/json',
        })
        .end(JSON.stringify({ response: raw }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    app = await Test.createTestingModule({
      imports: [
        CacheModule.register({ isGlobal: true }),
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              ollama: {
                enabled: true,
                apiUrl: 'http://127.0.0.1:' + port,
                model: 'fixture',
                timeout: 2000,
              },
            }),
          ],
        }),
        AiSummaryModule,
      ],
      providers: [
        SummaryGenerationService,
        { provide: CrawlingCoreService, useValue: { getContent } },
        { provide: NoticeArchiveService, useValue: {} },
      ],
    }).compile();
    return (row = notice) =>
      app.get(SummaryGenerationService).generateSummaryForNotice(row);
  }
  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('does no model work on blocked evidence across repeated passes', async () => {
    const run = await start([]);
    for (let pass = 0; pass < 3; pass++) {
      expect(
        (
          await run({
            ...notice,
            proposalReason: '현행법은 지원 근거를 규정하고 있음.',
          })
        ).aiSummaryStatus,
      ).toBe('not_supported');
    }
    expect(calls).toBe(0);
    expect(
      (await app.get(AiSummaryService).getMetrics()).summary,
    ).toMatchObject({ inputBlocked: 3, outputRejected: 0, transportFailed: 0 });
  });
  it('coalesces overlapping requests, defers rejection and admits changed evidence', async () => {
    const run = await start([
      'bad',
      'bad',
      '{"passageId":1,"summary":"지원 대상을 축소한다."}',
      valid,
    ]);
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const batch = await Promise.all([run(), run(), run()]);
    expect(batch.map((x) => x.aiSummaryStatus)).toEqual([
      'not_supported',
      'not_supported',
      'not_supported',
    ]);
    expect(calls).toBe(2);
    now += 86400000 - 1;
    expect((await run()).aiSummaryStatus).toBe('not_supported');
    expect(calls).toBe(2);
    expect(
      (
        await run({
          ...notice,
          proposalReason: '이에 지원 대상을 축소하려는 것임.',
        })
      ).aiSummaryStatus,
    ).toBe('ready');
    now++;
    expect((await run()).aiSummaryStatus).toBe('ready');
    expect(calls).toBe(4);
    expect(
      (await app.get(AiSummaryService).getMetrics()).summary,
    ).toMatchObject({ total: 3, success: 2, failed: 1 });
  });
  it('keeps retry deadlines when shared cache reads and writes fail', async () => {
    const run = await start([503, 503, 'bad', 'bad', valid]);
    const cache = app.get<Cache>(CACHE_MANAGER);
    jest.spyOn(cache, 'get').mockRejectedValue(new Error('Redis unavailable'));
    jest.spyOn(cache, 'set').mockRejectedValue(new Error('Redis unavailable'));
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const other = { ...notice, subject: '다른 의안' };
    await run();
    await run();
    expect(calls).toBe(1);
    now += 300000;
    await run();
    now += 300000;
    await run();
    expect(calls).toBe(2);
    expect((await run(other)).aiSummaryStatus).toBe('not_supported');
    await run(other);
    expect(calls).toBe(4);
    now += 1500000;
    expect((await run()).aiSummaryStatus).toBe('ready');
    expect(calls).toBe(5);
    expect(
      (await app.get(AiSummaryService).getMetrics()).summary,
    ).toMatchObject({
      inputBlocked: 0,
      outputRejected: 1,
      transportFailed: 2,
      retryDeferred: 3,
    });
  });
  it('skips a repeated live fetch until expiry but refreshes a changed snapshot', async () => {
    const run = await start([
      503,
      'bad',
      'bad',
      '{"passageId":1,"summary":"지원 대상을 축소한다."}',
    ]);
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const row = { ...notice, contentId: 'pal-1' };
    getContent.mockResolvedValue({
      title: 'live',
      proposalReason: notice.proposalReason!,
    });
    expect((await run(row)).aiSummaryStatus).toBe('unavailable');
    expect((await run(row)).aiSummaryStatus).toBe('unavailable');
    expect(getContent).toHaveBeenCalledTimes(1);
    now += 300000;
    expect((await run(row)).aiSummaryStatus).toBe('not_supported');
    expect((await run(row)).aiSummaryStatus).toBe('not_supported');
    expect(getContent).toHaveBeenCalledTimes(2);
    const proposalReason = '이에 지원 대상을 축소하려는 것임.';
    getContent.mockResolvedValue({ title: 'live', proposalReason });
    expect((await run({ ...row, proposalReason })).aiSummaryStatus).toBe(
      'ready',
    );
    expect(getContent).toHaveBeenCalledTimes(3);
    expect(calls).toBe(4);
  });
  it('backs off HTTP failures across passes, caps the delay and resets after recovery', async () => {
    const run = await start([503, 503, 503, 503, 503, valid, 503, valid]);
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    for (const minutes of [5, 30, 360, 1440, 1440]) {
      const before = calls;
      expect((await run()).aiSummaryStatus).toBe('unavailable');
      now += minutes * 60000 - 1;
      expect((await run()).aiSummaryStatus).toBe('unavailable');
      expect(calls).toBe(before + 1);
      now++;
    }
    expect((await run()).aiSummaryStatus).toBe('ready');
    expect((await run()).aiSummaryStatus).toBe('unavailable');
    now += 300000;
    expect((await run()).aiSummaryStatus).toBe('ready');
    expect(calls).toBe(8);
  });
});
