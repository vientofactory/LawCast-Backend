import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NoticesQueryService } from '../crawling/notices-query.service';
import { ChangeTrackingService } from '../change-tracking/change-tracking.service';
import { NoticeArchiveService } from '../notice/notice-archive.service';
import { SemanticSearchService } from './semantic-search.service';
import { NoticesHybridSearchService } from './notices-hybrid-search.service';

describe('NoticesHybridSearchService', () => {
  const STAMP = '2026-10-02T12:00:00+00:00';

  let searchSemantic: jest.Mock<(query: string, k: number) => Promise<unknown>>;
  let getArchivedNotices: jest.Mock<(query: unknown) => Promise<unknown>>;
  let getCacheOnlySearchMatches: jest.Mock<
    (params: unknown) => Promise<unknown>
  >;
  let parseDateRange: jest.Mock<(...args: unknown[]) => unknown>;
  let getArchiveNoticesByRankedNums: jest.Mock<
    (params: unknown) => Promise<unknown>
  >;
  let findLegalIdentityCandidates: jest.Mock<
    (params: unknown) => Promise<unknown>
  >;
  let getArchiveCount: jest.Mock<() => Promise<number>>;
  let getChangeEventCountsByNoticeNums: jest.Mock<
    (noticeNums: number[]) => Promise<Map<number, number>>
  >;
  let service: NoticesHybridSearchService;

  const archiveItem = (
    num: number,
    overrides: Record<string, unknown> = {},
  ) => ({
    num,
    subject: `법률안 ${num}`,
    proposerCategory: '의원',
    committee: '법제사법위원회',
    link: `http://example.test/${num}`,
    contentId: null,
    isDone: false,
    aiSummary: null,
    aiSummaryStatus: 'not_requested',
    attachments: { pdfFile: '', hwpFile: '' },
    lifecycleStatus: 'active',
    sourceDeletedAt: null,
    archiveStartedAt: new Date('2026-09-01T00:00:00Z'),
    ...overrides,
  });

  const hit = (noticeNum: number, score = 0.7) => ({
    noticeNum,
    subject: `법률안 ${noticeNum}`,
    committee: '법제사법위원회',
    section: 'body',
    score,
    excerpt: `본문 ${noticeNum}`,
  });

  const semanticResponse = (overrides: Record<string, unknown> = {}) => ({
    query: '질의',
    mode: 'semantic',
    fallbackReason: null,
    lastUpdateAt: STAMP,
    results: [],
    weakResults: [],
    ...overrides,
  });

  const baseParams = (overrides: Record<string, unknown> = {}) => ({
    searchMode: 'semantic' as const,
    search: '임대차',
    page: 1,
    limit: 20,
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();

    searchSemantic = jest.fn<(query: string, k: number) => Promise<unknown>>();
    getArchivedNotices = jest
      .fn<(query: unknown) => Promise<unknown>>()
      .mockResolvedValue({
        items: [],
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 1,
        search: '',
        stats: {
          cacheCount: 0,
          matchedCacheCount: 0,
          archiveCount: 0,
          totalArchiveCount: 0,
          mergedCount: 0,
        },
      });
    getCacheOnlySearchMatches = jest
      .fn<(params: unknown) => Promise<unknown>>()
      .mockResolvedValue([]);
    parseDateRange = jest
      .fn<(...args: unknown[]) => unknown>()
      .mockReturnValue({
        startDate: undefined,
        endDate: undefined,
        startDateRaw: '',
        endDateRaw: '',
      });
    getArchiveNoticesByRankedNums = jest
      .fn<(params: unknown) => Promise<unknown>>()
      .mockResolvedValue({ items: [], matchingNoticeNums: [] });
    findLegalIdentityCandidates = jest
      .fn<(params: unknown) => Promise<unknown>>()
      .mockResolvedValue({ noticeNums: [] });
    getArchiveCount = jest.fn<() => Promise<number>>().mockResolvedValue(0);
    getChangeEventCountsByNoticeNums = jest
      .fn<(noticeNums: number[]) => Promise<Map<number, number>>>()
      .mockResolvedValue(new Map());

    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'semanticSearch.hybridMaxNotices') return 100;
        return undefined;
      }),
    } as unknown as ConfigService;

    service = new NoticesHybridSearchService(
      configService,
      { searchSemantic } as unknown as SemanticSearchService,
      {
        getArchivedNotices,
        getCacheOnlySearchMatches,
        parseDateRange,
      } as unknown as NoticesQueryService,
      {
        getArchiveNoticesByRankedNums,
        getArchiveCount,
        findLegalIdentityCandidates,
      } as unknown as NoticeArchiveService,
      {
        getChangeEventCountsByNoticeNums,
      } as unknown as ChangeTrackingService,
    );
  });

  it('preserves periods and filters ranked, cache and weak candidates together', async () => {
    searchSemantic.mockResolvedValue(
      semanticResponse({
        results: [hit(1)],
        weakResults: [hit(2, 0.3), hit(3, 0.3)],
      }),
    );
    getArchiveNoticesByRankedNums
      .mockResolvedValueOnce({
        items: [
          archiveItem(1, {
            noticePeriod: '2020-01-01 ~ 2020-01-02',
            isDone: true,
          }),
        ],
        matchingNoticeNums: [1],
      })
      .mockResolvedValueOnce({ items: [], matchingNoticeNums: [2] });
    const result = await service.search(
      baseParams({ consultationStatus: 'ended' }),
    );
    expect(result.items[0].noticePeriod).toBe('2020-01-01 ~ 2020-01-02');
    expect(result.semantic?.weakResults.map((item) => item.noticeNum)).toEqual([
      2,
    ]);
    expect(getArchiveNoticesByRankedNums).toHaveBeenCalledWith(
      expect.objectContaining({ consultationStatus: 'ended', noticeNums: [1] }),
    );
    expect(getCacheOnlySearchMatches).toHaveBeenCalledWith(
      expect.objectContaining({ consultationStatus: 'ended' }),
    );
  });
  it.each(
    ['semantic', 'auto'].flatMap((searchMode) =>
      ['pre_notice', 'open', 'ended', 'scheduled', 'unknown'].flatMap(
        (consultationStatus) =>
          [undefined, false, true].map((isDone) => ({
            searchMode,
            consultationStatus,
            isDone,
          })),
      ),
    ),
  )(
    'preserves combined $consultationStatus/isDone=$isDone filters in $searchMode ranking and fallback',
    async ({ searchMode, consultationStatus, isDone }) => {
      const startDate = new Date('2026-11-30T15:00:00Z');
      const endDate = new Date('2026-12-01T14:59:59.999Z');
      parseDateRange.mockReturnValue({
        startDate,
        endDate,
        startDateRaw: '2026-12-01',
        endDateRaw: '2026-12-01',
      });
      searchSemantic.mockResolvedValue(
        semanticResponse({ results: [hit(1)], weakResults: [hit(2, 0.3)] }),
      );
      const input = baseParams({
        searchMode,
        consultationStatus,
        isDone,
        search: '형법',
        proposer: '홍길동',
        startDate: '2026-12-01',
        endDate: '2026-12-01',
        page: 2,
        limit: 1,
        sortOrder: 'asc',
      });
      const result = await service.search(input);
      for (const [params] of getArchiveNoticesByRankedNums.mock.calls) {
        expect(params).toEqual(
          expect.objectContaining({
            consultationStatus,
            isDone,
            proposer: '홍길동',
            startDate,
            endDate,
          }),
        );
      }
      expect(getArchiveNoticesByRankedNums).toHaveBeenCalledTimes(2);
      expect(getCacheOnlySearchMatches).not.toHaveBeenCalled();
      expect(result.items).toEqual([]);
      expect(result.total).toBe(0);
      expect(result.semantic?.weakResults).toEqual([]);
      searchSemantic.mockResolvedValue(
        semanticResponse({ mode: 'keyword_fallback' }),
      );
      await service.search(input);
      expect(getArchivedNotices).toHaveBeenCalledWith(
        expect.objectContaining({
          consultationStatus,
          isDone,
          proposer: '홍길동',
          startDate: '2026-12-01',
          endDate: '2026-12-01',
          search: '형법',
          page: 2,
          limit: 1,
          sortOrder: 'asc',
        }),
      );
    },
  );

  it('keeps the keyword path untouched in keyword mode', async () => {
    const result = await service.search(
      baseParams({ searchMode: 'keyword', search: '임대차' }),
    );

    expect(getArchivedNotices).toHaveBeenCalledWith(
      expect.objectContaining({ search: '임대차', page: 1, limit: 20 }),
    );
    expect(searchSemantic).not.toHaveBeenCalled();
    expect(result.searchMode).toBe('keyword');
    expect(result.appliedMode).toBe('keyword');
    expect(result.semantic).toBeNull();
  });

  it('takes the keyword path when there is no query', async () => {
    const result = await service.search(
      baseParams({ searchMode: 'auto', search: '   ' }),
    );

    expect(getArchivedNotices).toHaveBeenCalled();
    expect(searchSemantic).not.toHaveBeenCalled();
    expect(result.appliedMode).toBe('keyword');
  });

  it('hydrates ranked notice numbers and preserves relevance order', async () => {
    searchSemantic.mockResolvedValue(
      semanticResponse({ results: [hit(3, 0.91), hit(1, 0.8)] }),
    );
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [archiveItem(3), archiveItem(1)],
      matchingNoticeNums: [3, 1],
    });
    getChangeEventCountsByNoticeNums.mockResolvedValue(new Map([[3, 4]]));

    const result = await service.search(baseParams({ search: '세입자 보호' }));

    expect(getArchiveNoticesByRankedNums).toHaveBeenCalledWith(
      expect.objectContaining({ noticeNums: [3, 1] }),
    );
    expect(result.appliedMode).toBe('semantic');
    expect(result.items.map((item) => item.num)).toEqual([3, 1]);
    expect(result.items[0].relevance).toEqual({
      score: 0.91,
      section: 'body',
      excerpt: '본문 3',
      weak: false,
    });
    expect(result.items[0].changeEventCount).toBe(4);
    expect(result.semantic?.mode).toBe('semantic');
    expect(result.semantic?.candidateTotal).toBe(2);
  });

  it('reflects items dropped by the archive post-filters', async () => {
    searchSemantic.mockResolvedValue(
      semanticResponse({ results: [hit(3), hit(1)] }),
    );
    // The archive hydration applied the filters and dropped notice 1.
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [archiveItem(3)],
      matchingNoticeNums: [3],
    });

    const result = await service.search(
      baseParams({ proposer: '김의원', isDone: false }),
    );

    expect(getArchiveNoticesByRankedNums).toHaveBeenCalledWith(
      expect.objectContaining({ proposer: '김의원', isDone: false }),
    );
    expect(result.items.map((item) => item.num)).toEqual([3]);
    expect(result.total).toBe(1);
    // candidateTotal is pre-filter, so it still reports the engine count.
    expect(result.semantic?.candidateTotal).toBe(2);
  });

  it('falls back to keyword results when the engine reports keyword_fallback', async () => {
    searchSemantic.mockResolvedValue(
      semanticResponse({
        mode: 'keyword_fallback',
        fallbackReason: '엔진을 사용할 수 없습니다.',
        results: [],
        weakResults: [hit(9, 0.3)],
      }),
    );

    const result = await service.search(baseParams({ searchMode: 'auto' }));

    expect(getArchivedNotices).toHaveBeenCalled();
    expect(result.appliedMode).toBe('keyword');
    expect(result.semantic?.mode).toBe('keyword_fallback');
    expect(result.semantic?.fallbackReason).toBe('엔진을 사용할 수 없습니다.');
    expect(result.semantic?.weakResults).toHaveLength(1);
  });

  it('keeps an empty clear tier empty and carries the weak tier', async () => {
    searchSemantic.mockResolvedValue(
      semanticResponse({ results: [], weakResults: [hit(9, 0.3)] }),
    );

    const result = await service.search(baseParams());

    expect(result.appliedMode).toBe('semantic');
    expect(result.items).toHaveLength(0);
    expect(getArchivedNotices).not.toHaveBeenCalled();
    expect(result.semantic?.mode).toBe('semantic');
    expect(result.semantic?.weakResults).toHaveLength(1);
  });

  it('appends cache-only keyword matches after the semantic block, deduped', async () => {
    searchSemantic.mockResolvedValue(semanticResponse({ results: [hit(3)] }));
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [archiveItem(3)],
      matchingNoticeNums: [3],
    });
    getCacheOnlySearchMatches.mockResolvedValue([
      { ...archiveItem(3), isDone: undefined },
      { ...archiveItem(5), isDone: undefined },
    ]);

    const result = await service.search(baseParams());

    expect(getCacheOnlySearchMatches).toHaveBeenCalledWith({
      search: '임대차',
      proposer: '',
    });
    expect(result.items.map((item) => item.num)).toEqual([3, 5]);
    expect(result.total).toBe(2);
    expect(result.items[0].relevance).toBeDefined();
    expect(result.items[1].relevance).toBeUndefined();
  });

  it('skips cache-only matches when a date filter applies', async () => {
    parseDateRange.mockReturnValue({
      startDate: new Date('2026-01-01T00:00:00+09:00'),
      endDate: undefined,
      startDateRaw: '2026-01-01',
      endDateRaw: '',
    });
    searchSemantic.mockResolvedValue(semanticResponse({ results: [hit(3)] }));
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [archiveItem(3)],
      matchingNoticeNums: [3],
    });

    await service.search(baseParams({ startDate: '2026-01-01' }));

    expect(getCacheOnlySearchMatches).not.toHaveBeenCalled();
  });

  it('skips cache-only matches when scoped to ended notices', async () => {
    searchSemantic.mockResolvedValue(semanticResponse({ results: [hit(3)] }));
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [archiveItem(3)],
      matchingNoticeNums: [3],
    });

    await service.search(baseParams({ isDone: true }));

    expect(getCacheOnlySearchMatches).not.toHaveBeenCalled();
  });

  it('paginates the combined relevance-ordered list', async () => {
    const hits = [5, 4, 3, 2, 1].map((num, idx) => hit(num, 0.9 - idx * 0.05));
    searchSemantic.mockResolvedValue(semanticResponse({ results: hits }));
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [3, 2].map((num) => archiveItem(num)),
      matchingNoticeNums: [5, 4, 3, 2, 1],
    });

    const result = await service.search(baseParams({ page: 2, limit: 2 }));

    expect(getArchiveNoticesByRankedNums).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 2, limit: 2 }),
    );
    expect(getChangeEventCountsByNoticeNums).toHaveBeenCalledWith([3, 2]);
    expect(result.items.map((item) => item.num)).toEqual([3, 2]);
    expect(result.total).toBe(5);
    expect(result.totalPages).toBe(3);
    expect(result.page).toBe(2);
  });

  it('rethrows a client-contract error from the engine', async () => {
    searchSemantic.mockRejectedValue(new BadRequestException('bad'));

    await expect(service.search(baseParams())).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('degrades to keyword results on an unexpected engine error', async () => {
    searchSemantic.mockRejectedValue(new Error('boom'));

    const result = await service.search(baseParams({ searchMode: 'auto' }));

    expect(getArchivedNotices).toHaveBeenCalled();
    expect(result.appliedMode).toBe('keyword');
    expect(result.semantic?.mode).toBe('keyword_fallback');
  });
  it('ranks filtered law identities ahead of dense hits only in auto mode', async () => {
    searchSemantic.mockResolvedValue(
      semanticResponse({ results: [hit(2), hit(1)], weakResults: [hit(3)] }),
    );
    findLegalIdentityCandidates.mockResolvedValue({ noticeNums: [1, 3] });
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [archiveItem(1), archiveItem(3), archiveItem(2)],
      matchingNoticeNums: [1, 3, 2],
    });
    const result = await service.search(
      baseParams({
        searchMode: 'auto',
        search: '형법',
        proposer: '홍길동',
        isDone: true,
      }),
    );
    expect(findLegalIdentityCandidates).toHaveBeenCalledWith(
      expect.objectContaining({
        query: '형법',
        proposer: '홍길동',
        isDone: true,
      }),
    );
    expect(getArchiveNoticesByRankedNums).toHaveBeenCalledWith(
      expect.objectContaining({ noticeNums: [1, 3, 2] }),
    );
    expect(result.items.map((item) => item.num)).toEqual([1, 3, 2]);
    expect(result.semantic?.weakResults).toEqual([]);
    findLegalIdentityCandidates.mockClear();
    await service.search(
      baseParams({ searchMode: 'semantic', search: '형법' }),
    );
    expect(findLegalIdentityCandidates).not.toHaveBeenCalled();
    expect(getArchiveNoticesByRankedNums).toHaveBeenLastCalledWith(
      expect.objectContaining({ noticeNums: [2, 1] }),
    );
  });

  it('bypasses inference for a complete identifier and retains archive scope', async () => {
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [archiveItem(2222564)],
      matchingNoticeNums: [2222564],
    });
    const result = await service.search(
      baseParams({
        searchMode: 'auto',
        search: '의안번호: 2222564',
        isDone: true,
      }),
    );
    expect(searchSemantic).not.toHaveBeenCalled();
    expect(getArchiveNoticesByRankedNums).toHaveBeenCalledWith(
      expect.objectContaining({ noticeNums: [2222564], isDone: true }),
    );
    expect(result.items.map((item) => item.num)).toEqual([2222564]);
  });

  it('exposes a correction without replacing the original semantic query', async () => {
    searchSemantic.mockResolvedValue(semanticResponse());
    findLegalIdentityCandidates.mockResolvedValue({
      noticeNums: [],
      suggestedQuery: '주택임대차보호법',
    });
    const result = await service.search(
      baseParams({ searchMode: 'auto', search: '주택임대차보호볍' }),
    );
    expect(searchSemantic).toHaveBeenCalledWith('주택임대차보호볍', 20);
    expect(result.semantic?.suggestedQuery).toBe('주택임대차보호법');
    expect(result.items).toEqual([]);
  });

  it('leaves non-identifier zero results unchanged', async () => {
    searchSemantic.mockResolvedValue(semanticResponse());
    const result = await service.search(
      baseParams({ searchMode: 'auto', search: '제10조' }),
    );
    expect(findLegalIdentityCandidates).not.toHaveBeenCalled();
    expect(result.items).toEqual([]);
    expect(result.semantic?.suggestedQuery).toBeUndefined();
  });
  it('skips the recent cache for an identifier already present in the archive', async () => {
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [archiveItem(2222564)],
      matchingNoticeNums: [2222564],
    });
    await service.search(baseParams({ searchMode: 'auto', search: '2222564' }));
    expect(getCacheOnlySearchMatches).not.toHaveBeenCalled();
    expect(searchSemantic).not.toHaveBeenCalled();
  });

  it('bounds the merged exact and dense candidate window', async () => {
    const preferred = Array.from({ length: 15 }, (_, i) => i + 1);
    const dense = Array.from({ length: 25 }, (_, i) => hit(i + 10));
    findLegalIdentityCandidates.mockResolvedValue({ noticeNums: preferred });
    searchSemantic.mockResolvedValue(semanticResponse({ results: dense }));
    await service.search(baseParams({ searchMode: 'auto', search: '형법' }));
    expect(getArchiveNoticesByRankedNums).toHaveBeenCalledWith(
      expect.objectContaining({
        noticeNums: Array.from({ length: 20 }, (_, i) => i + 1),
      }),
    );
  });
  it('fills a page across the archive and cache boundary without off-page duplicates', async () => {
    searchSemantic.mockResolvedValue(
      semanticResponse({ results: [hit(4), hit(3), hit(2)] }),
    );
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [archiveItem(2)],
      matchingNoticeNums: [4, 3, 2],
    });
    getCacheOnlySearchMatches.mockResolvedValue([
      archiveItem(4),
      archiveItem(8),
      archiveItem(7),
    ]);
    const result = await service.search(baseParams({ page: 2, limit: 2 }));
    expect(result.items.map((item) => item.num)).toEqual([2, 8]);
    expect(result.totalPages).toBe(3);
    expect(result.stats).toEqual(
      expect.objectContaining({
        archiveCount: 3,
        cacheCount: 3,
        matchedCacheCount: 2,
        mergedCount: 5,
      }),
    );
    expect(getChangeEventCountsByNoticeNums).toHaveBeenCalledWith([2]);
  });

  it('preserves weak tier deduplication and skips change counts on cache-only pages', async () => {
    searchSemantic.mockResolvedValue(
      semanticResponse({
        results: [hit(4)],
        weakResults: [hit(4, 0.3), hit(2, 0.3)],
      }),
    );
    findLegalIdentityCandidates.mockResolvedValue({ noticeNums: [4] });
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [],
      matchingNoticeNums: [4],
    });
    getCacheOnlySearchMatches.mockResolvedValue([
      archiveItem(4),
      archiveItem(8),
      archiveItem(7),
    ]);
    const result = await service.search(
      baseParams({ searchMode: 'auto', search: '형법', page: 3, limit: 1 }),
    );
    expect(result.items.map((item) => item.num)).toEqual([7]);
    expect(result.semantic?.weakResults.map((item) => item.noticeNum)).toEqual([
      2,
    ]);
    expect(result.total).toBe(3);
    expect(getChangeEventCountsByNoticeNums).not.toHaveBeenCalled();
  });

  it('does not consult the cache for an out-of-range page of an archived exact number', async () => {
    getArchiveNoticesByRankedNums.mockResolvedValue({
      items: [],
      matchingNoticeNums: [2222564],
    });
    const result = await service.search(
      baseParams({ searchMode: 'auto', search: '2222564', page: 2, limit: 1 }),
    );
    expect(result.items).toEqual([]);
    expect(result.total).toBe(1);
    expect(getCacheOnlySearchMatches).not.toHaveBeenCalled();
    expect(getChangeEventCountsByNoticeNums).not.toHaveBeenCalled();
  });
});
