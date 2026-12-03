import { NoticeSearchService } from './notice-search.service';

describe('NoticeSearchService', () => {
  it('fetches and returns the requested archive page when crawler results are not merged', async () => {
    const archiveItems = [
      {
        num: 2200100,
        subject: '두 번째 페이지 법률안',
        proposerCategory: '정부',
        committee: '법제사법위원회',
        link: 'https://example.test/notices/2200100',
        contentId: 'content-2200100',
        isDone: false,
        aiSummary: null,
        aiSummaryStatus: 'not_requested',
        attachments: { pdfFile: '', hwpFile: '' },
        archiveStartedAt: null,
      },
    ];
    const noticeArchiveService = {
      getArchiveNotices: jest.fn().mockResolvedValue({
        items: archiveItems,
        total: 201,
      }),
    };
    const crawlingCoreService = {
      search: jest.fn(),
      searchDone: jest.fn(),
    };
    const service = new NoticeSearchService(
      noticeArchiveService as any,
      crawlingCoreService as any,
    );

    const result = await service.searchNotices({
      keyword: '법률안',
      page: 4,
      limit: 50,
    });

    expect(noticeArchiveService.getArchiveNotices).toHaveBeenCalledWith(
      expect.objectContaining({ page: 4, limit: 50 }),
    );
    expect(crawlingCoreService.search).not.toHaveBeenCalled();
    expect(crawlingCoreService.searchDone).not.toHaveBeenCalled();
    expect(result.items).toEqual([
      expect.objectContaining({ num: 2200100, isArchived: true }),
    ]);
    expect(result.total).toBe(201);
  });
  it('keeps delimiter-containing search tuples independent while requests overlap', async () => {
    const archive = {
      getArchiveNotices: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    };
    const service = new NoticeSearchService(archive as never, {} as never);
    const queries = [
      { keyword: 'alpha|beta', proposer: 'gamma', page: 2, limit: 10 },
      { keyword: 'alpha', proposer: 'beta|gamma', page: 2, limit: 10 },
    ];
    const results = await Promise.all(
      queries.map((query) => service.searchNotices(query)),
    );
    expect(archive.getArchiveNotices).toHaveBeenCalledTimes(2);
    expect(results.map((result) => [result.keyword, result.proposer])).toEqual(
      queries.map((query) => [query.keyword, query.proposer]),
    );
  });

  it('coalesces identical normalized searches and releases the entry after completion', async () => {
    const archive = {
      getArchiveNotices: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    };
    const service = new NoticeSearchService(archive as never, {} as never);
    const query = { keyword: 'alpha', proposer: 'beta', page: 2, limit: 10 };
    const results = await Promise.all([
      service.searchNotices({
        ...query,
        keyword: ' alpha ',
        proposer: ' beta ',
      }),
      service.searchNotices({ ...query, includeDone: true }),
    ]);
    expect(archive.getArchiveNotices).toHaveBeenCalledTimes(1);
    expect(results[0]).toEqual(results[1]);
    await service.searchNotices(query);
    expect(archive.getArchiveNotices).toHaveBeenCalledTimes(2);
  });
});
