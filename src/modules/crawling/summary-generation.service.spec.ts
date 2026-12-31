import { Test, TestingModule } from '@nestjs/testing';
import { SummaryGenerationService } from './summary-generation.service';
import { AiSummaryService } from '../ai-summary/ai-summary.service';
import { NoticeArchiveService } from '../notice/notice-archive.service';
import { CrawlingCoreService } from './crawling-core.service';
import { type ITableData } from 'pal-crawl';
import { type CachedNotice } from '../../types/cache.types';

describe('SummaryGenerationService', () => {
  let service: SummaryGenerationService;
  let aiSummaryService: AiSummaryService;
  let crawlingCoreService: CrawlingCoreService;
  let noticeArchiveService: NoticeArchiveService;

  const mockNotice: ITableData = {
    num: 1,
    subject: '테스트 입법예고',
    proposerCategory: '정부',
    committee: '법제사법위원회',
    numComments: 5,
    link: '/test/link/1',
    contentId: 'content-1',
    attachments: { pdfFile: '', hwpFile: '' },
  };

  const mockNoticeWithoutContentId: ITableData = {
    num: 2,
    subject: '컨텐츠 ID 없는 입법예고',
    proposerCategory: '의원',
    committee: '국정감사위원회',
    numComments: 3,
    link: '/test/link/2',
    contentId: null,
    attachments: { pdfFile: '', hwpFile: '' },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SummaryGenerationService,
        {
          provide: AiSummaryService,
          useValue: {
            isEnabled: jest.fn(),
            summarizeWithOutcome: jest.fn(),
          },
        },
        {
          provide: NoticeArchiveService,
          useValue: {
            getSummaryStateByNoticeNums: jest.fn(),
            updateSummaryStateByNoticeNum: jest.fn(),
            getLatestProposalReasonForNotice: jest.fn().mockResolvedValue(null),
          },
        },
        {
          provide: CrawlingCoreService,
          useValue: {
            getContent: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<SummaryGenerationService>(SummaryGenerationService);
    aiSummaryService = module.get<AiSummaryService>(AiSummaryService);
    crawlingCoreService = module.get<CrawlingCoreService>(CrawlingCoreService);
    noticeArchiveService =
      module.get<NoticeArchiveService>(NoticeArchiveService);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('enrichNoticesWithSummary', () => {
    it('should return notices with cached summaries when available', async () => {
      const existingNotices = new Map([
        [
          1,
          {
            ...mockNotice,
            aiSummary: '캐시된 요약',
            aiSummaryStatus: 'ready' as const,
          },
        ],
      ]);

      const result = await service.enrichNoticesWithSummary(
        [mockNotice],
        existingNotices,
      );

      expect(result).toEqual([
        {
          ...mockNotice,
          aiSummary: '캐시된 요약',
          aiSummaryStatus: 'ready',
        },
      ]);
      expect(aiSummaryService.summarizeWithOutcome).not.toHaveBeenCalled();
    });

    it('should return notices with archived summaries when available', async () => {
      const archiveSummaryStates = new Map([
        [
          1,
          {
            isDone: false,
            aiSummary: '아카이브된 요약',
            aiSummaryStatus: 'ready' as const,
          },
        ],
      ]);

      const result = await service.enrichNoticesWithSummary(
        [mockNotice],
        new Map(),
        archiveSummaryStates,
      );

      expect(result).toEqual([
        {
          ...mockNotice,
          aiSummary: '아카이브된 요약',
          aiSummaryStatus: 'ready',
        },
      ]);
      expect(aiSummaryService.summarizeWithOutcome).not.toHaveBeenCalled();
    });

    it('should generate a new summary when archive state is not_requested', async () => {
      // Simulates a notice archived by executeFullSync without a summary
      const archiveSummaryStates = new Map([
        [
          1,
          {
            isDone: false,
            aiSummary: null,
            aiSummaryStatus: 'not_requested' as const,
          },
        ],
      ]);

      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
        title: 'Test Title',
        proposalReason: 'Test Proposal Reason',
      });
      (aiSummaryService.summarizeWithOutcome as jest.Mock).mockResolvedValue({
        status: 'accepted',
        summary: '새로운 요약',
      });

      const result = await service.enrichNoticesWithSummary(
        [mockNotice],
        new Map(),
        archiveSummaryStates,
      );

      expect(result[0].aiSummary).toBe('새로운 요약');
      expect(result[0].aiSummaryStatus).toBe('ready');
      expect(aiSummaryService.summarizeWithOutcome).toHaveBeenCalled();
    });

    it('should retry unavailable archived summaries when option is enabled', async () => {
      const archiveSummaryStates = new Map([
        [
          1,
          {
            isDone: false,
            aiSummary: null,
            aiSummaryStatus: 'unavailable' as const,
          },
        ],
      ]);

      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
        title: 'Test Title',
        proposalReason: 'Test Proposal Reason',
      });
      (aiSummaryService.summarizeWithOutcome as jest.Mock).mockResolvedValue({
        status: 'accepted',
        summary: '새로운 요약',
      });

      const result = await service.enrichNoticesWithSummary(
        [mockNotice],
        new Map(),
        archiveSummaryStates,
        { retryUnavailableArchiveSummary: true },
      );

      expect(result).toEqual([
        {
          ...mockNotice,
          aiSummary: '새로운 요약',
          aiSummaryStatus: 'ready',
        },
      ]);
      expect(aiSummaryService.summarizeWithOutcome).toHaveBeenCalledWith(
        'Test Title',
        'Test Proposal Reason',
      );
    });

    it('should generate new summaries when no cache or archive available', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
        title: 'Test Title',
        proposalReason: 'Test Proposal Reason',
      });
      (aiSummaryService.summarizeWithOutcome as jest.Mock).mockResolvedValue({
        status: 'accepted',
        summary: '새로운 요약',
      });

      const result = await service.enrichNoticesWithSummary([mockNotice]);

      expect(result).toEqual([
        {
          ...mockNotice,
          aiSummary: '새로운 요약',
          aiSummaryStatus: 'ready',
        },
      ]);
      expect(aiSummaryService.summarizeWithOutcome).toHaveBeenCalledWith(
        'Test Title',
        'Test Proposal Reason',
      );
    });

    it('should handle empty notices array', async () => {
      const result = await service.enrichNoticesWithSummary([]);

      expect(result).toEqual([]);
    });

    it('should process multiple notices with concurrency', async () => {
      const notices = [mockNotice, mockNoticeWithoutContentId];
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
        title: 'Test Title',
        proposalReason: 'Test Proposal Reason',
      });
      (aiSummaryService.summarizeWithOutcome as jest.Mock).mockResolvedValue({
        status: 'accepted',
        summary: '요약',
      });

      const result = await service.enrichNoticesWithSummary(notices);

      expect(result).toHaveLength(2);
      expect(result[0].aiSummary).toBe('요약');
      expect(result[1].aiSummary).toBeNull();
      expect(result[1].aiSummaryStatus).toBe('not_supported');
    });
  });

  describe('generateSummaryForNotice', () => {
    it('preserves the existing outside-try chain lookup failure for notices without content ids', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      const error = new Error('chain read failed');
      (
        noticeArchiveService.getLatestProposalReasonForNotice as jest.Mock
      ).mockRejectedValue(error);
      await expect(
        service.generateSummaryForNotice(mockNoticeWithoutContentId),
      ).rejects.toBe(error);
      expect(aiSummaryService.summarizeWithOutcome).not.toHaveBeenCalled();
    });

    it('preserves the existing inside-try chain lookup failure for content-id notices', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue(null);
      (
        noticeArchiveService.getLatestProposalReasonForNotice as jest.Mock
      ).mockRejectedValue(new Error('chain read failed'));
      await expect(
        service.generateSummaryForNotice(mockNotice),
      ).resolves.toEqual({
        aiSummary: null,
        aiSummaryStatus: 'unavailable',
      });
      expect(aiSummaryService.summarizeWithOutcome).not.toHaveBeenCalled();
    });

    it.each([
      ['content-id', mockNotice, 'contentId=content-1'],
      ['no-content-id', mockNoticeWithoutContentId, 'num=2'],
    ] as const)(
      'preserves summary truthiness and response log identity for %s',
      async (_kind, notice, identity) => {
        (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
        (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
          title: 'Live title',
          proposalReason: '  live reason  ',
        });
        (
          noticeArchiveService.getLatestProposalReasonForNotice as jest.Mock
        ).mockResolvedValue('  chain reason  ');
        const log = jest
          .spyOn(service['logger'], 'log')
          .mockImplementation(() => {});
        for (const summary of [null, '', ' ', 'summary']) {
          (
            aiSummaryService.summarizeWithOutcome as jest.Mock
          ).mockResolvedValue({
            status: summary ? 'accepted' : 'unavailable',
            summary,
          });
          await expect(
            service.generateSummaryForNotice(notice, {
              logOllamaActivity: true,
              phase: 'refactor',
              index: 0,
              total: 2,
            }),
          ).resolves.toEqual({
            aiSummary: summary,
            aiSummaryStatus: summary ? 'ready' : 'unavailable',
          });
          expect(log).toHaveBeenLastCalledWith(
            `[Ollama][refactor] Response summary 1/2 (${identity}, success=${!!summary})`,
          );
        }
        expect(aiSummaryService.summarizeWithOutcome).toHaveBeenLastCalledWith(
          notice.contentId ? 'Live title' : notice.subject,
          notice.contentId ? 'live reason' : 'chain reason',
        );
      },
    );

    it.each([mockNotice, mockNoticeWithoutContentId])(
      'preserves unavailable status for inference rejection on notice $num',
      async (notice) => {
        (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
        (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
          proposalReason: 'reason',
        });
        (
          noticeArchiveService.getLatestProposalReasonForNotice as jest.Mock
        ).mockResolvedValue('reason');
        (aiSummaryService.summarizeWithOutcome as jest.Mock).mockRejectedValue(
          'provider rejected',
        );
        await expect(service.generateSummaryForNotice(notice)).resolves.toEqual(
          { aiSummary: null, aiSummaryStatus: 'unavailable' },
        );
      },
    );

    it('should return not_requested when AI summary is disabled', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(false);

      const result = await service.generateSummaryForNotice(mockNotice);

      expect(result).toEqual({
        aiSummary: null,
        aiSummaryStatus: 'not_requested',
      });
      expect(crawlingCoreService.getContent).not.toHaveBeenCalled();
    });

    it('should return not_supported when notice has no contentId', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);

      const result = await service.generateSummaryForNotice(
        mockNoticeWithoutContentId,
      );

      expect(result).toEqual({
        aiSummary: null,
        aiSummaryStatus: 'not_supported',
      });
      expect(crawlingCoreService.getContent).not.toHaveBeenCalled();
    });

    it('should use the latest proposalReason from the change chain when archive snapshot is empty', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (
        noticeArchiveService.getLatestProposalReasonForNotice as jest.Mock
      ).mockResolvedValue('제네시스 이후 보정된 제안이유');
      (aiSummaryService.summarizeWithOutcome as jest.Mock).mockResolvedValue({
        status: 'accepted',
        summary: '변경 체인 기반 요약',
      });

      const result = await service.generateSummaryForNotice(
        mockNoticeWithoutContentId,
      );

      expect(result).toEqual({
        aiSummary: '변경 체인 기반 요약',
        aiSummaryStatus: 'ready',
      });
      expect(aiSummaryService.summarizeWithOutcome).toHaveBeenCalledWith(
        '컨텐츠 ID 없는 입법예고',
        '제네시스 이후 보정된 제안이유',
      );
    });

    it('should return not_supported when content has no proposalReason', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
        title: 'Test Title',
        proposalReason: '',
      });

      const result = await service.generateSummaryForNotice(mockNotice);

      expect(result).toEqual({
        aiSummary: null,
        aiSummaryStatus: 'not_supported',
      });
      // The chain is the last source consulted before giving up on the row.
      expect(
        noticeArchiveService.getLatestProposalReasonForNotice,
      ).toHaveBeenCalledWith(mockNotice.num);
      expect(aiSummaryService.summarizeWithOutcome).not.toHaveBeenCalled();
    });

    it('should summarize a contentId row from the change chain when the content payload has no proposalReason', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
        title: 'Test Title',
        proposalReason: '',
      });
      (
        noticeArchiveService.getLatestProposalReasonForNotice as jest.Mock
      ).mockResolvedValue('LIKMS 복구 제안이유');
      (aiSummaryService.summarizeWithOutcome as jest.Mock).mockResolvedValue({
        status: 'accepted',
        summary: '체인 기반 요약',
      });

      const result = await service.generateSummaryForNotice(mockNotice);

      expect(result).toEqual({
        aiSummary: '체인 기반 요약',
        aiSummaryStatus: 'ready',
      });
      expect(aiSummaryService.summarizeWithOutcome).toHaveBeenCalledWith(
        'Test Title',
        'LIKMS 복구 제안이유',
      );
    });

    it('should use a caller-resolved proposalReason for a contentId row before reading the change chain', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
        title: 'Test Title',
        proposalReason: '',
      });
      (aiSummaryService.summarizeWithOutcome as jest.Mock).mockResolvedValue({
        status: 'accepted',
        summary: '회수 경로 요약',
      });

      const result = await service.generateSummaryForNotice({
        ...mockNotice,
        proposalReason: '회수된 제안이유',
      } as CachedNotice);

      expect(result).toEqual({
        aiSummary: '회수 경로 요약',
        aiSummaryStatus: 'ready',
      });
      expect(aiSummaryService.summarizeWithOutcome).toHaveBeenCalledWith(
        'Test Title',
        '회수된 제안이유',
      );
      expect(
        noticeArchiveService.getLatestProposalReasonForNotice,
      ).not.toHaveBeenCalled();
    });

    it('should fall back to the notice subject when the content payload is unavailable', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue(null);
      (
        noticeArchiveService.getLatestProposalReasonForNotice as jest.Mock
      ).mockResolvedValue('체인에서 회수한 제안이유');
      (aiSummaryService.summarizeWithOutcome as jest.Mock).mockResolvedValue({
        status: 'accepted',
        summary: '제목 대체 요약',
      });

      const result = await service.generateSummaryForNotice(mockNotice);

      expect(result).toEqual({
        aiSummary: '제목 대체 요약',
        aiSummaryStatus: 'ready',
      });
      expect(aiSummaryService.summarizeWithOutcome).toHaveBeenCalledWith(
        mockNotice.subject,
        '체인에서 회수한 제안이유',
      );
    });

    it('should return ready status when summary is generated successfully', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
        title: 'Test Title',
        proposalReason: 'Test Proposal Reason',
      });
      (aiSummaryService.summarizeWithOutcome as jest.Mock).mockResolvedValue({
        status: 'accepted',
        summary: '성공적인 요약',
      });

      const result = await service.generateSummaryForNotice(mockNotice);

      expect(result).toEqual({
        aiSummary: '성공적인 요약',
        aiSummaryStatus: 'ready',
      });
      expect(aiSummaryService.summarizeWithOutcome).toHaveBeenCalledWith(
        'Test Title',
        'Test Proposal Reason',
      );
      // The healthy path must not pay for an extra chain read.
      expect(
        noticeArchiveService.getLatestProposalReasonForNotice,
      ).not.toHaveBeenCalled();
    });

    it('should return unavailable status when summary generation fails', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockRejectedValue(
        new Error('Content fetch failed'),
      );

      const result = await service.generateSummaryForNotice(mockNotice);

      expect(result).toEqual({
        aiSummary: null,
        aiSummaryStatus: 'unavailable',
      });
    });

    it('should return unavailable status when Ollama returns null', async () => {
      (aiSummaryService.isEnabled as jest.Mock).mockReturnValue(true);
      (crawlingCoreService.getContent as jest.Mock).mockResolvedValue({
        title: 'Test Title',
        proposalReason: 'Test Proposal Reason',
      });
      (aiSummaryService.summarizeWithOutcome as jest.Mock).mockResolvedValue({
        status: 'unavailable',
        summary: null,
      });

      const result = await service.generateSummaryForNotice(mockNotice);

      expect(result).toEqual({
        aiSummary: null,
        aiSummaryStatus: 'unavailable',
      });
    });
  });
});
