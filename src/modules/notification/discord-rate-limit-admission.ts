import { APP_CONSTANTS } from '../../config/app.config';
import { type CacheService } from '../cache/cache.service';
import { LoggerUtils } from '../../utils/logger.utils';

/** Shares send-start reservations across all Discord notification producers. */
export class DiscordRateLimitAdmission {
  private readonly globalKey = 'rate_limit:global';
  private readonly webhookKey = (webhookId: number) =>
    `rate_limit:webhook:${webhookId}`;
  private globalLastSendAt = 0;
  private readonly webhookLastSendAt = new Map<number, number>();
  private isHydrated = false;
  private hydration: Promise<void> | null = null;
  private admissionTail: Promise<void> = Promise.resolve();

  constructor(private readonly cacheService: CacheService) {}

  async hydrate(): Promise<void> {
    if (this.isHydrated) return;
    const hydration = (this.hydration ??= this.cacheService
      .getNumber(this.globalKey)
      .then((timestamp) => {
        this.globalLastSendAt = timestamp ?? 0;
        this.isHydrated = true;
      }));
    try {
      await hydration;
    } finally {
      if (this.hydration === hydration) this.hydration = null;
    }
  }

  async reserve(webhookId: number, abortSignal?: AbortSignal): Promise<void> {
    for (;;) {
      const previous = this.admissionTail;
      let release!: () => void;
      const admission = new Promise<void>((resolve) => {
        release = resolve;
      });
      // A cancelled waiter releases its own turn but never overtakes its predecessor.
      this.admissionTail = previous.then(() => admission);
      let waitTime: number;
      try {
        await this.waitForTurn(previous, abortSignal);
        if (abortSignal?.aborted) throw new Error('Notification batch aborted');
        const now = Date.now();
        const { GLOBAL_PER_SECOND, PER_WEBHOOK_PER_MINUTE } =
          APP_CONSTANTS.DISCORD.API.RATE_LIMITS;
        const globalWaitTime = Math.max(
          0,
          1000 / GLOBAL_PER_SECOND - (now - this.globalLastSendAt),
        );
        const webhookWaitTime = Math.max(
          0,
          (60 * 1000) / PER_WEBHOOK_PER_MINUTE -
            (now - (this.webhookLastSendAt.get(webhookId) ?? 0)),
        );
        waitTime = Math.ceil(Math.max(globalWaitTime, webhookWaitTime));
        if (waitTime === 0) {
          this.globalLastSendAt = now;
          this.webhookLastSendAt.set(webhookId, now);
          return;
        }
        LoggerUtils.debugDev(
          'NotificationService',
          `Rate limit wait: ${waitTime.toFixed(2)}ms for webhook ${webhookId} (global: ${globalWaitTime.toFixed(2)}ms, webhook: ${webhookWaitTime.toFixed(2)}ms)`,
        );
      } finally {
        // Neither cooldown nor transport holds the shared readiness check.
        release();
      }
      await this.waitWithAbort(waitTime, abortSignal);
    }
  }

  async recordSuccess(webhookId: number): Promise<void> {
    const now = Date.now();
    // Completion timestamps persist for restart compatibility but must not overwrite
    // in-memory send-start reservations made by another in-flight producer.
    await Promise.all([
      this.cacheService.setNumber(this.globalKey, now, 60_000),
      this.cacheService.setNumber(this.webhookKey(webhookId), now, 3_600_000),
    ]);
  }

  clearWebhook(webhookId: number): void {
    this.webhookLastSendAt.delete(webhookId);
    void this.cacheService.deleteKey(this.webhookKey(webhookId));
  }

  private waitForTurn(
    previous: Promise<void>,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        abortSignal?.removeEventListener('abort', onAbort);
        reject(new Error('Notification batch aborted'));
      };
      if (abortSignal?.aborted) {
        onAbort();
        return;
      }
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      void previous.then(() => {
        abortSignal?.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }

  private waitWithAbort(ms: number, abortSignal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (abortSignal?.aborted) {
        reject(new Error('Notification batch aborted'));
        return;
      }
      const timeoutId = setTimeout(() => {
        abortSignal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timeoutId);
        abortSignal?.removeEventListener('abort', onAbort);
        reject(new Error('Notification batch aborted'));
      };
      abortSignal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
