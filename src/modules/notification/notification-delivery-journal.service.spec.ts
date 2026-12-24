import { ConfigService } from '@nestjs/config';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { Webhook as DiscordWebhook } from 'discord-webhook-node';
import {
  NotificationDeliveryJournalService,
  type DeliveryMessage,
} from './notification-delivery-journal.service';
import { NotificationService } from './notification.service';
import { WebPushNotificationService } from './web-push-notification.service';
import { CacheService } from '../cache/cache.service';
import { WebPushSubscriptionService } from './web-push-subscription.service';
import { WebPushSubscription } from './web-push-subscription.entity';
import { CachedNotice } from '../../types/cache.types';

describe('NotificationDeliveryJournalService', () => {
  let directory: string;
  let journal: NotificationDeliveryJournalService;
  const message: DeliveryMessage = {
    messageId: 'batch-1',
    channel: 'discord',
    category: 'change notification',
    payload: () => ({
      embeds: [
        {
          title: '법률안 변경',
          timestamp: '2026-12-24T00:00:00Z',
          fields: [{ name: '의안번호', value: '123' }],
        },
      ],
    }),
    recordContent: true,
  };
  function create(dir: string | undefined) {
    return new NotificationDeliveryJournalService({
      get: () => dir,
    } as unknown as ConfigService);
  }
  async function records() {
    await journal.flush();
    const files = (await fs.readdir(directory))
      .filter((name) => name.endsWith('.jsonl'))
      .sort();
    const lines = await Promise.all(
      files.map((name) => fs.readFile(path.join(directory, name), 'utf8')),
    );
    return lines
      .join('')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lawcast-delivery-'));
    journal = create(directory);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await journal.beforeApplicationShutdown();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('does not build payloads or create files when disabled', async () => {
    const payload = jest.fn();
    const disabled = create(undefined);
    expect(disabled.begin({ ...message, payload }, 1)).toBeUndefined();
    expect(payload).not.toHaveBeenCalled();
    expect(disabled.health().enabled).toBe(false);
    expect(await fs.readdir(directory)).toEqual([]);
    await disabled.beforeApplicationShutdown();
  });

  it.each(['relative/path', '/'])(
    'disables invalid storage path %s',
    async (value) => {
      const disabled = create(value);
      expect(disabled.health().enabled).toBe(false);
      await disabled.beforeApplicationShutdown();
    },
  );

  it('writes paired IDs, exact rendered content and one result per invocation', async () => {
    const attempt = journal.begin(message, 23, 2);
    journal.finish(attempt, 'library_resolved');
    journal.finish(attempt, 'library_rejected', 500);
    const rows = await records();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      stage: 'attempt',
      messageId: 'batch-1',
      recipientId: 23,
      attemptNumber: 2,
      payload: message.payload(),
    });
    expect(rows[1]).toMatchObject({
      stage: 'result',
      attemptId: rows[0].attemptId,
      outcome: 'library_resolved',
      statusCode: null,
    });
    expect(rows[1].durationMs).toBeGreaterThanOrEqual(0);
    expect(rows[0].runId).toBe(rows[1].runId);
    const name = (await fs.readdir(directory))[0];
    expect((await fs.stat(path.join(directory, name))).mode & 0o777).toBe(
      0o600,
    );
    expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
  });

  it('snapshots mutable payloads before an asynchronous provider settles', async () => {
    const payload = { body: '원문' };
    journal.begin({ ...message, payload: () => payload }, 1);
    payload.body = '변경';
    expect((await records())[0].payload).toEqual({ body: '원문' });
  });

  it('groups repeated display content without timestamps or push tags', async () => {
    journal.begin(
      {
        ...message,
        payload: () => ({ body: '내용', timestamp: 'one', tag: 'one' }),
      },
      1,
    );
    journal.begin(
      {
        ...message,
        payload: () => ({ body: '내용', timestamp: 'two', tag: 'two' }),
      },
      1,
    );
    journal.begin(
      { ...message, payload: () => ({ body: '실질 변경', timestamp: 'two' }) },
      1,
    );
    const rows = await records();
    expect(rows[0].contentKey).toBe(rows[1].contentKey);
    expect(rows[0].contentKey).not.toBe(rows[2].contentKey);
  });

  it('omits discussion and admin bodies without evaluating their builders', async () => {
    const payload = jest.fn(() => ({ token: 'private', comment: 'private' }));
    journal.begin({ ...message, payload, recordContent: false }, 1);
    expect(payload).not.toHaveBeenCalled();
    expect((await records())[0].payload).toEqual({
      omitted: 'non_legislative_content',
    });
  });

  it('marks oversized payloads as omitted instead of presenting truncated text as complete', async () => {
    journal.begin(
      { ...message, payload: () => ({ body: '가'.repeat(50_000) }) },
      1,
    );
    expect((await records())[0].payload).toMatchObject({
      omitted: 'oversized',
    });
  });

  it('keeps rendered content when large source metadata exceeds the row budget', async () => {
    const source = {
      items: Array.from({ length: 1000 }, () => ({
        eventHash: 'a'.repeat(64),
        changedFields: Array(30).fill('contentProposalReason'),
      })),
    };
    journal.finish(
      journal.begin({ ...message, source }, 1),
      'library_resolved',
    );
    const rows = await records();
    expect(rows).toHaveLength(2);
    expect(rows[0].payload).toEqual(message.payload());
    expect(rows[0].source).toMatchObject({ omitted: 'oversized' });
    expect(journal.health().droppedRecords).toBe(0);
  });

  it('does not chmod an existing shared storage directory', async () => {
    await fs.chmod(directory, 0o755);
    journal.begin(message, 1);
    await journal.flush();
    expect((await fs.stat(directory)).mode & 0o777).toBe(0o755);
    expect(journal.health().writeFailures).toBe(1);
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it('prepares private storage in a fresh image before switching to the app user', async () => {
    const dockerfile = await fs.readFile(
      path.resolve(__dirname, '../../../Dockerfile'),
      'utf8',
    );
    const mkdir = dockerfile.indexOf(
      'mkdir -p /app/data /app/logs/notification-deliveries',
    );
    expect(mkdir).toBeGreaterThanOrEqual(0);
    expect(
      dockerfile.indexOf('chmod 0700 /app/logs/notification-deliveries', mkdir),
    ).toBeGreaterThan(mkdir);
    expect(
      dockerfile.indexOf('RUN chown -R nestjs:nodejs /app\n', mkdir),
    ).toBeGreaterThan(mkdir);
    expect(dockerfile.indexOf('USER nestjs')).toBeGreaterThan(mkdir);
  });

  it('contains serialization faults and reports telemetry loss', async () => {
    const payload = () => {
      throw new Error('private endpoint');
    };
    expect(() =>
      journal.finish(
        journal.begin({ ...message, payload }, 1),
        'provider_accepted',
      ),
    ).not.toThrow();
    expect(journal.health().droppedRecords).toBe(1);
    expect((await records())[0]).toMatchObject({
      stage: 'result',
      outcome: 'provider_accepted',
      droppedRecords: 1,
    });
  });

  it('keeps the body when optional source metadata is cyclic', async () => {
    const source: Record<string, unknown> = {};
    source.self = source;
    journal.finish(
      journal.begin({ ...message, source }, 1),
      'library_resolved',
    );
    const rows = await records();
    expect(rows).toHaveLength(2);
    expect(rows[0].payload).toEqual(message.payload());
    expect(rows[0].source).toEqual({ omitted: 'serialization_error' });
    expect(journal.health().droppedRecords).toBe(0);
  });

  it('verifies actual storage at startup without leaving a probe or sending notifications', async () => {
    await journal.onModuleInit();
    expect(journal.health()).toMatchObject({
      enabled: true,
      storageReady: true,
      pendingRecords: 0,
    });
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it('contains read-only startup failure and recovers on a later write', async () => {
    const spy = jest
      .spyOn(fs, 'open')
      .mockRejectedValueOnce(
        Object.assign(new Error('read only'), { code: 'EROFS' }),
      );
    await expect(journal.onModuleInit()).resolves.toBeUndefined();
    expect(journal.health().storageReady).toBe(false);
    spy.mockRestore();
    journal.finish(journal.begin(message, 1), 'library_resolved');
    expect(await records()).toHaveLength(2);
    expect(journal.health().storageReady).toBe(true);
  });

  it('bounds the queue, drains every admitted row and reports gaps', async () => {
    for (let index = 0; index < 1100; index++) journal.begin(message, index);
    expect(journal.health().pendingRecords).toBe(1000);
    expect(journal.health().pendingBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(journal.health().droppedRecords).toBe(100);
    expect(await records()).toHaveLength(1000);
    journal.begin(message, 2000);
    expect((await records()).at(-1).droppedRecords).toBe(100);
  });

  it('isolates disk failure and resumes on a fresh segment without changing send results', async () => {
    const spy = jest
      .spyOn(fs, 'open')
      .mockRejectedValueOnce(new Error('ENOSPC private endpoint'));
    journal.finish(journal.begin(message, 1), 'provider_accepted');
    const rows = await records();
    expect(journal.health()).toMatchObject({
      writeFailures: 1,
      droppedRecords: 1,
      pendingRecords: 0,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      stage: 'result',
      outcome: 'provider_accepted',
      writeFailures: 0,
    });
    spy.mockRestore();
    journal.begin(message, 2);
    expect((await records()).at(-1).writeFailures).toBe(1);
  });

  it('rotates bounded segments, prunes only owned regular files and retains unrelated data', async () => {
    Object.assign(journal, { segmentBytes: 1000, totalBytes: 3000 });
    await fs.writeFile(path.join(directory, 'unrelated.txt'), 'keep');
    const old = path.join(
      directory,
      'delivery-1000000000000-00000000-0000-0000-0000-000000000000.jsonl',
    );
    await fs.writeFile(old, 'old\n');
    await fs.utimes(old, new Date(0), new Date(0));
    for (let index = 0; index < 10; index++) {
      journal.finish(journal.begin(message, index), 'library_resolved');
      await journal.flush();
    }
    const files = await fs.readdir(directory);
    expect(files).toContain('unrelated.txt');
    expect(files).not.toContain(path.basename(old));
    const sizes = await Promise.all(
      files
        .filter((f) => f.endsWith('.jsonl'))
        .map(async (f) => (await fs.stat(path.join(directory, f))).size),
    );
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1000);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(
      3000,
    );
  });

  it('rejects symlink storage without modifying its target', async () => {
    const link = directory + '-link';
    await fs.symlink(directory, link);
    const linked = create(link);
    linked.begin(message, 1);
    await linked.beforeApplicationShutdown();
    expect(linked.health().writeFailures).toBe(1);
    expect(await fs.readdir(directory)).toEqual([]);
    await fs.unlink(link);
  });

  it('also bounds empty segments left by failed writes', async () => {
    for (let index = 0; index < 12; index++) {
      await fs.writeFile(
        path.join(
          directory,
          `delivery-1798070400000-00000000-0000-0000-0000-${String(index).padStart(12, '0')}.jsonl`,
        ),
        '',
      );
    }
    journal.begin(message, 1);
    await journal.flush();
    expect((await fs.readdir(directory)).length).toBeLessThanOrEqual(8);
  });

  it('flushes admitted records during the late shutdown phase', async () => {
    journal.begin(message, 1);
    await journal.beforeApplicationShutdown();
    expect(journal.health().pendingRecords).toBe(0);
    journal.begin(message, 2);
    expect(await records()).toHaveLength(1);
    expect(journal.health().droppedRecords).toBe(1);
  });

  it('records Discord promise resolution conservatively and keeps credentials out of records', async () => {
    jest.spyOn(DiscordWebhook.prototype, 'send').mockResolvedValue(undefined);
    const cache = {
      getNumber: jest.fn().mockResolvedValue(undefined),
      setNumber: jest.fn().mockResolvedValue(undefined),
    } as unknown as CacheService;
    const config = {
      get: () => ['https://lawcast.test'],
    } as unknown as ConfigService;
    const service = new NotificationService(cache, config, journal);
    const webhook = {
      id: 1,
      url: 'https://discord.com/api/webhooks/secret-id/secret-token',
    };
    const result = await service.sendDiscordNotificationBatch(
      { num: 123, subject: '법률안', committee: '위원회' } as CachedNotice,
      [webhook as any],
    );
    expect(result[0].success).toBe(true);
    const rows = await records();
    expect(rows[1].outcome).toBe('library_resolved');
    expect(JSON.stringify(rows)).not.toContain('secret-token');
    expect(rows[0].payload).toMatchObject({
      username: 'LawCast 알리미',
      embeds: [{ title: '새로운 국회 입법예고' }],
    });
    expect(rows[0].source.items).toEqual([{ noticeNum: 123 }]);
  });

  it('does not relabel provider completion when later Discord bookkeeping fails', async () => {
    jest.spyOn(DiscordWebhook.prototype, 'send').mockResolvedValue(undefined);
    const cache = {
      getNumber: jest.fn().mockResolvedValue(undefined),
      setNumber: jest.fn().mockRejectedValue(new Error('cache failed')),
    } as unknown as CacheService;
    const service = new NotificationService(
      cache,
      { get: () => [] } as unknown as ConfigService,
      journal,
    );
    await service.sendDiscordNotificationBatch(
      { num: 123, subject: '법률안' } as CachedNotice,
      [{ id: 1, url: 'https://discord.test' } as any],
    );
    expect((await records()).filter((r) => r.stage === 'result')).toHaveLength(
      1,
    );
    expect((await records()).at(-1).outcome).toBe('library_resolved');
  });

  it('records each push retry and provider result before subscription bookkeeping', async () => {
    const config = {
      get: (key: string) =>
        key === 'webPush.enabled'
          ? true
          : key === 'frontend.urls'
            ? ['https://lawcast.test']
            : 'secret',
    } as unknown as ConfigService;
    const subscriptions = {
      markSuccess: jest.fn(),
      markFailure: jest.fn(),
    } as unknown as WebPushSubscriptionService;
    const service = new WebPushNotificationService(
      config,
      subscriptions,
      journal,
    );
    const send = jest
      .fn()
      .mockRejectedValueOnce({
        statusCode: 503,
        headers: { 'retry-after': '0' },
      })
      .mockResolvedValue({ statusCode: 201 });
    Object.assign(service, {
      webPushClient: { sendNotification: send },
      webPushRetryBaseDelayMs: 0,
    });
    const summary = await service.sendNewNoticeBatch(
      { num: 123, subject: '법률안' } as CachedNotice,
      [
        {
          id: 2,
          endpoint: 'https://push.test/private',
          p256dh: 'private-key',
          auth: 'private-auth',
        } as WebPushSubscription,
      ],
    );
    expect(summary.successCount).toBe(1);
    const rows = await records();
    expect(
      rows.filter((r) => r.stage === 'result').map((r) => r.outcome),
    ).toEqual(['provider_rejected', 'provider_accepted']);
    expect(rows[1].statusCode).toBe(503);
    expect(rows[3].statusCode).toBe(201);
    expect(
      rows.filter((r) => r.stage === 'attempt').map((r) => r.attemptNumber),
    ).toEqual([1, 2]);
    expect(
      new Set(rows.filter((r) => r.stage === 'attempt').map((r) => r.messageId))
        .size,
    ).toBe(1);
    expect(JSON.stringify(rows)).not.toMatch(
      /private-key|private-auth|push.test\/private/,
    );
  });

  it('does not misreport the rejected status code as a confirmed HTTP rejection on transport errors', async () => {
    journal.finish(journal.begin(message, 1), 'provider_rejected', 0);
    expect((await records()).at(-1).statusCode).toBeNull();
  });

  it.each([204, 400])(
    'records the exact Discord HTTP payload and preserves status %s behavior',
    async (status) => {
      let received: unknown;
      const server = createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => {
          body += chunk;
        });
        request.on('end', () => {
          received = JSON.parse(body);
          response.writeHead(status).end();
        });
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      try {
        const cache = {
          getNumber: jest.fn().mockResolvedValue(undefined),
          setNumber: jest.fn().mockResolvedValue(undefined),
        } as unknown as CacheService;
        const service = new NotificationService(
          cache,
          { get: () => ['https://lawcast.test'] } as unknown as ConfigService,
          journal,
        );
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook/private-token`;
        const result = await service.sendDiscordNotificationBatch(
          { num: 123, subject: '법률안', committee: '위원회' } as CachedNotice,
          [{ id: 5, url } as any],
        );
        expect(result[0].success).toBe(status === 204);
        const rows = await records();
        expect(rows[0].payload).toEqual(received);
        expect(rows[1].outcome).toBe(
          status === 204 ? 'library_resolved' : 'library_rejected',
        );
        expect(JSON.stringify(rows)).not.toContain('private-token');
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );

  it.each([
    ['sendDiscordChangeNotificationBatch', false],
    ['sendDiscordNoticePeriodEndedBatch', false],
    ['sendDiscordNsmToPalTransitionBatch', false],
    ['sendDiscordSourceDeletedBatch', false],
    ['sendDiscordChangeDigestNotificationBatch', true],
    ['sendDiscordNoticePeriodEndedDigestBatch', true],
    ['sendDiscordNsmToPalTransitionDigestBatch', true],
    ['sendDiscordSourceDeletedDigestBatch', true],
  ])('records complete event membership for %s', async (method, digest) => {
    jest.spyOn(DiscordWebhook.prototype, 'send').mockResolvedValue(undefined);
    const service = new NotificationService(
      {
        getNumber: jest.fn().mockResolvedValue(undefined),
        setNumber: jest.fn().mockResolvedValue(undefined),
      } as unknown as CacheService,
      { get: () => ['https://lawcast.test'] } as unknown as ConfigService,
      journal,
    );
    const changes = Array.from({ length: 8 }, (_, index) => ({
      noticeNum: 123 + index,
      subject: '법률안',
      eventType: 'update',
      eventId: 100 + index,
      eventHash: 'hash',
      changedFields: ['proposalReason'],
    }));
    await (service as any)[method](digest ? changes : changes[0], [
      { id: 1, url: 'https://discord.test/private' },
    ]);
    const [row, result] = await records();
    expect(row.source.count).toBe(digest ? 8 : 1);
    expect(row.source.items.at(-1).eventId).toBe(digest ? 107 : 100);
    expect(row.source.truncated).toBe(false);
    expect(result.outcome).toBe('library_resolved');
  });
});
