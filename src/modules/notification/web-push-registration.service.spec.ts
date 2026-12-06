import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Repository } from 'typeorm';
import { DiscussionThread } from '../discussions/entities/discussion-thread.entity';
import { IpMaskingUtil } from '../discussions/utils/ip-masking.util';
import { WebPushNotificationService } from './web-push-notification.service';
import { WebPushRegistrationService } from './web-push-registration.service';
import { WebPushSubscriptionService } from './web-push-subscription.service';

describe('WebPushRegistrationService', () => {
  beforeAll(() => {
    process.env.DISCUSSION_AUTHOR_ID_SECRET = 'test-author-id-secret';
  });

  function createService(options: { webPushEnabled: boolean }) {
    const recaptchaService = {
      verifyProof: jest.fn().mockResolvedValue(true),
    };
    const webPushSubscriptionService = {
      createOrReactivate: jest.fn(),
      bindToDiscussion: jest.fn(),
      deleteByEndpoint: jest.fn(),
    } as unknown as jest.Mocked<WebPushSubscriptionService>;
    const webPushNotificationService = {
      isEnabled: jest.fn().mockReturnValue(options.webPushEnabled),
    } as unknown as jest.Mocked<WebPushNotificationService>;
    const discussionThreadRepository = {
      findOne: jest.fn(),
    } as unknown as Repository<DiscussionThread>;

    const service = new WebPushRegistrationService(
      recaptchaService as any,
      webPushSubscriptionService,
      webPushNotificationService,
      discussionThreadRepository,
    );

    return {
      service,
      recaptchaService,
      webPushSubscriptionService,
      discussionThreadRepository,
    };
  }

  it('rejects registration before verification or persistence when web push is disabled', async () => {
    const { service, recaptchaService, webPushSubscriptionService } =
      createService({ webPushEnabled: false });

    await expect(
      service.registerSubscription(
        {
          endpoint: 'https://push.example/subscription/1',
          p256dh: 'p256dh',
          auth: 'auth',
          proof: 'proof',
        },
        { headers: {}, ip: '127.0.0.1' } as any,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(recaptchaService.verifyProof).not.toHaveBeenCalled();
    expect(
      webPushSubscriptionService.createOrReactivate,
    ).not.toHaveBeenCalled();
  });

  it('derives the discussion authorId from the proxy-forwarded client IP, not the raw socket IP', async () => {
    const {
      service,
      recaptchaService,
      webPushSubscriptionService,
      discussionThreadRepository,
    } = createService({ webPushEnabled: true });
    (discussionThreadRepository.findOne as jest.Mock).mockResolvedValue({
      id: 42,
    });
    (
      webPushSubscriptionService.createOrReactivate as jest.Mock
    ).mockResolvedValue({ id: 7 });

    const realClientIp = '203.0.113.10';
    await service.registerSubscription(
      {
        endpoint: 'https://push.example/subscription/1',
        p256dh: 'p256dh',
        auth: 'auth',
        proof: 'proof',
        threadId: 42,
      },
      {
        headers: { 'cf-connecting-ip': realClientIp },
        ip: '10.0.0.5', // reverse proxy's socket IP, must not be used
      } as any,
    );

    expect(recaptchaService.verifyProof).toHaveBeenCalledWith(
      'proof',
      realClientIp,
      'webpush-subscription',
    );

    const expectedAuthorId = IpMaskingUtil.authorIdFromIp(
      realClientIp,
      'thread:42',
    );
    expect(webPushSubscriptionService.bindToDiscussion).toHaveBeenCalledWith(
      7,
      42,
      expectedAuthorId,
    );
  });

  it('rejects registration with a 400 when the client IP cannot be extracted', async () => {
    const { service, recaptchaService, webPushSubscriptionService } =
      createService({ webPushEnabled: true });

    await expect(
      service.registerSubscription(
        {
          endpoint: 'https://push.example/subscription/1',
          p256dh: 'p256dh',
          auth: 'auth',
          proof: 'proof',
        },
        { headers: {} } as any,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(recaptchaService.verifyProof).not.toHaveBeenCalled();
    expect(
      webPushSubscriptionService.createOrReactivate,
    ).not.toHaveBeenCalled();
  });

  it('rejects registration when reCAPTCHA verification fails', async () => {
    const { service, recaptchaService, webPushSubscriptionService } =
      createService({ webPushEnabled: true });
    recaptchaService.verifyProof.mockResolvedValue(false);

    await expect(
      service.registerSubscription(
        {
          endpoint: 'https://push.example/subscription/1',
          p256dh: 'p256dh',
          auth: 'auth',
          proof: 'invalid-proof',
        },
        { headers: {}, ip: '127.0.0.1' } as any,
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(
      webPushSubscriptionService.createOrReactivate,
    ).not.toHaveBeenCalled();
  });

  it('rejects registration with a non-existent threadId', async () => {
    const { service, discussionThreadRepository, webPushSubscriptionService } =
      createService({ webPushEnabled: true });
    (discussionThreadRepository.findOne as jest.Mock).mockResolvedValue(null);

    await expect(
      service.registerSubscription(
        {
          endpoint: 'https://push.example/subscription/1',
          p256dh: 'p256dh',
          auth: 'auth',
          proof: 'proof',
          threadId: 99999,
        },
        { headers: {}, ip: '127.0.0.1' } as any,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(
      webPushSubscriptionService.createOrReactivate,
    ).not.toHaveBeenCalled();
  });

  it('skips discussion binding when threadId is omitted', async () => {
    const { service, webPushSubscriptionService } = createService({
      webPushEnabled: true,
    });
    (
      webPushSubscriptionService.createOrReactivate as jest.Mock
    ).mockResolvedValue({ id: 7 });

    await service.registerSubscription(
      {
        endpoint: 'https://push.example/subscription/1',
        p256dh: 'p256dh',
        auth: 'auth',
        proof: 'proof',
      },
      { headers: {}, ip: '127.0.0.1' } as any,
    );

    expect(webPushSubscriptionService.createOrReactivate).toHaveBeenCalledWith(
      expect.objectContaining({
        noticeNotificationsEnabled: true,
      }),
    );
    expect(webPushSubscriptionService.bindToDiscussion).not.toHaveBeenCalled();
  });
  it('passes the previous subscription identity only after verifying the registration proof', async () => {
    const { service, webPushSubscriptionService } = createService({
      webPushEnabled: true,
    });
    webPushSubscriptionService.createOrReactivate.mockResolvedValue({
      id: 7,
    } as any);
    const previousSubscription = {
      endpoint: 'https://push.example/old',
      p256dh: 'old-key',
      auth: 'old-auth',
    };
    await service.registerSubscription(
      {
        endpoint: 'https://push.example/new',
        p256dh: 'new-key',
        auth: 'new-auth',
        proof: 'proof',
        previousSubscription,
      },
      { headers: {}, ip: '127.0.0.1' } as any,
    );
    expect(webPushSubscriptionService.createOrReactivate).toHaveBeenCalledWith(
      expect.objectContaining({ previousSubscription }),
    );
  });
});
