import { ConflictException, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import { DiscussionWebPushBinding } from './discussion-web-push-binding.entity';
import { WebPushSubscription } from './web-push-subscription.entity';

export interface UpsertWebPushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
  noticeNotificationsEnabled?: boolean;
  previousSubscription?: { endpoint: string; p256dh: string; auth: string };
}

export interface WebPushSubscriptionStats {
  total: number;
  active: number;
  inactive: number;
  withFailures: number;
}

@Injectable()
export class WebPushSubscriptionService {
  constructor(
    @InjectRepository(WebPushSubscription)
    private readonly subscriptionRepository: Repository<WebPushSubscription>,
    @InjectRepository(DiscussionWebPushBinding)
    @Optional()
    private readonly discussionBindingRepository?: Repository<DiscussionWebPushBinding>,
  ) {}

  async createOrReactivate(
    input: UpsertWebPushSubscriptionInput,
  ): Promise<WebPushSubscription> {
    const endpoint = input.endpoint.trim();
    const p256dh = input.p256dh.trim();
    const auth = input.auth.trim();
    const userAgent = input.userAgent?.trim() || null;

    if (input.previousSubscription) {
      const previous = input.previousSubscription;
      const repository = this.subscriptionRepository;
      const replacement = await repository.findOne({ where: { endpoint } });
      if (replacement) {
        // A lost HTTP response can replay an already committed replacement.
        if (
          !replacement.isActive ||
          replacement.p256dh !== p256dh ||
          replacement.auth !== auth ||
          previous.endpoint.trim() === endpoint
        ) {
          throw new ConflictException(
            '새 웹 푸시 구독을 확인하지 못했습니다. 다시 시도해 주세요.',
          );
        }
        if (input.noticeNotificationsEnabled === true) {
          await repository.update(
            { id: replacement.id, endpoint, p256dh, auth, isActive: true },
            { noticeNotificationsEnabled: true },
          );
        }
        return repository.findOneByOrFail({ id: replacement.id });
      }
      const identity = {
        endpoint: previous.endpoint.trim(),
        p256dh: previous.p256dh.trim(),
        auth: previous.auth.trim(),
        isActive: false,
      };
      const existing = await repository.findOne({
        where: { endpoint: identity.endpoint },
      });
      if (!existing) {
        // Cleanup already removed the old identity and its bindings. There is
        // nothing left to transfer; allow proof-gated fresh registration.
        return this.createOrReactivate({
          ...input,
          previousSubscription: undefined,
        });
      }
      if (
        existing.isActive ||
        existing.p256dh !== identity.p256dh ||
        existing.auth !== identity.auth ||
        existing.endpoint === endpoint
      ) {
        throw new ConflictException(
          '기존 무효 구독을 확인하지 못했습니다. 설정을 다시 확인해 주세요.',
        );
      }
      // One conditional SQL update preserves bindings and rejects competing renewals.
      const result = await repository.update(
        { id: existing.id, ...identity },
        {
          endpoint,
          p256dh,
          auth,
          userAgent,
          isActive: true,
          ...(input.noticeNotificationsEnabled === true
            ? { noticeNotificationsEnabled: true }
            : {}),
          failureCount: 0,
          lastFailureReason: null,
          lastNotifiedAt: null,
        },
      );
      if (result.affected !== 1) {
        throw new ConflictException(
          '웹 푸시 구독 상태가 변경되었습니다. 다시 시도해 주세요.',
        );
      }
      return repository.findOneByOrFail({ id: existing.id });
    }

    const existing = await this.subscriptionRepository.findOne({
      where: { endpoint },
    });

    if (existing) {
      if (!existing.isActive) {
        throw new ConflictException(
          '만료된 웹 푸시 구독입니다. 브라우저 구독을 갱신해 주세요.',
        );
      }
      const result = await this.subscriptionRepository.update(
        { id: existing.id, endpoint, isActive: true },
        {
          p256dh,
          auth,
          userAgent,
          ...(input.noticeNotificationsEnabled === true
            ? { noticeNotificationsEnabled: true }
            : {}),
          lastFailureReason: null,
          failureCount: 0,
        },
      );
      if (result.affected !== 1) {
        throw new ConflictException(
          '웹 푸시 구독 상태가 변경되었습니다. 다시 시도해 주세요.',
        );
      }
      return this.subscriptionRepository.findOneByOrFail({ id: existing.id });
    }

    const created = this.subscriptionRepository.create({
      endpoint,
      p256dh,
      auth,
      userAgent,
      isActive: true,
      noticeNotificationsEnabled: input.noticeNotificationsEnabled ?? true,
      failureCount: 0,
      lastFailureReason: null,
    });

    return this.subscriptionRepository.save(created);
  }

  async deactivateByEndpoint(endpoint: string): Promise<void> {
    const normalized = endpoint.trim();
    if (!normalized) return;

    await this.subscriptionRepository.update(
      { endpoint: normalized },
      { isActive: false },
    );
  }

  async deleteByEndpoint(endpoint: string): Promise<void> {
    const normalized = endpoint.trim();
    if (!normalized) return;

    // Delete by the old endpoint before collecting orphaned bindings. A renewal
    // that won first must retain both its row and its discussion subscriptions.
    const subscription = this.discussionBindingRepository
      ? await this.subscriptionRepository.findOne({
          where: { endpoint: normalized },
        })
      : null;
    const result = await this.subscriptionRepository.delete({
      endpoint: normalized,
    });
    if (subscription && (result.affected ?? 0) > 0) {
      await this.discussionBindingRepository.delete({
        subscriptionId: subscription.id,
      });
    }
  }

  async findAllActive(): Promise<WebPushSubscription[]> {
    return this.subscriptionRepository.find({
      where: { isActive: true, noticeNotificationsEnabled: true },
    });
  }

  async getNoticeNotificationsEnabled(endpoint: string): Promise<boolean> {
    return (await this.getNoticeStatus(endpoint)).enabled;
  }

  async getNoticeStatus(endpoint: string): Promise<{
    enabled: boolean;
    requiresResubscription: boolean;
  }> {
    const subscription = await this.subscriptionRepository.findOne({
      where: { endpoint: endpoint.trim() },
    });
    return {
      enabled:
        subscription?.isActive === true &&
        subscription.noticeNotificationsEnabled === true,
      requiresResubscription: subscription?.isActive === false,
    };
  }

  async setNoticeNotificationsEnabled(
    endpoint: string,
    enabled: boolean,
  ): Promise<void> {
    const normalized = endpoint.trim();
    const result = await this.subscriptionRepository.update(
      { endpoint: normalized, ...(enabled ? { isActive: true } : {}) },
      { noticeNotificationsEnabled: enabled },
    );
    if (enabled && result.affected === 0) {
      const subscription = await this.subscriptionRepository.findOne({
        where: { endpoint: normalized },
      });
      if (subscription && !subscription.isActive) {
        throw new ConflictException(
          '만료된 웹 푸시 구독입니다. 브라우저 구독을 갱신해 주세요.',
        );
      }
    }
  }

  async bindToDiscussion(
    subscriptionId: number,
    threadId: number,
    authorId: string,
  ): Promise<void> {
    if (!this.discussionBindingRepository) return;

    // Validate that the subscription still exists to prevent
    // orphaned bindings if the subscription was deleted concurrently.
    const subscription = await this.subscriptionRepository.findOne({
      where: { id: subscriptionId },
    });
    if (!subscription) {
      return;
    }

    const existing = await this.discussionBindingRepository.findOne({
      where: { subscriptionId, threadId, authorId },
    });

    if (existing) {
      existing.isActive = true;
      await this.discussionBindingRepository.save(existing);
      return;
    }

    await this.discussionBindingRepository.save(
      this.discussionBindingRepository.create({
        subscriptionId,
        threadId,
        authorId,
        isActive: true,
      }),
    );
  }

  async findActiveForDiscussionAuthor(
    threadId: number,
    authorId: string,
  ): Promise<WebPushSubscription[]> {
    if (!this.discussionBindingRepository) return [];

    const bindings = await this.discussionBindingRepository.find({
      where: { threadId, authorId, isActive: true },
    });
    if (bindings.length === 0) return [];

    const subscriptions = await this.subscriptionRepository.findBy({
      id: In(bindings.map((binding) => binding.subscriptionId)),
    });
    const activeById = new Map(
      subscriptions
        .filter((subscription) => subscription.isActive)
        .map((subscription) => [subscription.id, subscription]),
    );
    return bindings
      .map((binding) => activeById.get(binding.subscriptionId))
      .filter((subscription): subscription is WebPushSubscription =>
        Boolean(subscription),
      );
  }

  async isEndpointBoundToDiscussion(
    endpoint: string,
    threadId: number,
    authorId: string,
  ): Promise<boolean> {
    if (!this.discussionBindingRepository) return false;

    const subscription = await this.subscriptionRepository.findOne({
      where: { endpoint: endpoint.trim(), isActive: true },
    });
    if (!subscription) return false;

    const binding = await this.discussionBindingRepository.findOne({
      where: {
        subscriptionId: subscription.id,
        threadId,
        authorId,
        isActive: true,
      },
    });
    return Boolean(binding);
  }

  async deactivateDiscussionBinding(
    endpoint: string,
    threadId: number,
    authorId: string,
  ): Promise<void> {
    if (!this.discussionBindingRepository) return;

    const subscription = await this.subscriptionRepository.findOne({
      where: { endpoint: endpoint.trim() },
    });
    if (!subscription) return;

    await this.discussionBindingRepository.update(
      { subscriptionId: subscription.id, threadId, authorId },
      { isActive: false },
    );
  }

  /**
   * Deletes discussion web-push bindings tied to the given thread ids, e.g.
   * threads that have been closed for a long time and no longer need quote
   * notifications.
   */
  async deleteBindingsForThreadIds(threadIds: number[]): Promise<number> {
    if (!this.discussionBindingRepository || threadIds.length === 0) {
      return 0;
    }

    const result = await this.discussionBindingRepository.delete({
      threadId: In(threadIds),
    });
    return result.affected ?? 0;
  }

  async getStatsForApi(): Promise<WebPushSubscriptionStats> {
    const [total, active, withFailures] = await Promise.all([
      this.subscriptionRepository.count(),
      this.subscriptionRepository.count({ where: { isActive: true } }),
      this.subscriptionRepository
        .createQueryBuilder('wps')
        .where('wps.failure_count > 0')
        .getCount(),
    ]);

    return {
      total,
      active,
      inactive: Math.max(0, total - active),
      withFailures,
    };
  }

  async markSuccess(subscriptionId: number, endpoint?: string): Promise<void> {
    await this.subscriptionRepository.update(
      { id: subscriptionId, isActive: true, ...(endpoint ? { endpoint } : {}) },
      {
        failureCount: 0,
        lastFailureReason: null,
        lastNotifiedAt: new Date(),
      },
    );
  }

  /**
   * Records a delivery failure for a subscription.
   *
   * Only an explicit deactivate flag (404/410 responses, which every push
   * provider uses to signal that the subscription itself is invalid or gone:
   * FCM UNREGISTERED/404, Mozilla autopush 404/410, Apple 410) marks the
   * subscription inactive. Transient failures (429/5xx/network) must keep the
   * subscription active and retryable per the web push specs; they are only
   * counted for observability.
   */
  async markFailure(
    subscriptionId: number,
    reason: string,
    options: { deactivate?: boolean; endpoint?: string } = {},
  ): Promise<boolean> {
    const shouldDeactivate = options.deactivate === true;
    // An in-flight response for the old endpoint must not affect its replacement.
    const result = await this.subscriptionRepository.update(
      {
        id: subscriptionId,
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      },
      {
        failureCount: () => 'failure_count + 1',
        lastFailureReason: reason.slice(0, 1000),
        ...(shouldDeactivate ? { isActive: false } : {}),
      },
    );
    return shouldDeactivate && (result.affected ?? 0) > 0;
  }

  /**
   * Deletes inactive subscriptions that have been retained past the given day
   * threshold. A subscription is only marked inactive when a push service
   * reported it invalid (404/410), so this is the hard-delete side of that
   * deletion marking. Subscriptions that merely failed transiently are still
   * active and are never collected here.
   */
  async cleanupInactiveSubscriptions(daysBefore: number = 14): Promise<number> {
    const safeDays = Math.max(1, Math.trunc(daysBefore) || 14);
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - safeDays);

    const staleSubscriptions = this.discussionBindingRepository
      ? await this.subscriptionRepository.find({
          where: { isActive: false, updatedAt: LessThan(cutoffDate) },
        })
      : [];
    const result = await this.subscriptionRepository
      .createQueryBuilder()
      .delete()
      .from(WebPushSubscription)
      .where('is_active = :isActive AND updated_at < :cutoffDate', {
        isActive: false,
        cutoffDate,
      })
      .execute();
    const staleIds = staleSubscriptions.map((subscription) => subscription.id);
    if (staleIds.length && this.discussionBindingRepository) {
      await this.discussionBindingRepository
        .createQueryBuilder()
        .delete()
        .where('subscription_id IN (:...staleIds)', { staleIds })
        .andWhere(
          'NOT EXISTS (SELECT 1 FROM web_push_subscriptions wps WHERE wps.id = discussion_web_push_bindings.subscription_id)',
        )
        .execute();
    }

    return result.affected || 0;
  }
}
