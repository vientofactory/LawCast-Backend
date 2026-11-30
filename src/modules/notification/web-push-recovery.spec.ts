import { DataSource } from 'typeorm';
import { WebPushSubscription } from './web-push-subscription.entity';
import { DiscussionWebPushBinding } from './discussion-web-push-binding.entity';
import { WebPushSubscriptionService } from './web-push-subscription.service';

// Real SQLite covers endpoint uniqueness, rollback and binding preservation.
describe('Web push invalid subscription recovery', () => {
  let db: DataSource;
  let service: WebPushSubscriptionService;
  const previousSubscription = {
    endpoint: 'https://push.example/expired',
    p256dh: 'old-public-key',
    auth: 'old-auth-secret',
  };

  beforeAll(async () => {
    db = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [WebPushSubscription, DiscussionWebPushBinding],
      synchronize: true,
    }).initialize();
    service = new WebPushSubscriptionService(
      db.getRepository(WebPushSubscription),
      db.getRepository(DiscussionWebPushBinding),
    );
  });
  afterAll(async () => {
    await db?.destroy();
  });
  beforeEach(async () => {
    await db.getRepository(DiscussionWebPushBinding).clear();
    await db.getRepository(WebPushSubscription).clear();
  });

  async function expire() {
    const row = await service.createOrReactivate({
      ...previousSubscription,
      noticeNotificationsEnabled: false,
    });
    await service.bindToDiscussion(row.id, 42, 'author-1');
    await service.markFailure(row.id, 'HTTP 410: Gone', { deactivate: true });
    return row;
  }

  function replacement() {
    return {
      endpoint: 'https://push.example/replacement',
      p256dh: 'new-public-key',
      auth: 'new-auth-secret',
      previousSubscription,
      noticeNotificationsEnabled: false,
    };
  }

  it('rejects reactivation of a provider-invalid endpoint', async () => {
    await expire();
    await expect(
      service.createOrReactivate(previousSubscription),
    ).rejects.toThrow();
    expect(
      (
        await db
          .getRepository(WebPushSubscription)
          .findOneByOrFail({ endpoint: previousSubscription.endpoint })
      ).isActive,
    ).toBe(false);
  });

  it('replaces the inactive endpoint in place and preserves discussion bindings and notice opt-out', async () => {
    const old = await expire();
    const row = await service.createOrReactivate(replacement());
    expect(row.id).toBe(old.id);
    expect(row.endpoint).toBe('https://push.example/replacement');
    expect(row.isActive).toBe(true);
    expect(row.noticeNotificationsEnabled).toBe(false);
    expect(row.failureCount).toBe(0);
    expect(await service.findActiveForDiscussionAuthor(42, 'author-1')).toEqual(
      [expect.objectContaining({ id: old.id, endpoint: row.endpoint })],
    );
    expect(await db.getRepository(WebPushSubscription).count()).toBe(1);
  });

  it('rejects replacement without the matching old subscription secrets', async () => {
    await expire();
    const input = replacement();
    input.previousSubscription = {
      ...previousSubscription,
      auth: 'wrong-auth',
    };
    await expect(service.createOrReactivate(input)).rejects.toThrow();
    expect(await db.getRepository(WebPushSubscription).count()).toBe(1);
  });

  it('rejects replacing a healthy subscription or reusing the expired address', async () => {
    await service.createOrReactivate(previousSubscription);
    await expect(service.createOrReactivate(replacement())).rejects.toThrow();
    await service.markFailure(
      (
        await db
          .getRepository(WebPushSubscription)
          .findOneByOrFail({ endpoint: previousSubscription.endpoint })
      ).id,
      'Gone',
      { deactivate: true },
    );
    const input = { ...replacement(), endpoint: previousSubscription.endpoint };
    await expect(service.createOrReactivate(input)).rejects.toThrow();
  });

  it('rolls back an endpoint collision without changing the old row or its bindings', async () => {
    const old = await expire();
    const other = await service.createOrReactivate({
      endpoint: 'https://push.example/replacement',
      p256dh: 'other-key',
      auth: 'other-auth',
    });
    await expect(service.createOrReactivate(replacement())).rejects.toThrow();
    expect(
      await db
        .getRepository(WebPushSubscription)
        .findOneByOrFail({ id: old.id }),
    ).toMatchObject({
      endpoint: previousSubscription.endpoint,
      isActive: false,
    });
    expect(
      await db
        .getRepository(WebPushSubscription)
        .findOneByOrFail({ id: other.id }),
    ).toMatchObject({ auth: 'other-auth' });
    expect(await db.getRepository(DiscussionWebPushBinding).count()).toBe(1);
  });
  it('reports invalid subscriptions separately from a deliberate notice opt-out', async () => {
    const row = await service.createOrReactivate({
      ...previousSubscription,
      noticeNotificationsEnabled: false,
    });
    expect(await service.getNoticeStatus(row.endpoint)).toEqual({
      enabled: false,
      requiresResubscription: false,
    });
    await service.markFailure(row.id, 'HTTP 410: Gone', { deactivate: true });
    expect(await service.getNoticeStatus(row.endpoint)).toEqual({
      enabled: false,
      requiresResubscription: true,
    });
    expect(
      await service.getNoticeStatus('https://push.example/missing'),
    ).toEqual({ enabled: false, requiresResubscription: false });
    await expect(
      service.setNoticeNotificationsEnabled(row.endpoint, true),
    ).rejects.toThrow();
  });

  it('ignores late delivery results for the old endpoint after replacement', async () => {
    const old = await expire();
    const row = await service.createOrReactivate(replacement());
    expect(
      await service.markFailure(old.id, 'HTTP 410: Gone', {
        deactivate: true,
        endpoint: previousSubscription.endpoint,
      }),
    ).toBe(false);
    await service.markSuccess(old.id, previousSubscription.endpoint);
    expect(
      await db
        .getRepository(WebPushSubscription)
        .findOneByOrFail({ id: row.id }),
    ).toMatchObject({
      isActive: true,
      failureCount: 0,
      lastFailureReason: null,
      lastNotifiedAt: null,
    });
  });

  it('does not resurrect an invalid endpoint when an earlier successful send finishes late', async () => {
    const old = await expire();
    await service.markSuccess(old.id, previousSubscription.endpoint);
    expect(
      (
        await db
          .getRepository(WebPushSubscription)
          .findOneByOrFail({ id: old.id })
      ).isActive,
    ).toBe(false);
  });

  it('accepts a replay after a committed replacement without losing its bindings', async () => {
    const old = await expire();
    await service.createOrReactivate(replacement());
    const row = await service.createOrReactivate(replacement());
    expect(row.id).toBe(old.id);
    expect(await db.getRepository(DiscussionWebPushBinding).count()).toBe(1);
  });
  it('allows only one competing replacement of an invalid identity', async () => {
    const old = await expire();
    const outcomes = await Promise.allSettled([
      service.createOrReactivate(replacement()),
      service.createOrReactivate({
        ...replacement(),
        endpoint: 'https://push.example/other-replacement',
      }),
    ]);
    expect(
      outcomes.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      outcomes.filter((result) => result.status === 'rejected'),
    ).toHaveLength(1);
    expect(await db.getRepository(WebPushSubscription).count()).toBe(1);
    expect(
      await db
        .getRepository(DiscussionWebPushBinding)
        .count({ where: { subscriptionId: old.id } }),
    ).toBe(1);
  });
  function gate() {
    let release!: () => void;
    let enter!: () => void;
    const started = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { started, paused, release: () => release(), enter: () => enter() };
  }

  it('does not let a delayed preference update restore the old endpoint', async () => {
    const old = await expire();
    const repository = db.getRepository(WebPushSubscription);
    const original = repository.update.bind(repository);
    const deferred = gate();
    const spy = jest
      .spyOn(repository, 'update')
      .mockImplementation(async (criteria, values) => {
        if ('noticeNotificationsEnabled' in values && !('endpoint' in values)) {
          deferred.enter();
          await deferred.paused;
        }
        return original(criteria, values);
      });
    try {
      const pending = service.setNoticeNotificationsEnabled(
        previousSubscription.endpoint,
        false,
      );
      await deferred.started;
      await service.createOrReactivate(replacement());
      deferred.release();
      await pending;
      expect(await repository.findOneByOrFail({ id: old.id })).toMatchObject({
        endpoint: replacement().endpoint,
        p256dh: 'new-public-key',
        isActive: true,
      });
      expect(await db.getRepository(DiscussionWebPushBinding).count()).toBe(1);
    } finally {
      deferred.release();
      spy.mockRestore();
    }
  });

  it('rejects a delayed ordinary registration after invalidation and renewal', async () => {
    const old = await service.createOrReactivate(previousSubscription);
    const repository = db.getRepository(WebPushSubscription);
    const original = repository.update.bind(repository);
    const deferred = gate();
    const spy = jest
      .spyOn(repository, 'update')
      .mockImplementation(async (criteria, values) => {
        if ('p256dh' in values && !('endpoint' in values)) {
          deferred.enter();
          await deferred.paused;
        }
        return original(criteria, values);
      });
    try {
      const pending = service.createOrReactivate(previousSubscription);
      const rejected = expect(pending).rejects.toThrow();
      await deferred.started;
      await service.markFailure(old.id, 'HTTP 410: Gone', { deactivate: true });
      await service.createOrReactivate(replacement());
      deferred.release();
      await rejected;
      expect(await repository.findOneByOrFail({ id: old.id })).toMatchObject({
        endpoint: replacement().endpoint,
        isActive: true,
      });
    } finally {
      deferred.release();
      spy.mockRestore();
    }
  });

  it('keeps renewed bindings when an old-endpoint unsubscribe finishes late', async () => {
    const old = await expire();
    const repository = db.getRepository(WebPushSubscription);
    const original = repository.delete.bind(repository);
    const deferred = gate();
    const spy = jest
      .spyOn(repository, 'delete')
      .mockImplementation(async (criteria) => {
        deferred.enter();
        await deferred.paused;
        return original(criteria);
      });
    try {
      const pending = service.deleteByEndpoint(previousSubscription.endpoint);
      await deferred.started;
      await service.createOrReactivate(replacement());
      deferred.release();
      await pending;
      expect(await repository.findOneByOrFail({ id: old.id })).toMatchObject({
        endpoint: replacement().endpoint,
        isActive: true,
      });
      expect(await db.getRepository(DiscussionWebPushBinding).count()).toBe(1);
    } finally {
      deferred.release();
      spy.mockRestore();
    }
  });

  it('keeps renewed bindings when cleanup selected a stale inactive snapshot', async () => {
    const old = await expire();
    await db.query(
      "UPDATE web_push_subscriptions SET updated_at = '2000-01-01 00:00:00' WHERE id = ?",
      [old.id],
    );
    const repository = db.getRepository(WebPushSubscription);
    const original = repository.find.bind(repository);
    const deferred = gate();
    const spy = jest
      .spyOn(repository, 'find')
      .mockImplementation(async (options) => {
        const rows = await original(options);
        deferred.enter();
        await deferred.paused;
        return rows;
      });
    try {
      const pending = service.cleanupInactiveSubscriptions(14);
      await deferred.started;
      await service.createOrReactivate(replacement());
      deferred.release();
      expect(await pending).toBe(0);
      expect(await repository.findOneByOrFail({ id: old.id })).toMatchObject({
        endpoint: replacement().endpoint,
        isActive: true,
      });
      expect(await db.getRepository(DiscussionWebPushBinding).count()).toBe(1);
    } finally {
      deferred.release();
      spy.mockRestore();
    }
  });
  it('recovers with a fresh row when retention cleanup already removed the pending old identity', async () => {
    const old = await expire();
    await db.query(
      "UPDATE web_push_subscriptions SET updated_at = '2000-01-01 00:00:00' WHERE id = ?",
      [old.id],
    );
    expect(await service.cleanupInactiveSubscriptions(14)).toBe(1);
    const first = await service.createOrReactivate({
      ...replacement(),
      noticeNotificationsEnabled: true,
    });
    const replay = await service.createOrReactivate({
      ...replacement(),
      noticeNotificationsEnabled: true,
    });
    expect(first.id).not.toBe(old.id);
    expect(replay.id).toBe(first.id);
    expect(await service.getNoticeStatus(first.endpoint)).toEqual({
      enabled: true,
      requiresResubscription: false,
    });
    expect(await db.getRepository(WebPushSubscription).count()).toBe(1);
    expect(await db.getRepository(DiscussionWebPushBinding).count()).toBe(0);
  });
});
