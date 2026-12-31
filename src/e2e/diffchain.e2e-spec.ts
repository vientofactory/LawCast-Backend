import { PalParser, NsmLmStsParser, LikmsNsmAdapter } from 'pal-crawl';
import {
  withArchiveReason,
  captureHttpReason,
} from '../modules/crawling/proposal-reason-capture';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runScheduledChainAuditInternal } from '../modules/change-tracking/change-tracking-chain-audit.utils';
import { createHash } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import request from 'supertest';
import { ConfigService } from '@nestjs/config';
import { ApiController } from '../controllers/api.controller';
import { WebhookService } from '../modules/webhook/webhook.service';
import { DiscordBridgeService } from '../modules/discord-bridge/discord-bridge.service';
import { NotificationBatchService } from '../modules/notification/notification-batch.service';
import { CronJobsService } from '../modules/scheduling/cronjobs.service';
import { ApiReadRateLimitService } from '../modules/shared/api-read-rate-limit.service';
import { NoticesHybridSearchService } from '../modules/semantic-search/notices-hybrid-search.service';
import { CrawlingService } from '../modules/crawling/crawling.service';
import { HealthCheckService } from '../modules/health/health-check.service';
import { WebhookRegistrationService } from '../modules/notification/webhook-registration.service';
import { WebPushRegistrationService } from '../modules/notification/web-push-registration.service';
import { WebPushSubscriptionService } from '../modules/notification/web-push-subscription.service';
import { WebPushNotificationService } from '../modules/notification/web-push-notification.service';
import { BatchProcessingService } from '../modules/shared/batch-processing.service';
import {
  LEGACY_GENESIS_SOURCE,
  NoticeArchiveService,
} from '../modules/notice/notice-archive.service';
import { NoticesQueryService } from '../modules/crawling/notices-query.service';
import { NoticeSearchService } from '../modules/crawling/notice-search.service';
import { RuntimeStatsService } from '../modules/health/runtime-stats.service';
import { ArchiveSyncService } from '../modules/crawling/archive-sync.service';
import { PackagesService } from '../modules/shared/packages.service';
import { ChangeTrackingService } from '../modules/change-tracking/change-tracking.service';
import { CrawlingCoreService } from '../modules/crawling/crawling-core.service';
import { SummaryGenerationService } from '../modules/crawling/summary-generation.service';
import { AiSummaryService } from '../modules/ai-summary/ai-summary.service';
import { getTrackedFieldsForCanonVersion } from '../modules/change-tracking/change-tracking-diff.utils';
import { NoticeChangeSource } from '../modules/change-tracking/notice-change-source.enum';
import { NoticeArchive } from '../modules/notice/notice-archive.entity';
import { NoticeArchiveIntegrityCheck } from '../modules/notice/notice-archive-integrity-check.entity';
import { NoticeArchiveIntegrityState } from '../modules/notice/notice-archive-integrity-state.entity';
import { NoticeArchiveSnapshotState } from '../modules/notice/notice-archive-summary-state.entity';
import { NoticeArchiveArtifactSupport } from '../modules/notice/utils/notice-archive-artifact-support';
import {
  CHANGE_EVENT_TYPE,
  NoticeChangeEvent,
  type ChangeEventType,
} from '../modules/change-tracking/notice-change-event.entity';
import {
  NoticeChangeDetail,
  type ChangeDetailType,
} from '../modules/change-tracking/notice-change-detail.entity';
import { DataSource, In, Repository } from 'typeorm';

type SeedDetail = {
  fieldPath: string;
  changeType: ChangeDetailType;
  beforeValue?: string | null;
  afterValue?: string | null;
};

function auditFixture(
  service: ChangeTrackingService,
  scope: 'daily' | 'weekly',
) {
  const fixture = service as any;
  return runScheduledChainAuditInternal(
    {
      changeEventRepository: fixture.changeEventRepository,
      changeDetailRepository: fixture.changeDetailRepository,
      archiveRepository: fixture.noticeArchiveRepository,
      baselineEventHeight: 1,
      logger: { log() {}, error() {} },
      buildDiffEvent: (input) => service.buildDiffEvent(input),
    },
    scope,
  );
}

describe('Diffchain API (e2e)', () => {
  let fixtureDirectory: string;
  let app: INestApplication;
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let archiveRepository: Repository<NoticeArchive>;
  let changeTrackingService: ChangeTrackingService;

  const mockCrawlingService = {
    getRecentNotices: jest.fn().mockResolvedValue([]),
    getCacheInfo: jest.fn().mockResolvedValue({
      size: 0,
      lastUpdated: null,
      maxSize: 10,
      isInitialized: true,
    }),
    getOllamaMetrics: jest.fn().mockResolvedValue({
      enabled: false,
      configured: false,
      model: null,
      summary: {
        total: 0,
        success: 0,
        failed: 0,
        skipped: 0,
        successRate: 0,
      },
      health: {
        status: 'disabled',
        lastCheckedAt: null,
        lastLatencyMs: null,
        error: null,
      },
    }),
  };

  const mockHealthCheckService = {
    getApiHealthPayload: jest.fn().mockResolvedValue({ status: 'healthy' }),
    getOllamaMetrics: jest.fn().mockResolvedValue({
      enabled: false,
      configured: false,
      model: null,
      summary: {
        total: 0,
        success: 0,
        failed: 0,
        skipped: 0,
        successRate: 0,
      },
      health: {
        status: 'disabled',
        lastCheckedAt: null,
        lastLatencyMs: null,
        error: null,
      },
    }),
  };

  beforeAll(async () => {
    fixtureDirectory = await mkdtemp(
      path.join(tmpdir(), 'lawcast-diffchain-e2e-'),
    );
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'better-sqlite3',
          database: path.join(fixtureDirectory, 'fixture.sqlite'),
          autoLoadEntities: true,
          synchronize: true,
          dropSchema: true,
        }),
        TypeOrmModule.forFeature([
          NoticeArchive,
          NoticeArchiveSnapshotState,
          NoticeChangeEvent,
          NoticeChangeDetail,
          NoticeArchiveIntegrityCheck,
          NoticeArchiveIntegrityState,
        ]),
      ],
      controllers: [ApiController],
      providers: [
        NoticeArchiveService,
        NoticesQueryService,
        ChangeTrackingService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'nodeEnv') return 'test';
              return undefined;
            }),
          },
        },
        {
          provide: WebhookService,
          useValue: {
            findByUrl: jest.fn(),
            create: jest.fn(),
            remove: jest.fn(),
            getDetailedStats: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: CrawlingService, useValue: mockCrawlingService },
        { provide: HealthCheckService, useValue: mockHealthCheckService },
        {
          provide: DiscordBridgeService,
          useValue: {
            logEvent: jest.fn(),
          },
        },
        {
          provide: NotificationBatchService,
          useValue: {
            processNotificationBatch: jest.fn(),
            processChangeNotificationBatch: jest.fn(),
          },
        },
        {
          provide: CronJobsService,
          useValue: {
            getCronJobsStatus: jest.fn().mockReturnValue([]),
            getCronJobExpression: jest.fn().mockReturnValue(undefined),
          },
        },
        {
          provide: ApiReadRateLimitService,
          useValue: { assertAllowed: jest.fn() },
        },
        {
          provide: NoticesHybridSearchService,
          useValue: { search: jest.fn() },
        },
        {
          provide: WebhookRegistrationService,
          useValue: {
            registerWebhook: jest.fn(),
          },
        },
        {
          provide: WebPushRegistrationService,
          useValue: {
            registerSubscription: jest.fn(),
            unregisterSubscription: jest.fn(),
          },
        },
        {
          provide: WebPushSubscriptionService,
          useValue: {
            getSubscriptions: jest.fn(),
            create: jest.fn(),
            remove: jest.fn(),
          },
        },
        {
          provide: WebPushNotificationService,
          useValue: {
            getPublicConfig: jest.fn().mockReturnValue({ publicKey: 'test' }),
            sendNotification: jest.fn(),
          },
        },
        {
          provide: BatchProcessingService,
          useValue: {
            getBatchJobStatus: jest
              .fn()
              .mockReturnValue({ jobCount: 0, jobIds: [] }),
          },
        },
        {
          provide: NoticeSearchService,
          useValue: {
            searchNotices: jest.fn(),
          },
        },
        {
          provide: RuntimeStatsService,
          useValue: {
            getRuntimeStats: jest.fn().mockResolvedValue({}),
            getAggregatedStats: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: ArchiveSyncService,
          useValue: {
            getIsDoneSyncStatus: jest.fn().mockReturnValue({
              status: 'idle',
              lastRunAt: null,
              lastResult: null,
              lastError: null,
            }),
          },
        },
        {
          provide: PackagesService,
          useValue: {
            getPackages: jest.fn().mockReturnValue([]),
          },
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    dataSource = moduleRef.get(DataSource);
    archiveRepository = dataSource.getRepository(NoticeArchive);
    changeTrackingService = moduleRef.get(ChangeTrackingService);

    await seedFixtures();
  });

  afterAll(async () => {
    await app?.close();
    await moduleRef?.close();
    if (fixtureDirectory)
      await rm(fixtureDirectory, { recursive: true, force: true });
  });

  it('returns the notice change timeline with detail rows in descending revision order', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/notices/1003/changes?limit=10')
      .expect(200);

    expect(response.body.success).toBe(true);
    expect(response.body.data.noticeNum).toBe(1003);
    expect(response.body.data.count).toBe(3);
    expect(
      response.body.data.items.map((item: any) => item.eventHeight),
    ).toEqual([3, 2, 1]);
    expect(response.body.data.items[2].source).toBe(LEGACY_GENESIS_SOURCE);
    expect(response.body.data.items[1].details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fieldPath: 'subject',
          beforeValue: '의안 1003 최초 제목',
          afterValue: '의안 1003 수정 제목',
        }),
      ]),
    );
  });

  it('applies historical revision overlay and exposes the legacy genesis boundary on detail responses', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/notices/1003/detail?rev=1')
      .expect(200);

    expect(response.body.success).toBe(true);
    expect(response.body.data.notice.subject).toBe('의안 1003 최초 제목');
    expect(response.body.data.originalContent.proposalReason).toBe(
      '의안 1003 최초 제안 이유',
    );
    expect(response.body.data.revision).toEqual(
      expect.objectContaining({
        requestedRev: 1,
        resolvedRev: 1,
        headRev: 3,
        hasDiffchain: true,
        isHistorical: true,
        hasLegacyGenesisBoundary: true,
      }),
    );
    expect(response.body.data.revision.legacyGenesisBoundaryAt).toBe(
      '2026-07-01T00:00:00.000Z',
    );
  });

  it('omits changeEventCount for genesis-only notices while preserving real counts in archive list results', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/notices/archive?page=1&limit=10')
      .expect(200);

    expect(response.body.success).toBe(true);

    const items = response.body.data.items as Array<Record<string, unknown>>;
    const genesisOnly = items.find((item) => item.num === 1001);
    const singleComparable = items.find((item) => item.num === 1002);
    const multiComparable = items.find((item) => item.num === 1003);

    expect(genesisOnly).toBeDefined();
    expect(genesisOnly).not.toHaveProperty('changeEventCount');
    expect(singleComparable).toMatchObject({ num: 1002, changeEventCount: 2 });
    expect(multiComparable).toMatchObject({ num: 1003, changeEventCount: 3 });
  });

  it('reads diffchain rows from the real SQLite DB and validates the runtime chain audit', async () => {
    const eventRepository = dataSource.getRepository(NoticeChangeEvent);
    const detailRepository = dataSource.getRepository(NoticeChangeDetail);

    const events = await eventRepository.find({
      where: { noticeNum: 1003 },
      order: { eventHeight: 'ASC', id: 'ASC' },
    });

    expect(events).toHaveLength(3);
    const eventIds = events.map((event) => event.id);
    const details = await detailRepository.find({
      where: { eventId: In(eventIds) },
      order: { id: 'ASC' },
    });

    expect(details.length).toBeGreaterThan(0);
    expect(events.map((event) => event.eventHash.length)).toEqual([64, 64, 64]);

    const report = await changeTrackingService.runScheduledChainAudit('daily');

    expect(report.failureCount).toBe(0);
    expect(report.failures).toEqual([]);
    expect(report.noticeCount).toBeGreaterThanOrEqual(1);
  });

  it('does not flag a legacy canon-version hash drift as a runtime integrity failure', async () => {
    const bootstrapService = new ChangeTrackingService(
      {} as any,
      {} as any,
      undefined as any,
      undefined as any,
      undefined as any,
    );
    const detectedAt = new Date('2026-07-05T00:00:00.000Z');
    const snapshot = {
      num: 2001,
      subject: '레거시 해시 회귀 검증',
      proposerCategory: '의원',
      committee: '정무위원회',
      proposalReason: '문단 1\n문단 2',
      billNumber: null,
      proposer: null,
      proposalDate: null,
      contentCommittee: null,
      referralDate: null,
      noticePeriod: null,
      proposalSession: null,
      isDone: false,
      lifecycleStatus: 'active',
      sourceDeletedAt: null,
    };
    const built = bootstrapService.buildDiffEvent({
      noticeNum: 2001,
      beforeSnapshot: null,
      afterSnapshot: snapshot,
      detectedAt,
      source: NoticeChangeSource.ARCHIVE_UPSERT,
      canonVersion: 1,
    });

    const changeEventRepository = {
      createQueryBuilder: jest.fn(() => ({
        select: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([{ noticeNum: 2001 }]),
      })),
      find: jest.fn().mockResolvedValue([
        {
          id: 91,
          noticeNum: 2001,
          detectedAt,
          eventType: CHANGE_EVENT_TYPE.CREATED,
          source: NoticeChangeSource.ARCHIVE_UPSERT,
          eventHeight: 1,
          prevEventHash: null,
          eventHash: 'legacy-runtime-hash-drift',
          changedFieldCount: built.diff.changedFieldCount,
          diffSummaryJson: built.diff.diffSummaryJson,
          hashAlgo: 'sha256',
          canonVersion: 1,
        },
      ]),
    } as any;

    const changeDetailRepository = {
      find: jest.fn().mockResolvedValue(
        built.diff.details.map((detail, index) => ({
          id: 901 + index,
          eventId: 91,
          ...detail,
        })),
      ),
    } as any;

    const service = new ChangeTrackingService(
      changeEventRepository,
      changeDetailRepository,
      undefined as any,
      undefined as any,
      undefined as any,
    );

    const report = await auditFixture(service, 'daily');

    expect(report.failureCount).toBe(0);
    const noticeReport = report.failures.find(
      (failure) => failure.noticeNum === 2001,
    );
    expect(noticeReport).toBeUndefined();
  });

  it('retries a transient SQLite transaction-state conflict during integrity rescan', async () => {
    const archiveRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 1,
          noticeNum: 4001,
          sourceHtml: '<html><body>무결성 재검증</body></html>',
          sourceHtmlSha256: createHash('sha256')
            .update('<html><body>무결성 재검증</body></html>')
            .digest('hex'),
          integrityCheckPassed: true,
          integrityVerifiedAt: new Date('2026-07-05T00:00:00.000Z'),
        },
      ]),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    } as any;

    const integrityCheckRepository = {
      save: jest.fn().mockResolvedValue({ id: 1001 }),
      create: jest.fn().mockImplementation((input) => input),
    } as any;

    const integrityStateRepository = {
      findOne: jest.fn().mockResolvedValue({
        id: 11,
        failureStreak: 0,
        lastPassedAt: null,
      }),
      update: jest
        .fn()
        .mockRejectedValueOnce(
          new Error(
            'Transaction is not started yet, start transaction before committing or rolling it back.',
          ),
        )
        .mockResolvedValue({ affected: 1 }),
      insert: jest.fn().mockResolvedValue({ raw: {} }),
    } as any;

    const support = new NoticeArchiveArtifactSupport(
      archiveRepo,
      integrityCheckRepository,
      integrityStateRepository,
    );

    const result = await support.runIntegrityScan(10);

    expect(result.scanned).toBe(1);
    expect(result.failed).toBe(0);
    expect(integrityStateRepository.update).toHaveBeenCalled();
  });

  it('treats height=2 and above as comparable revisions and computes the matching summary', async () => {
    const [changesResponse, summaryResponse] = await Promise.all([
      request(app.getHttpServer())
        .get(
          '/api/notices/changes?page=1&limit=10&excludeLegacyGenesisSource=true&comparableOnly=true',
        )
        .expect(200),
      request(app.getHttpServer())
        .get('/api/notices/changes/summary')
        .expect(200),
    ]);

    expect(changesResponse.body.success).toBe(true);
    expect(changesResponse.body.data.total).toBe(3);
    expect(changesResponse.body.data.items).toHaveLength(3);
    expect(
      changesResponse.body.data.items.map((item: any) => item.noticeNum),
    ).toEqual([1003, 1003, 1002]);
    expect(
      changesResponse.body.data.items.map((item: any) => item.eventHeight),
    ).toEqual([3, 2, 2]);
    expect(
      changesResponse.body.data.items.every(
        (item: any) => item.source !== LEGACY_GENESIS_SOURCE,
      ),
    ).toBe(true);

    expect(summaryResponse.body.success).toBe(true);
    expect(summaryResponse.body.data).toEqual({
      comparableEventTotal: 3,
      comparableNoticeCount: 2,
    });
  });

  it('replays legacy, v2 and v3 in one chain and preserves unrelated changes under a layout edit', async () => {
    const archive = moduleRef.get(NoticeArchiveService);
    const num = 1893;
    const notice = {
      num,
      subject: '시험 의안',
      proposerCategory: '의원',
      committee: '정무위원회',
      link: 'https://example.test/1893',
      contentId: 'PRC_1893',
      attachments: { pdfFile: '', hwpFile: '' },
    };
    const original = process.env;
    process.env = { ...original, PROPOSAL_REASON_CANON_VERSION: '2' };
    // Reproduce the pre-versioned format which already included contentId.
    const build = changeTrackingService.buildDiffEvent.bind(
      changeTrackingService,
    );
    const spy = jest
      .spyOn(changeTrackingService, 'buildDiffEvent')
      .mockImplementationOnce((input) =>
        build({
          ...input,
          canonVersion: 1,
          trackedFields: getTrackedFieldsForCanonVersion(2),
        }),
      );
    try {
      await archive.upsertNoticeArchive(notice, { proposalReason: '초안' });
      spy.mockRestore();
      const body = '5년 이내';
      const titled = '제안이유 및 주요내용\n' + body;
      await archive.upsertNoticeArchive(notice, { proposalReason: titled });
      const before = await changeTrackingService.getLastEventForNotice(num);
      expect(before.canonVersion).toBe(2);
      process.env.PROPOSAL_REASON_CANON_VERSION = '3';
      await archive.upsertNoticeArchive(notice, { proposalReason: body });
      await archive.appendLikmsProposalReasonRepair(num, body);
      expect(
        (await changeTrackingService.getLastEventForNotice(num)).eventHash,
      ).toBe(before.eventHash);
      const changed = { ...notice, committee: '법제사법위원회' };
      await archive.upsertNoticeArchive(changed, { proposalReason: body });
      const mixed = await changeTrackingService.getLastEventForNotice(num);
      expect(mixed.canonVersion).toBe(3);
      expect(mixed.eventHeight).toBe(before.eventHeight + 1);
      const history =
        await changeTrackingService.getCompleteNoticeChangeTimeline(num);
      const fields = history
        .find((row) => row.eventHeight === mixed.eventHeight)
        .details.map((d) => d.fieldPath);
      expect(fields).toContain('committee');
      expect(fields).not.toContain('proposalReason');
      expect(await archive.getLatestProposalReasonForNotice(num)).toBe(titled);
      await archive.upsertNoticeArchive(changed, {
        proposalReason: '10년 이내',
      });
      expect(await archive.getLatestProposalReasonForNotice(num)).toBe(
        '10년 이내',
      );
      process.env.PROPOSAL_REASON_CANON_VERSION = '2';
      const timeline =
        await changeTrackingService.getCompleteNoticeChangeTimeline(num);
      expect(
        timeline
          .sort((a, b) => a.eventHeight - b.eventHeight)
          .map((e) => e.canonVersion),
      ).toEqual([1, 2, 3, 3]);
      expect(
        (await auditFixture(changeTrackingService, 'daily')).failures,
      ).toEqual([]);
    } finally {
      spy.mockRestore();
      process.env = original;
    }
  });

  // Kept last: it seeds an extra notice whose repair event would otherwise
  // shift the global comparable-change totals asserted above.
  it('serves a diffchain-repaired proposalReason on the default detail response', async () => {
    const noticeArchiveService = moduleRef.get(NoticeArchiveService);

    // Seed through the real archive path so the notice gets its genesis event,
    // exactly like a row archived before the proposalReason backfill runs.
    await noticeArchiveService.upsertNoticeArchive(
      {
        num: 1004,
        subject: '의안 1004 백필 대상',
        proposerCategory: '의원',
        committee: '정무위원회',
        link: 'https://example.test/notices/1004',
        contentId: 'content-1004',
        attachments: { pdfFile: '', hwpFile: '' },
      },
      { proposalReason: '' },
    );

    // Same append-only write path the proposalReason backfill cron uses.
    await noticeArchiveService.appendLikmsProposalReasonRepair(
      1004,
      '백필된 제안이유\n둘째 줄',
    );

    const response = await request(app.getHttpServer())
      .get('/api/notices/1004/detail')
      .expect(200);

    expect(response.body.success).toBe(true);
    expect(response.body.data.originalContent.proposalReason).toBe(
      '백필된 제안이유\n둘째 줄',
    );
    expect(response.body.data.revision).toEqual(
      expect.objectContaining({
        requestedRev: null,
        hasDiffchain: true,
        isHistorical: false,
      }),
    );

    // The repair event must stay off the change-notification batch while
    // still landing on the chain (the revision above proves it exists).
    await noticeArchiveService.flushQueuedChangeNotifications();
    expect(
      collectChangePayloads().filter(
        (payload) => payload.source === 'archive:likmsProposalReason',
      ),
    ).toHaveLength(0);
    const likmsTimeline = await changeTrackingService.getNoticeChangeTimeline({
      noticeNum: 1004,
    });
    expect(
      likmsTimeline.some(
        (item) =>
          item.source ===
          NoticeChangeSource.ARCHIVE_UPDATE_LIKMS_PROPOSAL_REASON,
      ),
    ).toBe(true);
  });

  it('appends an NSM detail-backfill event to the chain without queuing a change notification', async () => {
    const noticeArchiveService = moduleRef.get(NoticeArchiveService);

    // NSM-origin row (contentId null) archived with an empty reason.
    await noticeArchiveService.upsertNoticeArchive(
      {
        num: 1005,
        subject: '의안 1005 NSM 백필 대상',
        proposerCategory: '의원',
        committee: '정무위원회',
        link: 'https://example.test/notices/1005',
        contentId: null,
        attachments: { pdfFile: '', hwpFile: '' },
      },
      { proposalReason: '' },
    );

    await noticeArchiveService.updateNsmHtmlAndDetail(1005, {
      html: '<html><body>detail</body></html>',
      sha256: 'sha-1005-detail',
      proposalReason: '복구된 제안이유 본문',
      httpMetadata: null,
    });

    await noticeArchiveService.flushQueuedChangeNotifications();

    expect(
      collectChangePayloads().filter(
        (payload) => payload.source === 'archive:updateNsmHtmlAndDetail',
      ),
    ).toHaveLength(0);

    const timeline = await changeTrackingService.getNoticeChangeTimeline({
      noticeNum: 1005,
    });
    expect(
      timeline.some(
        (item) =>
          item.source ===
            NoticeChangeSource.ARCHIVE_UPDATE_NSM_HTML_AND_DETAIL &&
          item.eventType === CHANGE_EVENT_TYPE.UPDATED,
      ),
    ).toBe(true);
  });

  it('still delivers a real archive:upsert change to the change-notification batch (control)', async () => {
    const noticeArchiveService = moduleRef.get(NoticeArchiveService);

    // Same bill, changed subject -> a genuine UPDATE diff through the
    // regular upsert path. Proves the exclusion assertions above are not
    // vacuously green (the batch mock does receive real payloads).
    await noticeArchiveService.upsertNoticeArchive(
      {
        num: 1005,
        subject: '의안 1005 수정 제목',
        proposerCategory: '의원',
        committee: '정무위원회',
        link: 'https://example.test/notices/1005',
        contentId: null,
        attachments: { pdfFile: '', hwpFile: '' },
      },
      { proposalReason: '복구된 제안이유 본문' },
    );

    await noticeArchiveService.flushQueuedChangeNotifications();

    const upsertPayloads = collectChangePayloads().filter(
      (payload) =>
        payload.source === 'archive:upsert' && payload.noticeNum === 1005,
    );
    expect(upsertPayloads.length).toBeGreaterThan(0);
    expect(upsertPayloads[0]).toMatchObject({
      noticeNum: 1005,
      eventType: CHANGE_EVENT_TYPE.UPDATED,
    });
    expect(upsertPayloads[0].changedFields).toContain('subject');
  });

  it('serves every chain-head detail field on the default response, not the previous revision', async () => {
    const noticeArchiveService = moduleRef.get(NoticeArchiveService);

    // LIKMS-era row archived by the broken capture path: the immutable
    // snapshot holds only the list fields.
    await noticeArchiveService.upsertNoticeArchive(
      {
        num: 1006,
        subject: '의안 1006 상세 백필 대상',
        proposerCategory: '의원',
        committee: '',
        link: 'https://example.test/notices/1006',
        contentId: null,
        attachments: { pdfFile: '', hwpFile: '' },
      },
      { proposalReason: '' },
    );

    // Same append-only repair the proposalReason backfill cron runs: the
    // recovered detail lands on the diffchain, never on the snapshot row.
    const detailHtml = '<html><body>likms detail</body></html>';
    await noticeArchiveService.updateNsmHtmlAndDetail(1006, {
      html: detailHtml,
      sha256: createHash('sha256').update(detailHtml).digest('hex'),
      proposalReason: '복구된 제안이유 본문',
      billNumber: '2221891',
      proposer: '송영길의원 등 11인',
      proposalDate: '2026-10-14',
      committee: '보건복지위원회',
      referralDate: '2026-10-15',
      noticePeriod: '2026-10-14 ~ 2026-10-28',
      proposalSession: '제439회',
      httpMetadata: null,
    });

    const defaultResponse = await request(app.getHttpServer())
      .get('/api/notices/1006/detail')
      .expect(200);

    const headRev = defaultResponse.body.data.revision.headRev;
    expect(headRev).not.toBeNull();
    expect(defaultResponse.body.data.revision).toMatchObject({
      requestedRev: null,
      headRev,
      isHistorical: false,
    });

    const explicitResponse = await request(app.getHttpServer())
      .get(`/api/notices/1006/detail?rev=${headRev}`)
      .expect(200);

    const expectedHeadFields: Record<string, string> = {
      proposalReason: '복구된 제안이유 본문',
      billNumber: '2221891',
      proposer: '송영길의원 등 11인',
      proposalDate: '2026-10-14',
      committee: '보건복지위원회',
      referralDate: '2026-10-15',
      noticePeriod: '2026-10-14 ~ 2026-10-28',
      proposalSession: '제439회',
    };

    // `?rev=headRev` is the reference reading of the chain head; the default
    // response must agree with it, otherwise the UI labels the page
    // `rev #{headRev}` while rendering the previous revision.
    for (const [fieldPath, value] of Object.entries(expectedHeadFields)) {
      expect(explicitResponse.body.data.originalContent[fieldPath]).toBe(value);
      expect(defaultResponse.body.data.originalContent[fieldPath]).toBe(value);
    }
  });

  it('keeps scanning the not_supported recovery set past an inactive archive row', async () => {
    const noticeArchiveService = moduleRef.get(NoticeArchiveService);

    // LIKMS-style recovery rows: no contentId, empty snapshot reason and a
    // `not_supported` summary state left over from when the reason was still
    // missing.
    const recoveryNums = [
      2209101, 2209102, 2209103, 2209104, 2209105, 2209106, 2209107,
    ];
    for (const noticeNum of recoveryNums) {
      await noticeArchiveService.upsertNoticeArchive(
        {
          num: noticeNum,
          subject: `의안 ${noticeNum} 요약 복구 대상`,
          proposerCategory: '의원',
          committee: '정무위원회',
          link: `https://example.test/notices/${noticeNum}`,
          contentId: null,
          attachments: { pdfFile: '', hwpFile: '' },
        },
        { proposalReason: '' },
      );
      await noticeArchiveService.updateSummaryStateByNoticeNum(
        noticeNum,
        null,
        'not_supported',
      );
    }

    // 2209104 leaves the active-archive join, shortening the page that holds it.
    await archiveRepository.update(
      { noticeNum: 2209104 },
      { lifecycleStatus: 'source_deleted' },
    );

    const firstPage =
      await noticeArchiveService.getNotSupportedSummaryRecoveryPage(0, 5);

    // The short page must not end the scan: the pre-fix collector stopped at
    // 2209105 and left every later recovery candidate unreachable.
    expect(firstPage.map((row) => row.num)).toEqual([
      2209101, 2209102, 2209103, 2209105, 2209106,
    ]);

    const secondPage =
      await noticeArchiveService.getNotSupportedSummaryRecoveryPage(5, 5);
    expect(secondPage.map((row) => row.num)).toEqual([2209106, 2209107]);
  });

  it('recovers a contentId row whose reason arrived in a later revision', async () => {
    const noticeArchiveService = moduleRef.get(NoticeArchiveService);

    // PAL-origin row: archived with a contentId and an empty snapshot reason,
    // marked `not_supported` back when no source carried the text. The repair
    // appends it to the chain afterwards, so the chain is the only place it
    // lives - exactly the case the recovery scan used to skip for having a
    // contentId.
    await noticeArchiveService.upsertNoticeArchive(
      {
        num: 2209401,
        subject: '의안 2209401 요약 복구 대상',
        proposerCategory: '의원',
        committee: '정무위원회',
        link: 'https://example.test/notices/2209401',
        contentId: 'likms-2209401',
        attachments: { pdfFile: '', hwpFile: '' },
      },
      { proposalReason: '' },
    );
    await noticeArchiveService.appendLikmsProposalReasonRepair(
      2209401,
      '나중 리비전에 도착한 제안이유',
    );
    // Marked `not_supported` while no source held the text - the state a pass
    // left behind before the reason landed in the chain.
    await noticeArchiveService.updateSummaryStateByNoticeNum(
      2209401,
      null,
      'not_supported',
    );

    // A wide page: earlier cases in this file leave `not_supported` rows with
    // lower notice numbers, and a page stops once it is full.
    const page = await noticeArchiveService.getNotSupportedSummaryRecoveryPage(
      0,
      50,
    );
    const candidate = page.find((row) => row.num === 2209401);

    // Pre-fix the contentId filter kept this row out of the scan entirely.
    expect(candidate).toBeDefined();

    const summarizeWithOutcome = jest
      .fn()
      .mockResolvedValue({ status: 'accepted', summary: '복구된 요약' });
    const summaryGenerationService = new SummaryGenerationService(
      {
        isEnabled: () => true,
        summarizeWithOutcome,
      } as unknown as AiSummaryService,
      {
        getContent: jest.fn().mockResolvedValue({
          title: 'LIKMS 2209401 상세',
          proposalReason: '',
        }),
      } as unknown as CrawlingCoreService,
      noticeArchiveService,
    );

    const result = await summaryGenerationService.generateSummaryForNotice(
      candidate!,
    );

    expect(result).toEqual({
      aiSummary: '복구된 요약',
      aiSummaryStatus: 'ready',
    });
    expect(summarizeWithOutcome).toHaveBeenCalledWith(
      'LIKMS 2209401 상세',
      '나중 리비전에 도착한 제안이유',
    );
  });

  it('summarizes a contentId row from the chain head when the live payload has no reason', async () => {
    const noticeArchiveService = moduleRef.get(NoticeArchiveService);

    // The archive snapshot column is empty and so is the live PAL payload, so
    // the only source of the reason is the chain event the LIKMS backfill
    // appended. The row must still get a summary instead of `not_supported`.
    await noticeArchiveService.upsertNoticeArchive(
      {
        num: 9301,
        subject: '의안 9301 요약 백필 대상',
        proposerCategory: '의원',
        committee: '정무위원회',
        link: 'https://example.test/notices/9301',
        contentId: 'likms-9301',
        attachments: { pdfFile: '', hwpFile: '' },
      },
      { proposalReason: '' },
    );

    await noticeArchiveService.appendLikmsProposalReasonRepair(
      9301,
      '체인에서 회수한 제안이유 본문',
    );

    const summarizeWithOutcome = jest
      .fn()
      .mockResolvedValue({ status: 'accepted', summary: '체인 복구 요약' });
    const getContent = jest.fn().mockResolvedValue({
      title: 'LIKMS 9301 상세',
      proposalReason: '',
    });
    const summaryGenerationService = new SummaryGenerationService(
      {
        isEnabled: () => true,
        summarizeWithOutcome,
      } as unknown as AiSummaryService,
      { getContent } as unknown as CrawlingCoreService,
      noticeArchiveService,
    );

    const result = await summaryGenerationService.generateSummaryForNotice({
      num: 9301,
      subject: '의안 9301 요약 백필 대상',
      proposerCategory: '의원',
      committee: '정무위원회',
      numComments: 0,
      link: 'https://example.test/notices/9301',
      contentId: 'likms-9301',
      attachments: { pdfFile: '', hwpFile: '' },
    });

    expect(result).toEqual({
      aiSummary: '체인 복구 요약',
      aiSummaryStatus: 'ready',
    });
    expect(summarizeWithOutcome).toHaveBeenCalledWith(
      'LIKMS 9301 상세',
      '체인에서 회수한 제안이유 본문',
    );
  });

  function collectChangePayloads(): Array<Record<string, unknown>> {
    const batch = moduleRef.get(NotificationBatchService) as unknown as {
      processChangeNotificationBatch: jest.Mock;
    };
    return batch.processChangeNotificationBatch.mock.calls.flatMap(
      (call: unknown[]) =>
        (Array.isArray(call[0]) ? call[0] : [call[0]]) as Array<
          Record<string, unknown>
        >,
    );
  }

  async function seedFixtures(): Promise<void> {
    const noticeStateByNum = new Map<number, Record<string, unknown>>();

    await archiveRepository.save([
      createArchiveNotice({
        noticeNum: 1001,
        subject: '의안 1001 최초 제목',
        proposalReason: '의안 1001 최초 제안 이유',
      }),
      createArchiveNotice({
        noticeNum: 1002,
        subject: '의안 1002 수정 제목',
        proposalReason: '의안 1002 최초 제안 이유',
      }),
      createArchiveNotice({
        noticeNum: 1003,
        subject: '의안 1003 수정 제목',
        proposalReason: '의안 1003 최종 제안 이유',
      }),
    ]);

    await seedNotice1001(noticeStateByNum);
    await seedNotice1002(noticeStateByNum);
    await seedNotice1003(noticeStateByNum);
  }

  async function seedNotice1001(
    noticeStateByNum: Map<number, Record<string, unknown>>,
  ): Promise<void> {
    await appendEvent(
      {
        noticeNum: 1001,
        eventType: CHANGE_EVENT_TYPE.CREATED,
        source: LEGACY_GENESIS_SOURCE,
        detectedAt: '2026-07-01T00:00:00.000Z',
        details: [
          {
            fieldPath: 'subject',
            changeType: 'added',
            beforeValue: null,
            afterValue: '의안 1001 최초 제목',
          },
          {
            fieldPath: 'proposalReason',
            changeType: 'added',
            beforeValue: null,
            afterValue: '의안 1001 최초 제안 이유',
          },
        ],
      },
      noticeStateByNum,
    );
  }

  async function seedNotice1002(
    noticeStateByNum: Map<number, Record<string, unknown>>,
  ): Promise<void> {
    await appendEvent(
      {
        noticeNum: 1002,
        eventType: CHANGE_EVENT_TYPE.CREATED,
        source: LEGACY_GENESIS_SOURCE,
        detectedAt: '2026-07-01T00:00:00.000Z',
        details: [
          {
            fieldPath: 'subject',
            changeType: 'added',
            beforeValue: null,
            afterValue: '의안 1002 최초 제목',
          },
          {
            fieldPath: 'proposalReason',
            changeType: 'added',
            beforeValue: null,
            afterValue: '의안 1002 최초 제안 이유',
          },
        ],
      },
      noticeStateByNum,
    );

    await appendEvent(
      {
        noticeNum: 1002,
        eventType: CHANGE_EVENT_TYPE.UPDATED,
        source: NoticeChangeSource.ARCHIVE_UPSERT,
        detectedAt: '2026-07-02T00:00:00.000Z',
        details: [
          {
            fieldPath: 'subject',
            changeType: 'modified',
            beforeValue: '의안 1002 최초 제목',
            afterValue: '의안 1002 수정 제목',
          },
        ],
      },
      noticeStateByNum,
    );
  }

  async function seedNotice1003(
    noticeStateByNum: Map<number, Record<string, unknown>>,
  ): Promise<void> {
    await appendEvent(
      {
        noticeNum: 1003,
        eventType: CHANGE_EVENT_TYPE.CREATED,
        source: LEGACY_GENESIS_SOURCE,
        detectedAt: '2026-07-01T00:00:00.000Z',
        details: [
          {
            fieldPath: 'subject',
            changeType: 'added',
            beforeValue: null,
            afterValue: '의안 1003 최초 제목',
          },
          {
            fieldPath: 'proposalReason',
            changeType: 'added',
            beforeValue: null,
            afterValue: '의안 1003 최초 제안 이유',
          },
        ],
      },
      noticeStateByNum,
    );

    await appendEvent(
      {
        noticeNum: 1003,
        eventType: CHANGE_EVENT_TYPE.UPDATED,
        source: NoticeChangeSource.ARCHIVE_UPSERT,
        detectedAt: '2026-07-02T00:00:00.000Z',
        details: [
          {
            fieldPath: 'subject',
            changeType: 'modified',
            beforeValue: '의안 1003 최초 제목',
            afterValue: '의안 1003 수정 제목',
          },
        ],
      },
      noticeStateByNum,
    );

    await appendEvent(
      {
        noticeNum: 1003,
        eventType: CHANGE_EVENT_TYPE.UPDATED,
        source: NoticeChangeSource.ARCHIVE_UPDATE_SOURCE_HTML,
        detectedAt: '2026-07-03T00:00:00.000Z',
        details: [
          {
            fieldPath: 'proposalReason',
            changeType: 'modified',
            beforeValue: '의안 1003 최초 제안 이유',
            afterValue: '의안 1003 최종 제안 이유',
          },
        ],
      },
      noticeStateByNum,
    );
  }

  it('replays PAL, NSM and LIKMS on one bill without losing a later substantive edit', async () => {
    const archive = moduleRef.get(NoticeArchiveService);
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      PROPOSAL_REASON_CANON_VERSION: '3',
    });
    const num = 1894;
    const notice = {
      num,
      subject: '시험',
      proposerCategory: '의원',
      committee: '정무위원회',
      link: 'https://example.test/1894',
      contentId: 'PRC_1894',
      attachments: { pdfFile: '', hwpFile: '' },
    };
    const collect = (
      source: 'pal' | 'nsm' | 'likms',
      years: number,
      committee = notice.committee,
    ) =>
      withArchiveReason(num, async () => {
        const body = '제안이유 및 주요내용<br> ' + years + '년 이내';
        const html =
          source === 'pal'
            ? '<div class="card-wrap"><div class="item"><h4>제안이유 및 주요내용</h4><div class="desc">' +
              body +
              '</div></div></div>'
            : source === 'nsm'
              ? '<table><tr><th>발의정보</th><td>제1894호</td></tr><tr><th>제안이유</th><td><pre>' +
                body +
                '</pre></td></tr></table>'
              : '<pre id="prntSummary">' + body + '</pre>';
        const parsed =
          source === 'pal'
            ? new PalParser().parseContent(html)
            : source === 'nsm'
              ? new NsmLmStsParser().parseDetail(html)
              : new LikmsNsmAdapter().parseDetail(html);
        const data = await captureHttpReason(
          source === 'pal' ? 'pal' : 'detail',
          String(num),
          Promise.resolve({
            data: { proposalReason: parsed.proposalReason },
            sources: [
              {
                source,
                kind: source === 'likms' ? 'fragment' : 'document',
                role: source === 'likms' ? 'bill-info' : 'detail',
                fetchedAt: new Date().toISOString(),
                providesProposalReason: true,
                availability: 'complete',
                html,
                parserInput: html,
                bodyBytes: Buffer.from(html),
                decodedCharset: 'utf-8',
              },
            ],
          }),
        );
        expect(data.proposalReason).toContain(years + '년 이내');
        await archive.upsertNoticeArchive({ ...notice, committee }, data);
      });
    try {
      await collect('pal', 5);
      const first = await changeTrackingService.getLastEventForNotice(num);
      expect(await archive.getLatestProposalReasonForNotice(num)).toBe(
        '제안이유 및 주요내용\n 5년 이내',
      );
      await collect('nsm', 5);
      await collect('likms', 5);
      expect(
        (await changeTrackingService.getLastEventForNotice(num)).eventHash,
      ).toBe(first.eventHash);
      await collect('likms', 5, '법제사법위원회');
      await collect('likms', 5, '법제사법위원회');
      expect(
        (await changeTrackingService.getLastEventForNotice(num)).eventHeight,
      ).toBe(first.eventHeight + 1);
      expect(await archive.getLatestProposalReasonForNotice(num)).toBe(
        '제안이유 및 주요내용\n 5년 이내',
      );
      await collect('likms', 10, '법제사법위원회');
      expect(
        (await changeTrackingService.getLastEventForNotice(num)).eventHeight,
      ).toBe(first.eventHeight + 2);
      expect(await archive.getLatestProposalReasonForNotice(num)).toBe(
        '제안이유 및 주요내용\n 10년 이내',
      );
      await collect('pal', 10, '법제사법위원회');
      expect(
        (await changeTrackingService.getLastEventForNotice(num)).eventHeight,
      ).toBe(first.eventHeight + 2);
      expect(
        (await auditFixture(changeTrackingService, 'daily')).failures,
      ).toEqual([]);
    } finally {
      env.restore();
    }
  });

  it('archives exact section text to the actual revision without changing the chain on replay', async () => {
    const archive = moduleRef.get(NoticeArchiveService);
    const original = process.env;
    process.env = {
      ...original,
      PROPOSAL_REASON_CANON_VERSION: '3',
    };
    const num = 1892;
    const notice = {
      num,
      subject: '테스트',
      proposerCategory: '의원',
      committee: '정무위원회',
      link: 'https://example.test',
      contentId: 'PRC_1892',
      attachments: { pdfFile: '', hwpFile: '' },
    };
    const html =
      '<div class="card-wrap"><div class="item"><h4>제안이유 및 주요내용</h4><div class="desc">A<br>B</div></div></div>';
    const collect = (id = num) =>
      withArchiveReason(id, async () => {
        const data = await captureHttpReason(
          'pal',
          'PRC_X',
          Promise.resolve({
            data: { proposalReason: 'AB' },
            sources: [
              {
                source: 'pal',
                kind: 'document',
                role: 'detail',
                fetchedAt: new Date().toISOString(),
                providesProposalReason: true,
                availability: 'complete',
                html,
                parserInput: html,
                bodyBytes: Buffer.from(html),
                decodedCharset: 'utf-8',
              },
            ],
          }),
        );
        await archive.upsertNoticeArchive(
          { ...notice, num: id, contentId: 'PRC_' + id },
          data,
        );
      });
    try {
      await collect();
      const first = await changeTrackingService.getLastEventForNotice(num);
      await collect();
      expect(
        (await changeTrackingService.getLastEventForNotice(num)).eventHash,
      ).toBe(first.eventHash);
      const current = await archive.getArchivedNoticeDetailWithRevision(num);
      expect(current.detail.originalContent).toMatchObject({
        proposalReason: 'A\nB',
      });
      const exact = '  A\r\n\r\n\t C\u00a0\u200b\u2028D  \n';
      await archive.upsertNoticeArchive(notice, { proposalReason: exact });
      expect(await archive.getLatestProposalReasonForNotice(num)).toBe(exact);
      const response = await request(app.getHttpServer())
        .get('/api/notices/1892/detail')
        .expect(200);
      expect(response.body.data.originalContent.proposalReason).toBe(exact);
      expect(
        (await auditFixture(changeTrackingService, 'weekly')).failures,
      ).toEqual([]);
      const latest = await archive.getArchivedNoticeDetailWithRevision(num);
      expect(latest.detail.originalContent.proposalReason).toBe(exact);
      expect(latest.detail.originalContent).not.toHaveProperty(
        'proposalReasonLayout',
      );
      const old = await archive.getArchivedNoticeDetailWithRevision(
        num,
        String(first.eventHeight),
      );
      expect(old.detail.originalContent.proposalReason).toBe('A\nB');
      process.env.PROPOSAL_REASON_CANON_VERSION = '2';
      const legacy = { ...notice, num: 1895, contentId: 'PRC_1895' };
      await archive.upsertNoticeArchive(legacy, { proposalReason: 'AB' });
      const head = await changeTrackingService.getLastEventForNotice(1895);
      process.env.PROPOSAL_REASON_CANON_VERSION = '3';
      await collect(1895);
      expect(
        (await changeTrackingService.getLastEventForNotice(1895)).eventHash,
      ).toBe(head.eventHash);
    } finally {
      process.env = original;
    }
  });

  function createArchiveNotice(params: {
    noticeNum: number;
    subject: string;
    proposalReason: string;
  }): Partial<NoticeArchive> {
    return {
      noticeNum: params.noticeNum,
      subject: params.subject,
      proposerCategory: '의원',
      committee: '정무위원회',
      assemblyLink: `https://example.test/notices/${params.noticeNum}`,
      contentId: `content-${params.noticeNum}`,
      proposalReason: params.proposalReason,
      sourceTitle: params.subject,
      contentBillNumber: `BILL-${params.noticeNum}`,
      contentProposer: '테스트 의원',
      contentProposalDate: '2026-07-01',
      contentCommittee: '정무위원회',
      contentReferralDate: '2026-07-02',
      contentNoticePeriod: '2026-07-01 ~ 2026-07-10',
      contentProposalSession: '제22대',
      aiSummary: null,
      aiSummaryStatus: 'not_requested',
      attachmentPdfFile: '',
      attachmentHwpFile: '',
      archivedAt: new Date('2026-07-04T00:00:00.000Z'),
      sourceHtml: `<html><body>${params.subject}</body></html>`,
      sourceHtmlSha256: createHash('sha256')
        .update(`<html><body>${params.subject}</body></html>`)
        .digest('hex'),
      integrityVerifiedAt: new Date('2026-07-04T00:00:00.000Z'),
      integrityCheckPassed: true,
      httpMetadataJson: JSON.stringify({
        requestUrl: `https://example.test/request/${params.noticeNum}`,
        responseUrl: `https://example.test/response/${params.noticeNum}`,
      }),
      httpFetchedAt: new Date('2026-07-04T00:00:00.000Z'),
      httpStatusCode: 200,
      httpContentType: 'text/html',
      httpEtag: null,
      httpLastModified: null,
      isDone: false,
      lifecycleStatus: 'active',
      sourceDeletedAt: null,
      screenshotBlob: null,
      screenshotFormat: null,
    };
  }

  async function appendEvent(
    params: {
      noticeNum: number;
      eventType: ChangeEventType;
      source: NoticeChangeSource;
      detectedAt: string;
      details: SeedDetail[];
    },
    noticeStateByNum: Map<number, Record<string, unknown>> = new Map(),
  ): Promise<void> {
    const previousSnapshot =
      params.eventType === CHANGE_EVENT_TYPE.CREATED
        ? null
        : (noticeStateByNum.get(params.noticeNum) ?? null);

    const trackedFields = getTrackedFieldsForCanonVersion(2);
    const nextSnapshot = Object.fromEntries(
      trackedFields.map((fieldPath) => [fieldPath, null]),
    ) as Record<string, unknown>;

    if (previousSnapshot) {
      for (const fieldPath of trackedFields) {
        if (Object.prototype.hasOwnProperty.call(previousSnapshot, fieldPath)) {
          nextSnapshot[fieldPath] = previousSnapshot[fieldPath];
        }
      }
    }

    nextSnapshot.num = params.noticeNum;
    nextSnapshot.proposerCategory = '의원';
    nextSnapshot.committee = '정무위원회';
    nextSnapshot.isDone = false;
    nextSnapshot.lifecycleStatus = 'active';
    nextSnapshot.sourceDeletedAt = null;

    // Mirror the archive row fields that buildAuditSeedSnapshot reads,
    // so the audit's reconstructed state matches the write path.
    nextSnapshot.contentId = `content-${params.noticeNum}`;
    nextSnapshot.billNumber = `BILL-${params.noticeNum}`;
    nextSnapshot.proposer = '테스트 의원';
    nextSnapshot.proposalDate = '2026-07-01';
    nextSnapshot.contentCommittee = '정무위원회';
    nextSnapshot.referralDate = '2026-07-02';
    nextSnapshot.noticePeriod = '2026-07-01 ~ 2026-07-10';
    nextSnapshot.proposalSession = '제22대';

    for (const detail of params.details) {
      nextSnapshot[detail.fieldPath] =
        detail.afterValue === undefined ? null : detail.afterValue;
    }

    const built = changeTrackingService.buildDiffEvent({
      noticeNum: params.noticeNum,
      beforeSnapshot: previousSnapshot,
      afterSnapshot: nextSnapshot,
      detectedAt: new Date(params.detectedAt),
      source: params.source,
      canonVersion: 2,
    });

    await changeTrackingService.appendChangeEventWithDetails({
      noticeNum: params.noticeNum,
      eventType: params.eventType,
      source: params.source,
      detectedAt: new Date(params.detectedAt),
      eventHash: built.eventHash,
      changedFieldCount: built.diff.changedFieldCount,
      diffSummaryJson: built.diff.diffSummaryJson,
      canonVersion: 2,
      details: built.diff.details.map((detail) => ({
        fieldPath: detail.fieldPath,
        changeType: detail.changeType,
        beforeValue: detail.beforeValue,
        afterValue: detail.afterValue,
        beforeHash: detail.beforeHash,
        afterHash: detail.afterHash,
      })),
    });

    noticeStateByNum.set(params.noticeNum, nextSnapshot);
  }
});
