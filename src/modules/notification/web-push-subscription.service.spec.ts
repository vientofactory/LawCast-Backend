import { LessThan, Repository } from 'typeorm';
import { WebPushSubscriptionService } from './web-push-subscription.service';
import { WebPushSubscription } from './web-push-subscription.entity';
import { DiscussionWebPushBinding } from './discussion-web-push-binding.entity';

describe('WebPushSubscriptionService', () => {
  describe('deleteByEndpoint', () => {
    it('should delete subscription by normalized endpoint', async () => {
      const deleteMock = jest.fn().mockResolvedValue({ affected: 1 });
      const repository = {
        delete: deleteMock,
      } as unknown as Repository<WebPushSubscription>;

      const service = new WebPushSubscriptionService(repository);
      await service.deleteByEndpoint('  https://push.example/sub/1  ');

      expect(deleteMock).toHaveBeenCalledTimes(1);
      expect(deleteMock).toHaveBeenCalledWith({
        endpoint: 'https://push.example/sub/1',
      });
    });

    it('removes orphaned discussion bindings after deleting one endpoint subscription', async () => {
      const subscriptionRepository = {
        findOne: jest.fn().mockResolvedValue({ id: 9 }),
        delete: jest.fn().mockResolvedValue({ affected: 1 }),
      } as unknown as Repository<WebPushSubscription>;
      const bindingRepository = {
        delete: jest.fn().mockResolvedValue({ affected: 3 }),
      } as unknown as Repository<DiscussionWebPushBinding>;

      const service = new WebPushSubscriptionService(
        subscriptionRepository,
        bindingRepository,
      );
      await service.deleteByEndpoint('https://push.example/sub/1');

      expect(bindingRepository.delete).toHaveBeenCalledWith({
        subscriptionId: 9,
      });
      expect(subscriptionRepository.delete).toHaveBeenCalledWith({
        endpoint: 'https://push.example/sub/1',
      });
    });

    it('should no-op for empty endpoint', async () => {
      const deleteMock = jest.fn();
      const repository = {
        delete: deleteMock,
      } as unknown as Repository<WebPushSubscription>;

      const service = new WebPushSubscriptionService(repository);
      await service.deleteByEndpoint('   ');

      expect(deleteMock).not.toHaveBeenCalled();
    });
  });

  describe('cleanupInactiveSubscriptions', () => {
    it('collects only orphaned bindings after guarded subscription cleanup', async () => {
      const execute = jest.fn().mockResolvedValue({ affected: 2 });
      const where = jest.fn().mockReturnValue({ execute });
      const subscriptionRepository = {
        find: jest.fn().mockResolvedValue([{ id: 9 }, { id: 10 }]),
        createQueryBuilder: jest
          .fn()
          .mockReturnValue({ delete: () => ({ from: () => ({ where }) }) }),
      } as unknown as Repository<WebPushSubscription>;
      const bindingExecute = jest.fn().mockResolvedValue({ affected: 2 });
      const andWhere = jest.fn().mockReturnValue({ execute: bindingExecute });
      const bindingWhere = jest.fn().mockReturnValue({ andWhere });
      const bindingRepository = {
        createQueryBuilder: jest
          .fn()
          .mockReturnValue({ delete: () => ({ where: bindingWhere }) }),
      } as unknown as Repository<DiscussionWebPushBinding>;
      const service = new WebPushSubscriptionService(
        subscriptionRepository,
        bindingRepository,
      );
      await service.cleanupInactiveSubscriptions(14);
      expect(subscriptionRepository.find).toHaveBeenCalledWith({
        where: { isActive: false, updatedAt: LessThan(expect.any(Date)) },
      });
      expect(bindingWhere).toHaveBeenCalledWith(
        'subscription_id IN (:...staleIds)',
        { staleIds: [9, 10] },
      );
      expect(andWhere).toHaveBeenCalledWith(
        expect.stringContaining('NOT EXISTS'),
      );
      expect(bindingExecute).toHaveBeenCalledTimes(1);
    });

    it('should delete only inactive subscriptions older than cutoff and return affected count', async () => {
      const execute = jest.fn().mockResolvedValue({ affected: 3 });
      const where = jest.fn().mockReturnValue({ execute });
      const from = jest.fn().mockReturnValue({ where });
      const deleteFn = jest.fn().mockReturnValue({ from });
      const createQueryBuilder = jest.fn().mockReturnValue({
        delete: deleteFn,
      });

      const repository = {
        createQueryBuilder,
      } as unknown as Repository<WebPushSubscription>;

      const service = new WebPushSubscriptionService(repository);
      const removed = await service.cleanupInactiveSubscriptions(14);

      expect(removed).toBe(3);
      expect(createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(deleteFn).toHaveBeenCalledTimes(1);
      expect(from).toHaveBeenCalledWith(WebPushSubscription);
      expect(where).toHaveBeenCalledWith(
        'is_active = :isActive AND updated_at < :cutoffDate',
        {
          isActive: false,
          cutoffDate: expect.any(Date),
        },
      );
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it('should normalize invalid retention input to at least one day', async () => {
      const execute = jest.fn().mockResolvedValue({ affected: 0 });
      const where = jest.fn().mockReturnValue({ execute });
      const from = jest.fn().mockReturnValue({ where });
      const deleteFn = jest.fn().mockReturnValue({ from });
      const createQueryBuilder = jest.fn().mockReturnValue({
        delete: deleteFn,
      });

      const repository = {
        createQueryBuilder,
      } as unknown as Repository<WebPushSubscription>;

      const service = new WebPushSubscriptionService(repository);
      await service.cleanupInactiveSubscriptions(0);

      expect(where).toHaveBeenCalledWith(
        'is_active = :isActive AND updated_at < :cutoffDate',
        {
          isActive: false,
          cutoffDate: expect.any(Date),
        },
      );
    });
  });

  describe('markFailure', () => {
    it('atomically counts a permanent failure and deactivates only the matching endpoint', async () => {
      const update = jest.fn().mockResolvedValue({ affected: 1 });
      const service = new WebPushSubscriptionService({
        update,
      } as unknown as Repository<WebPushSubscription>);
      expect(
        await service.markFailure(12, 'Gone', {
          deactivate: true,
          endpoint: 'https://push.example/old',
        }),
      ).toBe(true);
      expect(update).toHaveBeenCalledWith(
        { id: 12, endpoint: 'https://push.example/old' },
        {
          failureCount: expect.any(Function),
          lastFailureReason: 'Gone',
          isActive: false,
        },
      );
      expect(update.mock.calls[0][1].failureCount()).toBe('failure_count + 1');
    });

    it('records transient failures without changing active state', async () => {
      const update = jest.fn().mockResolvedValue({ affected: 1 });
      const service = new WebPushSubscriptionService({
        update,
      } as unknown as Repository<WebPushSubscription>);
      expect(await service.markFailure(12, 'Service Unavailable')).toBe(false);
      expect(update).toHaveBeenCalledWith(
        { id: 12 },
        {
          failureCount: expect.any(Function),
          lastFailureReason: 'Service Unavailable',
        },
      );
    });

    it('does not report deactivation when the endpoint was replaced or removed', async () => {
      const update = jest.fn().mockResolvedValue({ affected: 0 });
      const service = new WebPushSubscriptionService({
        update,
      } as unknown as Repository<WebPushSubscription>);
      expect(
        await service.markFailure(12, 'Gone', {
          deactivate: true,
          endpoint: 'https://push.example/old',
        }),
      ).toBe(false);
    });
  });

  describe('deleteBindingsForThreadIds', () => {
    it('deletes bindings matching any of the given thread ids', async () => {
      const bindingRepository = {
        delete: jest.fn().mockResolvedValue({ affected: 4 }),
      } as unknown as Repository<DiscussionWebPushBinding>;
      const subscriptionRepository =
        {} as unknown as Repository<WebPushSubscription>;

      const service = new WebPushSubscriptionService(
        subscriptionRepository,
        bindingRepository,
      );
      const removed = await service.deleteBindingsForThreadIds([1, 2, 3]);

      expect(removed).toBe(4);
      expect(bindingRepository.delete).toHaveBeenCalledWith({
        threadId: expect.objectContaining({ _type: 'in', _value: [1, 2, 3] }),
      });
    });

    it('no-ops when there are no thread ids', async () => {
      const bindingRepository = {
        delete: jest.fn(),
      } as unknown as Repository<DiscussionWebPushBinding>;
      const subscriptionRepository =
        {} as unknown as Repository<WebPushSubscription>;

      const service = new WebPushSubscriptionService(
        subscriptionRepository,
        bindingRepository,
      );
      const removed = await service.deleteBindingsForThreadIds([]);

      expect(removed).toBe(0);
      expect(bindingRepository.delete).not.toHaveBeenCalled();
    });
  });
});
