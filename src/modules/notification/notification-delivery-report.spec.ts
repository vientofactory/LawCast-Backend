import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyzeDeliveryJournal } from './notification-delivery-report';

describe('analyzeDeliveryJournal', () => {
  let directory: string;
  const file =
    'delivery-1798070400000-00000000-0000-0000-0000-000000000000.jsonl';
  const at = Date.parse('2026-12-24T00:00:00Z');
  function pair(
    id: string,
    minutes = 0,
    overrides: Record<string, unknown> = {},
  ) {
    const common = {
      schemaVersion: 1,
      runId: 'run-1',
      at: new Date(at + minutes * 60_000).toISOString(),
      droppedRecords: 0,
      attemptId: id,
    };
    return [
      {
        ...common,
        stage: 'attempt',
        messageId: id,
        channel: 'discord',
        category: 'change notification',
        recipientId: 1,
        contentKey: 'display-1',
        payload: { body: '법률안 변경' },
        ...overrides,
      },
      { ...common, stage: 'result', outcome: 'library_resolved' },
    ];
  }
  async function write(rows: unknown[]) {
    await fs.writeFile(
      path.join(directory, file),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
  }
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lawcast-report-'));
  });
  afterEach(async () => {
    await fs.rm(directory, { force: true, recursive: true });
  });

  it('separates recipient fan-out, logical messages and provider invocation counts', async () => {
    await write([
      ...pair('one'),
      ...pair('two', 1),
      ...pair('fanout', 1, { messageId: 'two', recipientId: 2 }),
    ]);
    const report = await analyzeDeliveryJournal(directory);
    expect(report.attempts).toBe(3);
    expect(report.outcomes).toEqual({ library_resolved: 3 });
    expect(report.modelOnly.completedRecipientMessages).toBe(3);
    expect(report.modelOnly.identicalDisplayWithin30Minutes).toBe(1);
    expect(report.modelOnly.categoryBucketUpperBounds[0]).toEqual({
      minutes: 5,
      retainedBuckets: 2,
      possibleReduction: 1,
    });
    expect(report.quality).toBe('retained_records_only');
    expect(report).toMatchSnapshot();
    expect(JSON.stringify(report)).not.toContain('법률안 변경');
  });

  it('does not merge different channels, recipients, categories or display contents', async () => {
    const push = pair('push', 1, { channel: 'web_push' });
    push[1] = { ...push[1], outcome: 'provider_accepted' };
    await write([
      ...pair('one'),
      ...pair('recipient', 1, { recipientId: 2 }),
      ...pair('category', 1, { category: 'notice ended' }),
      ...pair('content', 1, { contentKey: 'other' }),
      ...push,
    ]);
    const report = await analyzeDeliveryJournal(directory);
    expect(report.modelOnly.identicalDisplayWithin30Minutes).toBe(0);
    expect(report.outcomes).toEqual({
      library_resolved: 4,
      provider_accepted: 1,
    });
  });

  it('excludes unsuccessful attempts, retries of the same message and omitted content from models', async () => {
    const rejected = pair('failed');
    rejected[1] = { ...rejected[1], outcome: 'library_rejected' };
    await write([
      ...pair('one'),
      ...pair('retry', 1, { messageId: 'one' }),
      ...pair('private', 1, {
        payload: { omitted: 'non_legislative_content' },
      }),
      ...rejected,
    ]);
    const report = await analyzeDeliveryJournal(directory);
    expect(report.attempts).toBe(4);
    expect(report.modelOnly.completedRecipientMessages).toBe(1);
    expect(report.modelOnly.identicalDisplayWithin30Minutes).toBe(0);
  });

  it('keeps the exact thirty-minute boundary and excludes later repeats', async () => {
    await write([
      ...pair('one'),
      ...pair('boundary', 30),
      ...pair('later', 61),
    ]);
    expect(
      (await analyzeDeliveryJournal(directory)).modelOnly
        .identicalDisplayWithin30Minutes,
    ).toBe(1);
  });

  it('marks incomplete, orphaned, malformed and duplicate records without claiming completeness', async () => {
    const [attempt, result] = pair('one');
    await write([
      attempt,
      attempt,
      { ...result, attemptId: 'orphan' },
      { schemaVersion: 999 },
    ]);
    await fs.appendFile(path.join(directory, file), '{"truncated":');
    const report = await analyzeDeliveryJournal(directory);
    expect(report).toMatchObject({
      quality: 'partial',
      duplicateRows: 1,
      invalidRows: 2,
      unfinishedAttempts: 1,
      orphanResults: 1,
    });
    expect(report.modelOnly.completedRecipientMessages).toBe(0);
  });

  it('uses maximum cumulative gaps per run rather than summing every row', async () => {
    const rows = [...pair('one'), ...pair('two'), ...pair('three')].map(
      (r, index) => ({
        ...r,
        droppedRecords: index < 4 ? 2 : 3,
        runId: index < 4 ? 'a' : 'b',
      }),
    );
    await write(rows);
    expect(await analyzeDeliveryJournal(directory)).toMatchObject({
      reportedDroppedRecords: 5,
      quality: 'partial',
    });
  });

  it('does not follow symlinks or read unrelated files', async () => {
    const secret = path.join(directory, 'unrelated.txt');
    await fs.writeFile(secret, 'private credentials');
    await fs.symlink(secret, path.join(directory, file));
    const report = await analyzeDeliveryJournal(directory);
    expect(report).toMatchObject({
      missingFiles: 1,
      attempts: 0,
      quality: 'partial',
    });
    expect(JSON.stringify(report)).not.toContain('private credentials');
  });

  it('reports an empty population without suggesting measured message savings', async () => {
    const report = await analyzeDeliveryJournal(directory);
    expect(report.attempts).toBe(0);
    expect(report.modelOnly.completedRecipientMessages).toBe(0);
    expect(
      report.modelOnly.categoryBucketUpperBounds.every(
        (row) => row.possibleReduction === 0,
      ),
    ).toBe(true);
  });
});
