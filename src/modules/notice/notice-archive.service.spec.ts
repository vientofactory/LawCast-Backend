import { applyArchiveSearchFilters } from './notice-archive-search-filters';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  DataSource,
  type FindOperator,
  type SelectQueryBuilder,
} from 'typeorm';
import { APP_CONSTANTS } from '../../config/app.config';
import { NoticeArchiveService } from './notice-archive.service';
import { NoticeArchive } from '../notice/notice-archive.entity';
import { NoticeArchiveSnapshotState } from './notice-archive-summary-state.entity';
import { computeSha256 } from './notice-archive.helpers';
import { computeDiff } from '../change-tracking/change-tracking-diff.utils';
import { CHANGE_EVENT_TYPE } from '../change-tracking/notice-change-event.entity';
import { NoticeChangeSource } from '../change-tracking/notice-change-source.enum';

describe('NoticeArchiveService', () => {
  const createRepositoryMock = () => ({
    findOne:
      jest.fn<
        (params: {
          where: { noticeNum: number };
        }) => Promise<NoticeArchive | null>
      >(),
    update: jest
      .fn<(criteria: { id: number }, partialEntity: unknown) => Promise<void>>()
      .mockResolvedValue(undefined),
    create: jest.fn<(entity: Partial<NoticeArchive>) => NoticeArchive>(
      (entity) => entity as NoticeArchive,
    ),
    save: jest
      .fn<(entity: NoticeArchive) => Promise<NoticeArchive>>()
      .mockImplementation(async (entity) => entity),
  });

  const createChangeTrackingServiceMock = () => {
    const getNoticeChangeTimeline = jest
      .fn<(...args: any[]) => Promise<any[]>>()
      .mockResolvedValue([]);

    return {
      beginChangeNotificationCollection: jest.fn<(...args: any[]) => void>(),
      endChangeNotificationCollection: jest
        .fn<(...args: any[]) => Promise<void>>()
        .mockResolvedValue(undefined),
      flushQueuedChangeNotificationsNow: jest
        .fn<(...args: any[]) => Promise<void>>()
        .mockResolvedValue(undefined),
      getNoticeChangeTimeline,
      getCompleteNoticeChangeTimeline: jest
        .fn<(...args: any[]) => Promise<any[]>>()
        .mockImplementation(async (noticeNum: number) =>
          getNoticeChangeTimeline({ noticeNum, limit: 1000 }),
        ),
      getLatestFieldValue: jest
        .fn<(...args: any[]) => Promise<string | null>>()
        .mockResolvedValue(null),
      getLatestFieldValues: jest
        .fn<(...args: any[]) => Promise<Map<number, string | null>>>()
        .mockResolvedValue(new Map()),
      getLatestFieldValuesForFields: jest
        .fn<
          (...args: any[]) => Promise<Map<number, Map<string, string | null>>>
        >()
        .mockResolvedValue(new Map()),
      getLatestFieldAfterValue: jest
        .fn<(...args: any[]) => Promise<string | null>>()
        .mockResolvedValue(null),
      getNoticeNumsWithAnyEvent: jest
        .fn<(...args: any[]) => Promise<Set<number>>>()
        .mockResolvedValue(new Set()),
      getNoticeNumsWithInvalidatedEvent: jest
        .fn<(...args: any[]) => Promise<Set<number>>>()
        .mockResolvedValue(new Set()),
      getNoticeRevisionMetadata: jest
        .fn<(...args: any[]) => Promise<any>>()
        .mockResolvedValue({
          headRev: null,
          hasLegacyGenesisBoundary: false,
          legacyGenesisBoundaryAt: null,
        }),
      buildDiffEvent: jest.fn((input: any) => {
        const diff = computeDiff(input.beforeSnapshot, input.afterSnapshot);
        const lifecycleStatus =
          typeof input.afterSnapshot?.lifecycleStatus === 'string'
            ? input.afterSnapshot.lifecycleStatus.trim().toLowerCase()
            : '';
        const sourceDeletedAt = input.afterSnapshot?.sourceDeletedAt;
        const hasSourceDeletedAt =
          sourceDeletedAt !== null &&
          sourceDeletedAt !== undefined &&
          String(sourceDeletedAt).trim().length > 0;
        const eventType =
          input.beforeSnapshot === null
            ? CHANGE_EVENT_TYPE.CREATED
            : (input.preferredEventType ??
              (lifecycleStatus === 'source_deleted' ||
              lifecycleStatus === 'renumbered' ||
              lifecycleStatus === 'invalidated' ||
              hasSourceDeletedAt
                ? CHANGE_EVENT_TYPE.INVALIDATED
                : CHANGE_EVENT_TYPE.UPDATED));

        return {
          shouldAppend: input.beforeSnapshot === null || diff.changed,
          eventType,
          diff,
          eventHash: 'test-event-hash',
          detectedAt: new Date('2026-01-01T00:00:00.000Z'),
          hashAlgo: 'sha256',
          canonVersion: 1,
        };
      }),
      appendChangeEventWithDetails: jest
        .fn<(...args: any[]) => Promise<any>>()
        .mockResolvedValue({ id: 1 }),
      dispatchChangeNotification: jest
        .fn<(...args: any[]) => Promise<void>>()
        .mockResolvedValue(undefined),
    };
  };

  const createSummaryStateRepositoryMock = () => ({
    find: jest.fn<(...args: any[]) => Promise<any[]>>().mockResolvedValue([]),
    findOne: jest.fn<(...args: any[]) => Promise<any>>(),
    count: jest.fn<(...args: any[]) => Promise<number>>().mockResolvedValue(0),
    update: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue({ affected: 0 }),
    insert: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue(undefined),
    delete: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue(undefined),
  });

  const createIntegrityCheckRepositoryMock = () => ({
    find: jest.fn<(...args: any[]) => Promise<any[]>>().mockResolvedValue([]),
    findOne: jest.fn<(...args: any[]) => Promise<any>>(),
    count: jest.fn<(...args: any[]) => Promise<number>>().mockResolvedValue(0),
    save: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue(undefined),
    delete: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue(undefined),
  });

  const createIntegrityStateRepositoryMock = () => ({
    find: jest.fn<(...args: any[]) => Promise<any[]>>().mockResolvedValue([]),
    findOne: jest.fn<(...args: any[]) => Promise<any>>(),
    count: jest.fn<(...args: any[]) => Promise<number>>().mockResolvedValue(0),
    save: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue(undefined),
    delete: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue(undefined),
  });

  // `logAndBridge` calls `logEvent` on the injected bridge, so the double must
  // expose it even in suites that do not assert on Discord payloads.
  const createDiscordBridgeMock = () => ({ logEvent: jest.fn() }) as any;

  const buildRow = (overrides: Partial<NoticeArchive> = {}): NoticeArchive => {
    const sourceHtml = '<html><body>LawCast Integrity Test</body></html>';
    const sourceHtmlSha256 = computeSha256(sourceHtml);

    return {
      id: 1,
      noticeNum: 2219999,
      subject: '테스트 법률안',
      proposerCategory: '정부',
      committee: '정무위원회',
      assemblyLink: 'https://pal.assembly.go.kr',
      contentId: 'PRC_TEST',
      proposalReason: '테스트 제안이유',
      sourceTitle: '테스트 원문 제목',
      contentBillNumber: null,
      contentProposer: null,
      contentProposalDate: null,
      contentCommittee: null,
      contentReferralDate: null,
      contentNoticePeriod: null,
      contentProposalSession: null,
      aiSummary: null,
      aiSummaryStatus: 'not_requested',
      attachmentPdfFile: '',
      attachmentHwpFile: '',
      archivedAt: new Date('2026-04-17T00:00:00.000Z'),
      sourceHtml,
      sourceHtmlSha256,
      integrityVerifiedAt: null,
      integrityCheckPassed: null,
      httpMetadataJson: JSON.stringify({
        requestUrl: 'https://pal.assembly.go.kr/test',
      }),
      httpFetchedAt: new Date('2026-04-17T00:00:01.000Z'),
      httpStatusCode: 200,
      httpContentType: 'text/html; charset=utf-8',
      httpEtag: null,
      httpLastModified: null,
      isDone: false,
      lifecycleStatus: 'active',
      sourceDeletedAt: null,
      nsmLastSeenInListAt: null,
      nsmListAbsenceProbedAt: null,
      proposalReasonRetryCount: 0,
      proposalReasonRetriedAt: null,
      archiveStartedAt: new Date('2026-04-17T00:00:02.000Z'),
      screenshotBlob: null,
      screenshotFormat: null,
      screenshotCaptureStatus: null,
      screenshotCaptureError: null,
      ...overrides,
    };
  };

  it('seeds legacy genesis from eventless rows using keyset pagination', async () => {
    const firstRow = buildRow({ id: 1, noticeNum: 2200001 });
    const secondRow = buildRow({ id: 2, noticeNum: 2200002 });
    const getMany = jest
      .fn<(...args: any[]) => Promise<NoticeArchive[]>>()
      .mockResolvedValueOnce([firstRow, secondRow])
      .mockResolvedValueOnce([]);
    const queryBuilder = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany,
    };
    const repositoryMock = {
      ...createRepositoryMock(),
      count: jest.fn<() => Promise<number>>().mockResolvedValue(20103),
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    };
    const summaryStateRepository = createSummaryStateRepositoryMock();
    const changeTrackingService = createChangeTrackingServiceMock();
    const service = new NoticeArchiveService(
      repositoryMock as any,
      summaryStateRepository as any,
      changeTrackingService as any,
      createDiscordBridgeMock() as any,
      createIntegrityCheckRepositoryMock() as any,
      createIntegrityStateRepositoryMock() as any,
    );

    const result = await service.seedLegacyGenesisEvents(
      new Date('2026-08-19T00:00:00.000Z'),
      2,
    );

    expect(result).toMatchObject({
      scanned: 20103,
      seeded: 2,
      skipped: 20101,
    });
    expect(queryBuilder.where).toHaveBeenNthCalledWith(
      1,
      'archive.noticeNum > :afterNoticeNum',
      { afterNoticeNum: 0 },
    );
    expect(queryBuilder.where).toHaveBeenNthCalledWith(
      2,
      'archive.noticeNum > :afterNoticeNum',
      { afterNoticeNum: 2200002 },
    );
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('NOT EXISTS'),
    );
    expect(
      changeTrackingService.appendChangeEventWithDetails,
    ).toHaveBeenCalledTimes(2);
  });

  it('includes bash and powershell verification scripts in archive export', async () => {
    const repositoryMock = createRepositoryMock();
    const changeTrackingService = createChangeTrackingServiceMock();
    const service = new NoticeArchiveService(
      repositoryMock as any,
      createSummaryStateRepositoryMock() as any,
      changeTrackingService as any,
      createDiscordBridgeMock() as any,
      createIntegrityCheckRepositoryMock() as any,
      createIntegrityStateRepositoryMock() as any,
    );
    const row = buildRow();

    repositoryMock.findOne.mockResolvedValue(row);

    const result = await service.buildArchiveExportFile(row.noticeNum);

    expect(result).not.toBeNull();
    expect(result?.verificationScripts).toHaveLength(2);

    const bashScript = result?.verificationScripts?.find(
      (script) => script.fileName === 'verify-integrity.sh',
    );
    const powerShellScript = result?.verificationScripts?.find(
      (script) => script.fileName === 'verify-integrity.ps1',
    );

    expect(bashScript).toBeDefined();
    expect(powerShellScript).toBeDefined();

    expect(bashScript?.content).toContain(
      `JSON_FILE="${result?.jsonFileName}"`,
    );
    expect(bashScript?.content).toContain(
      `INTEGRITY_FILE="${result?.integrityFileName}"`,
    );
    expect(bashScript?.content).toContain('node -e');
    expect(bashScript?.content).toContain(
      'integritySnapshot?.calculatedSha256',
    );

    expect(powerShellScript?.content).toContain(
      `$JsonFile = "${result?.jsonFileName}"`,
    );
    expect(powerShellScript?.content).toContain(
      `$IntegrityFile = "${result?.integrityFileName}"`,
    );
    expect(powerShellScript?.content).toContain('ConvertFrom-Json');
    expect(powerShellScript?.content).toContain(
      'integritySnapshot.calculatedSha256',
    );
  });

  it('builds a structurally consistent export payload and metadata files', async () => {
    const repositoryMock = createRepositoryMock();
    const changeTrackingService = createChangeTrackingServiceMock();
    const service = new NoticeArchiveService(
      repositoryMock as any,
      createSummaryStateRepositoryMock() as any,
      changeTrackingService as any,
      createDiscordBridgeMock() as any,
      createIntegrityCheckRepositoryMock() as any,
      createIntegrityStateRepositoryMock() as any,
    );
    const row = buildRow({ noticeNum: 2218363 });

    repositoryMock.findOne.mockResolvedValue(row);

    const result = await service.buildArchiveExportFile(row.noticeNum);

    expect(result).not.toBeNull();

    const exportResult = result!;
    expect(exportResult.zipFileName.endsWith('.zip')).toBe(true);
    expect(exportResult.jsonFileName.endsWith('.json')).toBe(true);
    expect(exportResult.integrityFileName.endsWith('.integrity.txt')).toBe(
      true,
    );

    const expectedBaseName = exportResult.zipFileName.replace(/\.zip$/, '');
    expect(exportResult.jsonFileName).toBe(`${expectedBaseName}.json`);
    expect(exportResult.integrityFileName).toBe(
      `${expectedBaseName}.integrity.txt`,
    );

    const parsedJson = JSON.parse(exportResult.jsonContent) as {
      exportMeta: {
        formatVersion: string;
        recordType: string;
        noticeNum: number;
      };
      dbRecord: {
        noticeNum: number;
        sourceHtml: string;
        sourceHtmlSha256: string;
      };
      integritySnapshot: {
        storedSha256: string;
        calculatedSha256: string;
        passed: boolean;
      };
      httpMetadata: {
        requestUrl?: string;
      };
    };

    expect(parsedJson.exportMeta.formatVersion).toBe('1.0');
    expect(parsedJson.exportMeta.recordType).toBe('lawcast_notice_archive');
    expect(parsedJson.exportMeta.noticeNum).toBe(row.noticeNum);
    expect(parsedJson.dbRecord.noticeNum).toBe(row.noticeNum);
    expect(parsedJson.dbRecord.sourceHtml).toBe(row.sourceHtml);
    expect(parsedJson.dbRecord.sourceHtmlSha256).toBe(row.sourceHtmlSha256);
    expect(parsedJson.integritySnapshot.storedSha256).toBe(
      row.sourceHtmlSha256,
    );

    expect(parsedJson.integritySnapshot.calculatedSha256).toBe(
      row.sourceHtmlSha256,
    );
    expect(parsedJson.integritySnapshot.passed).toBe(true);
    expect(parsedJson.httpMetadata.requestUrl).toBe(
      'https://pal.assembly.go.kr/test',
    );

    const expectedHtmlSize = Buffer.byteLength(row.sourceHtml!, 'utf8');
    expect(exportResult.integrityContent).toContain(
      `noticeNum: ${row.noticeNum}`,
    );
    expect(exportResult.integrityContent).toContain(
      `sourceHtmlSizeBytes: ${expectedHtmlSize}`,
    );
    expect(exportResult.integrityContent).toContain(
      `storedSha256: ${row.sourceHtmlSha256}`,
    );
    expect(exportResult.integrityContent).toContain(
      `calculatedSha256: ${row.sourceHtmlSha256}`,
    );
    expect(exportResult.integrityContent).toContain('integrityPassed: true');

    expect(exportResult.verificationScripts).toBeDefined();
    const scriptFileNames = (exportResult.verificationScripts || [])
      .map((script) => script.fileName)
      .sort();
    expect(scriptFileNames).toEqual([
      'verify-integrity.ps1',
      'verify-integrity.sh',
    ]);

    for (const script of exportResult.verificationScripts || []) {
      expect(script.content).toContain(exportResult.jsonFileName);
      expect(script.content).toContain(exportResult.integrityFileName);
    }
  });

  it('uses indexed keyset and anti-join semantics for genesis candidates in SQLite', async () => {
    const dataSource = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [NoticeArchive, NoticeArchiveSnapshotState],
      synchronize: true,
    });
    await dataSource.initialize();

    try {
      const archiveRepository = dataSource.getRepository(NoticeArchive);
      const summaryRepository = dataSource.getRepository(
        NoticeArchiveSnapshotState,
      );
      await archiveRepository.save([
        buildRow({ id: 1, noticeNum: 2200001 }),
        buildRow({ id: 2, noticeNum: 2200002 }),
        buildRow({ id: 3, noticeNum: 2200003 }),
      ]);
      await summaryRepository.save({
        noticeNum: 2200003,
        isDone: true,
        aiSummary: null,
        aiSummaryStatus: 'not_requested',
      });
      await dataSource.query(`
        CREATE TABLE notice_change_events (
          id INTEGER PRIMARY KEY,
          notice_num INTEGER NOT NULL,
          event_height INTEGER NOT NULL
        )
      `);
      await dataSource.query(`
        CREATE UNIQUE INDEX idx_notice_change_events_notice_num_event_height_unique
        ON notice_change_events (notice_num, event_height)
      `);
      await dataSource.query(
        `INSERT INTO notice_change_events (id, notice_num, event_height)
         VALUES (1, 2200001, 1)`,
      );

      const service = new NoticeArchiveService(
        archiveRepository,
        summaryRepository,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );
      const candidates = await (service as any).getGenesisCandidateRows(
        2200001,
        300,
      );

      expect(
        candidates.map((row: NoticeArchive) => ({
          noticeNum: row.noticeNum,
          isDone: row.isDone,
        })),
      ).toEqual([
        { noticeNum: 2200002, isDone: false },
        { noticeNum: 2200003, isDone: true },
      ]);

      const plan = (await dataSource.query(
        `EXPLAIN QUERY PLAN
         SELECT archive.noticeNum
         FROM notice_archives archive
         WHERE archive.noticeNum > ?
           AND NOT EXISTS (
             SELECT 1
             FROM notice_change_events event
             WHERE event.notice_num = archive.noticeNum
           )
         ORDER BY archive.noticeNum ASC
         LIMIT 300`,
        [2200001],
      )) as Array<{ detail: string }>;
      const planText = plan.map((row) => row.detail).join('\n');
      expect(planText).toMatch(
        /SEARCH archive USING COVERING INDEX .*notice_num.*noticeNum>\?/,
      );
      expect(planText).toMatch(
        /SEARCH event USING COVERING INDEX .*notice_num_event_height_unique/,
      );
      expect(planText).not.toContain('OFFSET');
    } finally {
      await dataSource.destroy();
    }
  });

  it('selects empty-proposalReason notices for backfill regardless of origin, preserving eligibility guards', async () => {
    const dataSource = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [NoticeArchive, NoticeArchiveSnapshotState],
      synchronize: true,
    });
    await dataSource.initialize();

    try {
      const archiveRepository = dataSource.getRepository(NoticeArchive);
      const summaryRepository = dataSource.getRepository(
        NoticeArchiveSnapshotState,
      );
      const overrides: Partial<NoticeArchive>[] = [
        {},
        { proposalReason: '   ' },
        {},
        { lifecycleStatus: 'source_deleted' },
        { lifecycleStatus: 'renumbered' },
        { contentId: null },
        { proposalReason: 'Already filled' },
        {},
        {},
      ];
      await archiveRepository.save(
        overrides.map((override, index) =>
          buildRow({
            id: index + 1,
            noticeNum: 2200001 + index,
            contentId: `PRC_PAL_${2200001 + index}`,
            contentBillNumber: ` ${2200001 + index} `,
            proposalReason: '',
            ...override,
          }),
        ),
      );
      await summaryRepository.save(
        overrides.slice(0, 8).map((_, index) => ({
          noticeNum: 2200001 + index,
          isDone: index !== 1,
          aiSummary: null,
          aiSummaryStatus: 'not_supported',
        })),
      );
      await dataSource.query(`
        CREATE TABLE notice_change_events (
          id INTEGER PRIMARY KEY,
          notice_num INTEGER NOT NULL
        )
      `);
      await dataSource.query(`
        CREATE TABLE notice_change_details (
          id INTEGER PRIMARY KEY,
          event_id INTEGER NOT NULL,
          field_path TEXT NOT NULL,
          after_value TEXT
        )
      `);
      await dataSource.query(
        'INSERT INTO notice_change_events (id, notice_num) VALUES (1, 2200003), (2, 2200008)',
      );
      await dataSource.query(
        `INSERT INTO notice_change_details (id, event_id, field_path, after_value)
         VALUES (1, 1, 'proposalReason', 'Recovered in chain'),
                (2, 2, 'lifecycleStatus', 'source_deleted')`,
      );
      const service = new NoticeArchiveService(
        archiveRepository,
        summaryRepository,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const candidates = await service.getProposalReasonRetryCandidates(10);
      expect(
        candidates.map(({ notice, billNo }) => ({
          num: notice.num,
          contentId: notice.contentId,
          isDone: notice.isDone,
          billNo,
        })),
      ).toEqual([
        {
          num: 2200001,
          contentId: 'PRC_PAL_2200001',
          isDone: true,
          billNo: '2200001',
        },
        {
          num: 2200002,
          contentId: 'PRC_PAL_2200002',
          isDone: false,
          billNo: '2200002',
        },
        // contentId-less NSM row: retried through the NsmLmSts capture path.
        {
          num: 2200006,
          contentId: null,
          isDone: true,
          billNo: '2200006',
        },
        {
          num: 2200009,
          contentId: 'PRC_PAL_2200009',
          isDone: false,
          billNo: '2200009',
        },
      ]);
      expect(await service.getProposalReasonRetryCandidates(1)).toEqual([
        candidates[0],
      ]);
      expect(
        await summaryRepository.findOneBy({ noticeNum: 2200001 }),
      ).toMatchObject({
        isDone: true,
      });
    } finally {
      await dataSource.destroy();
    }
  });

  it('returns null when archive row is missing', async () => {
    const repositoryMock = createRepositoryMock();
    const changeTrackingService = createChangeTrackingServiceMock();
    const service = new NoticeArchiveService(
      repositoryMock as any,
      createSummaryStateRepositoryMock() as any,
      changeTrackingService as any,
      createDiscordBridgeMock() as any,
      createIntegrityCheckRepositoryMock() as any,
      createIntegrityStateRepositoryMock() as any,
    );

    repositoryMock.findOne.mockResolvedValue(null);

    const result = await service.buildArchiveExportFile(1234567);

    expect(result).toBeNull();
  });

  describe('getPendingSummaryPage', () => {
    it('queries only not_requested rows and maps fields to CachedNotice shape', async () => {
      const pendingRows: NoticeArchive[] = [
        buildRow({
          noticeNum: 1001,
          subject: '백필 테스트 법률안',
          proposerCategory: '정부',
          committee: '국방위원회',
          assemblyLink: 'https://example.com/1001',
          contentId: 'PRC_BACKFILL_1',
          attachmentPdfFile: 'test.pdf',
          attachmentHwpFile: 'test.hwp',
          aiSummaryStatus: 'not_requested',
          aiSummary: null,
        }),
      ];

      const findMock = jest
        .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
        .mockResolvedValue(pendingRows);
      const repoMock = { ...createRepositoryMock(), find: findMock };
      const changeTrackingService = createChangeTrackingServiceMock();
      const summaryStateRepository = createSummaryStateRepositoryMock();
      summaryStateRepository.find.mockResolvedValue(
        pendingRows.map((row) => ({
          noticeNum: row.noticeNum,
          aiSummary: row.aiSummary,
          aiSummaryStatus: row.aiSummaryStatus,
        })),
      );
      const service = new NoticeArchiveService(
        repoMock as any,
        summaryStateRepository as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getPendingSummaryPage(50);

      const summaryCallArg = summaryStateRepository.find.mock
        .calls[0][0] as Record<string, unknown>;
      expect(
        (summaryCallArg['where'] as Record<string, unknown>)['aiSummaryStatus'],
      ).toBe('not_requested');
      expect(summaryCallArg['take']).toBe(50);

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        num: 1001,
        subject: '백필 테스트 법률안',
        proposerCategory: '정부',
        committee: '국방위원회',
        link: 'https://example.com/1001',
        contentId: 'PRC_BACKFILL_1',
        attachments: { pdfFile: 'test.pdf', hwpFile: 'test.hwp' },
        aiSummary: null,
        aiSummaryStatus: 'not_requested',
      });
    });

    it('returns an empty array when no pending rows exist', async () => {
      const findMock = jest
        .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
        .mockResolvedValue([]);
      const repoMock = { ...createRepositoryMock(), find: findMock };
      const changeTrackingService = createChangeTrackingServiceMock();
      const service = new NoticeArchiveService(
        repoMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getPendingSummaryPage(50);

      expect(result).toEqual([]);
    });

    it('uses the latest change-chain proposalReason for NSM rows whose snapshot value is empty', async () => {
      const pendingRows: NoticeArchive[] = [
        buildRow({
          noticeNum: 1002,
          subject: '체인 보정 대상 법률안',
          contentId: null,
          proposalReason: '',
          aiSummaryStatus: 'not_requested',
        }),
      ];

      const findMock = jest
        .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
        .mockResolvedValue(pendingRows);
      const repoMock = { ...createRepositoryMock(), find: findMock };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValues.mockResolvedValue(
        new Map([[1002, '변경 체인 최신 제안이유']]),
      );
      const summaryStateRepository = createSummaryStateRepositoryMock();
      summaryStateRepository.find.mockResolvedValue(
        pendingRows.map((row) => ({
          noticeNum: row.noticeNum,
          aiSummary: row.aiSummary,
          aiSummaryStatus: row.aiSummaryStatus,
        })),
      );
      const service = new NoticeArchiveService(
        repoMock as any,
        summaryStateRepository as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getPendingSummaryPage(50);

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        num: 1002,
        proposalReason: '변경 체인 최신 제안이유',
        aiSummaryStatus: 'not_requested',
      });
      expect(changeTrackingService.getLatestFieldValues).toHaveBeenCalledWith(
        [1002],
        'proposalReason',
      );
    });

    it('resolves multiple NSM empty-proposalReason rows with one batched change-chain lookup', async () => {
      const pendingRows: NoticeArchive[] = [
        buildRow({
          noticeNum: 1401,
          subject: '배치 조회 대상 A',
          contentId: null,
          proposalReason: '',
          aiSummaryStatus: 'not_requested',
        }),
        buildRow({
          noticeNum: 1402,
          subject: '배치 조회 대상 B',
          contentId: null,
          proposalReason: '',
          aiSummaryStatus: 'not_requested',
        }),
      ];

      const findMock = jest
        .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
        .mockResolvedValue(pendingRows);
      const repoMock = { ...createRepositoryMock(), find: findMock };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValues.mockResolvedValue(
        new Map([
          [1401, '체인 제안이유 A'],
          [1402, '체인 제안이유 B'],
        ]),
      );
      const summaryStateRepository = createSummaryStateRepositoryMock();
      summaryStateRepository.find.mockResolvedValue(
        pendingRows.map((row) => ({
          noticeNum: row.noticeNum,
          aiSummary: row.aiSummary,
          aiSummaryStatus: row.aiSummaryStatus,
        })),
      );

      const service = new NoticeArchiveService(
        repoMock as any,
        summaryStateRepository as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getPendingSummaryPage(50);

      expect(result).toHaveLength(2);
      expect(changeTrackingService.getLatestFieldValues).toHaveBeenCalledTimes(
        1,
      );
      expect(changeTrackingService.getLatestFieldValues).toHaveBeenCalledWith(
        [1401, 1402],
        'proposalReason',
      );
      expect(changeTrackingService.getLatestFieldValue).not.toHaveBeenCalled();
    });

    it('keeps NSM pending rows even when latest chain proposalReason is empty so backfill can advance state', async () => {
      const pendingRows: NoticeArchive[] = [
        buildRow({
          noticeNum: 1411,
          subject: '체인 미복구 NSM A',
          contentId: null,
          proposalReason: '',
          aiSummaryStatus: 'not_requested',
        }),
        buildRow({
          noticeNum: 1412,
          subject: '체인 미복구 NSM B',
          contentId: null,
          proposalReason: '',
          aiSummaryStatus: 'not_requested',
        }),
      ];

      const findMock = jest
        .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
        .mockResolvedValue(pendingRows);
      const repoMock = { ...createRepositoryMock(), find: findMock };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValues.mockResolvedValue(
        new Map([
          [1411, null],
          [1412, '   '],
        ]),
      );
      const summaryStateRepository = createSummaryStateRepositoryMock();
      summaryStateRepository.find.mockResolvedValue(
        pendingRows.map((row) => ({
          noticeNum: row.noticeNum,
          aiSummary: row.aiSummary,
          aiSummaryStatus: row.aiSummaryStatus,
        })),
      );

      const service = new NoticeArchiveService(
        repoMock as any,
        summaryStateRepository as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getPendingSummaryPageByOffset(0, 20);

      expect(result).toHaveLength(2);
      expect(result.map((row) => row.num).sort((a, b) => a - b)).toEqual([
        1411, 1412,
      ]);
      expect(
        result.every(
          (row) =>
            row.proposalReason === null ||
            row.proposalReason?.trim().length === 0,
        ),
      ).toBe(true);
      expect(changeTrackingService.getLatestFieldValues).toHaveBeenCalledWith(
        [1411, 1412],
        'proposalReason',
      );
    });

    it('falls back to recoverable NSM not_supported rows when not_requested is empty', async () => {
      const notSupportedRow = buildRow({
        noticeNum: 1301,
        subject: '레거시 상태 복구 대상',
        contentId: null,
        proposalReason: '',
        aiSummaryStatus: 'not_supported',
        aiSummary: null,
      });
      const findMock = jest
        .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
        .mockResolvedValueOnce([
          notSupportedRow,
          buildRow({
            noticeNum: 1302,
            lifecycleStatus: 'source_deleted',
            proposalReason: 'Deleted fixture',
          }),
        ]);
      const repoMock = { ...createRepositoryMock(), find: findMock };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValues.mockResolvedValue(
        new Map([[1301, '체인 보정 사유']]),
      );
      const summaryStateRepository = createSummaryStateRepositoryMock();
      summaryStateRepository.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            noticeNum: 1302,
            aiSummary: null,
            aiSummaryStatus: 'not_supported',
          },
          {
            noticeNum: 1301,
            aiSummary: null,
            aiSummaryStatus: 'not_supported',
          },
        ]);

      const service = new NoticeArchiveService(
        repoMock as any,
        summaryStateRepository as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getPendingSummaryPage(20);

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        num: 1301,
        contentId: null,
        proposalReason: '체인 보정 사유',
        aiSummaryStatus: 'not_supported',
      });
      expect(findMock).toHaveBeenCalledTimes(1);
      expect(
        (findMock.mock.calls[0][0] as Record<string, unknown>).where as Record<
          string,
          unknown
        >,
      ).toMatchObject({
        noticeNum: expect.anything(),
      });
      expect((findMock.mock.calls[0][0] as any).select.lifecycleStatus).toBe(
        true,
      );
      expect(changeTrackingService.getLatestFieldValues).toHaveBeenCalledWith(
        [1301],
        'proposalReason',
      );
    });
  });

  describe('getUnavailableSummaryPage', () => {
    it('queries only unavailable rows, applies skip/take, and maps fields to CachedNotice shape', async () => {
      const unavailableRows: NoticeArchive[] = [
        buildRow({
          noticeNum: 2002,
          subject: '재시도 테스트 법률안',
          proposerCategory: '의원',
          committee: '법사위',
          assemblyLink: 'https://example.com/2002',
          contentId: 'PRC_RETRY_2',
          attachmentPdfFile: 'retry.pdf',
          attachmentHwpFile: 'retry.hwp',
          aiSummaryStatus: 'unavailable',
          aiSummary: null,
        }),
      ];

      const findMock = jest
        .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
        .mockResolvedValue(unavailableRows);
      const repoMock = { ...createRepositoryMock(), find: findMock };
      const changeTrackingService = createChangeTrackingServiceMock();
      const summaryStateRepository = createSummaryStateRepositoryMock();
      summaryStateRepository.find.mockResolvedValue(
        unavailableRows.map((row) => ({
          noticeNum: row.noticeNum,
          aiSummary: row.aiSummary,
          aiSummaryStatus: row.aiSummaryStatus,
        })),
      );
      const service = new NoticeArchiveService(
        repoMock as any,
        summaryStateRepository as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getUnavailableSummaryPage(50, 25);

      const summaryCallArg = summaryStateRepository.find.mock
        .calls[0][0] as Record<string, unknown>;
      expect(
        (summaryCallArg['where'] as Record<string, unknown>)['aiSummaryStatus'],
      ).toBe('unavailable');
      expect(summaryCallArg['skip']).toBe(50);
      expect(summaryCallArg['take']).toBe(25);

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        num: 2002,
        subject: '재시도 테스트 법률안',
        proposerCategory: '의원',
        committee: '법사위',
        link: 'https://example.com/2002',
        contentId: 'PRC_RETRY_2',
        attachments: { pdfFile: 'retry.pdf', hwpFile: 'retry.hwp' },
        aiSummary: null,
        aiSummaryStatus: 'unavailable',
      });
    });

    it('returns an empty array when no unavailable rows exist', async () => {
      const findMock = jest
        .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
        .mockResolvedValue([]);
      const repoMock = { ...createRepositoryMock(), find: findMock };
      const changeTrackingService = createChangeTrackingServiceMock();
      const service = new NoticeArchiveService(
        repoMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getUnavailableSummaryPage(0, 50);

      expect(result).toEqual([]);
    });

    it('keeps unavailable NSM rows when latest change-chain proposalReason is missing', async () => {
      const unavailableRows: NoticeArchive[] = [
        buildRow({
          noticeNum: 2003,
          subject: '체인 대기 법률안',
          contentId: null,
          proposalReason: '',
          aiSummaryStatus: 'unavailable',
          aiSummary: null,
        }),
      ];

      const findMock = jest
        .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
        .mockResolvedValue(unavailableRows);
      const repoMock = { ...createRepositoryMock(), find: findMock };
      const changeTrackingService = createChangeTrackingServiceMock();
      const summaryStateRepository = createSummaryStateRepositoryMock();
      summaryStateRepository.find.mockResolvedValue(
        unavailableRows.map((row) => ({
          noticeNum: row.noticeNum,
          aiSummary: row.aiSummary,
          aiSummaryStatus: row.aiSummaryStatus,
        })),
      );
      const service = new NoticeArchiveService(
        repoMock as any,
        summaryStateRepository as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getUnavailableSummaryPage(0, 50);

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        num: 2003,
        contentId: null,
        proposalReason: null,
        aiSummaryStatus: 'unavailable',
      });
      expect(changeTrackingService.getLatestFieldValues).toHaveBeenCalledWith(
        [2003],
        'proposalReason',
      );
    });
  });

  describe('summary backfill cursor paging', () => {
    const buildStateRow = (noticeNum: number) => ({
      noticeNum,
      aiSummary: null,
      aiSummaryStatus: 'not_supported',
    });

    // Pages the summary-state table the way TypeORM does (noticeNum ascending,
    // honouring skip/take) so the cursor contract is exercised by real paging
    // instead of a single canned response.
    const createPagingSummaryStateRepository = (
      stateRows: Array<ReturnType<typeof buildStateRow>>,
    ) => {
      const repository = createSummaryStateRepositoryMock();
      repository.find.mockImplementation(async (options: any) => {
        const status = options?.where?.aiSummaryStatus;
        const matching = stateRows.filter(
          (row) => !status || row.aiSummaryStatus === status,
        );
        const skip = options?.skip ?? 0;
        const take = options?.take ?? matching.length;
        return matching.slice(skip, skip + take);
      });
      return repository;
    };

    it('does not treat a page shortened by the active-archive join as end-of-data', async () => {
      const stateRows = [1001, 1002, 1003, 1004, 1005, 1006, 1007].map(
        (noticeNum) => buildStateRow(noticeNum),
      );
      const summaryStateRepository =
        createPagingSummaryStateRepository(stateRows);
      // 1004's archive is no longer active, so the join drops it from its page
      // without shortening the cursor page.
      const archivedRows = [1001, 1002, 1003, 1005, 1006, 1007].map(
        (noticeNum) =>
          buildRow({
            noticeNum,
            contentId: null,
            proposalReason: '',
            aiSummaryStatus: 'not_supported',
          }),
      );
      const repoMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
          .mockResolvedValue(archivedRows),
      };
      const service = new NoticeArchiveService(
        repoMock as any,
        summaryStateRepository as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const firstPage = await service.getNotSupportedSummaryRecoveryPage(0, 5);

      // The pre-fix scan stopped at the 4-row page and never reached 1006.
      expect(firstPage.map((row) => row.num)).toEqual([
        1001, 1002, 1003, 1005, 1006,
      ]);

      // Callers still advance `skip` by the batch size; rows the collector
      // pulled beyond the returned page are simply offered again and deduped
      // by the apply-queue key.
      const secondPage = await service.getNotSupportedSummaryRecoveryPage(5, 5);
      expect(secondPage.map((row) => row.num)).toEqual([1006, 1007]);
    });

    it('stops only when the summary-state cursor is exhausted', async () => {
      const stateRows = [2001, 2002, 2003].map((noticeNum) =>
        buildStateRow(noticeNum),
      );
      const summaryStateRepository =
        createPagingSummaryStateRepository(stateRows);
      const archivedRows = stateRows.map((row) =>
        buildRow({
          noticeNum: row.noticeNum,
          contentId: null,
          proposalReason: '',
          aiSummaryStatus: 'not_supported',
        }),
      );
      const repoMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
          .mockResolvedValue(archivedRows),
      };
      const service = new NoticeArchiveService(
        repoMock as any,
        summaryStateRepository as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      expect(
        (await service.getNotSupportedSummaryRecoveryPage(0, 5)).map(
          (row) => row.num,
        ),
      ).toEqual([2001, 2002, 2003]);
      expect(await service.getNotSupportedSummaryRecoveryPage(5, 5)).toEqual(
        [],
      );
    });

    it('offers contentId rows to the not_supported recovery scan', async () => {
      const stateRows = [3101, 3102].map((noticeNum) =>
        buildStateRow(noticeNum),
      );
      const summaryStateRepository =
        createPagingSummaryStateRepository(stateRows);
      const archivedRows = [
        // PAL-origin row whose reason only ever arrived in a later revision:
        // the snapshot column is empty and the chain holds the text. Excluding
        // it from the scan left it `not_supported` forever.
        buildRow({
          noticeNum: 3101,
          contentId: 'PRC_RECOVERY_3101',
          proposalReason: '',
          aiSummaryStatus: 'not_supported',
        }),
        buildRow({
          noticeNum: 3102,
          contentId: null,
          proposalReason: '',
          aiSummaryStatus: 'not_supported',
        }),
      ];
      const repoMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(options: Record<string, unknown>) => Promise<NoticeArchive[]>>()
          .mockResolvedValue(archivedRows),
      };
      const service = new NoticeArchiveService(
        repoMock as any,
        summaryStateRepository as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const page = await service.getNotSupportedSummaryRecoveryPage(0, 5);

      // The pre-fix scan dropped 3101 for having a contentId, so only the NSM
      // row came back.
      expect(page.map((row) => row.num)).toEqual([3101, 3102]);
    });

    it('starts every summary scan at the current Assembly', async () => {
      const summaryStateRepository = createPagingSummaryStateRepository([]);
      const service = new NoticeArchiveService(
        createRepositoryMock() as any,
        summaryStateRepository as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.getNotSupportedSummaryRecoveryPage(0, 5);
      await service.getPendingSummaryPageByOffset(0, 5);

      // Bills from an earlier Assembly are historical records that no source
      // can enrich, so the scan must not offer them: they would be re-staged
      // and re-confirmed on every pass.
      const floors = summaryStateRepository.find.mock.calls.map(
        (call) =>
          (call[0] as { where: { noticeNum: FindOperator<number> } }).where
            .noticeNum,
      );
      expect(floors).toHaveLength(2);
      for (const floor of floors) {
        expect(floor.type).toBe('moreThanOrEqual');
        expect(floor.value).toBe(
          APP_CONSTANTS.ARCHIVE_SYNC.BACKFILL_MIN_NOTICE_NUM,
        );
      }
    });
  });

  describe('summary state write stats', () => {
    const buildService = (
      summaryStateRepository: ReturnType<
        typeof createSummaryStateRepositoryMock
      >,
    ) =>
      new NoticeArchiveService(
        createRepositoryMock() as any,
        summaryStateRepository as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

    it('forwards the write stats and still confirms a row the write skipped', async () => {
      const summaryStateRepository = createSummaryStateRepositoryMock();
      // The stored verdict already matches what the caller produced, so the
      // bulk statement must not be built at all - the mock deliberately has no
      // `createQueryBuilder`, so reaching it would throw.
      summaryStateRepository.find.mockResolvedValue([
        {
          noticeNum: 3001,
          aiSummary: '이미 저장된 요약',
          aiSummaryStatus: 'ready',
        },
      ]);
      const stats = {
        changed: 0,
        skipped: 0,
        changedNoticeNums: new Set<number>(),
      };

      const persisted = await buildService(
        summaryStateRepository,
      ).updateSummaryStatesByNoticeNums(
        [
          {
            noticeNum: 3001,
            summary: '이미 저장된 요약',
            status: 'ready',
          },
        ],
        stats,
      );

      // The apply worker drops queue keys for the returned numbers, so a
      // skipped row has to come back as persisted or the pass re-wedges.
      expect(Array.from(persisted)).toEqual([3001]);
      expect(stats).toEqual({
        changed: 0,
        skipped: 1,
        changedNoticeNums: new Set<number>(),
      });
    });
  });

  describe('change notification collection bridge', () => {
    it('forwards begin/end/flush calls to ChangeTrackingService when available', async () => {
      const repositoryMock = createRepositoryMock();
      const changeTrackingService = createChangeTrackingServiceMock();

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      service.beginChangeNotificationCollection();
      await service.endChangeNotificationCollection();
      await service.flushQueuedChangeNotifications();

      expect(
        changeTrackingService.beginChangeNotificationCollection,
      ).toHaveBeenCalledTimes(1);
      expect(
        changeTrackingService.endChangeNotificationCollection,
      ).toHaveBeenCalledTimes(1);
      expect(
        changeTrackingService.flushQueuedChangeNotificationsNow,
      ).toHaveBeenCalledTimes(1);
    });
  });

  describe('appendLikmsProposalReasonRepair', () => {
    const createService = (
      repositoryMock: unknown,
      changeTrackingService: unknown,
    ) =>
      new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

    it.each(['2', '3'])(
      'canon v%s: appends a likms-sourced repair event without touching the archive row',
      async (version) => {
        const env = jest.replaceProperty(process, 'env', {
          ...process.env,
          PROPOSAL_REASON_CANON_VERSION: version,
        });
        try {
          const repositoryMock = {
            ...createRepositoryMock(),
          };
          const changeTrackingService = createChangeTrackingServiceMock();
          repositoryMock.findOne.mockResolvedValue(
            buildRow({
              noticeNum: 2219810,
              subject: '제안이유 보정 대상',
              proposalReason: '',
              contentId: 'PRC_LIKMS_1',
              contentBillNumber: '2219810',
            }),
          );
          const service = createService(repositoryMock, changeTrackingService);

          await service.appendLikmsProposalReasonRepair(
            2219810,
            '  보정된 제안이유\n둘째 줄  ',
          );

          expect(changeTrackingService.buildDiffEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              noticeNum: 2219810,
              source: NoticeChangeSource.ARCHIVE_UPDATE_LIKMS_PROPOSAL_REASON,
              afterSnapshot: expect.objectContaining({
                proposalReason:
                  version === '3'
                    ? '  보정된 제안이유\n둘째 줄  '
                    : '보정된 제안이유\n둘째 줄',
              }),
            }),
          );
          expect(
            changeTrackingService.appendChangeEventWithDetails,
          ).toHaveBeenCalledWith(
            expect.objectContaining({
              noticeNum: 2219810,
              source: NoticeChangeSource.ARCHIVE_UPDATE_LIKMS_PROPOSAL_REASON,
            }),
          );
          // Archive rows are immutable: the repair is chain-only.
          expect(repositoryMock.update).not.toHaveBeenCalled();
          expect(repositoryMock.save).not.toHaveBeenCalled();
        } finally {
          env.restore();
        }
      },
    );

    it('does not append when the change chain already holds the same reason', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValue.mockResolvedValue(
        '이미 있는 제안이유',
      );
      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219811,
          subject: '이미 보정된 법률안',
          proposalReason: '',
          contentId: 'PRC_LIKMS_2',
          contentBillNumber: '2219811',
        }),
      );
      const service = createService(repositoryMock, changeTrackingService);

      await service.appendLikmsProposalReasonRepair(
        2219811,
        '이미 있는 제안이유',
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
    });

    it('does not append when the reason is empty or the row is missing', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      const service = createService(repositoryMock, changeTrackingService);

      await service.appendLikmsProposalReasonRepair(2219812, '   ');
      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();

      repositoryMock.findOne.mockResolvedValue(null);
      await service.appendLikmsProposalReasonRepair(2219813, '본문');
      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
    });
  });

  describe('proposalReason no-op protections', () => {
    it.each(['2', '3'])(
      'canon v%s: preserves line breaks when normalizing proposalReason during insert upsert',
      async (version) => {
        const env = jest.replaceProperty(process, 'env', {
          ...process.env,
          PROPOSAL_REASON_CANON_VERSION: version,
        });
        try {
          const repositoryMock = {
            ...createRepositoryMock(),
          };
          const changeTrackingService = createChangeTrackingServiceMock();
          repositoryMock.findOne.mockResolvedValue(null);

          const service = new NoticeArchiveService(
            repositoryMock as any,
            createSummaryStateRepositoryMock() as any,
            changeTrackingService as any,
            createDiscordBridgeMock() as any,
            createIntegrityCheckRepositoryMock() as any,
            createIntegrityStateRepositoryMock() as any,
          );

          await service.upsertNoticeArchive(
            {
              num: 2219774,
              subject: '개행 보존 테스트',
              proposerCategory: '의원',
              committee: '법사위',
              link: 'https://example.com/2219774',
              contentId: null,
              attachments: { pdfFile: '', hwpFile: '' },
            },
            {
              proposalReason: '  첫 줄  \n 둘째   줄 \n\n  넷째 줄  ',
              sourceHtml: null,
              htmlSha256: null,
              httpMetadata: null,
            },
          );

          expect(repositoryMock.create).toHaveBeenCalledWith(
            expect.objectContaining({
              proposalReason:
                version === '3'
                  ? '  첫 줄  \n 둘째   줄 \n\n  넷째 줄  '
                  : '첫 줄\n둘째 줄\n\n넷째 줄',
            }),
          );
        } finally {
          env.restore();
        }
      },
    );

    it('does not append an event when proposalReason differs only by whitespace normalization', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValue.mockResolvedValue(
        '사유   본문',
      );

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219775,
          subject: '테스트 법률안',
          proposalReason: '',
          contentId: null,
          contentBillNumber: '2219775',
        }),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.updateNsmHtmlAndDetail(2219775, {
        html: '',
        sha256: '',
        proposalReason: ' 사유 본문 ',
        httpMetadata: null,
      });

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
      expect(
        changeTrackingService.dispatchChangeNotification,
      ).not.toHaveBeenCalled();
    });

    it('resets AI summary state when proposalReason changes in a diffchain update event', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const summaryStateRepository = createSummaryStateRepositoryMock();
      // persistSummaryState now uses update-first: mock it to succeed (affected=1)
      summaryStateRepository.update.mockResolvedValue({ affected: 1 });
      const changeTrackingService = createChangeTrackingServiceMock();

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219776,
          subject: '요약 재생성 테스트',
          proposalReason: '기존 제안이유',
          contentId: null,
          contentBillNumber: '2219776',
        }),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        summaryStateRepository as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.updateNsmHtmlAndDetail(2219776, {
        html: '',
        sha256: '',
        proposalReason: '변경된 제안이유',
        httpMetadata: null,
      });

      expect(summaryStateRepository.update).toHaveBeenCalledWith(
        { noticeNum: 2219776 },
        expect.objectContaining({
          aiSummary: null,
          aiSummaryStatus: 'not_requested',
        }),
      );
    });

    it('skips NSM detail and artifact backfill after the chain head is PAL-enriched', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 2,
          details: [
            {
              fieldPath: 'contentId',
              afterValue: 'PRC_2220590',
            },
            {
              fieldPath: 'proposalReason',
              afterValue: 'PAL 제안이유',
            },
          ],
        },
      ]);
      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2220590,
          contentId: null,
          proposalReason: 'NSM 제안이유',
          sourceHtml: null,
          sourceHtmlSha256: null,
        }),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.updateNsmHtmlAndDetail(2220590, {
        html: '<html>NSM</html>',
        sha256: 'nsm-sha',
        proposalReason: 'NSM 제안이유',
        committee: '산업통상부',
        httpMetadata: null,
      });

      expect(repositoryMock.update).not.toHaveBeenCalled();
      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
    });

    it('does not append an event when a recrawl matches the multiline chain-head proposalReason', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 1,
          details: [
            {
              fieldPath: 'proposalReason',
              afterValue: '첫 줄\n둘째 줄\n\n넷째 줄',
            },
          ],
        },
      ]);

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219777,
          subject: '멀티라인 재수집 테스트',
          proposerCategory: '의원',
          committee: '법제사법위원회',
          assemblyLink: 'https://example.com/2219777',
          contentId: null,
          proposalReason: '',
          sourceHtml: null,
          sourceHtmlSha256: null,
        }),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2219777,
          subject: '멀티라인 재수집 테스트',
          proposerCategory: '의원',
          committee: '법제사법위원회',
          link: 'https://example.com/2219777',
          contentId: null,
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          proposalReason: ' 첫 줄 \r\n둘째   줄\r\n\r\n 넷째 줄 ',
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
      expect(
        changeTrackingService.dispatchChangeNotification,
      ).not.toHaveBeenCalled();
    });

    it('does not append an event when a recrawl only restores line breaks lost by a legacy value', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 1,
          details: [
            {
              fieldPath: 'proposalReason',
              afterValue: '첫 줄 둘째 줄 셋째 줄',
            },
          ],
        },
      ]);

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219778,
          subject: '레거시 개행 복원 테스트',
          proposerCategory: '의원',
          committee: '법제사법위원회',
          assemblyLink: 'https://example.com/2219778',
          contentId: null,
          proposalReason: '첫 줄 둘째 줄 셋째 줄',
          sourceHtml: null,
          sourceHtmlSha256: null,
        }),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2219778,
          subject: '레거시 개행 복원 테스트',
          proposerCategory: '의원',
          committee: '법제사법위원회',
          link: 'https://example.com/2219778',
          contentId: null,
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          proposalReason: '첫 줄\n둘째 줄\n\n셋째 줄',
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
      expect(
        changeTrackingService.dispatchChangeNotification,
      ).not.toHaveBeenCalled();
    });

    it('records only contentId when NSM becomes PAL with equivalent proposalReason formatting', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219779,
          subject: 'NSM PAL 전환 테스트',
          proposerCategory: '의원',
          committee: '법제사법위원회',
          assemblyLink: 'https://example.com/nsm/2219779',
          contentId: null,
          proposalReason: '첫 줄 둘째 줄 셋째 줄',
          sourceHtml: null,
          sourceHtmlSha256: null,
        }),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2219779,
          subject: 'NSM PAL 전환 테스트',
          proposerCategory: '의원',
          committee: '법제사법위원회',
          link: 'https://example.com/pal/2219779',
          contentId: 'PRC_2219779',
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          proposalReason: '첫 줄\n둘째 줄\n\n셋째 줄',
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).toHaveBeenCalledTimes(1);
      const callArg = (
        changeTrackingService.appendChangeEventWithDetails as jest.Mock
      ).mock.calls[0][0] as {
        details: Array<{
          fieldPath: string;
          beforeValue: string | null;
          afterValue: string | null;
        }>;
      };
      const details = callArg.details as Array<{
        fieldPath: string;
        beforeValue: string | null;
        afterValue: string | null;
      }>;
      expect(details).toEqual([
        expect.objectContaining({
          fieldPath: 'contentId',
          beforeValue: null,
          afterValue: 'PRC_2219779',
        }),
      ]);

      changeTrackingService.appendChangeEventWithDetails.mockClear();
      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 1,
          details: [
            {
              fieldPath: 'contentId',
              afterValue: 'PRC_2219779',
            },
            {
              fieldPath: 'proposalReason',
              afterValue: '첫 줄 둘째 줄 셋째 줄',
            },
          ],
        },
      ]);

      await service.upsertNoticeArchive(
        {
          num: 2219779,
          subject: 'NSM PAL 전환 테스트',
          proposerCategory: '의원',
          committee: '법제사법위원회',
          link: 'https://example.com/pal/2219779',
          contentId: 'PRC_2219779',
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          proposalReason: '첫 줄\r\n둘째 줄\r\n\r\n셋째 줄',
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
    });

    it('preserves line breaks in proposalReason detail when appending diffchain event', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219776,
          subject: '멀티라인 제안이유 테스트',
          proposalReason: '',
          contentId: null,
          contentBillNumber: '2219776',
        }),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2219776,
          subject: '멀티라인 제안이유 테스트',
          proposerCategory: '의원',
          committee: '법사위',
          link: 'https://example.com/2219776',
          contentId: null,
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          proposalReason: '첫 줄\n둘째 줄\n\n넷째 줄',
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).toHaveBeenCalledTimes(1);

      const callArg = (
        changeTrackingService.appendChangeEventWithDetails as jest.Mock
      ).mock.calls[0][0] as {
        details: Array<{
          fieldPath: string;
          afterValue: string | null;
        }>;
      };

      const proposalReasonDetail = callArg.details.find(
        (detail) => detail.fieldPath === 'proposalReason',
      );
      expect(proposalReasonDetail).toBeDefined();
      expect(proposalReasonDetail?.afterValue).toBe(
        '첫 줄\n둘째 줄\n\n넷째 줄',
      );
    });

    it('includes NOT EXISTS guard in retry-candidate query to skip already-resolved chain rows', async () => {
      const qb = {
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockImplementation(async () => [
          {
            noticeNum: 2219775,
            subject: '테스트 법률안',
            proposerCategory: '의원',
            committee: '법사위',
            assemblyLink: 'https://example.com/nsm/2219775',
            contentId: 'PRC_TEST_2219775',
            contentBillNumber: '2219775',
            attachmentPdfFile: '',
            attachmentHwpFile: '',
          },
        ]),
      };

      const repositoryMock = {
        ...createRepositoryMock(),
        createQueryBuilder: jest.fn().mockReturnValue(qb),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getProposalReasonRetryCandidates(10);

      expect(repositoryMock.createQueryBuilder).toHaveBeenCalledWith('na');
      expect(qb.where).toHaveBeenCalledWith('na.lifecycle_status = :status', {
        status: 'active',
      });
      const notExistsCall = (qb.andWhere as jest.Mock).mock.calls.find(
        (call) =>
          typeof call[0] === 'string' &&
          (call[0] as string).includes('NOT EXISTS'),
      );
      expect(notExistsCall).toBeDefined();
      expect(notExistsCall?.[1]).toEqual({
        proposalReasonFieldPath: 'proposalReason',
      });

      const lifecycleNotExistsCall = (qb.andWhere as jest.Mock).mock.calls.find(
        (call) =>
          typeof call[0] === 'string' &&
          (call[0] as string).includes('lifecycleStatusFieldPath'),
      );
      expect(lifecycleNotExistsCall).toBeDefined();
      expect(lifecycleNotExistsCall?.[1]).toEqual({
        lifecycleStatusFieldPath: 'lifecycleStatus',
        sourceDeletedLifecycle: 'source_deleted',
      });

      // Page order is attempt history, not notice number: a row that keeps
      // failing falls behind the rows that have been tried less often, so the
      // candidate cursor cannot pin on an unrecoverable head.
      expect(qb.orderBy).toHaveBeenCalledWith(
        'na.proposalReasonRetryCount',
        'ASC',
      );
      expect(qb.addOrderBy).toHaveBeenNthCalledWith(
        1,
        'na.proposalReasonRetriedAt',
        'ASC',
      );
      expect(qb.addOrderBy).toHaveBeenNthCalledWith(2, 'na.noticeNum', 'ASC');

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        billNo: '2219775',
        notice: {
          num: 2219775,
          subject: '테스트 법률안',
          contentId: 'PRC_TEST_2219775',
          aiSummaryStatus: 'not_supported',
        },
      });
    });
  });

  describe('upsert diff false-removal protections', () => {
    it('does not emit removed changes when content fetch fails and existing tracked values are still valid', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219801,
          contentId: 'PRC_2219801',
          subject: '기존 법률안',
          proposerCategory: '정부',
          committee: '정무위원회',
          proposalReason: '기존 제안이유',
          contentBillNumber: '220001',
          contentProposer: '홍길동',
          contentProposalDate: '2026-01-01',
          contentCommittee: '정무위원회',
          contentReferralDate: '2026-01-02',
          contentNoticePeriod: '2026-01-03~2026-02-02',
          contentProposalSession: '제420회',
          isDone: true,
        }),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2219801,
          subject: '기존 법률안',
          proposerCategory: '정부',
          committee: '정무위원회',
          link: 'https://example.com/2219801',
          contentId: 'PRC_2219801',
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          // Simulate empty/missing values as in fetch failure
          proposalReason: '',
          billNumber: undefined,
          proposer: undefined,
          proposalDate: undefined,
          committee: undefined,
          referralDate: undefined,
          noticePeriod: undefined,
          proposalSession: undefined,
          isDone: undefined,
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
      expect(repositoryMock.save).not.toHaveBeenCalled();
    });

    it('uses chain-head fallback for missing incoming fields to avoid PAL->NSM rollback diffs', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219804,
          subject: '체인 기준 보정 테스트',
          proposalReason: 'stale nsm proposalReason',
          contentBillNumber: 'NSM-OLD-001',
          contentProposer: '기존 제안자',
          contentProposalDate: '2025-01-01',
          contentCommittee: '기존 위원회',
          contentReferralDate: '2025-01-02',
          contentNoticePeriod: '2025-01-03~2025-02-02',
          contentProposalSession: '제419회',
          contentId: 'PRC_2219804',
        }),
      );

      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 1,
          details: [
            {
              fieldPath: 'proposalReason',
              afterValue: 'latest pal proposalReason',
            },
            {
              fieldPath: 'billNumber',
              afterValue: 'PAL-NEW-777',
            },
            {
              fieldPath: 'proposer',
              afterValue: '최신 제안자',
            },
            {
              fieldPath: 'proposalDate',
              afterValue: '2026-07-01',
            },
            {
              fieldPath: 'contentCommittee',
              afterValue: '최신 위원회',
            },
            {
              fieldPath: 'referralDate',
              afterValue: '2026-07-02',
            },
            {
              fieldPath: 'noticePeriod',
              afterValue: '2026-07-03~2026-08-02',
            },
            {
              fieldPath: 'proposalSession',
              afterValue: '제420회',
            },
            {
              fieldPath: 'isDone',
              afterValue: 'false',
            },
          ],
        },
      ]);

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2219804,
          subject: '체인 기준 보정 테스트',
          proposerCategory: '정부',
          committee: '정무위원회',
          link: 'https://example.com/2219804',
          contentId: 'PRC_2219804',
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          proposalReason: '',
          billNumber: undefined,
          proposer: undefined,
          proposalDate: undefined,
          committee: undefined,
          referralDate: undefined,
          noticePeriod: undefined,
          proposalSession: undefined,
          isDone: undefined,
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
      expect(repositoryMock.save).not.toHaveBeenCalled();
    });

    it('does not let an NSM recrawl downgrade PAL-enriched identity, committees, or proposalReason', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2220590,
          contentId: null,
          committee: '산업통상부',
          contentCommittee: '산업통상부',
          proposalReason: 'NSM 제안이유',
        }),
      );
      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 2,
          details: [
            {
              fieldPath: 'contentId',
              afterValue: 'PRC_N2V6U0U7S2T9R1S7O5M9N2L7M7K1S3',
            },
            {
              fieldPath: 'committee',
              afterValue: '산업통상자원중소벤처기업위원회',
            },
            {
              fieldPath: 'contentCommittee',
              afterValue: '산업통상자원중소벤처기업위원회',
            },
            {
              fieldPath: 'proposalReason',
              afterValue: 'PAL 제안이유',
            },
          ],
        },
      ]);

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2220590,
          subject: '반도체산업 경쟁력 강화법',
          proposerCategory: '의원',
          committee: '산업통상부',
          link: 'https://opinion.lawmaking.go.kr/2220590',
          contentId: null,
          attachments: { pdfFile: null, hwpFile: null },
        },
        {
          proposalReason: 'NSM 제안이유',
          committee: '산업통상부',
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
      expect(repositoryMock.save).not.toHaveBeenCalled();
    });

    it('uses chain-head baseline to avoid stale-row re-emission', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219802,
          proposalReason: 'stale row value',
          contentId: 'PRC_2219802',
        }),
      );

      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 1,
          details: [
            {
              fieldPath: 'proposalReason',
              afterValue: 'chain head value',
            },
          ],
        },
      ]);

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2219802,
          subject: '테스트 법률안',
          proposerCategory: '정부',
          committee: '정무위원회',
          link: 'https://example.com/2219802',
          contentId: 'PRC_2219802',
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          proposalReason: 'chain head value',
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
    });

    it('restores a previously removed field when a later crawl provides the value again', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219803,
          subject: '복구 테스트 법률안',
          proposalReason: 'legacy db value',
          contentId: 'PRC_2219803',
        }),
      );

      // Assume the chain head is already contaminated with removed state (null)
      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 1,
          details: [
            {
              fieldPath: 'proposalReason',
              afterValue: null,
            },
          ],
        },
      ]);

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2219803,
          subject: '복구 테스트 법률안',
          proposerCategory: '정부',
          committee: '정무위원회',
          link: 'https://example.com/2219803',
          contentId: 'PRC_2219803',
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          proposalReason: '정상 제안이유 복구값',
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).toHaveBeenCalledTimes(1);

      const callArg = (
        changeTrackingService.appendChangeEventWithDetails as jest.Mock
      ).mock.calls[0][0] as {
        details: Array<{
          fieldPath: string;
          changeType: string;
          beforeValue: string | null;
          afterValue: string | null;
        }>;
      };

      const proposalReasonDetail = callArg.details.find(
        (detail) => detail.fieldPath === 'proposalReason',
      );

      expect(proposalReasonDetail).toBeDefined();
      expect(proposalReasonDetail?.changeType).toBe('added');
      expect(proposalReasonDetail?.beforeValue).toBeNull();
      expect(proposalReasonDetail?.afterValue).toBe('정상 제안이유 복구값');
    });

    it('normalizes incomplete committee tokens before diff to avoid false updates', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219805,
          subject: '소관위 보정 테스트',
          committee: '정무위원회',
          contentCommittee: '정무위원회',
          contentId: 'PRC_2219805',
        }),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2219805,
          subject: '소관위 보정 테스트',
          proposerCategory: '정부',
          committee: '정무위',
          link: 'https://example.com/2219805',
          contentId: 'PRC_2219805',
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          proposalReason: '테스트 제안이유',
          committee: '정무위',
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
      expect(repositoryMock.save).not.toHaveBeenCalled();
    });

    it('canonicalizes PAL/NSM format drift for subject/proposalDate/proposalSession to avoid startup oscillation events', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219159,
          subject:
            '이러닝(전자학습)산업 발전 및 이러닝 활용 촉진에 관한 법률 전부개정법률안',
          committee: '산업통상부',
          proposalReason: '제안이유',
          contentProposalDate: '2026. 6. 10.',
          contentProposalSession: '제436회 국회(임시회)',
          contentId: null,
        }),
      );

      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 1,
          details: [
            {
              fieldPath: 'subject',
              afterValue:
                '이러닝(전자학습)산업 발전 및 이러닝 활용 촉진에 관한 법률 전부개정법률안 (정진욱의원 등 15인)',
            },
            {
              fieldPath: 'proposalDate',
              afterValue: '2026-06-10',
            },
            {
              fieldPath: 'proposalSession',
              afterValue: '제22대(2024~2028) 제436회',
            },
          ],
        },
      ]);

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      await service.upsertNoticeArchive(
        {
          num: 2219159,
          subject:
            '이러닝(전자학습)산업 발전 및 이러닝 활용 촉진에 관한 법률 전부개정법률안',
          proposerCategory: '정부',
          committee: '산업통상부',
          link: 'https://example.com/2219159',
          contentId: null,
          attachments: { pdfFile: '', hwpFile: '' },
        },
        {
          proposalReason: '제안이유',
          proposalDate: '2026. 6. 10.',
          proposalSession: '제436회 국회(임시회)',
          sourceHtml: null,
          htmlSha256: null,
          httpMetadata: null,
        },
      );

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
    });
  });

  describe('getArchivedNullContentIdNums', () => {
    it('excludes DB-null rows that are already PAL-enriched in latest change chain', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<any[]>>()
          .mockResolvedValue([
            { noticeNum: 3101 },
            { noticeNum: 3102 },
            { noticeNum: 3103 },
          ]),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValues.mockResolvedValue(
        new Map<number, string | null>([
          [3101, null],
          [3102, 'PRC_3102'],
          [3103, '   '],
        ]),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getArchivedNullContentIdNums([
        3101, 3102, 3103, 9999,
      ]);

      expect(changeTrackingService.getLatestFieldValues).toHaveBeenCalledWith(
        [3101, 3102, 3103],
        'contentId',
      );
      expect(result).toEqual(new Set([3101, 3103]));
    });

    it('falls back to DB-null result when change-chain contentId lookup fails', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<any[]>>()
          .mockResolvedValue([{ noticeNum: 3201 }]),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValues.mockRejectedValue(
        new Error('chain read failed'),
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getArchivedNullContentIdNums([3201]);

      expect(result).toEqual(new Set([3201]));
      expect(changeTrackingService.getLatestFieldValues).toHaveBeenCalledWith(
        [3201],
        'contentId',
      );
    });
  });

  describe('reconcileStaleLifecycleStatuses', () => {
    it('returns 0 when no notice has ever had an invalidated event', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest.fn<(...args: any[]) => Promise<any[]>>(),
      };
      const changeTrackingService = createChangeTrackingServiceMock();

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.reconcileStaleLifecycleStatuses();

      expect(result).toBe(0);
      expect(repositoryMock.find).not.toHaveBeenCalled();
    });

    it('fixes a row whose column is still active despite a confirmed diffchain deletion', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<any[]>>()
          .mockResolvedValue([{ noticeNum: 2214911 }]),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getNoticeNumsWithInvalidatedEvent.mockResolvedValue(
        new Set([2214911]),
      );
      changeTrackingService.getLatestFieldAfterValue.mockImplementation(
        async (_noticeNum: number, fieldPath: string) =>
          fieldPath === 'lifecycleStatus'
            ? 'source_deleted'
            : '2026-08-31T16:12:54.000Z',
      );

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.reconcileStaleLifecycleStatuses();

      expect(result).toBe(1);
      expect(repositoryMock.update as jest.Mock).toHaveBeenCalledWith(
        { noticeNum: 2214911 },
        expect.objectContaining({ lifecycleStatus: 'source_deleted' }),
      );
    });

    it('leaves a row untouched when the diffchain does not confirm a terminal lifecycle status', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<any[]>>()
          .mockResolvedValue([{ noticeNum: 2200004 }]),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getNoticeNumsWithInvalidatedEvent.mockResolvedValue(
        new Set([2200004]),
      );
      changeTrackingService.getLatestFieldAfterValue.mockResolvedValue(null);

      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.reconcileStaleLifecycleStatuses();

      expect(result).toBe(0);
      expect(repositoryMock.update as jest.Mock).not.toHaveBeenCalled();
    });
  });

  describe('current diffchain read model', () => {
    it('overlays PAL chain-head fields onto archive list rows', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest.fn<(...args: any[]) => Promise<any[]>>().mockResolvedValue([
          buildRow({
            noticeNum: 2220590,
            contentId: null,
            committee: '산업통상부',
            proposalReason: 'NSM 제안이유',
          }),
        ]),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValuesForFields.mockResolvedValue(
        new Map([
          [
            2220590,
            new Map([
              ['contentId', 'PRC_2220590'],
              ['committee', '산업통상자원중소벤처기업위원회'],
              ['proposalReason', 'PAL 제안이유'],
            ]),
          ],
        ]),
      );
      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getArchiveNoticesByNoticeNums([2220590]);

      expect(result[0]).toMatchObject({
        num: 2220590,
        contentId: 'PRC_2220590',
        committee: '산업통상자원중소벤처기업위원회',
      });
    });

    it('serves the chain head on the default detail response instead of the stale snapshot', async () => {
      // LIKMS-era row archived by the broken capture path: the immutable
      // snapshot holds only the list fields, so every detail column is empty.
      const repositoryMock = {
        ...createRepositoryMock(),
        findOne: jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue(
          buildRow({
            noticeNum: 2220590,
            contentId: null,
            committee: '',
            proposalReason: '',
          }),
        ),
        query: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue([{ sourceHtmlSize: 6207, hasScreenshot: 1 }]),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getNoticeRevisionMetadata.mockResolvedValue({
        headRev: 7,
        hasLegacyGenesisBoundary: false,
        legacyGenesisBoundaryAt: null,
      });
      changeTrackingService.getLatestFieldValuesForFields.mockResolvedValue(
        new Map([
          [
            2220590,
            new Map<string, string | null>([
              ['billNumber', '2221891'],
              ['proposer', '송영길의원 등 11인'],
              ['proposalDate', '2026-10-14'],
              ['contentCommittee', '보건복지위원회'],
              ['referralDate', '2026-10-15'],
              ['noticePeriod', '2026-10-14 ~ 2026-10-28'],
              ['proposalSession', '제439회'],
            ]),
          ],
        ]),
      );
      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getArchivedNoticeDetailWithRevision(2220590);

      // The response advertises the head revision, so it must carry the head
      // revision's values rather than the previous revision's empty snapshot.
      expect(result.revision).toMatchObject({
        requestedRev: null,
        resolvedRev: 7,
        headRev: 7,
        isHistorical: false,
      });
      expect(result.detail.originalContent).toMatchObject({
        billNumber: '2221891',
        proposer: '송영길의원 등 11인',
        proposalDate: '2026-10-14',
        committee: '보건복지위원회',
        referralDate: '2026-10-15',
        noticePeriod: '2026-10-14 ~ 2026-10-28',
        proposalSession: '제439회',
      });
    });

    // The PAL HTML fallback selectors only describe the PAL notice page. Its
    // `<td>` positions hold unrelated text on the NSM/LIKMS portal pages that
    // LIKMS-sourced rows archive, so the fallback must not parse them.
    const likmsDetailHtml =
      '<html><body><table><tbody><tr>' +
      '<td>2221897</td><td>강승규의원 등 29인</td><td>2026-10-14</td>' +
      '<td>제안회기 제22대(2024~2028)제439회</td><td>문서</td>' +
      '</tr></tbody></table></body></html>';

    const buildDetailResponse = async (params: {
      httpMetadataJson: string;
      sourceHtml: string;
    }): Promise<any> => {
      const repositoryMock = {
        ...createRepositoryMock(),
        findOne: jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue(
          buildRow({
            noticeNum: 2220591,
            contentId: null,
            committee: '',
            proposalReason: '',
            integrityVerifiedAt: new Date('2026-04-17T00:00:03.000Z'),
            integrityCheckPassed: true,
            httpMetadataJson: params.httpMetadataJson,
            sourceHtml: params.sourceHtml,
          }),
        ),
        query: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue([{ sourceHtmlSize: 512, hasScreenshot: 0 }]),
      };
      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const detail = await service.getArchivedNoticeDetail(2220591);
      return detail;
    };

    it('does not read detail fields out of a non-PAL archived page', async () => {
      const detail = await buildDetailResponse({
        httpMetadataJson: JSON.stringify({
          requestUrl:
            'https://likms.assembly.go.kr/bill/bi/billDetailPage.do?billId=PRC_X',
          responseUrl:
            'https://likms.assembly.go.kr/bill/bi/billDetailPage.do?billId=PRC_X&currMenuNo=2600044',
        }),
        sourceHtml: likmsDetailHtml,
      });

      expect(detail.originalContent).toMatchObject({
        billNumber: null,
        proposer: null,
        proposalDate: null,
        committee: null,
        referralDate: null,
      });
    });

    it('still reads detail fields out of a PAL archived page', async () => {
      const palHtml = likmsDetailHtml.replace(
        '<td>제안회기 제22대(2024~2028)제439회</td><td>문서</td>',
        '<td>보건복지위원회</td><td>2026-10-15</td>',
      );
      const detail = await buildDetailResponse({
        httpMetadataJson: JSON.stringify({
          requestUrl:
            'https://pal.assembly.go.kr/napal/lgsltpa/lgsltpaOngoing/view.do?lgsltPaId=ARC_TEST',
        }),
        sourceHtml: palHtml,
      });

      expect(detail.originalContent).toMatchObject({
        billNumber: '2221897',
        proposer: '강승규의원 등 29인',
        proposalDate: '2026-10-14',
        committee: '보건복지위원회',
        referralDate: '2026-10-15',
      });
    });

    it('matches proposal reasons through the FTS index for every archive search', () => {
      // No opt-in flag: `제안이유` is part of a keyword search, matched via FTS
      // (the LIKE predicates stay for substring matching on the short columns).
      const qb = {
        andWhere: jest.fn<SelectQueryBuilder<NoticeArchive>['andWhere']>(),
      };

      applyArchiveSearchFilters(qb, {
        search: 'PAL 제안이유',
      });

      const brackets = qb.andWhere.mock.calls[0][0] as {
        whereFactory: (query: any) => void;
      };
      const nested = {
        where: jest.fn().mockReturnThis(),
        orWhere: jest.fn().mockReturnThis(),
      };
      brackets.whereFactory(nested);

      const predicates = [
        ...nested.where.mock.calls,
        ...nested.orWhere.mock.calls,
      ].map((call) => String(call[0]));
      expect(predicates).toHaveLength(4);
      expect(predicates[0]).toBe('archive.subject LIKE :search');
      expect(predicates[1]).toBe('archive.committee LIKE :search');
      expect(predicates[2]).toBe('archive.contentProposer LIKE :search');
      expect(predicates[3]).toContain('notice_archives_fts MATCH :ftsQuery');
      expect(nested.orWhere.mock.calls[2][1]).toEqual({
        ftsQuery: '"PAL"* AND "제안이유"*',
      });
    });

    it('falls back to a proposalReason LIKE scan when no term is indexable', () => {
      const qb = {
        andWhere: jest.fn<SelectQueryBuilder<NoticeArchive>['andWhere']>(),
      };

      // Punctuation-only query: buildFtsMatchQuery yields no terms, so the FTS
      // MATCH predicate would throw; the LIKE predicate keeps the search valid.
      applyArchiveSearchFilters(qb, { search: '!!!' });

      const brackets = qb.andWhere.mock.calls[0][0] as {
        whereFactory: (query: any) => void;
      };
      const nested = {
        where: jest.fn().mockReturnThis(),
        orWhere: jest.fn().mockReturnThis(),
      };
      brackets.whereFactory(nested);

      const predicates = [
        ...nested.where.mock.calls,
        ...nested.orWhere.mock.calls,
      ].map((call) => String(call[0]));
      expect(predicates).toHaveLength(4);
      expect(predicates[3]).toBe('archive.proposalReason LIKE :search');
    });

    it('overlays PAL chain-head fields when rebuilding the restart cache', async () => {
      const qb = {
        innerJoin: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getRawMany: jest
          .fn<(...args: any[]) => Promise<any[]>>()
          .mockResolvedValue([
            {
              noticeNum: 2220590,
              subject: '반도체 법안',
              proposerCategory: '의원',
              committee: '산업통상부',
              assemblyLink: 'https://opinion.lawmaking.go.kr/2220590',
              contentId: null,
              proposalReason: 'NSM 제안이유',
              attachmentPdfFile: '',
              attachmentHwpFile: '',
            },
          ]),
      };
      const repositoryMock = {
        ...createRepositoryMock(),
        createQueryBuilder: jest.fn().mockReturnValue(qb),
      };
      const summaryStateRepository = createSummaryStateRepositoryMock();
      summaryStateRepository.find.mockResolvedValue([
        {
          noticeNum: 2220590,
          isDone: false,
          aiSummary: null,
          aiSummaryStatus: 'not_requested',
        },
      ]);
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValuesForFields.mockResolvedValue(
        new Map([
          [
            2220590,
            new Map([
              ['contentId', 'PRC_2220590'],
              ['committee', '산업통상자원중소벤처기업위원회'],
              ['proposalReason', 'PAL 제안이유'],
            ]),
          ],
        ]),
      );
      const service = new NoticeArchiveService(
        repositoryMock as any,
        summaryStateRepository as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getRecentNoticesForCache(100);

      expect(result[0]).toMatchObject({
        num: 2220590,
        contentId: 'PRC_2220590',
        committee: '산업통상자원중소벤처기업위원회',
        proposalReason: 'PAL 제안이유',
      });
    });
  });

  describe('invalidated isDone promotion', () => {
    it('promotes source_deleted invalidation to isDone=true in summary state', async () => {
      const repositoryMock = createRepositoryMock();
      const summaryStateRepositoryMock = createSummaryStateRepositoryMock();
      const changeTrackingService = createChangeTrackingServiceMock();
      const service = new NoticeArchiveService(
        repositoryMock as any,
        summaryStateRepositoryMock as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219901,
          subject: '삭제 감지 테스트 법률안',
          isDone: false,
          lifecycleStatus: 'active',
          sourceDeletedAt: null,
        }),
      );
      summaryStateRepositoryMock.find.mockResolvedValue([
        { noticeNum: 2219901, isDone: false },
      ]);
      // persistSummaryState now uses update-first-then-insert, so we mock
      // update to return affected=1 (row exists) and provide the existing
      // summary state via findOne for the caller's own read.
      summaryStateRepositoryMock.update.mockResolvedValueOnce({ affected: 1 });
      summaryStateRepositoryMock.findOne.mockResolvedValueOnce({
        isDone: false,
        aiSummary: '기존 요약',
        aiSummaryStatus: 'ready',
      });

      await service.appendSourceDeletedEventByNoticeNum(2219901);

      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          noticeNum: 2219901,
          eventType: CHANGE_EVENT_TYPE.INVALIDATED,
        }),
      );
      expect(summaryStateRepositoryMock.update).toHaveBeenCalledWith(
        { noticeNum: 2219901 },
        expect.objectContaining({
          isDone: true,
          aiSummary: '기존 요약',
          aiSummaryStatus: 'ready',
        }),
      );
    });

    it('creates default done summary state when source_deleted invalidation has no summary row', async () => {
      const repositoryMock = createRepositoryMock();
      const summaryStateRepositoryMock = createSummaryStateRepositoryMock();
      const changeTrackingService = createChangeTrackingServiceMock();
      const service = new NoticeArchiveService(
        repositoryMock as any,
        summaryStateRepositoryMock as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      repositoryMock.findOne.mockResolvedValue(
        buildRow({
          noticeNum: 2219902,
          subject: '삭제 감지 기본 상태 테스트',
          isDone: false,
          lifecycleStatus: 'active',
        }),
      );
      summaryStateRepositoryMock.find.mockResolvedValue([
        { noticeNum: 2219902, isDone: false },
      ]);
      // persistSummaryState uses update-first-then-insert: update returns
      // affected=0 so it falls through to insert.
      summaryStateRepositoryMock.update.mockResolvedValueOnce({ affected: 0 });

      await service.appendSourceDeletedEventByNoticeNum(2219902);

      expect(summaryStateRepositoryMock.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          noticeNum: 2219902,
          isDone: true,
          aiSummary: null,
          aiSummaryStatus: 'not_requested',
        }),
      );
    });
  });

  describe('isDone sync diff baseline protections', () => {
    it('markNoticesDoneByNums appends only isDone change even when tracked row is stale', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<NoticeArchive[]>>()
          .mockResolvedValue([
            buildRow({
              noticeNum: 2219951,
              subject: 'isDone 동기화 테스트',
              proposalReason: 'stale nsm value',
              isDone: false,
            }),
          ]),
      };
      const summaryStateRepositoryMock = createSummaryStateRepositoryMock();
      summaryStateRepositoryMock.find
        .mockResolvedValueOnce([{ noticeNum: 2219951 }])
        .mockResolvedValueOnce([{ noticeNum: 2219951, isDone: false }]);
      summaryStateRepositoryMock.update.mockResolvedValue({ affected: 1 });

      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 2,
          details: [
            {
              fieldPath: 'proposalReason',
              afterValue: 'latest pal value',
            },
            {
              fieldPath: 'isDone',
              afterValue: 'false',
            },
          ],
        },
      ]);

      const service = new NoticeArchiveService(
        repositoryMock as any,
        summaryStateRepositoryMock as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const affected = await service.markNoticesDoneByNums([2219951]);

      expect(affected).toBe(1);
      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).toHaveBeenCalledTimes(1);

      const eventArg = (
        changeTrackingService.appendChangeEventWithDetails as jest.Mock
      ).mock.calls[0][0] as {
        details: Array<{
          fieldPath: string;
          beforeValue: string | null;
          afterValue: string | null;
        }>;
      };

      expect(eventArg.details).toHaveLength(1);
      expect(eventArg.details[0]).toMatchObject({
        fieldPath: 'isDone',
        beforeValue: 'false',
        afterValue: 'true',
      });
    });

    it('revertNoticesDoneByNums appends only isDone change even when tracked row is stale', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<NoticeArchive[]>>()
          .mockResolvedValue([
            buildRow({
              noticeNum: 2219952,
              subject: 'isDone 되돌리기 테스트',
              proposalReason: 'stale nsm value',
              isDone: true,
            }),
          ]),
      };
      const summaryStateRepositoryMock = createSummaryStateRepositoryMock();
      summaryStateRepositoryMock.find
        .mockResolvedValueOnce([{ noticeNum: 2219952 }])
        .mockResolvedValueOnce([{ noticeNum: 2219952, isDone: true }]);
      summaryStateRepositoryMock.update.mockResolvedValue({ affected: 1 });

      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 3,
          details: [
            {
              fieldPath: 'proposalReason',
              afterValue: 'latest pal value',
            },
            {
              fieldPath: 'isDone',
              afterValue: 'true',
            },
          ],
        },
      ]);

      const service = new NoticeArchiveService(
        repositoryMock as any,
        summaryStateRepositoryMock as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const affected = await service.revertNoticesDoneByNums([2219952]);

      expect(affected).toBe(1);
      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).toHaveBeenCalledTimes(1);

      const eventArg = (
        changeTrackingService.appendChangeEventWithDetails as jest.Mock
      ).mock.calls[0][0] as {
        details: Array<{
          fieldPath: string;
          beforeValue: string | null;
          afterValue: string | null;
        }>;
      };

      expect(eventArg.details).toHaveLength(1);
      expect(eventArg.details[0]).toMatchObject({
        fieldPath: 'isDone',
        beforeValue: 'true',
        afterValue: 'false',
      });
    });
  });

  describe('legacy isDone handling', () => {
    const buildLegacyService = (
      repositoryMock: any,
      summaryStateRepositoryMock: any,
      changeTrackingService: any,
    ) =>
      new NoticeArchiveService(
        repositoryMock as any,
        summaryStateRepositoryMock as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

    it('countLegacyNotDoneNotices counts active rows below the assembly floor', async () => {
      const summaryStateRepositoryMock = createSummaryStateRepositoryMock();
      summaryStateRepositoryMock.count.mockResolvedValue(33);
      const service = buildLegacyService(
        createRepositoryMock(),
        summaryStateRepositoryMock,
        createChangeTrackingServiceMock(),
      );

      const count = await service.countLegacyNotDoneNotices();

      expect(count).toBe(33);
      const where = (
        (summaryStateRepositoryMock.count as jest.Mock).mock.calls[0][0] as {
          where: {
            isDone: boolean;
            noticeNum?: { type: string; value: unknown };
          };
        }
      ).where;
      expect(where.isDone).toBe(false);
      expect(where.noticeNum?.type).toBe('lessThan');
      expect(where.noticeNum?.value).toBe(
        APP_CONSTANTS.ARCHIVE_SYNC.BACKFILL_MIN_NOTICE_NUM,
      );
    });

    it('markLegacyNoticesDone flips legacy rows through the done path with diff events', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<NoticeArchive[]>>()
          .mockResolvedValue([
            buildRow({
              noticeNum: 21076,
              subject: 'legacy bill fixture',
              proposalReason: 'stale nsm value',
              isDone: false,
            }),
          ]),
      };
      const summaryStateRepositoryMock = createSummaryStateRepositoryMock();
      summaryStateRepositoryMock.find
        .mockResolvedValueOnce([{ noticeNum: 21076 }])
        .mockResolvedValueOnce([{ noticeNum: 21076 }])
        .mockResolvedValueOnce([{ noticeNum: 21076, isDone: false }]);
      summaryStateRepositoryMock.update.mockResolvedValue({ affected: 1 });

      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getNoticeChangeTimeline.mockResolvedValue([
        {
          eventHeight: 2,
          details: [
            {
              fieldPath: 'isDone',
              afterValue: 'false',
            },
          ],
        },
      ]);
      const service = buildLegacyService(
        repositoryMock,
        summaryStateRepositoryMock,
        changeTrackingService,
      );

      const affected = await service.markLegacyNoticesDone();

      expect(affected).toBe(1);
      expect(summaryStateRepositoryMock.update).toHaveBeenCalledWith(
        expect.objectContaining({ isDone: false }),
        { isDone: true },
      );
      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).toHaveBeenCalledTimes(1);
    });

    it('markLegacyNoticesDone touches nothing when no legacy row is still active', async () => {
      const summaryStateRepositoryMock = createSummaryStateRepositoryMock();
      summaryStateRepositoryMock.find.mockResolvedValue([]);
      const changeTrackingService = createChangeTrackingServiceMock();
      const service = buildLegacyService(
        createRepositoryMock(),
        summaryStateRepositoryMock,
        changeTrackingService,
      );

      const affected = await service.markLegacyNoticesDone();

      expect(affected).toBe(0);
      expect(summaryStateRepositoryMock.update).not.toHaveBeenCalled();
      expect(
        changeTrackingService.appendChangeEventWithDetails,
      ).not.toHaveBeenCalled();
    });
  });

  describe('content proposal date lookup', () => {
    const buildDateService = (repositoryMock: any) =>
      new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

    it('returns trimmed proposal dates keyed by notice num', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest.fn(async () => [
          { noticeNum: 2220590, contentProposalDate: '2026-01-16' },
          { noticeNum: 2220591, contentProposalDate: '   ' },
          { noticeNum: 2220592, contentProposalDate: null },
        ]),
      };
      const service = buildDateService(repositoryMock);

      const result = await service.getContentProposalDateByNoticeNums([
        2220590, 2220591, 2220592,
      ]);

      expect(result).toEqual(new Map([[2220590, '2026-01-16']]));
    });

    it('returns an empty map without querying for empty input', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest.fn(async () => []),
      };
      const service = buildDateService(repositoryMock);

      const result = await service.getContentProposalDateByNoticeNums([]);

      expect(result).toEqual(new Map());
      expect(repositoryMock.find).not.toHaveBeenCalled();
    });

    it('overlays the diffchain head value when the snapshot column is null', async () => {
      // Production replay: NSM recovery writes proposalDate to the change
      // event only, so the column stays null while the chain head holds
      // `2026-09-16`.
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest.fn(async () => [
          { noticeNum: 2221393, contentProposalDate: null },
        ]),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValuesForFields.mockResolvedValue(
        new Map([[2221393, new Map([['proposalDate', '2026-09-16']])]]),
      );
      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getContentProposalDateByNoticeNums([
        2221393,
      ]);

      expect(result).toEqual(new Map([[2221393, '2026-09-16']]));
    });
  });

  describe('snapshot artifact one-time fill', () => {
    const createIntegrityStateRepositoryMock = () => ({
      findOne: jest
        .fn<(...args: any[]) => Promise<any>>()
        .mockResolvedValue(null),
      update: jest
        .fn<(...args: any[]) => Promise<any>>()
        .mockResolvedValue({ affected: 1 }),
      insert: jest
        .fn<(...args: any[]) => Promise<any>>()
        .mockResolvedValue(undefined),
    });

    const buildService = (
      repositoryMock: any,
      integrityStateRepositoryMock?: any,
    ) =>
      new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        integrityStateRepositoryMock as any,
      );

    const notice = {
      num: 2220565,
      subject: '무결성 결손 테스트',
      proposerCategory: '의원',
      committee: '법사위',
      link: 'https://example.com/2220565',
      contentId: null,
      attachments: { pdfFile: '', hwpFile: '' },
    };

    it('fills NULL html/http/screenshot columns exactly once with IS NULL guards', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };

      const service = buildService(repositoryMock);

      const result = await service.fillMissingSnapshotArtifacts(2220565, {
        sourceHtml: '<html>fresh</html>',
        htmlSha256: null,
        httpMetadata: {
          requestUrl: 'https://example.com/2220565',
          fetchedAt: '2026-08-13T00:00:00.000Z',
          statusCode: 200,
        },
        screenshotBlob: Buffer.from([1, 2, 3]),
        screenshotFormat: 'jpeg',
      });

      expect(result).toEqual({
        html: true,
        httpMetadata: true,
        screenshot: true,
      });
      expect(repositoryMock.update).toHaveBeenCalledTimes(3);

      const criteriaKeys = repositoryMock.update.mock.calls.map((call: any[]) =>
        Object.keys(call[0] as Record<string, unknown>).sort(),
      );
      expect(criteriaKeys).toEqual([
        ['noticeNum', 'sourceHtml'],
        ['httpMetadataJson', 'noticeNum'],
        ['noticeNum', 'screenshotBlob'],
      ]);

      // sha256 is derived when the caller omits it so stored hash always matches html.
      expect(repositoryMock.update.mock.calls[0][1]).toMatchObject({
        sourceHtml: '<html>fresh</html>',
        sourceHtmlSha256: computeSha256('<html>fresh</html>'),
      });
    });

    it('reports no fill when the columns are already populated', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 0 }),
      };
      const integrityStateRepositoryMock = createIntegrityStateRepositoryMock();

      const service = buildService(
        repositoryMock,
        integrityStateRepositoryMock,
      );

      const result = await service.fillMissingSnapshotArtifacts(2220565, {
        sourceHtml: '<html>later capture</html>',
        htmlSha256: 'deadbeef',
      });

      expect(result.html).toBe(false);
      expect(integrityStateRepositoryMock.update).not.toHaveBeenCalled();
    });

    it('skips writes for blank html, blank sha and empty screenshot payloads', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };

      const service = buildService(repositoryMock);

      const result = await service.fillMissingSnapshotArtifacts(2220565, {
        sourceHtml: '   ',
        htmlSha256: '',
        httpMetadata: null,
        screenshotBlob: Buffer.alloc(0),
        screenshotFormat: 'jpeg',
      });

      expect(result).toEqual({
        html: false,
        httpMetadata: false,
        screenshot: false,
      });
      expect(repositoryMock.update).not.toHaveBeenCalled();
    });

    it('resets a seeded integrity deficit to pending after html is filled', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };
      const integrityStateRepositoryMock = createIntegrityStateRepositoryMock();
      integrityStateRepositoryMock.findOne.mockResolvedValue({
        id: 42,
        latestResult: 'skipped',
      });

      const service = buildService(
        repositoryMock,
        integrityStateRepositoryMock,
      );

      await service.fillMissingSnapshotArtifacts(2220565, {
        sourceHtml: '<html>recovered</html>',
        htmlSha256: computeSha256('<html>recovered</html>'),
      });

      expect(integrityStateRepositoryMock.update).toHaveBeenCalledWith(
        { id: 42 },
        expect.objectContaining({
          latestResult: null,
          lastSkipReason: null,
          failureStreak: 0,
        }),
      );
    });

    it('does not reset a passed integrity state when artifacts are re-supplied', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };
      const integrityStateRepositoryMock = createIntegrityStateRepositoryMock();
      integrityStateRepositoryMock.findOne.mockResolvedValue({
        id: 7,
        latestResult: 'passed',
      });

      const service = buildService(
        repositoryMock,
        integrityStateRepositoryMock,
      );

      await service.fillMissingSnapshotArtifacts(2220565, {
        sourceHtml: '<html>recovered</html>',
      });

      expect(integrityStateRepositoryMock.update).not.toHaveBeenCalled();
    });

    it('keeps the fill non-fatal when the archive update throws', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockRejectedValue(new Error('SQLITE_BUSY')),
      };

      const service = buildService(repositoryMock);

      await expect(
        service.fillMissingSnapshotArtifacts(2220565, {
          sourceHtml: '<html>x</html>',
        }),
      ).resolves.toMatchObject({ html: false });
    });

    it('seeds an integrity deficit when a new row is archived without source html', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 0 }),
      };
      repositoryMock.findOne.mockResolvedValue(null);
      const integrityStateRepositoryMock = createIntegrityStateRepositoryMock();

      const service = buildService(
        repositoryMock,
        integrityStateRepositoryMock,
      );

      await service.upsertNoticeArchive(notice, {
        proposalReason: '캡처 실패 케이스',
        sourceHtml: null,
        htmlSha256: null,
        httpMetadata: null,
      });

      expect(integrityStateRepositoryMock.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          noticeNum: 2220565,
          latestResult: 'skipped',
          lastSkipReason: 'missing_source_or_hash',
        }),
      );
    });

    it('does not seed a deficit when a new row is archived with source html', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 0 }),
      };
      repositoryMock.findOne.mockResolvedValue(null);
      const integrityStateRepositoryMock = createIntegrityStateRepositoryMock();

      const service = buildService(
        repositoryMock,
        integrityStateRepositoryMock,
      );

      await service.upsertNoticeArchive(notice, {
        proposalReason: '정상 캡처',
        sourceHtml: '<html>ok</html>',
        htmlSha256: computeSha256('<html>ok</html>'),
        httpMetadata: null,
      });

      expect(integrityStateRepositoryMock.insert).not.toHaveBeenCalled();
      expect(integrityStateRepositoryMock.update).not.toHaveBeenCalled();
    });

    it('does not downgrade an already passed integrity state when seeding a deficit', async () => {
      const integrityStateRepositoryMock = createIntegrityStateRepositoryMock();
      integrityStateRepositoryMock.findOne.mockResolvedValue({
        id: 3,
        latestResult: 'passed',
        failureStreak: 0,
        lastPassedAt: new Date('2026-08-01T00:00:00.000Z'),
      });

      const service = buildService(
        createRepositoryMock(),
        integrityStateRepositoryMock,
      );

      await service.seedIntegrityDeficit(2220565);

      expect(integrityStateRepositoryMock.insert).not.toHaveBeenCalled();
      expect(integrityStateRepositoryMock.update).not.toHaveBeenCalled();
    });

    it('keeps failure streak and last pass time when re-seeding an existing deficit', async () => {
      const lastPassedAt = new Date('2026-07-01T00:00:00.000Z');
      const integrityStateRepositoryMock = createIntegrityStateRepositoryMock();
      integrityStateRepositoryMock.findOne.mockResolvedValue({
        id: 9,
        latestResult: 'skipped',
        failureStreak: 4,
        lastPassedAt,
      });

      const service = buildService(
        createRepositoryMock(),
        integrityStateRepositoryMock,
      );

      await service.seedIntegrityDeficit(2220565, 'capture_failed');

      expect(integrityStateRepositoryMock.insert).not.toHaveBeenCalled();
      expect(integrityStateRepositoryMock.update).toHaveBeenCalledWith(
        { id: 9 },
        expect.objectContaining({
          latestResult: 'skipped',
          lastSkipReason: 'capture_failed',
          failureStreak: 4,
          lastPassedAt,
        }),
      );
    });

    it('does not throw when no integrity state repository is configured', async () => {
      const service = buildService(createRepositoryMock());

      await expect(
        service.seedIntegrityDeficit(2220565),
      ).resolves.toBeUndefined();
    });

    it('never rewrites core snapshot columns of an existing row while filling artifacts', async () => {
      const existingRow = buildRow({ noticeNum: 2220565 });
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };
      repositoryMock.findOne.mockResolvedValue(existingRow);

      const service = buildService(repositoryMock);

      await service.upsertNoticeArchive(
        { ...notice, subject: '변조 시도' },
        {
          proposalReason: '변조 시도',
          sourceHtml: '<html>backfilled</html>',
          htmlSha256: computeSha256('<html>backfilled</html>'),
          httpMetadata: null,
        },
      );

      expect(repositoryMock.save).not.toHaveBeenCalled();

      const patchedColumns = repositoryMock.update.mock.calls.flatMap(
        (call: any[]) => Object.keys(call[1] as Record<string, unknown>),
      );
      expect(patchedColumns.sort()).toEqual(['sourceHtml', 'sourceHtmlSha256']);
    });

    it('treats empty html/sha from the proposalReason backfill path as no artifact write', async () => {
      const existingRow = buildRow({ noticeNum: 2220565 });
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };
      repositoryMock.findOne.mockResolvedValue(existingRow);

      const service = buildService(repositoryMock);

      await service.updateNsmHtmlAndDetail(2220565, {
        html: '',
        sha256: '',
        proposalReason: '제안이유 백필',
        httpMetadata: null,
      });

      expect(repositoryMock.update).not.toHaveBeenCalled();
    });

    it('updateScreenshot includes screenshotCaptureStatus captured in the patch', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };

      const service = buildService(repositoryMock);

      await service.updateScreenshot(2220565, Buffer.from([1, 2, 3]), 'jpeg');

      expect(repositoryMock.update).toHaveBeenCalledTimes(1);
      expect(repositoryMock.update.mock.calls[0][1]).toMatchObject({
        screenshotBlob: Buffer.from([1, 2, 3]),
        screenshotFormat: 'jpeg',
        screenshotCaptureStatus: 'captured',
      });
    });

    it('recordScreenshotCaptureFailure sets status failed and error message', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };

      const service = buildService(repositoryMock);

      await service.recordScreenshotCaptureFailure(
        2220565,
        'capture timed out after 30s',
      );

      expect(repositoryMock.update).toHaveBeenCalledTimes(1);
      expect(repositoryMock.update.mock.calls[0][1]).toEqual({
        screenshotCaptureStatus: 'failed',
        screenshotCaptureError: 'capture timed out after 30s',
      });
    });

    it('recordScreenshotCaptureFailure is idempotent when status is already set', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 0 }),
      };

      const service = buildService(repositoryMock);

      await service.recordScreenshotCaptureFailure(2220565, 'already failed');

      expect(repositoryMock.update).toHaveBeenCalledTimes(1);
      const criteria = repositoryMock.update.mock.calls[0][0];
      expect(criteria).toMatchObject({
        noticeNum: 2220565,
      });
    });

    it('recordScreenshotCaptureFailure preserves the original error when a second attempt is made', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 0 }),
      };

      const service = buildService(repositoryMock);

      // First failure
      await service.recordScreenshotCaptureFailure(
        2220565,
        'viewport exceeded limit',
      );
      // Second attempt with a different error
      await service.recordScreenshotCaptureFailure(
        2220565,
        'net::ERR_TIMED_OUT',
      );

      // The second call should NOT overwrite — the IsNull() guard prevents it
      expect(repositoryMock.update).toHaveBeenCalledTimes(2);
      const firstPatch = repositoryMock.update.mock.calls[0][1];
      const secondPatch = repositoryMock.update.mock.calls[1][1];
      expect(firstPatch).toMatchObject({
        screenshotCaptureStatus: 'failed',
        screenshotCaptureError: 'viewport exceeded limit',
      });
      // Second call still attempts to write but affected=0 (guard blocks)
      expect(secondPatch).toMatchObject({
        screenshotCaptureStatus: 'failed',
        screenshotCaptureError: 'net::ERR_TIMED_OUT',
      });
    });

    it('updateScreenshot does not overwrite a failed capture status', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };

      const service = buildService(repositoryMock);

      // Simulate: failure was recorded first (screenshotCaptureStatus='failed',
      // screenshotCaptureError='some error'), then a late screenshot arrives.
      // updateScreenshot -> fillMissingSnapshotArtifacts uses IsNull() guard on
      // screenshotBlob, so it should write the blob but NOT overwrite status.
      await service.updateScreenshot(2220565, Buffer.from([7, 8, 9]), 'jpeg');

      // The patch should contain screenshotBlob/format but NOT
      // screenshotCaptureStatus (fillMissingSnapshotArtifacts only writes
      // screenshotCaptureStatus when explicitly passed in artifacts)
      expect(repositoryMock.update).toHaveBeenCalledTimes(1);
      const patch = repositoryMock.update.mock.calls[0][1];
      expect(patch).toMatchObject({
        screenshotBlob: Buffer.from([7, 8, 9]),
        screenshotFormat: 'jpeg',
        screenshotCaptureStatus: 'captured',
      });
    });

    it('recordScreenshotCaptureFailure handles an empty error message', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };

      const service = buildService(repositoryMock);

      await service.recordScreenshotCaptureFailure(2220565, '');

      expect(repositoryMock.update).toHaveBeenCalledTimes(1);
      expect(repositoryMock.update.mock.calls[0][1]).toEqual({
        screenshotCaptureStatus: 'failed',
        screenshotCaptureError: '',
      });
    });

    it('fillMissingSnapshotArtifacts passes screenshotCaptureStatus through to the patch', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        update: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValue({ affected: 1 }),
      };

      const service = buildService(repositoryMock);

      const result = await service.fillMissingSnapshotArtifacts(2220565, {
        screenshotBlob: Buffer.from([4, 5, 6]),
        screenshotFormat: 'png',
        screenshotCaptureStatus: 'captured',
      });

      expect(result).toEqual({
        html: false,
        httpMetadata: false,
        screenshot: true,
      });
      expect(repositoryMock.update).toHaveBeenCalledTimes(1);
      expect(repositoryMock.update.mock.calls[0][1]).toMatchObject({
        screenshotCaptureStatus: 'captured',
        screenshotFormat: 'png',
      });
    });
  });

  describe('getNoticesWithMissingSnapshotArtifacts', () => {
    const buildService = (repositoryMock: any) =>
      new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

    it('selects only active rows with NULL source html, newest first', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValueOnce([
            {
              noticeNum: 2220565,
              assemblyLink: 'https://example.com/2220565',
            },
          ])
          .mockResolvedValueOnce([{ noticeNum: 2219999 }]),
      };

      const result =
        await buildService(
          repositoryMock,
        ).getNoticesWithMissingSnapshotArtifacts(50);

      expect(result.pal).toEqual([
        { num: 2220565, assemblyLink: 'https://example.com/2220565' },
      ]);
      expect(result.nsm).toEqual([{ num: 2219999 }]);

      for (const call of repositoryMock.find.mock.calls) {
        expect(call[0]).toMatchObject({
          where: expect.objectContaining({ lifecycleStatus: 'active' }),
          order: { noticeNum: 'DESC' },
          take: 50,
        });
      }
    });

    it('starts both halves at the current Assembly', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([]),
      };

      await buildService(repositoryMock).getNoticesWithMissingSnapshotArtifacts(
        10,
      );

      // An earlier Assembly's bills hold snapshots no live source can serve
      // again, so a re-capture attempt on them can only fail and log.
      const floors = repositoryMock.find.mock.calls.map(
        (call) =>
          (call[0] as { where: { noticeNum: FindOperator<number> } }).where
            .noticeNum,
      );
      expect(floors).toHaveLength(2);
      for (const floor of floors) {
        expect(floor.type).toBe('moreThanOrEqual');
        expect(floor.value).toBe(
          APP_CONSTANTS.ARCHIVE_SYNC.BACKFILL_MIN_NOTICE_NUM,
        );
      }
    });

    it('drops PAL rows without a usable assembly link', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValueOnce([
            { noticeNum: 1, assemblyLink: '   ' },
            { noticeNum: 2, assemblyLink: null },
            { noticeNum: 3, assemblyLink: 'https://example.com/3' },
          ])
          .mockResolvedValueOnce([]),
      };

      const result =
        await buildService(
          repositoryMock,
        ).getNoticesWithMissingSnapshotArtifacts(10);

      expect(result.pal).toEqual([
        { num: 3, assemblyLink: 'https://example.com/3' },
      ]);
    });

    it('excludes immutable NSM rows whose chain head is already PAL-enriched', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            { noticeNum: 2220590 },
            { noticeNum: 2220591 },
          ]),
      };
      const changeTrackingService = createChangeTrackingServiceMock();
      changeTrackingService.getLatestFieldValues.mockResolvedValue(
        new Map([
          [2220590, 'PRC_2220590'],
          [2220591, null],
        ]),
      );
      const service = new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        changeTrackingService as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

      const result = await service.getNoticesWithMissingSnapshotArtifacts(10);

      expect(changeTrackingService.getLatestFieldValues).toHaveBeenCalledWith(
        [2220590, 2220591],
        'contentId',
      );
      expect(result).toEqual({ pal: [], nsm: [{ num: 2220591 }] });
    });

    it('short-circuits a non-positive limit without touching the repository', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest.fn<(...args: any[]) => Promise<any>>(),
      };

      const result =
        await buildService(
          repositoryMock,
        ).getNoticesWithMissingSnapshotArtifacts(0);

      expect(result).toEqual({ pal: [], nsm: [] });
      expect(repositoryMock.find).not.toHaveBeenCalled();
    });
  });

  describe('screenshot backfill pools', () => {
    const buildService = (repositoryMock: any) =>
      new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

    it('starts the PAL and list-source screenshot scans at the current Assembly', async () => {
      const repositoryMock = {
        ...createRepositoryMock(),
        find: jest
          .fn<(...args: any[]) => Promise<any>>()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([]),
      };
      const service = buildService(repositoryMock);

      await service.getNoticesWithMissingScreenshots(50);
      await service.getNoticesWithMissingNsmScreenshots(50);

      // Neither pool may offer bills from an earlier Assembly: their sources
      // publish no page, so every capture can only fail and log.
      const floors = repositoryMock.find.mock.calls.map(
        (call) =>
          (call[0] as { where: { noticeNum: FindOperator<number> } }).where
            .noticeNum,
      );
      expect(floors).toHaveLength(2);
      for (const floor of floors) {
        expect(floor.type).toBe('moreThanOrEqual');
        expect(floor.value).toBe(
          APP_CONSTANTS.ARCHIVE_SYNC.BACKFILL_MIN_NOTICE_NUM,
        );
      }
    });
  });

  describe('markSourceDeletedByMissingNsmNums', () => {
    const buildService = (repositoryMock: any) =>
      new NoticeArchiveService(
        repositoryMock as any,
        createSummaryStateRepositoryMock() as any,
        createChangeTrackingServiceMock() as any,
        createDiscordBridgeMock() as any,
        createIntegrityCheckRepositoryMock() as any,
        createIntegrityStateRepositoryMock() as any,
      );

    afterEach(() => {
      delete process.env.CRAWLING_NSM_DELETION_DETECTION_ENABLED;
    });

    it('records list sightings but skips probing when deletion detection is disabled at runtime', async () => {
      process.env.CRAWLING_NSM_DELETION_DETECTION_ENABLED = 'false';
      const repositoryMock = createAbsenceRepositoryMock([]);
      const confirmDeletion = jest
        .fn<(billNo: string) => Promise<boolean>>()
        .mockResolvedValue(true);

      const markedCount = await buildService(
        repositoryMock,
      ).markSourceDeletedByMissingNsmNums(new Set([2219001]), confirmDeletion);

      expect(markedCount).toBe(0);
      expect(repositoryMock.find).not.toHaveBeenCalled();
      expect(confirmDeletion).not.toHaveBeenCalled();
      // The sighting is still recorded: re-enabling detection has to resume with
      // "disappeared while it was off", not with the whole archive as never-seen.
      expect(repositoryMock.update).toHaveBeenCalledWith(
        expect.objectContaining({ noticeNum: expect.anything() }),
        { nsmLastSeenInListAt: expect.any(Date) },
      );
    });

    it('runs list reconciliation normally when deletion detection is enabled', async () => {
      process.env.CRAWLING_NSM_DELETION_DETECTION_ENABLED = 'true';
      const repositoryMock = createAbsenceRepositoryMock([
        {
          noticeNum: 2219002,
          contentBillNumber: '2219002',
        },
      ]);
      const confirmDeletion = jest
        .fn<(billNo: string) => Promise<any>>()
        .mockResolvedValue('alive');

      const markedCount = await buildService(
        repositoryMock,
      ).markSourceDeletedByMissingNsmNums(new Set([2219001]), confirmDeletion);

      expect(markedCount).toBe(0);
      expect(repositoryMock.find).toHaveBeenCalled();
      expect(confirmDeletion).toHaveBeenCalledWith('2219002');
    });

    it('records the investigation so the same absence is not re-probed every cycle', async () => {
      const repositoryMock = createAbsenceRepositoryMock(buildMissingRows(1));
      const confirmDeletion = jest
        .fn<(billNo: string) => Promise<any>>()
        .mockResolvedValue('alive');

      await buildService(repositoryMock).markSourceDeletedByMissingNsmNums(
        new Set([2219001]),
        confirmDeletion,
      );

      const probedStamps = getUpdateCalls(repositoryMock).filter(
        ([, partial]) => partial?.nsmListAbsenceProbedAt instanceof Date,
      );
      expect(probedStamps).toHaveLength(1);
      expect(probedStamps[0][0]).toEqual({ noticeNum: 2219100 });
    });

    const buildMissingRows = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        noticeNum: 2219100 + index,
        subject: 'list-absence candidate',
        contentBillNumber: String(2219100 + index),
      }));

    /**
     * List-absence candidates arrive as two grouped `find` calls: rows that
     * newly disappeared from the list (filtered with `LessThan(scannedAt)`) and
     * rows no scan has returned since the tracking columns were added
     * (`IsNull()`). The mock answers per group and honours `take`, so these
     * tests exercise the cap/priority the service pushes into the query.
     */
    const createAbsenceRepositoryMock = (
      disappeared: Array<{
        noticeNum: number;
        contentBillNumber: string | null;
      }>,
      neverSeen: Array<{
        noticeNum: number;
        contentBillNumber: string | null;
      }> = [],
    ) => {
      const find = jest.fn(async (options: any) => {
        const operatorType = (
          options?.where?.nsmLastSeenInListAt as { type?: string } | undefined
        )?.type;
        const group = operatorType === 'isNull' ? neverSeen : disappeared;
        const take =
          typeof options?.take === 'number' ? options.take : group.length;
        return group.slice(0, take);
      });

      return { ...createRepositoryMock(), find };
    };

    const getUpdateCalls = (
      repositoryMock: ReturnType<typeof createAbsenceRepositoryMock>,
    ) =>
      (repositoryMock.update as jest.Mock).mock.calls as Array<
        [Record<string, unknown>, Record<string, unknown>]
      >;

    it('probes at most the configured number of candidates per pass', async () => {
      const repositoryMock = createAbsenceRepositoryMock(buildMissingRows(10));
      const confirmDeletion = jest
        .fn<(billNo: string) => Promise<any>>()
        .mockResolvedValue('alive');

      await buildService(repositoryMock).markSourceDeletedByMissingNsmNums(
        new Set([2219001]),
        confirmDeletion,
        { maxCandidates: 3 },
      );

      expect(confirmDeletion).toHaveBeenCalledTimes(3);
    });

    it('fills the remaining slots with never-seen rows after the newly disappeared ones', async () => {
      const repositoryMock = createAbsenceRepositoryMock(buildMissingRows(2), [
        { noticeNum: 2219200, contentBillNumber: '2219200' },
        { noticeNum: 2219201, contentBillNumber: '2219201' },
        { noticeNum: 2219202, contentBillNumber: '2219202' },
      ]);
      const confirmDeletion = jest
        .fn<(billNo: string) => Promise<any>>()
        .mockResolvedValue('alive');

      await buildService(repositoryMock).markSourceDeletedByMissingNsmNums(
        new Set([2219001]),
        confirmDeletion,
        { maxCandidates: 3 },
      );

      // A row the latest scan actually dropped beats a row the source has never
      // listed since tracking started.
      expect(confirmDeletion.mock.calls.map(([billNo]) => billNo)).toEqual([
        '2219100',
        '2219101',
        '2219200',
      ]);
    });

    it('aborts the pass when every probe is unreadable and none could be read', async () => {
      const repositoryMock = createAbsenceRepositoryMock(buildMissingRows(20));
      const confirmDeletion = jest
        .fn<(billNo: string) => Promise<any>>()
        .mockResolvedValue('blocked');

      const markedCount = await buildService(
        repositoryMock,
      ).markSourceDeletedByMissingNsmNums(new Set([2219001]), confirmDeletion, {
        maxCandidates: 50,
        unusableAbortThreshold: 3,
      });

      // A blocked source must not be hammered with the whole candidate set:
      // the pass stops as soon as the block is unambiguous.
      expect(confirmDeletion).toHaveBeenCalledTimes(3);
      expect(markedCount).toBe(0);
      expect(
        getUpdateCalls(repositoryMock).filter(
          ([, partial]) => 'lifecycleStatus' in partial,
        ),
      ).toHaveLength(0);
    });

    it('keeps probing past the abort threshold once a readable page proves the source answers', async () => {
      const repositoryMock = createAbsenceRepositoryMock(buildMissingRows(5));
      const outcomes = ['blocked', 'blocked', 'alive', 'blocked', 'blocked'];
      let callIndex = 0;
      const confirmDeletion = jest
        .fn<(billNo: string) => Promise<any>>()
        .mockImplementation(async () => outcomes[callIndex++] ?? 'alive');

      await buildService(repositoryMock).markSourceDeletedByMissingNsmNums(
        new Set([2219001]),
        confirmDeletion,
        { maxCandidates: 5, unusableAbortThreshold: 3 },
      );

      expect(confirmDeletion).toHaveBeenCalledTimes(5);
    });

    it('treats a legacy boolean callback as a readable result so it never trips the abort', async () => {
      const repositoryMock = createAbsenceRepositoryMock(buildMissingRows(5));
      const confirmDeletion = jest
        .fn<(billNo: string) => Promise<boolean>>()
        .mockResolvedValue(false);

      await buildService(repositoryMock).markSourceDeletedByMissingNsmNums(
        new Set([2219001]),
        confirmDeletion,
        { maxCandidates: 5, unusableAbortThreshold: 2 },
      );

      expect(confirmDeletion).toHaveBeenCalledTimes(5);
      expect(
        getUpdateCalls(repositoryMock).filter(
          ([, partial]) => 'lifecycleStatus' in partial,
        ),
      ).toHaveLength(0);
    });

    it('marks source_deleted when the probe reports a confirmed deletion', async () => {
      const repositoryMock = createAbsenceRepositoryMock(buildMissingRows(1));
      const confirmDeletion = jest
        .fn<(billNo: string) => Promise<any>>()
        .mockResolvedValue('deleted');
      const service = buildService(repositoryMock);
      const appendSpy = jest
        .spyOn(service, 'appendSourceDeletedEventByNoticeNum')
        .mockResolvedValue(undefined);

      const markedCount = await service.markSourceDeletedByMissingNsmNums(
        new Set([2219001]),
        confirmDeletion,
        { maxCandidates: 5 },
      );

      expect(markedCount).toBe(1);
      expect(appendSpy).toHaveBeenCalledWith(2219100);
    });
  });
  it('overlays only the visible ranked page and does not fetch unused proposal bodies', async () => {
    const rows = [3, 1, 2].map((noticeNum) => ({
      noticeNum,
      subject: `법률안 ${noticeNum}`,
      proposerCategory: '의원',
      committee: '법제사법위원회',
      assemblyLink: 'https://example.test',
    }));
    const builder = {
      select: jest.fn(),
      andWhere: jest.fn(),
      getMany: jest.fn(async () => rows),
    };
    builder.select.mockReturnValue(builder);
    builder.andWhere.mockReturnValue(builder);
    const overlay = jest.fn(
      async (_nums: number[], _fields: string[]) =>
        new Map([[2, new Map([['subject', '개정 법률안']])]]),
    );
    const archive = new NoticeArchiveService(
      { createQueryBuilder: () => builder } as any,
      undefined,
      { getLatestFieldValuesForFields: overlay } as any,
      undefined,
      undefined,
      undefined,
    );
    const result = await archive.getArchiveNoticesByRankedNums({
      noticeNums: [3, 2, 1, 2],
      offset: 1,
      limit: 1,
    });
    expect(result.matchingNoticeNums).toEqual([3, 2, 1]);
    expect(result.items.map((item) => [item.num, item.subject])).toEqual([
      [2, '개정 법률안'],
    ]);
    expect(overlay).toHaveBeenCalledTimes(1);
    expect(overlay).toHaveBeenCalledWith(
      [2],
      expect.arrayContaining(['subject', 'lifecycleStatus']),
    );
    expect(overlay.mock.calls[0][1]).not.toContain('proposalReason');
  });
});
