import { DataSource } from 'typeorm';
import { migrations } from '../../migrations';
import {
  NoticeArchive,
  NOTICE_LIFECYCLE_STATUS,
} from './notice-archive.entity';
import { NoticeArchiveSnapshotState } from './notice-archive-summary-state.entity';
import { NoticeArchiveIntegrityCheck } from './notice-archive-integrity-check.entity';
import { NoticeArchiveIntegrityState } from './notice-archive-integrity-state.entity';
import { NoticeArchiveService } from './notice-archive.service';
import { type ChangeTrackingService } from '../change-tracking/change-tracking.service';

describe('Snapshot candidate progress on the complete SQLite schema', () => {
  let db: DataSource;
  let service: NoticeArchiveService;
  const latest = jest.fn<
    ReturnType<ChangeTrackingService['getLatestFieldValues']>,
    Parameters<ChangeTrackingService['getLatestFieldValues']>
  >();
  const queries: string[] = [];
  beforeEach(async () => {
    queries.length = 0;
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
      logging: ['query'],
      logger: {
        logQuery(sql) {
          queries.push(sql);
        },
        logQueryError() {},
        logQuerySlow() {},
        logSchemaBuild() {},
        logMigration() {},
        log() {},
      },
    });
    await db.initialize();
    await db.runMigrations({ transaction: 'all' });
    latest.mockReset();
    latest.mockImplementation(
      async (nums) => new Map(nums.map((num) => [num, null])),
    );
    service = new NoticeArchiveService(
      db.getRepository(NoticeArchive),
      db.getRepository(NoticeArchiveSnapshotState),
      { getLatestFieldValues: latest } as unknown as ChangeTrackingService,
      undefined,
      db.getRepository(NoticeArchiveIntegrityCheck),
      db.getRepository(NoticeArchiveIntegrityState),
    );
    queries.length = 0;
  });
  afterEach(async () => {
    await db?.destroy();
  });
  async function seed(num: number, extra: Partial<NoticeArchive> = {}) {
    await db.getRepository(NoticeArchive).save({
      noticeNum: num,
      subject: 'Fixture',
      proposerCategory: '의원',
      committee: 'Fixture',
      assemblyLink: 'https://example.test',
      ...extra,
    });
  }

  it('walks past a PAL-enriched immutable head to eligible older NSM rows', async () => {
    for (let i = 1; i <= 6; i++) await seed(2200100 + i);
    latest.mockImplementation(
      async (nums) =>
        new Map(
          nums.map((num) => [num, num >= 2200103 ? 'pal-enriched' : null]),
        ),
    );
    expect(
      (await service.getNoticesWithMissingSnapshotArtifacts(3)).nsm,
    ).toEqual([{ num: 2200102 }, { num: 2200101 }]);
  });
  it('keeps progressing across runs when eligible captures at the head keep failing', async () => {
    for (let i = 1; i <= 6; i++) await seed(2200100 + i);
    const a = await service.getNoticesWithMissingSnapshotArtifacts(2);
    const b = await service.getNoticesWithMissingSnapshotArtifacts(2);
    const c = await service.getNoticesWithMissingSnapshotArtifacts(2);
    expect([a.nsm, b.nsm, c.nsm].flat().map((row) => row.num)).toEqual([
      2200106, 2200105, 2200104, 2200103, 2200102, 2200101,
    ]);
  });
  it('filters blank PAL links before exhausting its candidate budget and keeps source cursors separate', async () => {
    await seed(2200101, {
      contentId: 'valid',
      assemblyLink: 'https://example.test/valid',
    });
    await seed(2200102, { contentId: 'blank', assemblyLink: '   ' });
    await seed(2200103, { contentId: 'empty', assemblyLink: '' });
    await seed(2200104);
    expect(await service.getNoticesWithMissingSnapshotArtifacts(1)).toEqual({
      pal: [{ num: 2200101, assemblyLink: 'https://example.test/valid' }],
      nsm: [{ num: 2200104 }],
    });
  });
  it('retains lifecycle and assembly scope and treats an explicit empty chain identity as NSM', async () => {
    await seed(2100001);
    await seed(2200101);
    await seed(2200102, {
      lifecycleStatus: NOTICE_LIFECYCLE_STATUS.SOURCE_DELETED,
    });
    await seed(2200103, {
      lifecycleStatus: NOTICE_LIFECYCLE_STATUS.RENUMBERED,
    });
    latest.mockResolvedValue(new Map([[2200101, '  ']]));
    expect(
      (await service.getNoticesWithMissingSnapshotArtifacts(3)).nsm,
    ).toEqual([{ num: 2200101 }]);
  });
  it('bounds each scan and carries progress beyond a long excluded head without an unbounded loop', async () => {
    for (let i = 1; i <= 125; i++) await seed(2200100 + i);
    latest.mockImplementation(
      async (nums) =>
        new Map(
          nums.map((num) => [num, num > 2200102 ? 'pal-enriched' : null]),
        ),
    );
    queries.length = 0;
    let yielded = false;
    const immediate = setImmediate(() => {
      yielded = true;
    });
    const found: number[] = [];
    try {
      for (let pass = 0; pass < 4; pass++)
        found.push(
          ...(await service.getNoticesWithMissingSnapshotArtifacts(2)).nsm.map(
            (row) => row.num,
          ),
        );
    } finally {
      clearImmediate(immediate);
    }
    expect(found).toEqual(expect.arrayContaining([2200101, 2200102]));
    expect(latest.mock.calls.every(([nums]) => nums.length <= 100)).toBe(true);
    expect(yielded).toBe(true);
    expect(
      queries.filter((sql) => sql.includes('FROM "notice_archives"')).length,
    ).toBeLessThan(30);
  });
  it('advances only through the NSM candidates the consumer can actually attempt', async () => {
    for (let i = 1; i <= 40; i++) await seed(2200100 + i);
    const select = service.getNoticesWithMissingSnapshotArtifacts.bind(
      service,
    ) as (
      limit: number,
      nsmLimit?: number,
    ) => ReturnType<
      NoticeArchiveService['getNoticesWithMissingSnapshotArtifacts']
    >;
    const first = await select(200, 20);
    const second = await select(200, 20);
    expect(first.nsm).toHaveLength(20);
    expect(second.nsm).toHaveLength(20);
    expect(
      new Set([...first.nsm, ...second.nsm].map((row) => row.num)).size,
    ).toBe(40);
  });
  it('returns no work and performs no reads for nonpositive limits', async () => {
    expect(await service.getNoticesWithMissingSnapshotArtifacts(0)).toEqual({
      pal: [],
      nsm: [],
    });
    expect(latest).not.toHaveBeenCalled();
    expect(queries).toEqual([]);
  });
});
