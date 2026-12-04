import { NoticeChangeSource } from '../change-tracking/notice-change-source.enum';
import { WebPushNotificationService } from './web-push-notification.service';
import { WebPushSubscription } from './web-push-subscription.entity';

describe('WebPushNotificationService', () => {
  const baseConfig = {
    webPushEnabled: true,
    webPushVapidPublicKey: 'test-public-key',
    webPushVapidPrivateKey: 'test-private-key',
    webPushSubject: 'mailto:test@example.com',
    frontendUrls: ['http://localhost:5173'],
  };

  function createService(overrides: Partial<typeof baseConfig> = {}) {
    const config = { ...baseConfig, ...overrides };
    const configService = {
      get: jest.fn((key: string) => {
        switch (key) {
          case 'webPush.enabled':
            return config.webPushEnabled;
          case 'webPush.vapidPublicKey':
            return config.webPushVapidPublicKey;
          case 'webPush.vapidPrivateKey':
            return config.webPushVapidPrivateKey;
          case 'webPush.subject':
            return config.webPushSubject;
          case 'frontend.urls':
            return config.frontendUrls;
          default:
            return undefined;
        }
      }),
    };

    const webPushSubscriptionService = {
      markSuccess: jest.fn().mockResolvedValue(undefined),
      markFailure: jest.fn().mockResolvedValue(false),
    };

    const service = new WebPushNotificationService(
      configService as any,
      webPushSubscriptionService as any,
    );

    return { service, webPushSubscriptionService };
  }

  it('exposes public config only when enabled with both VAPID keys', () => {
    expect(createService().service.getPublicConfig()).toEqual({
      enabled: true,
      publicKey: 'test-public-key',
    });

    expect(
      createService({ webPushVapidPrivateKey: '' }).service.getPublicConfig(),
    ).toEqual({ enabled: false, publicKey: null });

    expect(
      createService({ webPushVapidPublicKey: '' }).service.getPublicConfig(),
    ).toEqual({ enabled: false, publicKey: null });
  });

  it('skips dispatch as disabled when either VAPID key is missing', async () => {
    const { service, webPushSubscriptionService } = createService({
      webPushVapidPrivateKey: '',
    });

    (service as any).webPushClient = {
      setVapidDetails: jest.fn(),
      sendNotification: jest.fn(),
    };

    const summary = await service.sendNewNoticeBatch(
      {
        num: 101,
        subject: '테스트 법률안',
        proposerCategory: '정부',
        committee: '법제사법위원회',
        link: 'https://example.com/notice/101',
        contentId: null,
        attachments: { pdfFile: '', hwpFile: '' },
      } as any,
      [mockSubscription(1)],
    );

    expect(
      (service as any).webPushClient.sendNotification,
    ).not.toHaveBeenCalled();
    expect(webPushSubscriptionService.markSuccess).not.toHaveBeenCalled();
    expect(webPushSubscriptionService.markFailure).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      targetCount: 1,
      successCount: 0,
      failedCount: 0,
      deactivatedCount: 0,
    });
  });

  function mockSubscription(id: number): WebPushSubscription {
    return {
      id,
      endpoint: `https://push.example/subscription/${id}`,
      p256dh: `p256dh-${id}`,
      auth: `auth-${id}`,
      isActive: true,
    } as WebPushSubscription;
  }

  it('retries retryable failures (429) and succeeds without marking failure', async () => {
    const { service, webPushSubscriptionService } = createService();

    const sendNotification = jest
      .fn()
      .mockRejectedValueOnce({
        statusCode: 429,
        message: 'Too Many Requests',
        headers: { 'retry-after': '0' },
      })
      .mockResolvedValueOnce(undefined);

    (service as any).webPushClient = {
      setVapidDetails: jest.fn(),
      sendNotification,
    };

    const summary = await service.sendNewNoticeBatch(
      {
        num: 101,
        subject: '테스트 법률안',
        proposerCategory: '정부',
        committee: '법제사법위원회',
        link: 'https://example.com/notice/101',
        contentId: null,
        attachments: { pdfFile: '', hwpFile: '' },
      } as any,
      [mockSubscription(1)],
    );

    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(webPushSubscriptionService.markSuccess).toHaveBeenCalledTimes(1);
    expect(webPushSubscriptionService.markFailure).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      targetCount: 1,
      successCount: 1,
      failedCount: 0,
      deactivatedCount: 0,
    });
  });

  it('does not retry permanent failure (410) and marks subscription as deactivated', async () => {
    const { service, webPushSubscriptionService } = createService();
    webPushSubscriptionService.markFailure.mockResolvedValue(true);

    const goneError = Object.assign(new Error('Gone'), {
      statusCode: 410,
    });
    const sendNotification = jest.fn().mockRejectedValue(goneError);

    (service as any).webPushClient = {
      setVapidDetails: jest.fn(),
      sendNotification,
    };

    const summary = await service.sendChangeBatch(
      {
        noticeNum: 202,
        subject: '변경 테스트 법률안',
        eventType: 'updated' as any,
        changedFields: ['subject'],
        eventHash: 'hash-202',
      },
      [mockSubscription(2)],
    );

    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(webPushSubscriptionService.markSuccess).not.toHaveBeenCalled();
    expect(webPushSubscriptionService.markFailure).toHaveBeenCalledWith(
      2,
      'HTTP 410: Gone',
      { deactivate: true, endpoint: mockSubscription(2).endpoint },
    );
    expect(summary).toMatchObject({
      targetCount: 1,
      successCount: 0,
      failedCount: 1,
      deactivatedCount: 1,
    });
  });

  it('does not retry permanent failure (404) and marks subscription as deactivated', async () => {
    const { service, webPushSubscriptionService } = createService();
    webPushSubscriptionService.markFailure.mockResolvedValue(true);

    const notFoundError = Object.assign(new Error('Not Found'), {
      statusCode: 404,
    });
    const sendNotification = jest.fn().mockRejectedValue(notFoundError);

    (service as any).webPushClient = {
      setVapidDetails: jest.fn(),
      sendNotification,
    };

    const summary = await service.sendNewNoticeBatch(
      {
        num: 404,
        subject: '존재하지 않는 구독 테스트',
        proposerCategory: '정부',
        committee: '법제사법위원회',
        link: 'https://example.com/notice/404',
        contentId: null,
        attachments: { pdfFile: '', hwpFile: '' },
      } as any,
      [mockSubscription(4)],
    );

    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(webPushSubscriptionService.markFailure).toHaveBeenCalledWith(
      4,
      'HTTP 404: Not Found',
      { deactivate: true, endpoint: mockSubscription(4).endpoint },
    );
    expect(summary).toMatchObject({
      targetCount: 1,
      successCount: 0,
      failedCount: 1,
      deactivatedCount: 1,
    });
  });

  it('keeps the subscription retryable after exhausted transient failures (5xx)', async () => {
    const { service, webPushSubscriptionService } = createService();

    const transientError = Object.assign(new Error('Service Unavailable'), {
      statusCode: 503,
      headers: { 'retry-after': '0' },
    });
    const sendNotification = jest.fn().mockRejectedValue(transientError);

    (service as any).webPushClient = {
      setVapidDetails: jest.fn(),
      sendNotification,
    };

    const summary = await service.sendNewNoticeBatch(
      {
        num: 503,
        subject: '일시 장애 테스트 법률안',
        proposerCategory: '정부',
        committee: '법제사법위원회',
        link: 'https://example.com/notice/503',
        contentId: null,
        attachments: { pdfFile: '', hwpFile: '' },
      } as any,
      [mockSubscription(5)],
    );

    // All in-flight attempts are retried, but a transient error must never
    // deactivate the subscription (RFC 8030 / provider specs).
    expect(sendNotification).toHaveBeenCalledTimes(3);
    expect(webPushSubscriptionService.markFailure).toHaveBeenCalledWith(
      5,
      'HTTP 503: Service Unavailable',
      { deactivate: false, endpoint: mockSubscription(5).endpoint },
    );
    expect(summary).toMatchObject({
      targetCount: 1,
      successCount: 0,
      failedCount: 1,
      deactivatedCount: 0,
    });
  });

  it('retries transport errors (ENOTFOUND) and recovers without marking failure', async () => {
    const { service, webPushSubscriptionService } = createService();

    // web-push rejects raw Node syscall errors (no statusCode) for transport
    // failures; they are transient and must be retried.
    const networkError = Object.assign(
      new Error('getaddrinfo ENOTFOUND push.example'),
      { code: 'ENOTFOUND' },
    );
    const sendNotification = jest
      .fn()
      .mockRejectedValueOnce(networkError)
      .mockResolvedValueOnce(undefined);

    (service as any).webPushClient = {
      setVapidDetails: jest.fn(),
      sendNotification,
    };

    const summary = await service.sendNewNoticeBatch(
      {
        num: 601,
        subject: 'DNS 일시 오류 테스트 법률안',
        proposerCategory: '정부',
        committee: '법제사법위원회',
        link: 'https://example.com/notice/601',
        contentId: null,
        attachments: { pdfFile: '', hwpFile: '' },
      } as any,
      [mockSubscription(6)],
    );

    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(webPushSubscriptionService.markSuccess).toHaveBeenCalledTimes(1);
    expect(webPushSubscriptionService.markFailure).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      targetCount: 1,
      successCount: 1,
      failedCount: 0,
      deactivatedCount: 0,
    });
  }, 10_000);

  it('keeps the subscription retryable when transport errors exhaust retries (EPIPE)', async () => {
    const { service, webPushSubscriptionService } = createService();

    const networkError = Object.assign(new Error('write EPIPE'), {
      code: 'EPIPE',
    });
    const sendNotification = jest.fn().mockRejectedValue(networkError);

    (service as any).webPushClient = {
      setVapidDetails: jest.fn(),
      sendNotification,
    };

    const summary = await service.sendNewNoticeBatch(
      {
        num: 602,
        subject: '소켓 단절 테스트 법률안',
        proposerCategory: '정부',
        committee: '법제사법위원회',
        link: 'https://example.com/notice/602',
        contentId: null,
        attachments: { pdfFile: '', hwpFile: '' },
      } as any,
      [mockSubscription(7)],
    );

    // All in-flight attempts are retried with backoff, and a transport error
    // must never invalidate the subscription (RFC 8030 / provider specs).
    expect(sendNotification).toHaveBeenCalledTimes(3);
    expect(webPushSubscriptionService.markFailure).toHaveBeenCalledWith(
      7,
      'write EPIPE',
      { deactivate: false, endpoint: mockSubscription(7).endpoint },
    );
    expect(webPushSubscriptionService.markSuccess).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      targetCount: 1,
      successCount: 0,
      failedCount: 1,
      deactivatedCount: 0,
    });
  }, 10_000);

  it('removes a leading quote marker and truncates quoted opinion content', async () => {
    const { service } = createService();
    const sendNotification = jest.fn().mockResolvedValue(undefined);
    (service as any).webPushClient = {
      setVapidDetails: jest.fn(),
      sendNotification,
    };

    await service.sendQuoteBatch(
      {
        noticeNum: 303,
        threadId: 12,
        quotedSequence: 1,
        quotingSequence: 2,
        quotingCommentId: 8,
        quotingAuthorNickname: '인용자',
        quotingCommentContent: `>>#1\n${'본문 내용 '.repeat(80)}`,
      },
      [mockSubscription(3)],
    );

    const payload = JSON.parse(sendNotification.mock.calls[0][1]) as {
      body: string;
      url: string;
    };
    expect(payload.body).toContain('"본문 내용');
    expect(payload.body).not.toContain('" >>#1');
    expect(payload.body.length).toBeLessThan(260);
    expect(payload.body).toContain('…"');
    expect(payload.url).toBe(
      'http://localhost:5173/notices/303/discussions/12#res-2',
    );
  });

  it.each([
    {
      changedFields: ['isDone'],
      source: NoticeChangeSource.ARCHIVE_SOURCE_MISSING,
      transition: false,
      title: '법률안 무효화(삭제) 감지',
      type: 'notice_source_deleted',
    },
    {
      changedFields: ['isDone', 'lifecycleStatus', 'sourceDeletedAt'],
      source: NoticeChangeSource.ARCHIVE_UPSERT,
      transition: true,
      title: '법률안 무효화(삭제) 감지',
      type: 'notice_source_deleted',
    },
    {
      changedFields: ['isDone'],
      source: NoticeChangeSource.ARCHIVE_UPSERT,
      transition: true,
      title: '입법예고 기간 종료 감지',
      type: 'notice_period_ended',
    },
    {
      changedFields: ['contentId'],
      source: NoticeChangeSource.ARCHIVE_UPSERT,
      transition: true,
      title: '국회 입법예고로 이관 감지',
      type: 'notice_nsm_to_pal_transition',
    },
    {
      changedFields: ['subject'],
      source: NoticeChangeSource.ARCHIVE_UPSERT,
      transition: false,
      title: '입법예고 변경 감지',
      type: 'notice_changed',
    },
  ])(
    'keeps single push category precedence for $type with $changedFields',
    async ({ changedFields, source, transition, title, type }) => {
      const { service } = createService();
      const sendNotification = jest.fn().mockResolvedValue(undefined);
      (service as any).webPushClient = {
        setVapidDetails: jest.fn(),
        sendNotification,
      };
      await service.sendChangeBatch(
        {
          noticeNum: 2200001,
          subject: 'Fixture',
          eventType: 'updated',
          changedFields,
          source,
          eventHash: 'fixture',
          isNsmToPalTransition: transition,
        },
        [mockSubscription(1)],
      );
      expect(JSON.parse(sendNotification.mock.calls[0][1])).toMatchObject({
        title,
        data: { type, noticeNum: 2200001, changedFields },
      });
    },
  );
});
