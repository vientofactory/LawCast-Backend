import { type CachedNotice } from '../../types/cache.types';
import { type ChangeNotificationPayload } from './notification.service';
import {
  BeforeApplicationShutdown,
  Injectable,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import fs, { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { LoggerUtils } from '../../utils/logger.utils';

type Channel = 'discord' | 'web_push';
type Outcome =
  | 'provider_accepted'
  | 'provider_rejected'
  | 'library_resolved'
  | 'library_rejected';
export interface DeliveryAttempt {
  id: string;
  started: number;
  finished: boolean;
}

export interface DeliveryMessage {
  messageId: string;
  channel: Channel;
  category: string;
  payload: () => unknown;
  source?: unknown;
  recordContent: boolean;
}

/** Best-effort telemetry, never an outbox or a condition for provider dispatch. */
@Injectable()
export class NotificationDeliveryJournalService
  implements BeforeApplicationShutdown, OnModuleInit
{
  private readonly logger = LoggerUtils.getContextLogger(
    NotificationDeliveryJournalService.name,
  );
  private readonly directory: string | null;
  private readonly runId = randomUUID();
  private readonly segmentBytes = 8 * 1024 * 1024;
  private readonly totalBytes = 64 * 1024 * 1024;
  private readonly retentionMs = 14 * 86400_000;
  private readonly queueBytesLimit = 8 * 1024 * 1024;
  private readonly recordBytesLimit = 128 * 1024;
  private readonly queue: string[] = [];
  private pendingBytes = 0;
  private droppedRecords = 0;
  private writeFailures = 0;
  private lastWarning = -Infinity;
  private drainPromise: Promise<void> | null = null;
  private handle: FileHandle | null = null;
  private writtenBytes = 0;
  private closed = false;
  private storageReady = false;

  constructor(config: ConfigService) {
    const directory = config
      .get<string>('NOTIFICATION_DELIVERY_JOURNAL_DIR')
      ?.trim();
    this.directory =
      directory &&
      path.isAbsolute(directory) &&
      directory !== path.parse(directory).root
        ? directory
        : null;
    if (directory && !this.directory)
      this.logger.warn(
        'Delivery journal disabled: an absolute private directory is required',
      );
    if (this.directory)
      this.logger.log(
        'Delivery journal enabled; best-effort records do not prove user receipt',
      );
  }

  async onModuleInit(): Promise<void> {
    if (!this.directory) return;
    try {
      await this.prepareDirectory();
      const file = path.join(this.directory, `.readiness-${randomUUID()}`);
      const probe = await fs.open(file, 'wx', 0o600);
      try {
        await probe.writeFile('journal-write-probe\n');
      } finally {
        await probe.close().catch(() => undefined);
        await fs.unlink(file);
      }
      this.storageReady = true;
      this.logger.log('Delivery journal storage ready');
    } catch {
      this.storageReady = false;
      this.logger.warn(
        'Delivery journal storage not ready; provider dispatch is unchanged',
      );
    }
  }

  begin(
    message: DeliveryMessage,
    recipientId: number,
    attemptNumber = 1,
  ): DeliveryAttempt | undefined {
    if (!this.directory) return undefined;
    const attempt = {
      id: randomUUID(),
      started: performance.now(),
      finished: false,
    };
    try {
      // Payload builders only contain rendered content, never transport credentials.
      const payload = message.recordContent
        ? message.payload()
        : { omitted: 'non_legislative_content' };
      const serialized = JSON.stringify(payload);
      const contentKey = createHash('sha256')
        .update(
          JSON.stringify(payload, (key, value) =>
            key === 'timestamp' || key === 'tag' ? undefined : value,
          ),
        )
        .digest('hex');
      this.enqueue({
        stage: 'attempt',
        attemptId: attempt.id,
        messageId: message.messageId,
        channel: message.channel,
        category: message.category,
        recipientId,
        attemptNumber,
        contentKey,
        payload:
          Buffer.byteLength(serialized) > this.recordBytesLimit / 2
            ? { omitted: 'oversized', bytes: Buffer.byteLength(serialized) }
            : payload,
        source: this.snapshotSource(message.source),
      });
    } catch {
      this.drop('serialization');
    }
    return attempt;
  }

  finish(
    attempt: DeliveryAttempt | undefined,
    outcome: Outcome,
    statusCode?: number | null,
  ): void {
    if (!attempt || attempt.finished) return;
    attempt.finished = true;
    this.enqueue({
      stage: 'result',
      attemptId: attempt.id,
      outcome,
      statusCode:
        Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599
          ? statusCode
          : null,
      durationMs: Math.max(0, performance.now() - attempt.started),
    });
  }

  health() {
    return {
      enabled: this.directory !== null,
      storageReady: this.storageReady,
      pendingRecords: this.queue.length,
      pendingBytes: this.pendingBytes,
      droppedRecords: this.droppedRecords,
      writeFailures: this.writeFailures,
    };
  }

  async flush(): Promise<void> {
    while (this.drainPromise) await this.drainPromise;
  }

  // Nest drains producer modules before this later shutdown phase.
  async beforeApplicationShutdown(): Promise<void> {
    this.closed = true;
    await this.flush();
    await this.closeHandle();
    this.storageReady = false;
  }

  private snapshotSource(source: unknown): unknown {
    try {
      const serialized = JSON.stringify(source);
      if (serialized === undefined) return undefined;
      const bytes = Buffer.byteLength(serialized);
      if (bytes > this.recordBytesLimit / 4)
        return { omitted: 'oversized', bytes };
      return JSON.parse(serialized);
    } catch {
      return { omitted: 'serialization_error' };
    }
  }

  private enqueue(record: Record<string, unknown>): void {
    try {
      const line =
        JSON.stringify({
          schemaVersion: 1,
          runId: this.runId,
          at: new Date().toISOString(),
          droppedRecords: this.droppedRecords,
          writeFailures: this.writeFailures,
          ...record,
        }) + '\n';
      const bytes = Buffer.byteLength(line);
      if (
        this.closed ||
        bytes > this.recordBytesLimit ||
        this.queue.length >= 1000 ||
        this.pendingBytes + bytes > this.queueBytesLimit
      ) {
        this.drop('queue_or_size_limit');
        return;
      }
      this.queue.push(line);
      this.pendingBytes += bytes;
      this.scheduleDrain();
    } catch {
      this.drop('serialization');
    }
  }

  private scheduleDrain(): void {
    if (this.drainPromise) return;
    this.drainPromise = Promise.resolve()
      .then(() => this.drain())
      .finally(() => {
        this.drainPromise = null;
        if (this.queue.length) this.scheduleDrain();
      });
  }

  private async drain(): Promise<void> {
    while (this.queue.length) {
      const line = this.queue[0];
      const bytes = Buffer.byteLength(line);
      try {
        if (!this.handle || this.writtenBytes + bytes > this.segmentBytes)
          await this.rotate();
        await this.handle.writeFile(line, 'utf8');
        this.writtenBytes += bytes;
      } catch {
        this.storageReady = false;
        this.writeFailures++;
        this.drop('write_failure');
        await this.closeHandle();
      } finally {
        this.queue.shift();
        this.pendingBytes -= bytes;
      }
    }
  }

  private async rotate(): Promise<void> {
    await this.closeHandle();
    await this.prepareDirectory();
    await this.prune();
    this.handle = await fs.open(
      path.join(this.directory, `delivery-${Date.now()}-${randomUUID()}.jsonl`),
      'wx',
      0o600,
    );
    this.writtenBytes = 0;
    this.storageReady = true;
  }

  private async prepareDirectory(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directory = await fs.lstat(this.directory);
    if (!directory.isDirectory() || directory.isSymbolicLink())
      throw new Error('Journal directory is not private storage');
    if ((directory.mode & 0o077) !== 0 || directory.uid !== process.getuid())
      throw new Error(
        'Journal directory must already be private and application-owned',
      );
  }

  private async prune(): Promise<void> {
    const files: { name: string; size: number; old: boolean }[] = [];
    for (const name of await fs.readdir(this.directory)) {
      if (!/^delivery-\d{13}-[a-f0-9-]{36}\.jsonl$/.test(name)) continue;
      const stat = await fs.lstat(path.join(this.directory, name));
      if (stat.isFile() && !stat.isSymbolicLink())
        files.push({
          name,
          size: stat.size,
          old: Date.now() - stat.mtimeMs > this.retentionMs,
        });
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    let bytes = files.reduce((sum, file) => sum + file.size, 0);
    let remaining = files.length;
    for (const file of files) {
      if (
        !file.old &&
        bytes <= this.totalBytes - this.segmentBytes &&
        remaining < Math.floor(this.totalBytes / this.segmentBytes)
      )
        continue;
      await fs.unlink(path.join(this.directory, file.name));
      bytes -= file.size;
      remaining--;
    }
  }

  private async closeHandle(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    if (handle) await handle.close().catch(() => undefined);
  }

  private drop(reason: string): void {
    this.droppedRecords++;
    if (Date.now() - this.lastWarning < 60_000) return;
    this.lastWarning = Date.now();
    this.logger.warn(
      `Delivery journal gap: reason=${reason} dropped=${this.droppedRecords} writesFailed=${this.writeFailures}`,
    );
  }
}

export function buildDeliveryJournalSource(
  items: (CachedNotice | ChangeNotificationPayload)[],
) {
  return {
    count: items.length,
    truncated: items.length > 1000,
    items: items.slice(0, 1000).map((item) =>
      'noticeNum' in item
        ? {
            noticeNum: item.noticeNum,
            eventId: item.eventId,
            eventHash: item.eventHash,
            changedFields: item.changedFields,
          }
        : { noticeNum: item.num },
    ),
  };
}
