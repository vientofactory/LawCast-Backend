import type { Request } from 'express';
import { ApiReadRateLimitService } from './api-read-rate-limit.service';
import { DiscussionsRateLimitService } from '../discussions/discussions-rate-limit.service';

function fixture() {
  let now = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  const entries = new Map<string, { count: number; expiresAt: number }>();
  const cache = {
    getNumber: jest.fn(async (key: string) => {
      const entry = entries.get(key);
      return entry && entry.expiresAt > now ? entry.count : null;
    }),
    setNumber: jest.fn(async (key: string, count: number, ttl: number) => {
      entries.set(key, { count, expiresAt: now + ttl });
    }),
  };
  const req = { ip: '203.0.113.1', headers: {}, socket: {} } as Request;
  const api = new ApiReadRateLimitService(cache as never);
  const discussions = new DiscussionsRateLimitService(cache as never);
  return {
    cache,
    setTime: (value: number) => {
      now = value;
    },
    standard: () => api.assertAllowed(req),
    expensive: () => api.assertAllowed(req, 'expensive'),
    read: () => discussions.assertAllowed(req, 'read', 'all-threads'),
    write: () => discussions.assertAllowed(req, 'write'),
  };
}

afterEach(() => jest.restoreAllMocks());

describe.each([
  ['standard', 60, 30000],
  ['expensive', 30, 10000],
  ['read', 300, 1000],
  ['write', 10, 10000],
] as const)('%s fixed-window admission', (bucket, limit, spacing) => {
  it('does not accumulate a normal cadence across multiple minutes', async () => {
    const f = fixture();
    for (let i = 0; i <= limit; i++) {
      f.setTime(i * spacing);
      await expect(f[bucket]()).resolves.toBeUndefined();
    }
  });

  it('retains burst protection and reports only the remaining window', async () => {
    const f = fixture();
    for (let i = 0; i < limit; i++) await f[bucket]();
    f.setTime(45001);
    await expect(f[bucket]()).rejects.toMatchObject({
      status: 429,
      retryAfterSeconds: 15,
    });
    expect(f.cache.setNumber).toHaveBeenCalledTimes(limit);
    f.setTime(59999);
    await expect(f[bucket]()).rejects.toMatchObject({ retryAfterSeconds: 1 });
    f.setTime(60000);
    await expect(f[bucket]()).resolves.toBeUndefined();
  });

  it('expires accepted counters at the original window boundary', async () => {
    const f = fixture();
    f.setTime(1000);
    await f[bucket]();
    f.setTime(45000);
    await f[bucket]();
    const calls = f.cache.setNumber.mock.calls;
    expect(calls[0][0]).toBe(calls[1][0]);
    expect(calls.map(([, , ttl]) => ttl)).toEqual([59000, 15000]);
  });
});
