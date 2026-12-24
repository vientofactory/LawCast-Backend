import { Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  NotificationDeliveryJournalService,
  buildDeliveryJournalSource,
  type DeliveryMessage,
} from './notification-delivery-journal.service';
import { ConfigService } from '@nestjs/config';
import { type CachedNotice } from '../../types/cache.types';
import { LoggerUtils } from '../../utils/logger.utils';
import { delayMs } from '../../utils/async-delay.utils';
import { type ChangeNotificationPayload } from './notification.service';
import { WebPushSubscription } from './web-push-subscription.entity';
import { WebPushSubscriptionService } from './web-push-subscription.service';
import {
  buildFrontendUrl,
  getChangeNotificationCategory,
} from './notification-helpers';

export enum WebPushUrgency {
  VERY_LOW = 'very-low',
  LOW = 'low',
  NORMAL = 'normal',
  HIGH = 'high',
}

type WebPushLike = {
  setVapidDetails(subject: string, publicKey: string, privateKey: string): void;
  sendNotification(
    subscription: {
      endpoint: string;
      keys: { p256dh: string; auth: string };
    },
    payload: string,
    options?: {
      TTL?: number;
      urgency?: WebPushUrgency;
    },
  ): Promise<unknown>;
};

interface WebPushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  data?: Record<string, unknown>;
}

export interface WebPushDispatchSummary {
  targetCount: number;
  successCount: number;
  failedCount: number;
  deactivatedCount: number;
}

@Injectable()
export class WebPushNotificationService {
  private readonly logger = LoggerUtils.getContextLogger(
    WebPushNotificationService.name,
  );
  private readonly webPushEnabled: boolean;
  private readonly vapidPublicKey: string;
  private readonly vapidPrivateKey: string;
  private readonly frontendUrls: string[];
  private readonly webPushSendConcurrency = 2;
  private readonly webPushMaxAttempts = 3;
  private readonly webPushRetryBaseDelayMs = 1000;
  private webPushClient: WebPushLike | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly webPushSubscriptionService: WebPushSubscriptionService,
    @Optional()
    private readonly deliveryJournal?: NotificationDeliveryJournalService,
  ) {
    this.webPushEnabled =
      this.configService.get<boolean>('webPush.enabled') === true;
    this.vapidPublicKey =
      this.configService.get<string>('webPush.vapidPublicKey') ?? '';
    this.vapidPrivateKey =
      this.configService.get<string>('webPush.vapidPrivateKey') ?? '';
    this.frontendUrls = this.configService.get<string[]>('frontend.urls') ?? [];
  }

  isEnabled(): boolean {
    return (
      this.webPushEnabled &&
      this.vapidPublicKey.trim().length > 0 &&
      this.vapidPrivateKey.trim().length > 0
    );
  }

  getPublicConfig(): { enabled: boolean; publicKey: string | null } {
    if (!this.isEnabled()) {
      return { enabled: false, publicKey: null };
    }

    return {
      enabled: true,
      publicKey: this.vapidPublicKey,
    };
  }

  async sendNewNoticeBatch(
    notice: CachedNotice,
    subscriptions: WebPushSubscription[],
  ): Promise<WebPushDispatchSummary> {
    const url =
      buildFrontendUrl(this.frontendUrls, `/notices/${notice.num}`) ??
      this.frontendUrls[0] ??
      '/';

    return this.sendBatch(
      subscriptions,
      {
        title: '새 입법예고 감지',
        body: `${notice.subject} (${notice.num})`,
        url,
        tag: `lawcast-new-${notice.num}`,
        data: { noticeNum: notice.num, type: 'notice_new' },
      },
      {
        urgency: WebPushUrgency.NORMAL,
        source: buildDeliveryJournalSource([notice]),
      },
    );
  }

  async sendNewNoticeDigestBatch(
    notices: CachedNotice[],
    subscriptions: WebPushSubscription[],
  ): Promise<WebPushDispatchSummary> {
    const noticeNums = Array.from(new Set(notices.map((notice) => notice.num)));
    const url =
      buildFrontendUrl(this.frontendUrls, '/notices', {
        noticeNums: noticeNums.slice(0, 40).join(','),
      }) ??
      this.frontendUrls[0] ??
      '/';

    return this.sendBatch(
      subscriptions,
      {
        title: `새 입법예고 ${noticeNums.length}건`,
        body: `${noticeNums
          .slice(0, 3)
          .map((num) => `#${num}`)
          .join(', ')}${noticeNums.length > 3 ? ' 외' : ''}`,
        url,
        tag: `lawcast-new-digest-${Date.now()}`,
        data: { noticeNums, type: 'notice_new_digest' },
      },
      {
        urgency: WebPushUrgency.NORMAL,
        source: buildDeliveryJournalSource(notices),
      },
    );
  }

  async sendChangeBatch(
    payload: ChangeNotificationPayload,
    subscriptions: WebPushSubscription[],
  ): Promise<WebPushDispatchSummary> {
    const url =
      payload.eventHeight && payload.eventHeight > 1
        ? buildFrontendUrl(this.frontendUrls, `/notices/${payload.noticeNum}`, {
            timeline: 'true',
            cmpFrom: String(payload.eventHeight - 1),
            cmpTo: String(payload.eventHeight),
          })
        : buildFrontendUrl(this.frontendUrls, `/notices/${payload.noticeNum}`, {
            timeline: 'true',
          });

    const category = getChangeNotificationCategory(payload);
    let title: string;
    let type: string;
    switch (category) {
      case 'deleted':
        title = '법률안 무효화(삭제) 감지';
        type = 'notice_source_deleted';
        break;
      case 'ended':
        title = '입법예고 기간 종료 감지';
        type = 'notice_period_ended';
        break;
      case 'transition':
        title = '국회 입법예고로 이관 감지';
        type = 'notice_nsm_to_pal_transition';
        break;
      case 'regular':
        title = '입법예고 변경 감지';
        type = 'notice_changed';
        break;
    }

    return this.sendBatch(
      subscriptions,
      {
        title,
        body: `${payload.subject} (${payload.noticeNum})`,
        url: url ?? this.frontendUrls[0] ?? '/',
        tag: `lawcast-change-${payload.noticeNum}`,
        data: {
          noticeNum: payload.noticeNum,
          changedFields: payload.changedFields,
          type,
        },
      },
      {
        urgency: WebPushUrgency.NORMAL,
        source: buildDeliveryJournalSource([payload]),
      },
    );
  }

  async sendQuoteBatch(
    payload: {
      noticeNum: number;
      threadId: number;
      quotedSequence: number;
      quotingSequence: number;
      quotingCommentId: number;
      quotingAuthorNickname: string;
      quotingCommentContent: string;
    },
    subscriptions: WebPushSubscription[],
  ): Promise<WebPushDispatchSummary> {
    const url =
      buildFrontendUrl(
        this.frontendUrls,
        `/notices/${payload.noticeNum}/discussions/${payload.threadId}`,
        undefined,
        `res-${payload.quotingSequence}`,
      ) ??
      this.frontendUrls[0] ??
      '/';

    const commentPreview = this.createNotificationPreview(
      payload.quotingCommentContent,
    );

    return this.sendBatch(
      subscriptions,
      {
        title: '의견이 인용되었습니다',
        body: `${payload.quotingAuthorNickname}님이 #${payload.quotedSequence} 의견을 인용했습니다: "${commentPreview}"`,
        url,
        tag: `lawcast-quote-${payload.threadId}-${payload.quotingCommentId}-${payload.quotedSequence}`,
        data: {
          noticeNum: payload.noticeNum,
          threadId: payload.threadId,
          quotedSequence: payload.quotedSequence,
          quotingSequence: payload.quotingSequence,
          quotingCommentId: payload.quotingCommentId,
          type: 'opinion_quoted',
        },
      },
      { urgency: WebPushUrgency.NORMAL },
    );
  }

  private createNotificationPreview(content: string): string {
    const normalized = content
      .replace(/^(?:(?:>>|>)\s*#?\d+\s*)+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const maxLength = 180;
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
  }

  async sendChangeDigestBatch(
    payloads: ChangeNotificationPayload[],
    subscriptions: WebPushSubscription[],
    options: {
      ended: boolean;
      nsmToPalTransition?: boolean;
      sourceDeleted?: boolean;
    },
  ): Promise<WebPushDispatchSummary> {
    const noticeNums = Array.from(
      new Set(payloads.map((payload) => payload.noticeNum)),
    );
    const url =
      buildFrontendUrl(this.frontendUrls, '/notices/changes') ??
      this.frontendUrls[0] ??
      '/';

    const title = options.ended
      ? `입법예고 종료 ${payloads.length}건`
      : options.sourceDeleted
        ? `법률안 무효화(삭제) ${payloads.length}건`
        : options.nsmToPalTransition
          ? `국회 입법예고로 이관 ${payloads.length}건`
          : `입법예고 변경 ${payloads.length}건`;
    const type = options.ended
      ? 'notice_period_ended_digest'
      : options.sourceDeleted
        ? 'notice_source_deleted_digest'
        : options.nsmToPalTransition
          ? 'notice_nsm_to_pal_transition_digest'
          : 'notice_changed_digest';

    return this.sendBatch(
      subscriptions,
      {
        title,
        body: `${noticeNums.length}개 법률안에서 변경이 감지되었습니다.`,
        url,
        tag: `lawcast-change-digest-${Date.now()}`,
        data: {
          noticeNums,
          eventCount: payloads.length,
          type,
        },
      },
      {
        urgency: WebPushUrgency.NORMAL,
        source: buildDeliveryJournalSource(payloads),
      },
    );
  }

  private async sendBatch(
    subscriptions: WebPushSubscription[],
    payload: WebPushPayload,
    options: { urgency: WebPushUrgency; source?: unknown },
  ): Promise<WebPushDispatchSummary> {
    if (!this.isEnabled() || subscriptions.length === 0) {
      return {
        targetCount: subscriptions.length,
        successCount: 0,
        failedCount: 0,
        deactivatedCount: 0,
      };
    }

    const webPush = await this.getWebPushClient();
    if (!webPush) {
      return {
        targetCount: subscriptions.length,
        successCount: 0,
        failedCount: subscriptions.length,
        deactivatedCount: 0,
      };
    }

    const serializedPayload = JSON.stringify(payload);
    const message: DeliveryMessage = {
      messageId: randomUUID(),
      channel: 'web_push',
      category: String(payload.data?.type ?? 'unknown'),
      payload: () => payload,
      recordContent: String(payload.data?.type).startsWith('notice_'),
      source: options.source,
    };

    const results = await this.dispatchWithConcurrency(
      subscriptions,
      async (subscription) =>
        this.sendSingleWithRetry(
          subscription,
          serializedPayload,
          options,
          webPush,
          message,
        ),
      Math.min(this.webPushSendConcurrency, subscriptions.length),
    );

    const successCount = results.filter((result) => result.success).length;
    const failedCount = results.length - successCount;
    const deactivatedCount = results.filter(
      (result) => result.deactivated,
    ).length;

    return {
      targetCount: subscriptions.length,
      successCount,
      failedCount,
      deactivatedCount,
    };
  }

  private async sendSingleWithRetry(
    subscription: WebPushSubscription,
    serializedPayload: string,
    options: { urgency: WebPushUrgency; source?: unknown },
    webPush: WebPushLike,
    message: DeliveryMessage,
  ): Promise<{ success: boolean; deactivated: boolean }> {
    for (let attempt = 1; attempt <= this.webPushMaxAttempts; attempt++) {
      const journalAttempt = this.deliveryJournal?.begin(
        message,
        subscription.id,
        attempt,
      );
      try {
        const response = await webPush.sendNotification(
          {
            endpoint: subscription.endpoint,
            keys: {
              p256dh: subscription.p256dh,
              auth: subscription.auth,
            },
          },
          serializedPayload,
          {
            TTL: 60 * 60,
            urgency: options.urgency,
          },
        );

        this.deliveryJournal?.finish(
          journalAttempt,
          'provider_accepted',
          this.extractStatusCode(response),
        );
        await this.webPushSubscriptionService.markSuccess(
          subscription.id,
          subscription.endpoint,
        );
        return { success: true, deactivated: false };
      } catch (error) {
        const statusCode = this.extractStatusCode(error);
        this.deliveryJournal?.finish(
          journalAttempt,
          'provider_rejected',
          statusCode,
        );
        const shouldDeactivate = statusCode === 404 || statusCode === 410;
        const isRetryable = this.isRetryableError(error, statusCode);
        const hasNextAttempt = attempt < this.webPushMaxAttempts;

        if (!shouldDeactivate && isRetryable && hasNextAttempt) {
          const retryDelayMs = this.resolveRetryDelayMs(error, attempt);
          LoggerUtils.debugDev(
            WebPushNotificationService.name,
            `Web push transient failure subscription=${subscription.id} status=${statusCode ?? 'unknown'} retryInMs=${retryDelayMs} attempt=${attempt}/${this.webPushMaxAttempts}`,
          );
          await delayMs(retryDelayMs);
          continue;
        }

        const message = error instanceof Error ? error.message : String(error);

        const deactivated = await this.webPushSubscriptionService.markFailure(
          subscription.id,
          statusCode === null ? message : `HTTP ${statusCode}: ${message}`,
          { deactivate: shouldDeactivate, endpoint: subscription.endpoint },
        );

        LoggerUtils.debugDev(
          WebPushNotificationService.name,
          `Web push send failed subscription=${subscription.id} status=${statusCode ?? 'unknown'} deactivate=${deactivated}`,
        );

        return { success: false, deactivated };
      }
    }

    return { success: false, deactivated: false };
  }

  private async dispatchWithConcurrency<T, R>(
    items: T[],
    worker: (item: T, index: number) => Promise<R>,
    concurrency: number,
  ): Promise<R[]> {
    if (items.length === 0) {
      return [];
    }

    const safeConcurrency = Math.max(1, concurrency);
    const results = new Array<R>(items.length);
    let nextIndex = 0;

    const runWorker = async (): Promise<void> => {
      while (true) {
        const current = nextIndex;
        nextIndex += 1;
        if (current >= items.length) {
          return;
        }
        results[current] = await worker(items[current], current);
      }
    };

    await Promise.all(
      Array.from({ length: safeConcurrency }, () => runWorker()),
    );

    return results;
  }

  private isRetryableError(error: unknown, statusCode: number | null): boolean {
    if (
      statusCode &&
      [408, 425, 429, 500, 502, 503, 504].includes(statusCode)
    ) {
      return true;
    }

    // Transport-layer errors (web-push rejects raw Node syscall errors for
    // these) are transient per RFC 8030 and provider practice: DNS, connect,
    // and socket failures never mean the subscription is invalid, so they
    // belong to the same retry class as 5xx and must not deactivate it.
    const candidate = error as { code?: string };
    return [
      // DNS resolution
      'ENOTFOUND',
      'EAI_AGAIN',
      'EAI_FAIL',
      // connection establishment
      'ECONNREFUSED',
      'ECONNABORTED',
      'ETIMEDOUT',
      'ENETUNREACH',
      'ENETDOWN',
      'ENETRESET',
      'EHOSTUNREACH',
      // established socket
      'ECONNRESET',
      'EPIPE',
    ].includes(String(candidate?.code ?? ''));
  }

  private resolveRetryDelayMs(error: unknown, attempt: number): number {
    const retryAfterMs = this.extractRetryAfterMs(error);
    if (retryAfterMs !== null) {
      return retryAfterMs;
    }

    return this.webPushRetryBaseDelayMs * Math.max(1, attempt);
  }

  private extractRetryAfterMs(error: unknown): number | null {
    const candidate = error as {
      headers?: Record<string, unknown>;
      response?: { headers?: Record<string, unknown> };
    };

    const headers = candidate?.headers ?? candidate?.response?.headers;
    if (!headers) {
      return null;
    }

    const rawRetryAfter =
      headers['retry-after'] ??
      headers['Retry-After'] ??
      headers['RETRY-AFTER'];

    if (rawRetryAfter == null) {
      return null;
    }

    const retryAfter = Array.isArray(rawRetryAfter)
      ? String(rawRetryAfter[0])
      : String(rawRetryAfter);

    const parsedSeconds = Number(retryAfter);
    if (Number.isFinite(parsedSeconds)) {
      return Math.max(0, Math.round(parsedSeconds * 1000));
    }

    const retryAt = Date.parse(retryAfter);
    if (!Number.isNaN(retryAt)) {
      return Math.max(0, retryAt - Date.now());
    }

    return null;
  }

  private async getWebPushClient(): Promise<WebPushLike | null> {
    if (!this.isEnabled()) {
      return null;
    }

    if (this.webPushClient) {
      return this.webPushClient;
    }

    const subject =
      this.configService.get<string>('webPush.subject') ||
      'mailto:lawcast@example.com';
    const publicKey = this.vapidPublicKey || '';
    const privateKey = this.vapidPrivateKey || '';

    if (!publicKey || !privateKey) {
      this.logger.warn(
        'WEB_PUSH_ENABLED is true but VAPID keys are missing. Web push will be disabled.',
      );
      return null;
    }

    const module = (await import('web-push')) as {
      default?: WebPushLike;
      setVapidDetails?: WebPushLike['setVapidDetails'];
      sendNotification?: WebPushLike['sendNotification'];
    };

    const client = (module.default ?? module) as unknown as WebPushLike;
    client.setVapidDetails(subject, publicKey, privateKey);
    this.webPushClient = client;

    return this.webPushClient;
  }

  private extractStatusCode(error: unknown): number | null {
    const candidate = error as {
      statusCode?: number;
      status?: number;
      response?: { status?: number };
    };

    return (
      candidate?.statusCode ??
      candidate?.status ??
      candidate?.response?.status ??
      null
    );
  }
}
