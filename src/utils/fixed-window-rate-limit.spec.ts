import type { createCache } from 'cache-manager';
import { CacheModule, CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';
import Keyv from 'keyv';
import { CacheService } from '../modules/cache/cache.service';
import { adaptKeyv6Store } from '../modules/cache/cache-keyv.util';
import { FixedWindowRateLimit } from './fixed-window-rate-limit';

afterEach(() => jest.restoreAllMocks());

it('uses the real Keyv memory adapter without extending the window or leaking old counters', async () => {
  let now = 1000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  const store = adaptKeyv6Store(new Keyv());
  const module = await Test.createTestingModule({
    imports: [CacheModule.register({ stores: [store] })],
  }).compile();
  const cache = module.get<ReturnType<typeof createCache>>(CACHE_MANAGER);
  const limiter = new FixedWindowRateLimit(new CacheService(cache));
  try {
    expect(await limiter.consume('fixture', 2, 60)).toBe(0);
    expect(await cache.ttl('fixture:window:0')).toBe(60000);
    now = 45000;
    expect(await limiter.consume('fixture', 2, 60)).toBe(0);
    expect(await cache.ttl('fixture:window:0')).toBe(60000);
    expect(await limiter.consume('fixture', 2, 60)).toBe(15);
    now = 60000;
    expect(await limiter.consume('fixture', 2, 60)).toBe(0);
    // Keyv expires strictly after its timestamp; admission changes at the boundary.
    now = 60001;
    expect(await cache.get('fixture:window:0')).toBeUndefined();
    expect(await cache.get('fixture:window:1')).toBe(1);
  } finally {
    await module.close();
  }
});

it('rechecks the window after a slow cache read crosses its boundary', async () => {
  let now = 59999;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  const cache = {
    getNumber: jest.fn(async () => {
      now = 60000;
      return null;
    }),
    setNumber: jest.fn(async () => undefined),
  };
  const limiter = new FixedWindowRateLimit(cache);
  expect(await limiter.consume('fixture', 2, 60)).toBe(0);
  expect(cache.getNumber).toHaveBeenCalledTimes(2);
  expect(cache.setNumber).toHaveBeenCalledWith('fixture:window:1', 1, 60000);
});
