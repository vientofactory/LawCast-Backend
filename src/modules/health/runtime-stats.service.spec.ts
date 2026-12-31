import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { RuntimeStatsService } from './runtime-stats.service';
import { NSM_LIST_SCAN_HEALTH_CACHE_KEY } from '../crawling/utils/nsm-list-scan-health.util';

const CRAWLER_STATUS_CASES = [
  {
    label: 'both crawlers enabled by default',
    env: {},
    expected: { pal: true, nsm: true },
  },
  {
    label: 'PAL disabled',
    env: { CRAWLING_PAL_ENABLED: 'false' },
    expected: { pal: false, nsm: true },
  },
  {
    label: 'NSM disabled',
    env: { CRAWLING_NSM_ENABLED: '0' },
    expected: { pal: true, nsm: false },
  },
  {
    label: 'both disabled',
    env: { CRAWLING_PAL_ENABLED: 'off', CRAWLING_NSM_ENABLED: 'no' },
    expected: { pal: false, nsm: false },
  },
] as const;

/** Minimal chainable TypeORM query-builder double for the transparency aggregations. */
function createQueryBuilderStub(
  rawRows: Array<Record<string, unknown>> = [],
  countValue = 0,
) {
  const qb: any = {
    select: jest.fn(() => qb),
    addSelect: jest.fn(() => qb),
    groupBy: jest.fn(() => qb),
    where: jest.fn(() => qb),
    getRawMany: jest.fn(async () => rawRows),
    getCount: jest.fn(async () => countValue),
  };
  return qb;
}

function buildService(params?: {
  palPhaseFailed?: boolean;
  isProcessing?: boolean;
  isPendingProcessing?: boolean;
  pendingPhaseFailed?: boolean;
  nsmListScanHealth?: unknown;
}) {
  const cacheManager = {
    get: jest.fn(async (key: string) =>
      key === NSM_LIST_SCAN_HEALTH_CACHE_KEY
        ? (params?.nsmListScanHealth ?? undefined)
        : undefined,
    ),
    set: jest.fn(),
  } as any;
  const archiveRepo = {
    count: jest.fn(async () => 0),
    createQueryBuilder: jest.fn(() => createQueryBuilderStub()),
  } as any;
  const changeEventRepo = {
    createQueryBuilder: jest.fn(() => createQueryBuilderStub()),
  } as any;
  const service = new RuntimeStatsService(
    cacheManager,
    archiveRepo,
    changeEventRepo,
  );

  const webhookService = {
    getDetailedStatsForApi: jest
      .fn<() => Promise<any>>()
      .mockResolvedValue({ total: 0, active: 0, inactive: 0, efficiency: 0 }),
  } as any;
  const crawlingService = {
    getCacheInfo: jest.fn<() => Promise<any>>().mockResolvedValue({
      size: 0,
      lastUpdated: null,
      maxSize: 10,
      isInitialized: true,
    }),
    getOllamaMetrics: jest.fn<() => Promise<any>>().mockResolvedValue({
      enabled: false,
      configured: false,
      model: null,
      summary: { total: 0, success: 0, failed: 0, skipped: 0, successRate: 0 },
      health: { status: 'unknown', lastCheckedAt: null, lastLatencyMs: null },
    }),
    getSchedulerExecutionState: jest
      .fn<(...args: any[]) => any>()
      .mockReturnValue({
        isProcessing: params?.isProcessing ?? false,
        isPendingProcessing: params?.isPendingProcessing ?? false,
        lastPalCronRunAt: null,
        lastNsmPendingCronRunAt: null,
      }),
  } as any;
  const noticeArchiveService = {
    getArchiveCount: jest.fn<() => Promise<any>>().mockResolvedValue(0),
  } as any;
  const archiveSyncService = {
    getIsDoneSyncStatus: jest
      .fn<(...args: any[]) => any>()
      .mockReturnValue(null),
    getLegacyGenesisSeedStatus: jest
      .fn<(...args: any[]) => any>()
      .mockReturnValue(null),
    getExecutionState: jest.fn<(...args: any[]) => any>().mockReturnValue({
      isAnyPhaseRunning: false,
      runningPhases: [],
      phases: [
        ...(params?.palPhaseFailed
          ? [
              {
                name: 'full sync',
                status: 'failed',
                lastRunAt: '2026-01-01T00:00:00.000Z',
                lastError: 'previous failure',
              },
            ]
          : []),
        ...(params?.pendingPhaseFailed
          ? [
              {
                name: 'pending sync',
                status: 'failed',
                lastRunAt: '2026-01-02T00:00:00.000Z',
                lastError: 'previous pending failure',
              },
            ]
          : []),
      ],
      asyncApply: null,
    }),
  } as any;
  const changeTrackingService = {
    getComparableChangeSummary: jest
      .fn<() => Promise<any>>()
      .mockResolvedValue({}),
  } as any;
  const webPushSubscriptionService = {
    getStatsForApi: jest
      .fn<() => Promise<any>>()
      .mockResolvedValue({ total: 0, active: 0, inactive: 0, withFailures: 0 }),
  } as any;
  const cronJobsService = {
    getCronJobsStatus: jest.fn<(...args: any[]) => any>().mockReturnValue([]),
    getCronJobExpression: jest
      .fn<(...args: any[]) => any>()
      .mockReturnValue(undefined),
  } as any;

  return {
    service,
    cacheManager,
    archiveRepo,
    changeEventRepo,
    crawlingService,
    archiveSyncService,
    cronJobsService,
    getTransparency: () => service.getTransparencyStats(),
    getStats: (nodeEnv = 'production') =>
      service.getAggregatedStats(
        { nodeEnv },
        webhookService,
        crawlingService,
        noticeArchiveService,
        archiveSyncService,
        changeTrackingService,
        webPushSubscriptionService,
        cronJobsService,
      ),
  };
}

describe('RuntimeStatsService concurrent transparency cache misses', () => {
  it('shares the five aggregations across a cold request burst', async () => {
    const { getTransparency, archiveRepo, changeEventRepo, cacheManager } =
      buildService();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => getTransparency()),
    );
    expect(results).toHaveLength(20);
    expect(archiveRepo.count).toHaveBeenCalledTimes(1);
    expect(archiveRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
    expect(changeEventRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
    expect(cacheManager.set).toHaveBeenCalledTimes(1);
  });

  it('releases a failed cache read and uses a later cache snapshot', async () => {
    const { getTransparency, archiveRepo, cacheManager } = buildService();
    cacheManager.get.mockRejectedValueOnce(new Error('cache offline'));
    await expect(getTransparency()).rejects.toThrow('cache offline');
    await getTransparency();
    cacheManager.get.mockResolvedValueOnce({ current: true });
    expect(await getTransparency()).toEqual({ current: true });
    expect(archiveRepo.count).toHaveBeenCalledTimes(1);
  });
});

describe('RuntimeStatsService frontend read budgets', () => {
  it('loads the home view without health, webhook or web-push aggregation', async () => {
    const { service, crawlingService } = buildService();
    const archive = {
      getArchiveCount: jest.fn<() => Promise<number>>().mockResolvedValue(123),
    };
    const changes = {
      getComparableChangeSummary: jest
        .fn<() => Promise<any>>()
        .mockResolvedValue({
          comparableEventTotal: 19,
          comparableNoticeCount: 7,
        }),
    };
    const result = await service.getHomeStats(
      crawlingService,
      archive as any,
      changes as any,
      true,
    );
    expect(result).toEqual({
      archive: { count: 123 },
      cache: { lastUpdated: null },
      changeTracking: { comparableEventTotal: 19 },
      aiSummaryEnabled: true,
    });
    expect(crawlingService.getOllamaMetrics).not.toHaveBeenCalled();
  });

  it('reuses one metrics result for the full status response', async () => {
    const { getStats, crawlingService } = buildService();
    await getStats();
    expect(crawlingService.getOllamaMetrics).toHaveBeenCalledTimes(1);
  });
});

describe('RuntimeStatsService response preservation', () => {
  it('preserves transparency counts, unknown sources, schedule order and cache TTL', async () => {
    const { getTransparency, archiveRepo, changeEventRepo, cacheManager } =
      buildService();
    archiveRepo.count.mockResolvedValue(5);
    archiveRepo.createQueryBuilder.mockReturnValue(
      createQueryBuilderStub(
        [
          { status: 'active', count: '4' },
          { status: 'source_deleted', count: '1' },
        ],
        2,
      ),
    );
    changeEventRepo.createQueryBuilder
      .mockReturnValueOnce(
        createQueryBuilderStub([
          { type: 'created', count: '3' },
          { type: 'updated', count: '2' },
        ]),
      )
      .mockReturnValueOnce(
        createQueryBuilderStub([
          { source: null, count: '1' },
          { source: 'archive:upsert', count: '4' },
        ]),
      );
    const result = await getTransparency();
    expect(result.collection).toEqual({
      totalNotices: 5,
      byLifecycle: { active: 4, source_deleted: 1 },
      bySource: { unknown: 1, 'archive:upsert': 4 },
    });
    expect(result.changeTracking).toEqual({
      totalEvents: 5,
      byType: { created: 3, updated: 2 },
    });
    expect(result.noticeSources.map((source) => source.noticeCount)).toEqual([
      2, 3,
    ]);
    expect(result.schedules.map((schedule) => schedule.id)).toEqual([
      'pal-crawl',
      'nsm-pending',
      'isdone-sync',
    ]);
    expect(cacheManager.set).toHaveBeenCalledWith(
      'transparency:stats',
      result,
      300_000,
    );
  });

  it('returns warm cached payloads without any database aggregation', async () => {
    const { getTransparency, cacheManager, archiveRepo, changeEventRepo } =
      buildService();
    const cached = { noticeSources: [{ id: 'legacy', name: 'cached value' }] };
    cacheManager.get.mockResolvedValue(cached);
    expect(await getTransparency()).toBe(cached);
    expect(archiveRepo.count).not.toHaveBeenCalled();
    expect(changeEventRepo.createQueryBuilder).not.toHaveBeenCalled();
    expect(cacheManager.set).not.toHaveBeenCalled();
  });

  it('releases failed database aggregation so the next request can retry', async () => {
    const { getTransparency, archiveRepo } = buildService();
    const failure = new Error('database unavailable');
    archiveRepo.count.mockRejectedValueOnce(failure);
    await expect(getTransparency()).rejects.toBe(failure);
    await expect(getTransparency()).resolves.toHaveProperty('collection');
    expect(archiveRepo.count).toHaveBeenCalledTimes(2);
  });

  it('preserves cache-write failure and clears the in-flight request', async () => {
    const { getTransparency, cacheManager, archiveRepo } = buildService();
    const failure = new Error('cache write unavailable');
    cacheManager.set.mockRejectedValueOnce(failure);
    await expect(getTransparency()).rejects.toBe(failure);
    await expect(getTransparency()).resolves.toHaveProperty('collection');
    expect(archiveRepo.count).toHaveBeenCalledTimes(2);
  });

  it('keeps private cache and model details out of production but preserves development payloads', async () => {
    const { getStats, crawlingService } = buildService();
    const cache = {
      size: 2,
      lastUpdated: 'now',
      maxSize: 10,
      isInitialized: true,
      privateValue: 'private',
    };
    const metrics = {
      enabled: true,
      configured: true,
      model: 'fixture',
      privateValue: 'private',
      summary: {
        total: 3,
        success: 2,
        failed: 1,
        skipped: 0,
        inputBlocked: 1,
        outputRejected: 1,
        transportFailed: 0,
        retryDeferred: 2,
        successRate: 66,
        privateValue: 'private',
      },
      health: {
        status: 'healthy',
        lastCheckedAt: null,
        lastLatencyMs: 2,
        availableModelCount: 1,
        privateValue: 'private',
      },
    };
    crawlingService.getCacheInfo.mockResolvedValue(cache);
    crawlingService.getOllamaMetrics.mockResolvedValue(metrics);
    const production = await getStats();
    expect(production.cache).toEqual({
      size: 2,
      lastUpdated: 'now',
      maxSize: 10,
      isInitialized: true,
    });
    expect(production.ollama).toEqual({
      enabled: true,
      configured: true,
      model: 'fixture',
      summary: {
        total: 3,
        success: 2,
        failed: 1,
        skipped: 0,
        inputBlocked: 1,
        outputRejected: 1,
        transportFailed: 0,
        retryDeferred: 2,
        successRate: 66,
      },
      health: {
        status: 'healthy',
        lastCheckedAt: null,
        lastLatencyMs: 2,
        availableModelCount: 1,
      },
    });
    const development = await getStats('development');
    expect(development.cache).toBe(cache);
    expect(development.ollama).toBe(metrics);
  });

  it('keeps missing job expressions empty and describes unknown expressions without inventing intervals', async () => {
    const { getStats, cronJobsService } = buildService();
    cronJobsService.getCronJobsStatus.mockReturnValue([
      { taskName: 'missing', status: 'idle' },
      { taskName: 'unknown', status: 'idle' },
    ]);
    cronJobsService.getCronJobExpression.mockImplementation((name: string) =>
      name === 'unknown' ? 'invalid-test-expression' : undefined,
    );
    const result = await getStats();
    expect(result.crawlers.cronJobs.map((job) => job.cron)).toEqual([
      { expression: '', intervalMs: 0, description: '' },
      {
        expression: 'invalid-test-expression',
        intervalMs: 0,
        description: 'invalid-test-expression',
      },
    ]);
  });

  it('degrades a failed list-health read to unknown without failing the full response', async () => {
    const { getStats, cacheManager } = buildService();
    cacheManager.get.mockRejectedValueOnce(new Error('health unavailable'));
    expect(
      (await getStats()).crawlers.nsmPendingCrawler.listScan.lastScanAt,
    ).toBeNull();
  });

  it('keeps running ahead of degraded and degraded ahead of an older pending failure', async () => {
    const health = {
      degraded: true,
      consecutiveZeroRowScans: 4,
      lastScanAt: null,
      lastSuccessfulScanAt: null,
    };
    const running = buildService({
      isPendingProcessing: true,
      pendingPhaseFailed: true,
      nsmListScanHealth: health,
    });
    expect((await running.getStats()).crawlers.nsmPendingCrawler.status).toBe(
      'running',
    );
    const degraded = buildService({
      pendingPhaseFailed: true,
      nsmListScanHealth: health,
    });
    const result = (await degraded.getStats()).crawlers.nsmPendingCrawler;
    expect(result.status).toBe('degraded');
    expect(result.lastError).toBe('previous pending failure');
  });
});

describe('RuntimeStatsService crawler activation', () => {
  afterEach(() => {
    delete process.env.CRAWLING_PAL_ENABLED;
    delete process.env.CRAWLING_NSM_ENABLED;
  });

  it.each(CRAWLER_STATUS_CASES)(
    'reports enabled=$expected.pal/$expected.nsm when $label',
    async ({ env, expected }) => {
      Object.assign(process.env, env);
      const { getStats } = buildService();

      const stats = await getStats();

      expect(stats.crawlers.palCrawler.enabled).toBe(expected.pal);
      expect(stats.crawlers.nsmPendingCrawler.enabled).toBe(expected.nsm);
    },
  );

  it('keeps the schedule metadata of a disabled crawler so the UI can still show it', async () => {
    process.env.CRAWLING_PAL_ENABLED = 'false';
    const { getStats } = buildService();

    const stats = await getStats();

    expect(stats.crawlers.palCrawler.enabled).toBe(false);
    expect(stats.crawlers.palCrawler.source).toBe('pal.assembly.go.kr');
    expect(stats.crawlers.palCrawler.cron.intervalMs).toBe(600_000);
    expect(stats.crawlers.palCrawler.cron.expression).toBeTruthy();
  });

  it('reads the flags on every aggregation so a runtime toggle is reflected', async () => {
    const { getStats } = buildService();

    expect((await getStats()).crawlers.palCrawler.enabled).toBe(true);

    process.env.CRAWLING_PAL_ENABLED = 'false';
    expect((await getStats()).crawlers.palCrawler.enabled).toBe(false);

    process.env.CRAWLING_PAL_ENABLED = 'true';
    expect((await getStats()).crawlers.palCrawler.enabled).toBe(true);
  });

  it('can carry a stale failure from before the crawler was disabled', async () => {
    // The raw `status`/`lastError` pair outlives the activation gate: a crawler
    // disabled after a failed run still reports that failure. Consumers must key
    // off `enabled` before treating the crawler as broken.
    process.env.CRAWLING_PAL_ENABLED = 'false';
    const { getStats } = buildService({ palPhaseFailed: true });

    const stats = await getStats();

    expect(stats.crawlers.palCrawler.enabled).toBe(false);
    expect(stats.crawlers.palCrawler.status).toBe('failed');
    expect(stats.crawlers.palCrawler.lastError).toBe('previous failure');
  });

  it('reports a running crawler whose gate is enabled', async () => {
    const { getStats } = buildService({ isProcessing: true });

    const stats = await getStats();

    expect(stats.crawlers.palCrawler.enabled).toBe(true);
    expect(stats.crawlers.palCrawler.status).toBe('running');
  });
});

describe('RuntimeStatsService NSM list scan health', () => {
  const degradedHealth = {
    source: 'nsm',
    lastScanAt: '2026-10-14T00:50:00.000Z',
    lastScanItemCount: 0,
    lastSuccessfulScanAt: '2026-10-13T21:50:00.000Z',
    lastSuccessfulScanItemCount: 15203,
    consecutiveZeroRowScans: 3,
    degraded: true,
    degradedSince: '2026-10-14T00:50:00.000Z',
    lastAlertAt: '2026-10-14T00:50:00.000Z',
  };

  it('reports an unknown list-scan state instead of a fake healthy one', async () => {
    const { getStats } = buildService();

    const stats = await getStats();

    expect(stats.crawlers.nsmPendingCrawler.status).toBe('idle');
    expect(stats.crawlers.nsmPendingCrawler.listScan).toEqual({
      degraded: false,
      consecutiveZeroRowScans: 0,
      lastScanAt: null,
      lastScanItemCount: null,
      lastSuccessfulScanAt: null,
      lastSuccessfulScanItemCount: null,
      degradedSince: null,
      staleHours: null,
      description: null,
    });
  });

  it('marks the collector degraded when the list has served zero rows for consecutive scans', async () => {
    const { getStats } = buildService({
      nsmListScanHealth: degradedHealth,
    });

    const stats = await getStats();
    const nsm = stats.crawlers.nsmPendingCrawler;

    // A run that completes while reading nothing must not look idle: the
    // degraded state is what the status page escalates on.
    expect(nsm.status).toBe('degraded');
    expect(nsm.listScan.degraded).toBe(true);
    expect(nsm.listScan.consecutiveZeroRowScans).toBe(3);
    expect(nsm.listScan.lastSuccessfulScanAt).toBe('2026-10-13T21:50:00.000Z');
    expect(nsm.listScan.lastScanItemCount).toBe(0);
    expect(nsm.listScan.staleHours).toBeGreaterThan(0);
    expect(nsm.listScan.description).toContain(
      'last list scan that returned rows',
    );
  });
});

describe('RuntimeStatsService NSM source reporting', () => {
  afterEach(() => {
    delete process.env.CRAWLING_NSM_SOURCE;
  });

  it('reports the public-participation portal by default', async () => {
    const { getStats, getTransparency } = buildService();

    const stats = await getStats();
    expect(stats.crawlers.nsmPendingCrawler.source).toBe(
      'opinion.lawmaking.go.kr',
    );
    expect(stats.crawlers.nsmPendingCrawler.name).toBe(
      '국민참여입법센터 입법진행현황 크롤러',
    );

    const transparency = await getTransparency();
    const nsmSource = transparency.noticeSources.find(
      (source) => source.id === 'nsm',
    );
    expect(nsmSource?.url).toBe('https://opinion.lawmaking.go.kr');
    expect(nsmSource?.name).toBe(stats.crawlers.nsmPendingCrawler.name);
    expect(
      transparency.noticeSources.find((source) => source.id === 'pal')?.name,
    ).toBe(stats.crawlers.palCrawler.name);

    const nsmSchedule = transparency.schedules.find(
      (schedule) => schedule.id === 'nsm-pending',
    );
    expect(nsmSchedule?.name).toBe('국민참여입법센터 입법진행현황 수집');
    expect(transparency.transferFlow.description).toContain('국민참여입법센터');
  });

  it('reports the National Assembly Bill Information System under CRAWLING_NSM_SOURCE=likms', async () => {
    process.env.CRAWLING_NSM_SOURCE = 'likms';
    const { getStats, getTransparency } = buildService();

    const stats = await getStats();
    expect(stats.crawlers.nsmPendingCrawler.source).toBe(
      'likms.assembly.go.kr',
    );
    expect(stats.crawlers.nsmPendingCrawler.name).toContain('의안정보시스템');

    const transparency = await getTransparency();
    const nsmSource = transparency.noticeSources.find(
      (source) => source.id === 'nsm',
    );
    expect(nsmSource?.url).toBe('https://likms.assembly.go.kr');
    expect(nsmSource?.name).toBe(stats.crawlers.nsmPendingCrawler.name);
    expect(
      transparency.noticeSources.find((source) => source.id === 'pal')?.name,
    ).toBe(stats.crawlers.palCrawler.name);

    const nsmSchedule = transparency.schedules.find(
      (schedule) => schedule.id === 'nsm-pending',
    );
    expect(nsmSchedule?.name).toBe('국회 의안정보시스템 계류의안 수집');
    expect(transparency.transferFlow.description).toContain('계류의안');
  });

  it('reads the source on every aggregation so a runtime switch is reflected', async () => {
    const { getStats } = buildService();

    expect((await getStats()).crawlers.nsmPendingCrawler.source).toBe(
      'opinion.lawmaking.go.kr',
    );

    process.env.CRAWLING_NSM_SOURCE = 'likms';
    expect((await getStats()).crawlers.nsmPendingCrawler.source).toBe(
      'likms.assembly.go.kr',
    );
  });
});
