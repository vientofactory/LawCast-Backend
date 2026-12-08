import type { CacheService } from '../modules/cache/cache.service';
import { KeyedSerialQueue } from './keyed-serial-queue';

/** Fixed UTC windows; counters and retries share the same expiry boundary. */
export class FixedWindowRateLimit {
  private readonly admissions = new KeyedSerialQueue();

  constructor(
    private readonly cache: Pick<CacheService, 'getNumber' | 'setNumber'>,
  ) {}

  /** Returns zero on admission, otherwise the remaining cooldown in seconds. */
  async consume(
    key: string,
    maxRequests: number,
    windowSeconds: number,
  ): Promise<number> {
    return this.admissions.run(key, async () => {
      for (;;) {
        const now = Date.now();
        const windowMs = windowSeconds * 1000;
        const window = Math.floor(now / windowMs);
        const expiresAt = (window + 1) * windowMs;
        const cacheKey = `${key}:window:${window}`;
        const count = (await this.cache.getNumber(cacheKey)) ?? 0;
        const remainingMs = expiresAt - Date.now();
        if (remainingMs <= 0) continue;
        if (count >= maxRequests) return Math.ceil(remainingMs / 1000);
        await this.cache.setNumber(cacheKey, count + 1, remainingMs);
        return 0;
      }
    });
  }
}
