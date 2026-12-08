beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(0));
afterEach(() => jest.restoreAllMocks());

import type { Request } from 'express';
import {
  DiscussionRateLimitException,
  DiscussionsRateLimitService,
} from './discussions-rate-limit.service';

function createRequest(ip: string): Request {
  return {
    headers: { 'x-forwarded-for': ip },
  } as unknown as Request;
}

describe('DiscussionsRateLimitService', () => {
  it('allows requests within the bucket policy and stores an IP-hashed key', async () => {
    const cacheService = {
      getNumber: jest.fn().mockResolvedValue(null),
      setNumber: jest.fn().mockResolvedValue(undefined),
    };
    const service = new DiscussionsRateLimitService(cacheService as never);

    await service.assertAllowed(createRequest('123.45.67.89'), 'write');

    expect(cacheService.setNumber).toHaveBeenCalledWith(
      expect.stringMatching(
        /^discussion_rate_limit:v2:write:default:[a-f0-9]{64}:window:0$/,
      ),
      1,
      60_000,
    );
  });

  it('rejects requests after the bucket limit is reached', async () => {
    const cacheService = {
      getNumber: jest.fn().mockResolvedValue(10),
      setNumber: jest.fn(),
    };
    const service = new DiscussionsRateLimitService(cacheService as never);

    await expect(
      service.assertAllowed(createRequest('123.45.67.89'), 'write'),
    ).rejects.toBeInstanceOf(DiscussionRateLimitException);
    await expect(
      service.assertAllowed(createRequest('123.45.67.89'), 'write'),
    ).rejects.toMatchObject({
      retryAfterSeconds: 60,
      response: {
        statusCode: 429,
        retryAfter: 60,
      },
    });
    expect(cacheService.setNumber).not.toHaveBeenCalled();
  });

  it('rejects a request with no extractable client IP with a 400', async () => {
    const cacheService = {
      getNumber: jest.fn().mockResolvedValue(0),
      setNumber: jest.fn(),
    };
    const service = new DiscussionsRateLimitService(cacheService as never);

    await expect(
      service.assertAllowed({ headers: {} } as unknown as Request, 'write'),
    ).rejects.toMatchObject({ status: 400 });
    expect(cacheService.getNumber).not.toHaveBeenCalled();
    expect(cacheService.setNumber).not.toHaveBeenCalled();
  });

  it('uses a separate read bucket policy', async () => {
    const cacheService = {
      getNumber: jest.fn().mockResolvedValue(299),
      setNumber: jest.fn().mockResolvedValue(undefined),
    };
    const service = new DiscussionsRateLimitService(cacheService as never);

    await service.assertAllowed(
      createRequest('123.45.67.89'),
      'read',
      'all-threads',
    );

    expect(cacheService.setNumber).toHaveBeenCalledWith(
      expect.stringMatching(
        /^discussion_rate_limit:v2:read:all-threads:[a-f0-9]{64}:window:0$/,
      ),
      300,
      60_000,
    );
  });
});

it('admits only one overlapping request at the last available write slot', async () => {
  let count = 9;
  const cacheService = {
    getNumber: jest.fn(async () => count),
    setNumber: jest.fn(async (_key: string, value: number) => {
      count = value;
    }),
  };
  const service = new DiscussionsRateLimitService(cacheService as never);
  const results = await Promise.allSettled([
    service.assertAllowed(createRequest('123.45.67.89'), 'write'),
    service.assertAllowed(createRequest('123.45.67.89'), 'write'),
  ]);
  expect(
    results.filter((result) => result.status === 'fulfilled'),
  ).toHaveLength(1);
  const denied = results.find((result) => result.status === 'rejected');
  expect(denied?.status === 'rejected' && denied.reason).toBeInstanceOf(
    DiscussionRateLimitException,
  );
  expect(cacheService.setNumber).toHaveBeenCalledTimes(1);
  expect(count).toBe(10);
});

it('does not serialize independent read scopes behind a stalled bucket', async () => {
  let release!: (value: number) => void;
  const blocked = new Promise<number>((resolve) => {
    release = resolve;
  });
  const cacheService = {
    getNumber: jest.fn(async (key: string) =>
      key.includes(':thread-detail:') ? blocked : 0,
    ),
    setNumber: jest.fn().mockResolvedValue(undefined),
  };
  const service = new DiscussionsRateLimitService(cacheService as never);
  const first = service.assertAllowed(
    createRequest('123.45.67.89'),
    'read',
    'thread-detail',
  );
  try {
    await service.assertAllowed(
      createRequest('123.45.67.89'),
      'read',
      'all-threads',
    );
    expect(cacheService.setNumber).toHaveBeenCalledWith(
      expect.stringContaining(':all-threads:'),
      1,
      60_000,
    );
  } finally {
    release(0);
    await first;
  }
});

it('releases a failed admission so the same bucket can be retried', async () => {
  const failure = new Error('Fixture cache failure');
  const cacheService = {
    getNumber: jest.fn().mockRejectedValueOnce(failure).mockResolvedValue(0),
    setNumber: jest.fn().mockResolvedValue(undefined),
  };
  const service = new DiscussionsRateLimitService(cacheService as never);
  await expect(
    service.assertAllowed(createRequest('123.45.67.89'), 'write'),
  ).rejects.toBe(failure);
  await expect(
    service.assertAllowed(createRequest('123.45.67.89'), 'write'),
  ).resolves.toBeUndefined();
  expect(cacheService.setNumber).toHaveBeenCalledTimes(1);
});
