import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { type FindOperator, type FindManyOptions } from 'typeorm';
import { DiscussionsService } from './discussions.service';
import { type DiscussionThread } from './entities/discussion-thread.entity';

const originalHours = process.env.DISCUSSION_IDLE_CLOSE_HOURS;

afterEach(() => {
  if (originalHours === undefined)
    delete process.env.DISCUSSION_IDLE_CLOSE_HOURS;
  else process.env.DISCUSSION_IDLE_CLOSE_HOURS = originalHours;
  jest.useRealTimers();
});

describe('Discussion idle-close configuration', () => {
  it.each([
    [undefined, 24],
    ['', 24],
    ['invalid', 24],
    ['0', 1],
    ['-2', 1],
    ['48', 48],
    ['1.9', 1],
  ] as const)(
    'uses a finite cutoff for configured hours %j',
    async (configured, expectedHours) => {
      if (configured === undefined)
        delete process.env.DISCUSSION_IDLE_CLOSE_HOURS;
      else process.env.DISCUSSION_IDLE_CLOSE_HOURS = configured;
      jest.useFakeTimers({ now: new Date('2026-12-03T00:00:00Z') });
      const find = jest
        .fn<
          (
            options: FindManyOptions<DiscussionThread>,
          ) => Promise<DiscussionThread[]>
        >()
        .mockResolvedValue([]);
      const service = new DiscussionsService(
        { find } as never,
        {} as never,
        {} as never,
        {} as never,
        undefined,
      );
      expect(await service.closeIdleThreads()).toBe(0);
      const options = find.mock.calls[0][0];
      const where = options.where as { updatedAt: FindOperator<Date> };
      expect(where.updatedAt.value.getTime()).toBe(
        Date.now() - expectedHours * 60 * 60 * 1000,
      );
    },
  );
});
