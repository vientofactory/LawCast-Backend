import { Test, TestingModule } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ConfigService } from '@nestjs/config';
import {
  NotificationService,
  type ChangeNotificationPayload,
} from './notification.service';
import { NoticeChangeSource } from '../change-tracking/notice-change-source.enum';
import { CHANGE_EVENT_TYPE } from '../change-tracking/notice-change-event.entity';
import { CacheService } from '../cache/cache.service';
import { LoggerUtils } from '../../utils/logger.utils';
import { Webhook } from '../webhook/webhook.entity';
import {
  MessageBuilder,
  Webhook as DiscordWebhook,
} from 'discord-webhook-node';

jest.mock('discord-webhook-node');
const MockedDiscordWebhook = DiscordWebhook as jest.MockedClass<
  typeof DiscordWebhook
>;
const MockedMessageBuilder = MessageBuilder as jest.MockedClass<
  typeof MessageBuilder
>;

describe('NotificationService', () => {
  let service: NotificationService;
  let cacheService: CacheService;
  let mockDiscordWebhook: jest.Mocked<DiscordWebhook>;
  let mockMessageBuilder: jest.Mocked<MessageBuilder>;

  beforeEach(async () => {
    // Mock MessageBuilder
    mockMessageBuilder = {
      setTitle: jest.fn().mockReturnThis(),
      setDescription: jest.fn().mockReturnThis(),
      setAuthor: jest.fn().mockReturnThis(),
      addField: jest.fn().mockReturnThis(),
      setColor: jest.fn().mockReturnThis(),
      setTimestamp: jest.fn().mockReturnThis(),
      setFooter: jest.fn().mockReturnThis(),
    } as any;

    // Mock DiscordWebhook
    mockDiscordWebhook = {
      setUsername: jest.fn(),
      send: jest.fn(),
    } as any;

    MockedMessageBuilder.mockImplementation(() => mockMessageBuilder);
    MockedDiscordWebhook.mockImplementation(() => mockDiscordWebhook);

    jest.spyOn(LoggerUtils, 'getContextLogger').mockReturnValue({
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    } as any);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationService,
        CacheService,
        {
          provide: CACHE_MANAGER,
          useValue: {
            set: jest.fn(),
            get: jest.fn(),
            del: jest.fn(),
            reset: jest.fn(),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'frontend.urls') {
                return ['http://localhost:5173'];
              }
              return undefined;
            }),
          },
        },
      ],
    }).compile();

    service = module.get<NotificationService>(NotificationService);
    cacheService = module.get<CacheService>(CacheService);
  });

  afterEach(() => {
    // Clear all mocks
    jest.clearAllMocks();
  });

  describe('sendDiscordNotificationBatch', () => {
    const mockNotice = {
      num: 1,
      subject: '테스트 법률안',
      proposerCategory: '정부',
      committee: '법제사법위원회',
      link: 'https://example.com/notice/1',
      contentId: null,
      attachments: { pdfFile: '', hwpFile: '' },
    };

    const mockWebhooks: Webhook[] = [
      {
        id: 1,
        url: 'https://discord.com/api/webhooks/1/token1',
        isActive: true,
      } as Webhook,
      {
        id: 2,
        url: 'https://discord.com/api/webhooks/2/token2',
        isActive: true,
      } as Webhook,
    ];

    it('should successfully send notifications to all webhooks', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      await service.sendDiscordNotificationBatch(mockNotice, mockWebhooks);

      expect(MockedDiscordWebhook).toHaveBeenCalledTimes(2);
      expect(mockDiscordWebhook.setUsername).toHaveBeenCalledWith(
        'LawCast 알리미',
      );
      expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(2);
    });

    it('should handle webhook sending failures', async () => {
      mockDiscordWebhook.send
        .mockResolvedValueOnce(undefined) // First succeeds
        .mockRejectedValueOnce(new Error('Network error')); // Second fails

      await service.sendDiscordNotificationBatch(mockNotice, mockWebhooks);

      expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(2);
    });

    it('should create correct embed message', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      await service.sendDiscordNotificationBatch(mockNotice, [mockWebhooks[0]]);

      expect(mockMessageBuilder.setTitle).toHaveBeenCalledWith(
        '새로운 국회 입법예고',
      );
      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '법률안명',
        '테스트 법률안',
        false,
      );
      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '의안번호',
        '1',
        true,
      );
      expect(mockMessageBuilder.addField).not.toHaveBeenCalledWith(
        '제안자 구분',
        expect.anything(),
        expect.anything(),
      );
      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '소관위원회',
        '법제사법위원회',
        true,
      );
      expect(mockMessageBuilder.setColor).toHaveBeenCalledWith(0x3b82f6);
      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '자세히 보기',
        '[입법예고 전문](http://localhost:5173/notices/1)',
        false,
      );
    });

    it('should fall back to pending label when committee is empty', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      await service.sendDiscordNotificationBatch(
        {
          num: 1,
          subject: '테스트 법률안',
          proposerCategory: '정부',
          committee: '',
          link: 'https://example.com/notice/1',
          contentId: null,
          attachments: { pdfFile: '', hwpFile: '' },
        },
        [mockWebhooks[0]],
      );

      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '소관위원회',
        '(미정)',
        true,
      );
    });

    it('should include precomputed aiSummary when provided', async () => {
      const summarized = '핵심 정책 변화와 영향 중심의 사전 생성 요약입니다.';
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      await service.sendDiscordNotificationBatch(
        {
          num: 1,
          subject: '테스트 법률안',
          proposerCategory: '정부',
          committee: '법제사법위원회',
          link: 'https://example.com/notice/1',
          contentId: 'PRC_TEST_CONTENT_ID',
          aiSummary: summarized,
          attachments: { pdfFile: '', hwpFile: '' },
        },
        [
          {
            id: 1,
            url: 'https://discord.com/api/webhooks/1/token1',
            isActive: true,
          } as Webhook,
        ],
      );

      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '핵심 내용 AI 요약',
        summarized,
        false,
      );
    });

    it('should skip summary field when aiSummary is not precomputed', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      await service.sendDiscordNotificationBatch(
        {
          num: 1,
          subject: '요약 미생성 법률안',
          proposerCategory: '정부',
          committee: '법제사법위원회',
          link: 'https://example.com/notice/1',
          contentId: 'PRC_TEST_CONTENT_ID',
          attachments: { pdfFile: '', hwpFile: '' },
        },
        [
          {
            id: 1,
            url: 'https://discord.com/api/webhooks/1/token1',
            isActive: true,
          } as Webhook,
        ],
      );

      expect(mockMessageBuilder.addField).not.toHaveBeenCalledWith(
        '핵심 내용 AI 요약',
        expect.any(String),
        false,
      );
    });

    it('should include guidance field when proposalReason is missing for NSM notice', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      await service.sendDiscordNotificationBatch(
        {
          num: 1,
          subject: '제안이유 누락 법률안',
          proposerCategory: '정부',
          committee: '법제사법위원회',
          link: 'https://example.com/notice/1',
          contentId: null,
          proposalReason: null,
          aiSummary: null,
          aiSummaryStatus: 'not_supported',
          attachments: { pdfFile: '', hwpFile: '' },
        },
        [
          {
            id: 1,
            url: 'https://discord.com/api/webhooks/1/token1',
            isActive: true,
          } as Webhook,
        ],
      );

      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '안내',
        '법률안 제안이유를 아직 수집하지 못했습니다. 자세히 보기 링크를 통해 국회 페이지에서 직접 확인해 주세요.',
        false,
      );
    });
  });

  describe('sendDiscordNotificationBatch', () => {
    const mockNotice = {
      num: 1,
      subject: '테스트 법률안',
      proposerCategory: '정부',
      committee: '법제사법위원회',
      link: 'https://example.com/notice/1',
      contentId: null,
      attachments: { pdfFile: '', hwpFile: '' },
    };

    const mockWebhooks: Webhook[] = [
      {
        id: 1,
        url: 'https://discord.com/api/webhooks/1/token1',
        isActive: true,
      } as Webhook,
      {
        id: 2,
        url: 'https://discord.com/api/webhooks/2/token2',
        isActive: true,
      } as Webhook,
    ];

    it('returns a successful result for every webhook', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      const results = await service.sendDiscordNotificationBatch(
        mockNotice,
        mockWebhooks,
      );

      expect(results).toHaveLength(2);
      expect(results[0]).toEqual({ webhookId: 1, success: true });
      expect(results[1]).toEqual({ webhookId: 2, success: true });
    });

    it('should return appropriate results for failed webhooks', async () => {
      const error = { response: { status: 404 } };
      mockDiscordWebhook.send
        .mockResolvedValueOnce(undefined) // First succeeds
        .mockRejectedValueOnce(error); // Second fails (404 - deletion target)

      const results = await service.sendDiscordNotificationBatch(
        mockNotice,
        mockWebhooks,
      );

      expect(results).toHaveLength(2);
      expect(results[0]).toEqual({ webhookId: 1, success: true });
      expect(results[1]).toMatchObject({
        webhookId: 2,
        success: false,
        shouldDelete: true,
        error,
      });
    });

    it('should not delete webhooks for temporary errors', async () => {
      const networkError = new Error('Network timeout');
      mockDiscordWebhook.send.mockRejectedValue(networkError);

      const results = await service.sendDiscordNotificationBatch(mockNotice, [
        mockWebhooks[0],
      ]);

      expect(results[0]).toMatchObject({
        webhookId: 1,
        success: false,
        shouldDelete: false,
        error: networkError,
      });
    });
  });

  describe('testWebhook', () => {
    const testWebhookUrl = 'https://discord.com/api/webhooks/1/token1';

    it('should handle successful test webhook', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      const result = await service.testWebhook(testWebhookUrl);

      expect(result).toEqual({ success: true, shouldDelete: false });
      expect(mockDiscordWebhook.setUsername).toHaveBeenCalledWith(
        'LawCast 알리미',
      );
      expect(mockMessageBuilder.setTitle).toHaveBeenCalledWith(
        'LawCast 웹훅 테스트',
      );
      expect(mockMessageBuilder.setColor).toHaveBeenCalledWith(0x10b981);
    });

    it('should handle failed test webhook', async () => {
      const error = { response: { status: 401 } };
      mockDiscordWebhook.send.mockRejectedValue(error);

      const result = await service.testWebhook(testWebhookUrl);

      expect(result).toEqual({
        success: false,
        shouldDelete: true,
        error,
        errorType: 'UNAUTHORIZED',
      });
    });

    it('should not delete webhooks for network errors', async () => {
      const networkError = new Error('Connection timeout');
      mockDiscordWebhook.send.mockRejectedValue(networkError);

      const result = await service.testWebhook(testWebhookUrl);

      expect(result).toEqual({
        success: false,
        shouldDelete: false,
        error: networkError,
        errorType: 'UNKNOWN_ERROR',
      });
    });
  });

  describe('shouldDeleteWebhook (private method behavior)', () => {
    it('should request deletion for 404, 401, 403 errors', async () => {
      const errors = [
        { response: { status: 404 } }, // Not found
        { response: { status: 401 } }, // Unauthorized
        { response: { status: 403 } }, // Forbidden
      ];

      for (const error of errors) {
        mockDiscordWebhook.send.mockRejectedValueOnce(error);
        const result = await service.testWebhook(
          'https://discord.com/api/webhooks/1/token1',
        );
        expect(result.shouldDelete).toBe(true);
      }
    });

    it('should not request deletion for other HTTP errors', async () => {
      const errors = [
        { response: { status: 500 } }, // Server error
        { response: { status: 429 } }, // Rate limit
        new Error('Network error'), // Network error
      ];

      for (const error of errors) {
        mockDiscordWebhook.send.mockRejectedValueOnce(error);
        const result = await service.testWebhook(
          'https://discord.com/api/webhooks/1/token1',
        );
        expect(result.shouldDelete).toBe(false);
      }
    });
  });

  describe('sendDiscordChangeNotificationBatch', () => {
    const mockWebhooks: Webhook[] = [
      {
        id: 10,
        url: 'https://discord.com/api/webhooks/10/token10',
        isActive: true,
      } as Webhook,
    ];

    it('should render changed fields with Korean labels in embed', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      await service.sendDiscordChangeNotificationBatch(
        {
          noticeNum: 2210001,
          subject: '변경 추적 테스트 법률안',
          eventType: CHANGE_EVENT_TYPE.UPDATED,
          source: NoticeChangeSource.ARCHIVE_UPSERT,
          changedFields: ['subject', 'billNumber', 'unknown.field'],
          eventHash: 'hash-test-1',
          eventHeight: 5,
        },
        mockWebhooks,
      );

      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '변경 필드',
        '법률안명, 입법예고 의안번호, 기타(unknown.field)',
        true,
      );

      const detailFieldCall = (
        mockMessageBuilder.addField as jest.Mock
      ).mock.calls.find((call) => call[0] === '자세히 보기');

      expect(detailFieldCall).toBeDefined();
      expect(detailFieldCall?.[2]).toBe(false);
      expect(detailFieldCall?.[1]).toContain(
        'http://localhost:5173/notices/2210001',
      );
      expect(detailFieldCall?.[1]).toContain('cmpFrom=4');
      expect(detailFieldCall?.[1]).toContain('cmpTo=5');
    });
  });

  describe('sendDiscordChangeDigestNotificationBatch', () => {
    const mockWebhooks: Webhook[] = [
      {
        id: 11,
        url: 'https://discord.com/api/webhooks/11/token11',
        isActive: true,
      } as Webhook,
    ];

    it('should send one digest embed when multiple changes are provided', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      const results = await service.sendDiscordChangeDigestNotificationBatch(
        [
          {
            noticeNum: 3310001,
            subject: '법률안 A',
            eventType: CHANGE_EVENT_TYPE.UPDATED,
            source: NoticeChangeSource.ARCHIVE_UPSERT,
            changedFields: ['subject', 'committee'],
            eventHash: 'hash-a',
            eventHeight: 2,
            eventId: 101,
            detectedAt: '2026-07-08T09:00:00.000Z',
          },
          {
            noticeNum: 3310002,
            subject: '법률안 B',
            eventType: CHANGE_EVENT_TYPE.UPDATED,
            source: NoticeChangeSource.ARCHIVE_UPSERT,
            changedFields: ['proposalReason'],
            eventHash: 'hash-b',
            eventHeight: 3,
            eventId: 104,
            detectedAt: '2026-07-08T09:00:10.000Z',
          },
        ],
        mockWebhooks,
      );

      expect(mockMessageBuilder.setTitle).toHaveBeenCalledWith(
        '입법예고 변경 감지 (2건)',
      );
      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '영향 법률안 수',
        '2건',
        true,
      );

      const digestLinkFieldCall = (
        mockMessageBuilder.addField as jest.Mock
      ).mock.calls.find((call) => call[0] === '자세히 보기');

      expect(digestLinkFieldCall).toBeDefined();
      expect(digestLinkFieldCall?.[1]).toContain('/notices/changes?');
      expect(digestLinkFieldCall?.[1]).toContain('fromEventId=101');
      expect(digestLinkFieldCall?.[1]).toContain('toEventId=104');
      expect(digestLinkFieldCall?.[1]).toContain('digest=1');
      expect(digestLinkFieldCall?.[1]).toContain('jumpToFirst=1');
      expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(1);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ webhookId: 11, success: true });
    });
  });

  describe('sendDiscordNoticePeriodEndedBatch', () => {
    const mockWebhooks: Webhook[] = [
      {
        id: 13,
        url: 'https://discord.com/api/webhooks/13/token13',
        isActive: true,
      } as Webhook,
    ];

    it('should render a notice-period-ended embed for isDone changes', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      await service.sendDiscordNoticePeriodEndedBatch(
        {
          noticeNum: 5510001,
          subject: '입법예고 종료 테스트 법률안',
          eventType: CHANGE_EVENT_TYPE.UPDATED,
          source: NoticeChangeSource.ARCHIVE_IS_DONE_SYNC,
          changedFields: ['isDone'],
          eventHash: 'hash-ended-1',
          eventHeight: 9,
        },
        mockWebhooks,
      );

      expect(mockMessageBuilder.setTitle).toHaveBeenCalledWith(
        '입법예고 기간 종료 감지',
      );
      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '처리 상태',
        '입법예고 기간 종료',
        true,
      );

      const detailFieldCall = (
        mockMessageBuilder.addField as jest.Mock
      ).mock.calls.find((call) => call[0] === '자세히 보기');

      expect(detailFieldCall).toBeDefined();
      expect(detailFieldCall?.[1]).toContain('/notices/5510001');
      expect(detailFieldCall?.[1]).toContain('cmpFrom=8');
      expect(detailFieldCall?.[1]).toContain('cmpTo=9');
    });
  });

  describe('sendDiscordNoticePeriodEndedDigestBatch', () => {
    const mockWebhooks: Webhook[] = [
      {
        id: 14,
        url: 'https://discord.com/api/webhooks/14/token14',
        isActive: true,
      } as Webhook,
    ];

    it('should send one digest embed when multiple isDone changes are provided', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      const results = await service.sendDiscordNoticePeriodEndedDigestBatch(
        [
          {
            noticeNum: 6610001,
            subject: '종료 법률안 A',
            eventType: CHANGE_EVENT_TYPE.UPDATED,
            source: NoticeChangeSource.ARCHIVE_IS_DONE_SYNC,
            changedFields: ['isDone'],
            eventHash: 'hash-ended-a',
            eventHeight: 2,
            eventId: 201,
          },
          {
            noticeNum: 6610002,
            subject: '종료 법률안 B',
            eventType: CHANGE_EVENT_TYPE.UPDATED,
            source: NoticeChangeSource.ARCHIVE_IS_DONE_SYNC,
            changedFields: ['isDone'],
            eventHash: 'hash-ended-b',
            eventHeight: 3,
            eventId: 206,
          },
        ],
        mockWebhooks,
      );

      expect(mockMessageBuilder.setTitle).toHaveBeenCalledWith(
        '입법예고 기간 종료 감지 (2건)',
      );
      expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
        '영향 법률안 수',
        '2건',
        true,
      );

      const digestLinkFieldCall = (
        mockMessageBuilder.addField as jest.Mock
      ).mock.calls.find((call) => call[0] === '자세히 보기');

      expect(digestLinkFieldCall).toBeDefined();
      expect(digestLinkFieldCall?.[1]).toContain('/notices/changes?');
      expect(digestLinkFieldCall?.[1]).toContain('fromEventId=201');
      expect(digestLinkFieldCall?.[1]).toContain('toEventId=206');
      expect(digestLinkFieldCall?.[1]).toContain('digest=1');
      expect(digestLinkFieldCall?.[1]).toContain('jumpToFirst=1');
      expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(1);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ webhookId: 14, success: true });
    });
  });

  describe('sendDiscordNotificationDigestBatch', () => {
    const mockWebhooks: Webhook[] = [
      {
        id: 12,
        url: 'https://discord.com/api/webhooks/12/token12',
        isActive: true,
      } as Webhook,
    ];

    it('should send one digest embed when multiple notices are provided', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      const results = await service.sendDiscordNotificationDigestBatch(
        [
          {
            num: 4410001,
            subject: '신규 법률안 A',
            proposerCategory: '정부',
            committee: '법제사법위원회',
            link: 'https://example.com/notices/4410001',
            contentId: 'content-a',
            attachments: { pdfFile: '', hwpFile: '' },
          },
          {
            num: 4410002,
            subject: '신규 법률안 B',
            proposerCategory: '의원',
            committee: '정무위원회',
            link: 'https://example.com/notices/4410002',
            contentId: 'content-b',
            attachments: { pdfFile: '', hwpFile: '' },
          },
        ],
        mockWebhooks,
      );

      expect(mockMessageBuilder.setTitle).toHaveBeenCalledWith(
        '입법예고 신규 감지 (2건)',
      );
      expect(mockMessageBuilder.setDescription).toHaveBeenCalledWith(
        '최근에 2개 법률안이 새로 감지되었습니다.\nAI 요약과 법률안 원문을 확인하려면 아래 링크를 클릭하세요.',
      );
      expect(mockMessageBuilder.addField).not.toHaveBeenCalledWith(
        '영향 법률안 수',
        expect.any(String),
        expect.any(Boolean),
      );

      const digestLinkFieldCall = (
        mockMessageBuilder.addField as jest.Mock
      ).mock.calls.find((call) => call[0] === '자세히 보기');

      expect(digestLinkFieldCall).toBeDefined();
      expect(digestLinkFieldCall?.[1]).toContain('/notices?');
      expect(digestLinkFieldCall?.[1]).toContain('digest=1');
      expect(digestLinkFieldCall?.[1]).toContain(
        'noticeNums=4410001%2C4410002',
      );
      expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(1);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ webhookId: 12, success: true });
    });

    it('should fall back to per-notice notification when one notice is provided', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      await service.sendDiscordNotificationDigestBatch(
        [
          {
            num: 5510001,
            subject: '신규 법률안 단건',
            proposerCategory: '정부',
            committee: '법제사법위원회',
            link: 'https://example.com/notices/5510001',
            contentId: 'content-single',
            attachments: { pdfFile: '', hwpFile: '' },
          },
        ],
        mockWebhooks,
      );

      expect(mockMessageBuilder.setTitle).toHaveBeenCalledWith(
        '새로운 국회 입법예고',
      );
    });

    it('should cap noticeNums query length for digest links', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);

      const notices = Array.from({ length: 60 }, (_, idx) => ({
        num: 7000000 + idx,
        subject: `신규 법률안 ${idx + 1}`,
        proposerCategory: '정부',
        committee: '법제사법위원회',
        link: `https://example.com/notices/${7000000 + idx}`,
        contentId: `content-${idx + 1}`,
        attachments: { pdfFile: '', hwpFile: '' },
      }));

      await service.sendDiscordNotificationDigestBatch(
        notices as any,
        mockWebhooks,
      );

      const digestLinkFieldCall = (
        mockMessageBuilder.addField as jest.Mock
      ).mock.calls.find((call) => call[0] === '자세히 보기');

      expect(digestLinkFieldCall).toBeDefined();
      const linkText = String(digestLinkFieldCall?.[1] ?? '');
      const match = linkText.match(/noticeNums=([^&)]*)/);
      expect(match).toBeTruthy();
      const encodedNums = match?.[1] ?? '';
      const decodedNums = decodeURIComponent(encodedNums).split(',');
      expect(decodedNums.length).toBe(40);
      expect(decodedNums[0]).toBe('7000000');
      expect(decodedNums[39]).toBe('7000039');
    });
  });

  describe('transition opinion guidance', () => {
    const payload: ChangeNotificationPayload = {
      noticeNum: 2210123,
      subject: '이관된 법률안',
      eventType: CHANGE_EVENT_TYPE.UPDATED,
      changedFields: ['contentId'],
      eventHash: 'transition-hash',
      eventHeight: 3,
      eventId: 101,
      isNsmToPalTransition: true,
    };
    const webhooks: Webhook[] = [
      {
        id: 31,
        url: 'https://discord.com/api/webhooks/31/token31',
        isActive: true,
      } as Webhook,
    ];
    const expectedGuidance =
      '의견수렴 기간에는 [국회 공식 입법예고 페이지](https://pal.assembly.go.kr/napal/lgsltpa/lgsltpaOpn/list.do)에서 의견을 등록할 수 있습니다. 접수 기간과 등록 방법은 해당 페이지에서 확인해 주세요.';

    it.each(['single', 'single-item digest', 'multi-item digest'] as const)(
      'adds period-scoped official opinion guidance for a %s',
      async (mode) => {
        mockDiscordWebhook.send.mockResolvedValue(undefined);
        if (mode === 'single') {
          await service.sendDiscordNsmToPalTransitionBatch(payload, webhooks);
        } else {
          await service.sendDiscordNsmToPalTransitionDigestBatch(
            mode === 'multi-item digest'
              ? [payload, { ...payload, noticeNum: 2210124, eventId: 102 }]
              : [payload],
            webhooks,
          );
        }

        const guidanceFields = mockMessageBuilder.addField.mock.calls.filter(
          (call) => call[0] === '의견 등록 안내',
        );
        expect(guidanceFields).toEqual([
          ['의견 등록 안내', expectedGuidance, false],
        ]);
        expect(mockMessageBuilder.setTitle).toHaveBeenCalledWith(
          mode === 'multi-item digest'
            ? '국회 입법예고로 이관 감지 (2건)'
            : '국회 입법예고로 이관 감지',
        );
        expect(mockMessageBuilder.addField).toHaveBeenCalledWith(
          '자세히 보기',
          expect.stringContaining(
            mode === 'multi-item digest'
              ? '[이관 내역 모아보기]('
              : '[이관 상세](',
          ),
          mode === 'multi-item digest',
        );
        expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(1);
      },
    );

    it('does not add opinion guidance to ordinary change notifications', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);
      await service.sendDiscordChangeNotificationBatch(
        { ...payload, isNsmToPalTransition: false, changedFields: ['subject'] },
        webhooks,
      );
      expect(mockMessageBuilder.addField).not.toHaveBeenCalledWith(
        '의견 등록 안내',
        expect.anything(),
        expect.anything(),
      );
    });

    it('does not build an embed for an empty transition digest', async () => {
      const results = await service.sendDiscordNsmToPalTransitionDigestBatch(
        [],
        webhooks,
      );
      expect(results).toEqual([]);
      expect(MockedMessageBuilder).not.toHaveBeenCalled();
      expect(mockDiscordWebhook.send).not.toHaveBeenCalled();
    });
  });

  describe('shared Discord rate-limit admission', () => {
    const notice = {
      num: 2200001,
      subject: 'Fixture notice',
      proposerCategory: '의원',
      committee: 'fixture',
      link: 'https://example.test/notice',
      contentId: null,
      attachments: { pdfFile: '', hwpFile: '' },
    };
    const change: ChangeNotificationPayload = {
      noticeNum: 2200001,
      subject: 'Fixture notice',
      eventType: CHANGE_EVENT_TYPE.UPDATED,
      changedFields: ['subject'],
      eventHash: 'fixture-change',
    };
    const hook = (id: number) =>
      ({
        id,
        url: `https://discord.com/api/webhooks/${id}/fixture`,
        isActive: true,
      }) as Webhook;
    const deferred = <T>() => {
      let resolve!: (value: T | PromiseLike<T>) => void;
      const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise;
      });
      return { promise, resolve };
    };

    beforeEach(() => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-12-03T00:00:00.000Z'));
      jest.spyOn(cacheService, 'getNumber').mockResolvedValue(0);
      jest.spyOn(cacheService, 'setNumber').mockResolvedValue(undefined);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('spaces overlapping new and change sends to the same webhook without waiting for the transport', async () => {
      const transport = deferred<void>();
      const starts: number[] = [];
      mockDiscordWebhook.send.mockImplementation(() => {
        starts.push(Date.now());
        return transport.promise;
      });
      const pending = [
        service.sendDiscordNotificationBatch(notice, [hook(1)]),
        service.sendDiscordChangeNotificationBatch(change, [hook(1)]),
      ];
      await jest.advanceTimersByTimeAsync(0);
      expect(starts).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(999);
      expect(starts).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(starts).toHaveLength(2);
      expect(starts[1] - starts[0]).toBe(1000);
      transport.resolve();
      expect(await Promise.all(pending)).toEqual([
        [{ webhookId: 1, success: true }],
        [{ webhookId: 1, success: true }],
      ]);
    });

    it('reserves global spacing for different webhooks while a prior send remains in flight', async () => {
      const transport = deferred<void>();
      const starts: number[] = [];
      mockDiscordWebhook.send.mockImplementation(() => {
        starts.push(Date.now());
        return transport.promise;
      });
      const pending = [
        service.sendDiscordChangeNotificationBatch(change, [hook(1)]),
        service.sendDiscordChangeNotificationBatch(change, [hook(2)]),
      ];
      await jest.advanceTimersByTimeAsync(0);
      expect(starts).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(33);
      expect(starts).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(starts).toHaveLength(2);
      expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(1000 / 30);
      transport.resolve();
      await Promise.all(pending);
    });

    it('does not hold a ready webhook behind another webhook cooldown', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);
      await service.sendDiscordChangeNotificationBatch(change, [hook(1)]);
      const cooling = service.sendDiscordChangeNotificationBatch(change, [
        hook(1),
      ]);
      const ready = service.sendDiscordChangeNotificationBatch(change, [
        hook(2),
      ]);
      await jest.advanceTimersByTimeAsync(34);
      expect(await ready).toEqual([{ webhookId: 2, success: true }]);
      expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(966);
      expect(await cooling).toEqual([{ webhookId: 1, success: true }]);
    });

    it('cancels a queued admission without retaining its slot or blocking another webhook', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);
      await service.sendDiscordChangeNotificationBatch(change, [hook(1)]);
      const controller = new AbortController();
      const cancelled = service.sendDiscordChangeNotificationBatch(
        change,
        [hook(1)],
        controller.signal,
      );
      const rejection = expect(cancelled).rejects.toThrow(
        'Notification batch aborted',
      );
      const following = service.sendDiscordChangeNotificationBatch(change, [
        hook(2),
      ]);
      await jest.advanceTimersByTimeAsync(50);
      controller.abort();
      await rejection;
      await jest.advanceTimersByTimeAsync(0);
      expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(2);
      expect(await following).toEqual([{ webhookId: 2, success: true }]);
      const sameWebhook = service.sendDiscordChangeNotificationBatch(change, [
        hook(1),
      ]);
      await jest.advanceTimersByTimeAsync(950);
      expect(await sameWebhook).toEqual([{ webhookId: 1, success: true }]);
      expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(3);
    });

    it('spaces a retry after a temporary send failure and persists only successful timestamps', async () => {
      const failure = { response: { status: 429 } };
      mockDiscordWebhook.send
        .mockRejectedValueOnce(failure)
        .mockResolvedValue(undefined);
      const first = service.sendDiscordChangeNotificationBatch(change, [
        hook(1),
      ]);
      const second = service.sendDiscordChangeNotificationBatch(change, [
        hook(1),
      ]);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(1);
      expect(await first).toEqual([
        { webhookId: 1, success: false, shouldDelete: false, error: failure },
      ]);
      expect(cacheService.setNumber).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1000);
      expect(await second).toEqual([{ webhookId: 1, success: true }]);
      expect(cacheService.setNumber).toHaveBeenCalledTimes(2);
    });

    it('coalesces initial timestamp hydration before concurrent admissions', async () => {
      const hydration = deferred<number | null>();
      jest
        .mocked(cacheService.getNumber)
        .mockImplementation(() => hydration.promise);
      mockDiscordWebhook.send.mockResolvedValue(undefined);
      const pending = [
        service.sendDiscordChangeNotificationBatch(change, [hook(1)]),
        service.sendDiscordChangeNotificationBatch(change, [hook(2)]),
      ];
      await jest.advanceTimersByTimeAsync(0);
      expect(cacheService.getNumber).toHaveBeenCalledTimes(1);
      expect(mockDiscordWebhook.send).not.toHaveBeenCalled();
      hydration.resolve(0);
      await jest.advanceTimersByTimeAsync(34);
      await Promise.all(pending);
      expect(mockDiscordWebhook.send).toHaveBeenCalledTimes(2);
    });

    it('persists successful timestamps with millisecond cache TTLs', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);
      await service.sendDiscordChangeNotificationBatch(change, [hook(1)]);
      expect(cacheService.setNumber).toHaveBeenCalledWith(
        'rate_limit:global',
        Date.now(),
        60_000,
      );
      expect(cacheService.setNumber).toHaveBeenCalledWith(
        'rate_limit:webhook:1',
        Date.now(),
        3_600_000,
      );
    });

    it('retries failed hydration without poisoning subsequent admissions', async () => {
      jest
        .mocked(cacheService.getNumber)
        .mockRejectedValueOnce(new Error('cache unavailable'));
      await expect(
        service.sendDiscordChangeNotificationBatch(change, [hook(1)]),
      ).rejects.toThrow('cache unavailable');
      mockDiscordWebhook.send.mockResolvedValue(undefined);
      expect(
        await service.sendDiscordChangeNotificationBatch(change, [hook(1)]),
      ).toEqual([{ webhookId: 1, success: true }]);
      expect(cacheService.getNumber).toHaveBeenCalledTimes(2);
    });

    it('rejects an already aborted send without consuming an admission', async () => {
      mockDiscordWebhook.send.mockResolvedValue(undefined);
      const controller = new AbortController();
      controller.abort();
      await expect(
        service.sendDiscordChangeNotificationBatch(
          change,
          [hook(1)],
          controller.signal,
        ),
      ).rejects.toThrow('Notification batch aborted');
      expect(mockDiscordWebhook.send).not.toHaveBeenCalled();
      expect(
        await service.sendDiscordChangeNotificationBatch(change, [hook(1)]),
      ).toEqual([{ webhookId: 1, success: true }]);
    });
  });
});
