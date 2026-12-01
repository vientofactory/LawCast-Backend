import { NoticesQueryService } from '../crawling/notices-query.service';
import * as consultationKind from '../../utils/consultation-kind';
import { ChangeTrackingService } from '../change-tracking/change-tracking.service';
import { NoticeChangeEvent } from '../change-tracking/notice-change-event.entity';
import { NoticeChangeDetail } from '../change-tracking/notice-change-detail.entity';
import { DataSource } from 'typeorm';
import { migrations } from '../../migrations';
import { NoticeArchive } from './notice-archive.entity';
import { NoticeArchiveSnapshotState } from './notice-archive-summary-state.entity';
import { NoticeArchiveService } from './notice-archive.service';
import { prepareConsultationDatabase } from '../../utils/consultation-sql';
import {
  classifyConsultation,
  CONSULTATION_KINDS,
} from '../../utils/consultation-kind';

// Real SQLite exercises filtering before counts, offsets and ranked hydration.
describe('Consultation archive filter', () => {
  let db: DataSource;
  let service: NoticeArchiveService;
  const fixtures = [
    { contentId: null, isDone: true, noticePeriod: null },
    { contentId: null, isDone: false, noticePeriod: '2020.1.1 ~ 2020.1.15' },
    { contentId: null, isDone: false, noticePeriod: null },
    { contentId: 'PAL', isDone: false, noticePeriod: null },
    { contentId: null, isDone: false, noticePeriod: '2099/1/1 ~ 2099/1/15' },
    { contentId: null, isDone: false, noticePeriod: 'malformed' },
  ];
  beforeAll(async () => {
    db = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [
        NoticeArchive,
        NoticeArchiveSnapshotState,
        NoticeChangeEvent,
        NoticeChangeDetail,
      ],
      migrations,
      prepareDatabase: prepareConsultationDatabase,
    });
    await db.initialize();
    await db.runMigrations();
    for (const [index, fixture] of fixtures.entries()) {
      await db.getRepository(NoticeArchive).save({
        noticeNum: index + 1,
        subject: 'Fixture',
        committee: 'Fixture',
        proposerCategory: '의원',
        assemblyLink: 'https://example.test',
        contentId: fixture.contentId,
        contentNoticePeriod: fixture.noticePeriod,
      });
      await db.getRepository(NoticeArchiveSnapshotState).save({
        noticeNum: index + 1,
        isDone: fixture.isDone,
        aiSummaryStatus: 'not_supported',
      });
    }
    service = new NoticeArchiveService(
      db.getRepository(NoticeArchive),
      db.getRepository(NoticeArchiveSnapshotState),
      new ChangeTrackingService(
        db.getRepository(NoticeChangeEvent),
        db.getRepository(NoticeChangeDetail),
        db.getRepository(NoticeArchive),
        undefined as never,
        undefined as never,
      ),
      {} as never,
      undefined as never,
      undefined as never,
    );
  });
  afterAll(async () => db?.destroy());

  it('short-circuits persisted completion before reading history or calling the classifier', async () => {
    const classifier = jest.spyOn(consultationKind, 'classifyConsultation');
    try {
      await service.getArchiveNoticesByOffset({
        skip: 0,
        take: 0,
        consultationStatus: 'ended',
      });
      expect(classifier).toHaveBeenCalledTimes(
        fixtures.filter((item) => !item.isDone).length,
      );
      expect(
        classifier.mock.calls.every(([notice]) => notice.isDone === false),
      ).toBe(true);
    } finally {
      classifier.mockRestore();
    }
  });

  it.each(CONSULTATION_KINDS)(
    'filters %s before counting and pagination',
    async (consultationStatus) => {
      const expected = fixtures.flatMap((fixture, i) =>
        classifyConsultation(fixture) === consultationStatus ? [i + 1] : [],
      );
      const query = {
        skip: 0,
        take: 1,
        consultationStatus,
        sortOrder: 'asc' as const,
      };
      const first = await service.getArchiveNoticesByOffset(query);
      expect(first.total).toBe(expected.length);
      expect(first.items.map((item) => item.num)).toEqual(expected.slice(0, 1));
      const second = await service.getArchiveNoticesByOffset({
        ...query,
        skip: 1,
        knownTotal: first.total,
      });
      expect(second.items.map((item) => item.num)).toEqual(
        expected.slice(1, 2),
      );
      const ranked = await service.getArchiveNoticesByRankedNums({
        noticeNums: [6, 5, 4, 3, 2, 1],
        consultationStatus,
        offset: 0,
        limit: 10,
      });
      expect(ranked.matchingNoticeNums).toEqual([...expected].reverse());
      expect(
        ranked.items.every(
          (item) => classifyConsultation(item) === consultationStatus,
        ),
      ).toBe(true);
    },
  );

  it('intersects the legacy completion flag without counting unrelated rows', async () => {
    const result = await service.getArchiveNoticesByOffset({
      skip: 0,
      take: 10,
      isDone: false,
      consultationStatus: 'ended',
    });
    expect(result.total).toBe(1);
    expect(result.items.map((item) => item.num)).toEqual([2]);
    expect(result.items[0].noticePeriod).toBe(fixtures[1].noticePeriod);
  });

  it('uses explicit null and latest period updates rather than immutable snapshots', async () => {
    await db.query(`INSERT INTO notice_change_events
      (notice_num, event_type, source, event_height, event_hash, prev_event_hash, detected_at)
      VALUES (3, 'updated', 'test', 1, 'test-hash', NULL, CURRENT_TIMESTAMP)`);
    const [{ id }] = await db.query(
      'SELECT id FROM notice_change_events WHERE notice_num = 3',
    );
    await db.query(
      `INSERT INTO notice_change_details (event_id, field_path, change_type, after_value)
      VALUES (?, 'noticePeriod', 'modified', '2020-01-01 ~ 2020-01-02')`,
      [id],
    );
    const result = await service.getArchiveNoticesByOffset({
      skip: 0,
      take: 10,
      consultationStatus: 'ended',
    });
    expect(result.items.map((item) => item.num)).toContain(3);
    expect(result.items.find((item) => item.num === 3)?.noticePeriod).toBe(
      '2020-01-01 ~ 2020-01-02',
    );
    await db.query(`INSERT INTO notice_change_events
      (notice_num, event_type, source, event_height, event_hash, prev_event_hash, detected_at)
      VALUES (3, 'updated', 'test', 2, 'test-hash-2', 'test-hash', CURRENT_TIMESTAMP)`);
    const [latest] = await db.query(
      'SELECT id FROM notice_change_events WHERE notice_num = 3 ORDER BY event_height DESC LIMIT 1',
    );
    await db.query(
      `INSERT INTO notice_change_details (event_id, field_path, change_type, after_value)
      VALUES (?, 'noticePeriod', 'modified', NULL)`,
      [latest.id],
    );
    const cleared = await service.getArchiveNoticesByOffset({
      skip: 0,
      take: 10,
      consultationStatus: 'pre_notice',
    });
    expect(cleared.items.map((item) => item.num)).toContain(3);
    expect(
      cleared.items.find((item) => item.num === 3)?.noticePeriod,
    ).toBeNull();
  });
  it('keeps notices without summary state in the unfinished classification path', async () => {
    await db.getRepository(NoticeArchive).save({
      noticeNum: 7,
      subject: 'Fixture',
      committee: 'Fixture',
      proposerCategory: '의원',
      assemblyLink: 'https://example.test',
      contentId: null,
    });
    const result = await service.getArchiveNoticesByOffset({
      skip: 0,
      take: 10,
      consultationStatus: 'pre_notice',
    });
    expect(result.items.map((item) => item.num)).toContain(7);
    expect(result.items.find((item) => item.num === 7)?.isDone).toBe(false);
    const ended = await service.getArchiveNoticesByOffset({
      skip: 0,
      take: 10,
      consultationStatus: 'ended',
    });
    expect(ended.items.map((item) => item.num)).not.toContain(7);
  });
});

describe('Combined consultation search boundaries', () => {
  let db: DataSource;
  let archive: NoticeArchiveService;
  let query: NoticesQueryService;
  let tracking: ChangeTrackingService;
  const start = Date.parse('2026-11-30T15:00:00.000Z');
  const end = Date.parse('2026-12-01T14:59:59.999Z');
  const fixtures = [
    {
      num: 100,
      kind: 'pre_notice',
      done: false,
      word: 'AlphaZZ',
      proposer: '홍길동',
      at: start - 1,
    },
    {
      num: 101,
      kind: 'pre_notice',
      done: false,
      word: 'AlphaZZ',
      proposer: '홍길동',
      at: start,
    },
    {
      num: 102,
      kind: 'open',
      done: false,
      word: 'AlphaZZ',
      proposer: '홍길동',
      at: end,
    },
    {
      num: 103,
      kind: 'open',
      done: false,
      word: 'BetaZZ',
      proposer: '김철수',
      at: end + 1,
    },
    {
      num: 104,
      kind: 'ended',
      done: true,
      word: 'AlphaZZ',
      proposer: '홍길동',
      at: start,
    },
    {
      num: 105,
      kind: 'ended',
      done: false,
      word: 'AlphaZZ',
      proposer: '홍길동',
      at: end,
    },
    {
      num: 106,
      kind: 'scheduled',
      done: false,
      word: 'AlphaZZ',
      proposer: '김철수',
      at: start,
    },
    {
      num: 107,
      kind: 'unknown',
      done: false,
      word: 'BetaZZ',
      proposer: '김철수',
      at: end,
    },
    {
      num: 108,
      kind: 'open',
      done: false,
      word: 'AlphaZZ',
      proposer: '김철수',
      at: start + 1000,
    },
    {
      num: 109,
      kind: 'pre_notice',
      done: false,
      word: 'AlphaZZ',
      proposer: '홍길동',
      at: end + 1,
    },
  ];
  beforeAll(async () => {
    db = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      migrations,
      entities: [
        NoticeArchive,
        NoticeArchiveSnapshotState,
        NoticeChangeEvent,
        NoticeChangeDetail,
      ],
      prepareDatabase: prepareConsultationDatabase,
    });
    await db.initialize();
    await db.runMigrations();
    for (const fixture of fixtures) {
      await db.getRepository(NoticeArchive).save({
        noticeNum: fixture.num,
        subject: `${fixture.word} fixture`,
        committee: 'Fixture',
        proposerCategory: '의원',
        contentProposer: fixture.proposer,
        assemblyLink: 'https://example.test',
        contentId: fixture.kind === 'open' ? 'PAL' : null,
        contentNoticePeriod:
          fixture.kind === 'scheduled'
            ? '2099-01-01 ~ 2099-01-15'
            : fixture.kind === 'ended' && !fixture.done
              ? '2020-01-01 ~ 2020-01-02'
              : fixture.kind === 'unknown'
                ? 'malformed'
                : null,
        archiveStartedAt: new Date(fixture.at),
      });
      await db.getRepository(NoticeArchiveSnapshotState).save({
        noticeNum: fixture.num,
        isDone: fixture.done,
        aiSummaryStatus: 'not_supported',
      });
    }
    tracking = new ChangeTrackingService(
      db.getRepository(NoticeChangeEvent),
      db.getRepository(NoticeChangeDetail),
      db.getRepository(NoticeArchive),
      undefined as never,
      undefined as never,
    );
    archive = new NoticeArchiveService(
      db.getRepository(NoticeArchive),
      db.getRepository(NoticeArchiveSnapshotState),
      tracking,
      {} as never,
      undefined as never,
      undefined as never,
    );
    query = new NoticesQueryService(
      { getRecentNotices: async () => [] } as never,
      archive,
      tracking,
    );
  });
  afterAll(async () => db?.destroy());

  it.each(CONSULTATION_KINDS)(
    'merges cache-only %s candidates without duplicates or stale counts',
    async (kind) => {
      const cache = [
        {
          num: 2000,
          subject: 'AlphaZZ fixture',
          proposerCategory: '홍길동',
          committee: 'Fixture',
          link: 'https://example.test',
          contentId: null,
          isDone: false,
        },
        {
          num: 2001,
          subject: 'AlphaZZ fixture',
          proposerCategory: '홍길동',
          committee: 'Fixture',
          link: 'https://example.test',
          contentId: 'PAL',
          isDone: false,
        },
        {
          num: 102,
          subject: 'AlphaZZ fixture',
          proposerCategory: '홍길동',
          committee: 'Fixture',
          link: 'https://example.test',
          contentId: 'PAL',
          isDone: false,
        },
      ];
      const mixed = new NoticesQueryService(
        { getRecentNotices: async () => cache } as never,
        archive,
        tracking,
      );
      for (const sortOrder of ['asc', 'desc'] as const) {
        for (const withDate of [false, true]) {
          const expected = fixtures
            .filter(
              (row) =>
                row.kind === kind &&
                row.word === 'AlphaZZ' &&
                row.proposer === '홍길동' &&
                (!withDate || (row.at >= start && row.at <= end)),
            )
            .map((row) => row.num);
          if (!withDate && kind === 'pre_notice') expected.push(2000);
          if (!withDate && kind === 'open') expected.push(2001);
          expected.sort((a, b) => (sortOrder === 'asc' ? a - b : b - a));
          const collected: number[] = [];
          for (let page = 1; page <= expected.length + 1; page++) {
            const result = await mixed.getArchivedNotices({
              page,
              limit: 1,
              search: 'AlphaZZ',
              proposer: '홍길동',
              consultationStatus: kind,
              sortOrder,
              ...(withDate
                ? { startDate: '2026-12-01', endDate: '2026-12-01' }
                : {}),
            });
            expect(result.total).toBe(expected.length);
            collected.push(...result.items.map((item) => item.num));
          }
          expect(collected).toEqual(expected);
          expect(new Set(collected).size).toBe(collected.length);
        }
      }
    },
  );

  const combinations = CONSULTATION_KINDS.flatMap((kind) =>
    [undefined, false, true].flatMap((isDone) =>
      (['asc', 'desc'] as const).map((sortOrder) => ({
        kind,
        isDone,
        sortOrder,
      })),
    ),
  );
  it.each(combinations)(
    'intersects $kind with isDone=$isDone in $sortOrder order',
    async ({ kind, isDone, sortOrder }) => {
      for (const filters of [
        {},
        { search: 'AlphaZZ' },
        { proposer: '홍길동' },
        { search: 'AlphaZZ', proposer: '홍길동' },
        { startDate: '2026-12-01', endDate: '2026-12-01' },
        { search: 'AlphaZZ', startDate: '2026-12-01', endDate: '2026-12-01' },
        { proposer: '홍길동', startDate: '2026-12-01' },
        { endDate: '2026-12-01' },
        {
          search: 'AlphaZZ',
          proposer: '홍길동',
          startDate: '2026-12-01',
          endDate: '2026-12-01',
        },
      ]) {
        // The oracle uses pinned fixture states and instants, not the implementation's classifier/parser.
        const expected = fixtures
          .filter(
            (row) =>
              row.kind === kind &&
              (isDone === undefined || row.done === isDone) &&
              (!filters.search || row.word === filters.search) &&
              (!filters.proposer || row.proposer === filters.proposer) &&
              (!filters.startDate || row.at >= start) &&
              (!filters.endDate || row.at <= end),
          )
          .map((row) => row.num)
          .sort((a, b) => (sortOrder === 'asc' ? a - b : b - a));
        const input = {
          ...filters,
          consultationStatus: kind,
          isDone,
          sortOrder,
          limit: 1,
        };
        const collected: number[] = [];
        for (let page = 1; page <= expected.length + 1; page++) {
          const result = await query.getArchivedNotices({ ...input, page });
          expect(result.total).toBe(expected.length);
          expect(result.totalPages).toBe(Math.max(1, expected.length));
          expect(result.items.map((item) => item.num)).toEqual(
            expected.slice(page - 1, page),
          );
          collected.push(...result.items.map((item) => item.num));
        }
        expect(collected).toEqual(expected);
        const range = query.parseDateRange(filters.startDate, filters.endDate);
        const ranked = await archive.getArchiveNoticesByRankedNums({
          noticeNums: [109, 107, 105, 103, 101, 108, 106, 104, 102, 100],
          proposer: filters.proposer,
          startDate: range.startDate,
          endDate: range.endDate,
          consultationStatus: kind,
          isDone,
          offset: 0,
          limit: 20,
        });
        // Ranked hydration has no keyword argument; its independent oracle omits only that dimension.
        const rankedExpected = [
          109, 107, 105, 103, 101, 108, 106, 104, 102, 100,
        ].filter((num) => {
          const row = fixtures.find((item) => item.num === num)!;
          return (
            row.kind === kind &&
            (isDone === undefined || row.done === isDone) &&
            (!filters.proposer || row.proposer === filters.proposer) &&
            (!filters.startDate || row.at >= start) &&
            (!filters.endDate || row.at <= end)
          );
        });
        expect(ranked.matchingNoticeNums).toEqual(rankedExpected);
      }
    },
  );
});
