import { CrawlingCoreService } from './crawling-core.service';
import { BrowserLeaseManagerService } from './browser-lease-manager.service';

// Run explicitly with Jest's e2e regex; never start schedulers or write archives.
describe('Live crawler package compatibility', () => {
  const service = new CrawlingCoreService({} as BrowserLeaseManagerService);
  const originalEnv = { ...process.env };

  beforeAll(() => {
    process.env.CRAWLING_NSM_SOURCE = 'likms';
    process.env.CRAWLING_NSM_ENABLED = 'true';
    process.env.CRAWLING_PAL_ENABLED = 'true';
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  for (const completed of [false, true]) {
    it(`collects a nonempty PAL ${completed ? 'completed' : 'ongoing'} list and matching detail`, async () => {
      const page = completed
        ? await service.searchDone({ pageIndex: 1, pageUnit: 10 })
        : await service.search({ pageIndex: 1, pageUnit: 10 });
      expect(page.total).toBeGreaterThan(0);
      expect(page.items.length).toBeGreaterThan(0);
      const item = page.items[0];
      expect(item.num).toBeGreaterThan(0);
      expect(item.subject.trim()).not.toBe('');
      expect(item.contentId).toBeTruthy();
      const detail = completed
        ? await service.getDoneContent(item.contentId!)
        : await service.getContent(item.contentId!);
      expect(detail.billNumber).toBe(String(item.num));
      expect(detail.title.trim()).not.toBe('');
      expect(detail.proposer).toBeTruthy();
      expect(detail.proposalDate).toBeTruthy();
      expect(detail.committee).toBeTruthy();
      expect(detail.noticePeriod).toBeTruthy();
      expect(detail.proposalReason?.trim().length).toBeGreaterThan(30);
      console.log(
        JSON.stringify({
          source: completed ? 'pal-completed' : 'pal',
          total: page.total,
          count: page.items.length,
          num: item.num,
          title: detail.title,
          reasonLength: detail.proposalReason?.length,
        }),
      );
    }, 120_000);
  }

  it('collects LIKMS bills through the backend port and preserves numeric archive keys', async () => {
    const pages = service.getAllNsmPages({}, { maxPages: 1 });
    const first = await pages.next();
    await pages.return(undefined);
    expect(first.done).toBe(false);
    const page = first.value!;
    expect(page.total).toBeGreaterThan(0);
    expect(page.items.length).toBeGreaterThan(0);
    const bills = page.items.filter(CrawlingCoreService.isCrawlableNsmBill);
    expect(bills.length).toBeGreaterThan(0);
    for (const bill of bills) {
      const notice = CrawlingCoreService.nsmBillToCachedNotice(bill);
      expect(Number.isSafeInteger(notice.num)).toBe(true);
      expect(notice.subject.trim()).not.toBe('');
      expect(notice.link).toContain('likms.assembly.go.kr');
    }
    const item = bills[0];
    const detail = await service.getNsmDetail(item.billNo);
    expect(detail.billNo).toBe(item.billNo);
    expect(detail.title.trim()).not.toBe('');
    expect(detail.proposer).toBeTruthy();
    expect(detail.proposalDate).toBeTruthy();
    console.log(
      JSON.stringify({
        source: 'likms',
        total: page.total,
        count: page.items.length,
        accepted: bills.length,
        billNo: item.billNo,
        title: detail.title,
      }),
    );
  }, 120_000);
});
