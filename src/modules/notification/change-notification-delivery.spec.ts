import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { type AddressInfo } from 'node:net';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { ChangeTrackingService } from '../change-tracking/change-tracking.service';
import { NoticeChangeEvent } from '../change-tracking/notice-change-event.entity';
import { NoticeChangeDetail } from '../change-tracking/notice-change-detail.entity';
import { NoticeChangeSource } from '../change-tracking/notice-change-source.enum';
import { DEFAULT_TRACKED_FIELDS } from '../change-tracking/change-tracking-diff.utils';
import { NoticeArchive } from '../notice/notice-archive.entity';
import { NoticeArchiveService } from '../notice/notice-archive.service';
import { NoticeArchiveSnapshotState } from '../notice/notice-archive-summary-state.entity';
import { NoticeArchiveIntegrityCheck } from '../notice/notice-archive-integrity-check.entity';
import { NoticeArchiveIntegrityState } from '../notice/notice-archive-integrity-state.entity';
import { NotificationBatchService } from './notification-batch.service';
import { NotificationService } from './notification.service';
import { WebPushNotificationService } from './web-push-notification.service';
import { WebPushSubscriptionService } from './web-push-subscription.service';
import { WebhookService } from '../webhook/webhook.service';
import { CacheService } from '../cache/cache.service';
import { DiscordBridgeService } from '../discord-bridge/discord-bridge.service';
import { BatchProcessingService } from '../shared/batch-processing.service';
import { type CachedNotice } from '../../types/cache.types';
import {
  CHANGE_DELIVERY_FIXTURES,
  type ChangeDeliveryFixture,
  type DeliveryCategory,
} from './fixtures/change-delivery.fixtures';

interface DiscordMessage {
  embeds: Array<{
    title: string;
    fields: Array<{ name: string; value: string }>;
  }>;
}
interface PushMessage {
  title: string;
  url: string;
  data: {
    type: string;
    changedFields?: string[];
    noticeNums?: number[];
    eventCount?: number;
  };
}

// Real producers, persistence, queues, formatters and Discord HTTP; only storage adapters and push encryption are mocked.
jest.setTimeout(15_000);
describe('change notification delivery path with local mock receivers', () => {
  let server: Server;
  let url: string;
  let module: TestingModule;
  let tracking: ChangeTrackingService;
  let batch: NotificationBatchService;
  let archive: NoticeArchiveService;
  let db: DataSource;
  let sequence = 0;
  let discordStatus = 204;
  let pushStatuses: number[] = [];
  let discord: DiscordMessage[] = [];
  let push: PushMessage[] = [];
  let enabled = true;
  const webhooks = {
    findAll: jest.fn(async () =>
      enabled ? [{ id: sequence, url: `${url}/discord`, isActive: true }] : [],
    ),
    remove: jest.fn(async () => undefined),
  };
  const subscriptions = {
    findAllActive: jest.fn(async () =>
      enabled
        ? [
            {
              id: sequence,
              endpoint: `${url}/push`,
              p256dh: 'mock-key',
              auth: 'mock-auth',
              isActive: true,
            },
          ]
        : [],
    ),
    markSuccess: jest.fn(async () => undefined),
    markFailure: jest.fn(
      async (_id: number, _message: string, options: { deactivate: boolean }) =>
        options.deactivate,
    ),
  };

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
      ) as unknown;
      if (request.url === '/discord') {
        discord.push(body as DiscordMessage);
        response.writeHead(discordStatus);
      } else {
        push.push(body as PushMessage);
        response.writeHead(pushStatuses.shift() ?? 201, { 'retry-after': '0' });
      }
      response.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const values: Record<string, unknown> = {
      'frontend.urls': ['https://lawcast.test'],
      'webPush.enabled': true,
      'webPush.vapidPublicKey': 'mock-public',
      'webPush.vapidPrivateKey': 'mock-private',
      nodeEnv: 'test',
    };
    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'better-sqlite3',
          database: ':memory:',
          synchronize: true,
          autoLoadEntities: true,
        }),
        TypeOrmModule.forFeature([
          NoticeArchive,
          NoticeArchiveSnapshotState,
          NoticeArchiveIntegrityCheck,
          NoticeArchiveIntegrityState,
          NoticeChangeEvent,
          NoticeChangeDetail,
        ]),
      ],
      providers: [
        ChangeTrackingService,
        NoticeArchiveService,
        NotificationBatchService,
        NotificationService,
        WebPushNotificationService,
        BatchProcessingService,
        {
          provide: ConfigService,
          useValue: { get: (key: string) => values[key] },
        },
        {
          provide: CacheService,
          useValue: {
            getNumber: jest.fn(async () => null),
            setNumber: jest.fn(async () => undefined),
          },
        },
        { provide: WebhookService, useValue: webhooks },
        { provide: WebPushSubscriptionService, useValue: subscriptions },
        {
          provide: DiscordBridgeService,
          useValue: { logEvent: jest.fn(async () => undefined) },
        },
      ],
    }).compile();
    tracking = module.get(ChangeTrackingService);
    batch = module.get(NotificationBatchService);
    archive = module.get(NoticeArchiveService);
    db = module.get(DataSource);
    Object.assign(module.get(WebPushNotificationService), {
      webPushClient: {
        setVapidDetails() {},
        async sendNotification(
          subscription: { endpoint: string },
          body: string,
        ) {
          const response = await globalThis.fetch(subscription.endpoint, {
            method: 'POST',
            body,
          });
          if (!response.ok)
            throw Object.assign(new Error('Mock push response'), {
              statusCode: response.status,
              headers: { 'retry-after': response.headers.get('retry-after') },
            });
        },
      },
    });
  });

  beforeEach(() => {
    sequence++;
    discord = [];
    push = [];
    discordStatus = 204;
    pushStatuses = [];
    enabled = true;
    jest.clearAllMocks();
  });
  afterEach(async () => {
    await drain();
  });
  afterAll(async () => {
    await module?.close();
    server?.closeAllConnections();
    if (server?.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  async function drain() {
    await tracking.flushQueuedChangeNotificationsNow();
    await batch.flushPendingNotifications();
  }

  function namedFixture(name: string): ChangeDeliveryFixture {
    const fixture = CHANGE_DELIVERY_FIXTURES.find(
      (value) => value.name === name,
    );
    if (!fixture) throw new Error(`Missing delivery fixture: ${name}`);
    return fixture;
  }

  async function emit(
    fixture: ChangeDeliveryFixture,
    noticeNum = 3000000 + sequence,
  ) {
    const source = fixture.source ?? NoticeChangeSource.ARCHIVE_UPSERT;
    const before: Record<string, unknown> = {
      num: noticeNum,
      ...fixture.before,
    };
    const after: Record<string, unknown> = { num: noticeNum, ...fixture.after };
    const trackedFields = [
      ...new Set([
        ...DEFAULT_TRACKED_FIELDS,
        ...Object.keys(before),
        ...Object.keys(after),
      ]),
    ];
    const built = tracking.buildDiffEvent({
      noticeNum,
      beforeSnapshot: fixture.eventType === 'created' ? null : before,
      afterSnapshot: after,
      source,
      detectedAt: new Date('2026-12-11T00:00:00Z'),
      canonVersion: fixture.canonVersion ?? 2,
      preferredEventType: fixture.eventType,
      trackedFields,
    });
    if (!built.shouldAppend) return undefined;
    const event = await tracking.appendChangeEventWithDetails({
      noticeNum,
      eventType: built.eventType,
      source,
      eventHash: built.eventHash,
      detectedAt: built.detectedAt,
      changedFieldCount: built.diff.changedFieldCount,
      diffSummaryJson: built.diff.diffSummaryJson,
      hashAlgo: built.hashAlgo,
      canonVersion: built.canonVersion,
      details: built.diff.details,
    });
    const beforeSnapshot = { ...before };
    const afterSnapshot = { ...after };
    for (const d of built.diff.details) {
      beforeSnapshot[d.fieldPath] = d.beforeValue;
      afterSnapshot[d.fieldPath] = d.afterValue;
    }
    await tracking.dispatchChangeNotification({
      event,
      subject: String(after.subject),
      changedFields: built.diff.details.map((d) => d.fieldPath),
      changeDetails: built.diff.details,
      beforeSnapshot,
      afterSnapshot,
    });
    return { event, built };
  }

  const pushTypes: Record<Exclude<DeliveryCategory, 'none'>, string> = {
    regular: 'notice_changed',
    ended: 'notice_period_ended',
    transition: 'notice_nsm_to_pal_transition',
    deleted: 'notice_source_deleted',
  };
  const titles: Record<Exclude<DeliveryCategory, 'none'>, string> = {
    regular: '입법예고 변경 감지',
    ended: '입법예고 기간 종료 감지',
    transition: '국회 입법예고로 이관 감지',
    deleted: '법률안 무효화(삭제) 감지',
  };

  it.each(CHANGE_DELIVERY_FIXTURES)('$name', async (fixture) => {
    const recorded = await emit(fixture);
    await drain();
    if (fixture.expected === 'none') {
      expect(discord).toHaveLength(0);
      expect(push).toHaveLength(0);
    } else {
      expect(discord).toHaveLength(1);
      expect(push).toHaveLength(1);
      expect(discord[0].embeds[0].title).toBe(titles[fixture.expected]);
      expect(push[0].data.type).toBe(pushTypes[fixture.expected]);
      expect([...(push[0].data.changedFields ?? [])].sort()).toEqual(
        [...(fixture.visibleFields ?? [])].sort(),
      );
      expect(new URL(push[0].url).hostname).toBe('lawcast.test');
      expect(new URL(push[0].url).searchParams.get('timeline')).toBe('true');
    }
    if (recorded) {
      const saved = await db
        .getRepository(NoticeChangeEvent)
        .findOneByOrFail({ id: recorded.event.id });
      expect(saved.eventHash).toBe(recorded.built.eventHash);
      expect(
        await db
          .getRepository(NoticeChangeDetail)
          .countBy({ eventId: saved.id }),
      ).toBe(recorded.built.diff.details.length);
    }
  });

  it('excludes suppressed events from digest counts and links', async () => {
    tracking.beginChangeNotificationCollection();
    await emit(
      namedFixture('proposal heading addition (local event 56971)'),
      3100001,
    );
    await emit(namedFixture('number change (local event 56490)'), 3100002);
    await emit(namedFixture('negation change'), 3100003);
    await tracking.endChangeNotificationCollection();
    await batch.flushPendingNotifications();
    expect(push).toHaveLength(1);
    expect(discord).toHaveLength(1);
    expect(push[0].data).toMatchObject({
      type: 'notice_changed_digest',
      eventCount: 2,
      noticeNums: [3100002, 3100003],
    });
    expect(JSON.stringify(discord)).not.toContain('3100001');
    expect(JSON.stringify(discord)).toContain('3100002');
  });

  it('omits only noise fields from mixed-event digests while retaining both events and every stored detail', async () => {
    const admission = jest.spyOn(batch, 'processChangeNotificationBatch');
    tracking.beginChangeNotificationCollection();
    const first = await emit(
      namedFixture('mixed noise and actual text correction'),
      3100101,
    );
    const second = await emit(
      namedFixture('mixed header noise and actual period shortening'),
      3100102,
    );
    await tracking.endChangeNotificationCollection();
    await batch.flushPendingNotifications();
    expect(
      admission.mock.calls
        .flatMap(([payloads]) => payloads)
        .map((payload) => ({
          noticeNum: payload.noticeNum,
          changedFields: payload.changedFields,
        })),
    ).toEqual([
      { noticeNum: 3100101, changedFields: ['proposalReason'] },
      { noticeNum: 3100102, changedFields: ['noticePeriod'] },
    ]);
    expect(push).toHaveLength(1);
    expect(discord).toHaveLength(1);
    expect(push[0].data).toMatchObject({
      type: 'notice_changed_digest',
      eventCount: 2,
      noticeNums: [3100101, 3100102],
    });
    const items = discord[0].embeds[0].fields
      .map((field) => field.value)
      .join('\n');
    expect(items).toContain('[3100101]** 전송 검증 법률안 (제안이유)');
    expect(items).toContain('[3100102]** 전송 검증 법률안 (입법예고 기간)');
    expect(items).not.toContain('소관위원회');
    for (const record of [first!, second!]) {
      const saved = await db
        .getRepository(NoticeChangeEvent)
        .findOneByOrFail({ id: record.event.id });
      expect(saved.eventHash).toBe(record.built.eventHash);
      expect(
        await db
          .getRepository(NoticeChangeDetail)
          .countBy({ eventId: saved.id }),
      ).toBe(2);
    }
    admission.mockRestore();
  });

  it('uses the same category override for reopening digests and single sends', async () => {
    const fixture = CHANGE_DELIVERY_FIXTURES.find(
      (f) => f.name === 'consultation reopening',
    )!;
    await emit(fixture, 3200001);
    await emit(fixture, 3200002);
    await drain();
    expect(push).toHaveLength(1);
    expect(push[0].data.type).toBe('notice_changed_digest');
    expect(discord[0].embeds[0].title).not.toContain('종료');
  });

  it('preserves legacy callers with no before/after values', async () => {
    const built = tracking.buildDiffEvent({
      noticeNum: 3300001,
      beforeSnapshot: { isDone: false },
      afterSnapshot: { isDone: true },
    });
    const event = await tracking.appendChangeEventWithDetails({
      noticeNum: 3300001,
      ...built,
      changedFieldCount: built.diff.changedFieldCount,
      diffSummaryJson: built.diff.diffSummaryJson,
      details: built.diff.details,
    });
    await tracking.dispatchChangeNotification({
      event,
      subject: '이전 호출 방식',
      changedFields: ['isDone'],
      changeDetails: [{ fieldPath: 'isDone', changeType: 'modified' }],
    });
    await drain();
    expect(push[0].data.type).toBe('notice_period_ended');
  });

  it('retains unknown values when a field contract is incomplete', async () => {
    const event = Object.assign(new NoticeChangeEvent(), {
      id: 999,
      noticeNum: 3300002,
      eventHash: 'mock',
      eventHeight: 2,
      eventType: 'updated',
      source: NoticeChangeSource.ARCHIVE_UPSERT,
      detectedAt: new Date('2026-12-11T00:00:00Z'),
    });
    await tracking.dispatchChangeNotification({
      event,
      subject: '부분 입력',
      changedFields: ['proposalReason', 'subject'],
      changeDetails: [
        {
          fieldPath: 'proposalReason',
          changeType: 'modified',
          beforeValue: '본문',
          afterValue: '제안이유 본문',
        },
      ],
    });
    await drain();
    expect(push[0].data.changedFields).toEqual(['proposalReason', 'subject']);
  });

  it('keeps bootstrap suppression effective before policy evaluation', async () => {
    tracking.beginChangeNotificationSuppression();
    try {
      await emit(namedFixture('number change (local event 56490)'));
    } finally {
      tracking.endChangeNotificationSuppression();
    }
    await drain();
    expect(discord).toHaveLength(0);
    expect(push).toHaveLength(0);
    await emit(namedFixture('number change (local event 56490)'), 3300003);
    await drain();
    expect(push).toHaveLength(1);
  });

  it('does not retry or count a suppressed event when there are no receivers', async () => {
    enabled = false;
    await emit(namedFixture('proposal heading addition (local event 56971)'));
    await drain();
    expect(webhooks.findAll).not.toHaveBeenCalled();
    expect(subscriptions.findAllActive).not.toHaveBeenCalled();
    expect(discord).toHaveLength(0);
    expect(push).toHaveLength(0);
  });

  it('isolates permanent Discord failures from web push delivery', async () => {
    discordStatus = 403;
    await emit(namedFixture('number change (local event 56490)'));
    await drain();
    expect(discord).toHaveLength(1);
    expect(push).toHaveLength(1);
    expect(webhooks.remove).toHaveBeenCalledWith(sequence);
    expect(subscriptions.markSuccess).toHaveBeenCalled();
  });

  it('retries a transient push response without resending Discord or duplicating events', async () => {
    pushStatuses = [429, 503, 201];
    const record = await emit(
      namedFixture('number change (local event 56490)'),
    );
    await drain();
    expect(push).toHaveLength(3);
    expect(discord).toHaveLength(1);
    expect(subscriptions.markSuccess).toHaveBeenCalledTimes(1);
    expect(subscriptions.markFailure).not.toHaveBeenCalled();
    expect(
      await db
        .getRepository(NoticeChangeEvent)
        .countBy({ noticeNum: record!.event.noticeNum }),
    ).toBe(1);
  });

  it('deactivates gone push subscriptions without changing stored history', async () => {
    pushStatuses = [410];
    const record = await emit(
      namedFixture('number change (local event 56490)'),
    );
    await drain();
    expect(discord).toHaveLength(1);
    expect(push).toHaveLength(1);
    expect(subscriptions.markFailure).toHaveBeenCalledWith(
      sequence,
      expect.any(String),
      expect.objectContaining({ deactivate: true }),
    );
    expect(
      await db
        .getRepository(NoticeChangeDetail)
        .countBy({ eventId: record!.event.id }),
    ).toBe(1);
  });

  function cached(num: number, proposalReason: string): CachedNotice {
    return {
      num,
      subject: '생성 경로 법률안',
      proposerCategory: '의원',
      committee: '법제사법위원회',
      contentId: `PAL-${num}`,
      link: 'https://pal.assembly.go.kr/fixture',
      attachments: { pdfFile: '', hwpFile: '' },
      isDone: false,
      proposalReason,
    } as CachedNotice;
  }
  it('connects archive upserts while preserving normalized details, immutable content and summary reset', async () => {
    const num = 3400000 + sequence;
    const original = {
      proposalReason: '기준 본문\n추가 내용',
      billNumber: String(num),
      noticePeriod: '2026-12-01~2026-12-20',
    };
    await archive.upsertNoticeArchive(
      cached(num, original.proposalReason),
      original,
    );
    await drain();
    discord = [];
    push = [];
    await db
      .getRepository(NoticeArchiveSnapshotState)
      .update(
        { noticeNum: num },
        { aiSummary: '기존 요약', aiSummaryStatus: 'ready' },
      );
    await archive.upsertNoticeArchive(
      cached(num, '제안이유 및 주요내용 기준 본문 추가 내용'),
      {
        ...original,
        proposalReason: '제안이유 및 주요내용 기준 본문 추가 내용',
      },
    );
    await drain();
    expect(discord).toHaveLength(0);
    expect(push).toHaveLength(0);
    expect(
      await db.getRepository(NoticeChangeEvent).countBy({ noticeNum: num }),
    ).toBe(2);
    expect(
      (
        await db
          .getRepository(NoticeArchive)
          .findOneByOrFail({ noticeNum: num })
      ).proposalReason,
    ).toBe(original.proposalReason);
    expect(
      (
        await db
          .getRepository(NoticeArchiveSnapshotState)
          .findOneByOrFail({ noticeNum: num })
      ).aiSummary,
    ).toBeNull();
    await archive.upsertNoticeArchive(cached(num, '수정 본문'), {
      ...original,
      proposalReason: '수정 본문',
    });
    await drain();
    expect(discord).toHaveLength(1);
    expect(push).toHaveLength(1);
    expect(new URL(push[0].url).searchParams.get('cmpFrom')).toBe('2');
    expect(new URL(push[0].url).searchParams.get('cmpTo')).toBe('3');
  });

  it('connects explicit isDone sync events through the same policy and transport', async () => {
    const num = 3500000 + sequence;
    await archive.upsertNoticeArchive(cached(num, '기준 본문'), {
      proposalReason: '기준 본문',
      billNumber: String(num),
      noticePeriod: '2026-12-01~2026-12-20',
    });
    await drain();
    discord = [];
    push = [];
    expect(await archive.markNoticesDoneByNums([num])).toBe(1);
    await drain();
    expect(push).toHaveLength(1);
    expect(push[0].data.type).toBe('notice_period_ended');
    expect(push[0].data.changedFields).toEqual(['isDone']);
  });
  it.each([
    ['consultation ending (local event 56861)', 'notice_period_ended_digest'],
    ['first PAL target', 'notice_nsm_to_pal_transition_digest'],
    [
      'deletion wins over ending (local events 47467 and 47469)',
      'notice_source_deleted_digest',
    ],
  ])('keeps filtered digest classification for %s', async (name, type) => {
    const fixture = CHANGE_DELIVERY_FIXTURES.find(
      (value) => value.name === name,
    )!;
    await emit(
      namedFixture('proposal heading addition (local event 56971)'),
      3600001 + sequence * 10,
    );
    await emit(fixture, 3600002 + sequence * 10);
    await emit(fixture, 3600003 + sequence * 10);
    await drain();
    expect(discord).toHaveLength(1);
    expect(push).toHaveLength(1);
    expect(push[0].data).toMatchObject({ type, eventCount: 2 });
    expect(push[0].data.noticeNums).toEqual([
      3600002 + sequence * 10,
      3600003 + sequence * 10,
    ]);
    expect(JSON.stringify(discord)).not.toContain(
      String(3600001 + sequence * 10),
    );
  });

  it('splits a mixed batch into all four categories without counting text noise', async () => {
    for (const [index, name] of [
      'proposal heading addition (local event 56971)',
      'number change (local event 56490)',
      'consultation ending (local event 56861)',
      'first PAL target',
      'deletion wins over ending (local events 47467 and 47469)',
    ].entries()) {
      await emit(
        CHANGE_DELIVERY_FIXTURES.find((value) => value.name === name)!,
        3700000 + index,
      );
    }
    await drain();
    expect(discord).toHaveLength(4);
    expect(push).toHaveLength(4);
    expect(push.map((message) => message.data.type).sort()).toEqual(
      Object.values(pushTypes).sort(),
    );
    expect(JSON.stringify(discord)).not.toContain('3700000');
  });

  it('exercises the automatic tracking flush before manually draining the digest', async () => {
    const dispatch = jest.spyOn(batch, 'processChangeNotificationBatch');
    try {
      await emit(namedFixture('number change (local event 56490)'));
      await new Promise<void>((resolve) => setTimeout(resolve, 130));
      expect(dispatch).toHaveBeenCalledTimes(1);
      await batch.flushPendingNotifications();
      expect(discord).toHaveLength(1);
      expect(push).toHaveLength(1);
    } finally {
      dispatch.mockRestore();
    }
  });

  it('keeps meaningful events recorded when both receiver lists are empty', async () => {
    enabled = false;
    const result = await emit(
      namedFixture('number change (local event 56490)'),
    );
    await drain();
    expect(webhooks.findAll).toHaveBeenCalled();
    expect(subscriptions.findAllActive).toHaveBeenCalled();
    expect(discord).toHaveLength(0);
    expect(push).toHaveLength(0);
    expect(
      await db
        .getRepository(NoticeChangeEvent)
        .countBy({ id: result!.event.id }),
    ).toBe(1);
  });

  it('keeps a complete detail payload when its context contradicts the record', async () => {
    const event = Object.assign(new NoticeChangeEvent(), {
      id: 1999,
      noticeNum: 3800001,
      eventHash: 'mismatch',
      eventHeight: 2,
      eventType: 'updated',
      source: NoticeChangeSource.ARCHIVE_UPSERT,
      detectedAt: new Date('2026-12-11T00:00:00Z'),
    });
    await tracking.dispatchChangeNotification({
      event,
      subject: '충돌 입력',
      changedFields: ['proposalReason'],
      changeDetails: [
        {
          fieldPath: 'proposalReason',
          changeType: 'modified',
          beforeValue: '본문',
          afterValue: '제안이유 본문',
        },
      ],
      beforeSnapshot: { proposalReason: '다른 값' },
      afterSnapshot: { proposalReason: '제안이유 본문' },
    });
    await drain();
    expect(push).toHaveLength(1);
    expect(push[0].data.changedFields).toEqual(['proposalReason']);
  });

  it('waits for an in-flight tracking flush before draining delivery buffers', async () => {
    const original = batch.processChangeNotificationBatch.bind(batch);
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const spy = jest
      .spyOn(batch, 'processChangeNotificationBatch')
      .mockImplementationOnce(async (...args) => {
        entered();
        await blocked;
        return original(...args);
      });
    try {
      await emit(namedFixture('number change (local event 56490)'), 3850001);
      const flushing = tracking.flushQueuedChangeNotificationsNow();
      await started;
      const destroying = tracking.onModuleDestroy();
      expect(push).toHaveLength(0);
      release();
      await Promise.all([flushing, destroying]);
      expect(discord).toHaveLength(1);
      expect(push).toHaveLength(1);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('drains accepted collection entries even if the producer has not ended collection', async () => {
    tracking.beginChangeNotificationCollection();
    await emit(
      namedFixture('proposal heading addition (local event 56971)'),
      3860001,
    );
    await emit(namedFixture('number change (local event 56490)'), 3860002);
    await tracking.onModuleDestroy();
    expect(discord).toHaveLength(1);
    expect(push).toHaveLength(1);
    expect(JSON.stringify(discord)).not.toContain('3860001');
    await tracking.endChangeNotificationCollection();
    await drain();
    expect(push).toHaveLength(1);
  });

  it('flushes accepted events through disposal without sending suppressed events', async () => {
    await emit(
      namedFixture('proposal heading addition (local event 56971)'),
      3900001,
    );
    await emit(namedFixture('number change (local event 56490)'), 3900002);
    await tracking.onModuleDestroy();
    await batch.onModuleDestroy();
    expect(discord).toHaveLength(1);
    expect(push).toHaveLength(1);
    expect(JSON.stringify(discord)).not.toContain('3900001');
  });
});
