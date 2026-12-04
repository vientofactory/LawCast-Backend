import { DataSource } from 'typeorm';
import { migrations } from '../../migrations';
import { NoticeArchive } from './notice-archive.entity';
import { NoticeArchiveSnapshotState } from './notice-archive-summary-state.entity';
import { NoticeArchiveIntegrityCheck } from './notice-archive-integrity-check.entity';
import { NoticeArchiveIntegrityState } from './notice-archive-integrity-state.entity';
import { NoticeArchiveService } from './notice-archive.service';
import { type ChangeTrackingService } from '../change-tracking/change-tracking.service';

describe('Archive projection contracts on the complete SQLite schema', () => {
  let db: DataSource;
  let service: NoticeArchiveService;
  const num = 2200001;
  const readFields = jest.fn<
    ReturnType<ChangeTrackingService['getLatestFieldValuesForFields']>,
    Parameters<ChangeTrackingService['getLatestFieldValuesForFields']>
  >();

  beforeEach(async () => {
    db = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      migrations,
      entities: [
        NoticeArchive,
        NoticeArchiveSnapshotState,
        NoticeArchiveIntegrityCheck,
        NoticeArchiveIntegrityState,
      ],
    });
    await db.initialize();
    await db.runMigrations({ transaction: 'all' });
    await db.getRepository(NoticeArchive).save({
      noticeNum: num,
      subject: 'Immutable fixture',
      proposerCategory: '의원',
      committee: 'Fixture',
      assemblyLink: 'https://example.test',
      proposalReason: 'Original reason',
    });
    await db.getRepository(NoticeArchiveSnapshotState).save({
      noticeNum: num,
      isDone: false,
      aiSummary: 'Fixture summary',
      aiSummaryStatus: 'ready',
    });
    readFields.mockReset();
    readFields.mockImplementation(
      async (nums) =>
        new Map(
          nums.map((id) => [
            id,
            new Map<string, string | null>([
              ['subject', 'Current fixture'],
              ['proposalReason', 'Repaired reason\nwith lines'],
              ['billNumber', 'canonical'],
              ['contentBillNumber', 'alias'],
              ['noticePeriod', 'canonical period'],
              ['contentNoticePeriod', 'alias period'],
              ['contentProposalDate', null],
            ]),
          ]),
        ),
    );
    service = new NoticeArchiveService(
      db.getRepository(NoticeArchive),
      db.getRepository(NoticeArchiveSnapshotState),
      {
        getLatestFieldValuesForFields: readFields,
        getNoticeRevisionMetadata: jest.fn(async () => ({
          headRev: 2,
          hasLegacyGenesisBoundary: false,
          legacyGenesisBoundaryAt: null,
        })),
      } as unknown as ChangeTrackingService,
      undefined,
      db.getRepository(NoticeArchiveIntegrityCheck),
      db.getRepository(NoticeArchiveIntegrityState),
    );
  });
  afterEach(async () => {
    await db?.destroy();
  });

  it.each(['page', 'all', 'ids', 'offset'] as const)(
    'omits proposal bodies from the %s list projection while retaining current fields',
    async (mode) => {
      const items =
        mode === 'page'
          ? (await service.getArchiveNotices({ page: 1, limit: 10 })).items
          : mode === 'all'
            ? await service.listArchiveNotices()
            : mode === 'ids'
              ? await service.getArchiveNoticesByNoticeNums([num])
              : (await service.getArchiveNoticesByOffset({ skip: 0, take: 10 }))
                  .items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        num,
        subject: 'Current fixture',
        aiSummary: 'Fixture summary',
        isDone: false,
      });
      expect(items[0]).not.toHaveProperty('proposalReason');
      expect(readFields).toHaveBeenCalledTimes(1);
      expect(readFields.mock.calls[0][1]).not.toContain('proposalReason');
    },
  );

  it('reads the default detail union once and preserves alias precedence and explicit clears', async () => {
    const result = await service.getArchivedNoticeDetailWithRevision(num);
    expect(result.timeline).toEqual([]);
    expect(result.detail.notice.subject).toBe('Current fixture');
    expect(result.detail.originalContent).toMatchObject({
      proposalReason: 'Repaired reason\nwith lines',
      billNumber: 'alias',
      noticePeriod: 'alias period',
      proposalDate: null,
    });
    expect(result.revision).toMatchObject({
      headRev: 2,
      resolvedRev: 2,
      isHistorical: false,
    });
    expect(readFields).toHaveBeenCalledTimes(1);
    expect(readFields.mock.calls[0][1]).toEqual(
      expect.arrayContaining([
        'proposalReason',
        'billNumber',
        'contentBillNumber',
        'contentProposalDate',
      ]),
    );
  });
});
