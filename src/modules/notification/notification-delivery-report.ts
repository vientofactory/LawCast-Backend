import fs from 'node:fs';
import { open, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

type Attempt = {
  id: string;
  at: number;
  messageId: string;
  channel: string;
  category: string;
  recipientId: number;
  contentKey: string;
  omitted: boolean;
};

/** Summarize retained invocation records, not hypothetical change events or receipts. */
export async function analyzeDeliveryJournal(directory: string) {
  const attempts = new Map<string, Attempt>();
  const results = new Map<string, string>();
  const gaps = new Map<string, number>();
  let invalidRows = 0;
  let duplicateRows = 0;
  let missingFiles = 0;
  const files = (await readdir(directory))
    .filter((name) => /^delivery-\d{13}-[a-f0-9-]{36}\.jsonl$/.test(name))
    .sort();
  for (const name of files) {
    const file = path.join(directory, name);
    let handle;
    try {
      const stat = await lstat(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > 8 * 1024 * 1024
      ) {
        missingFiles++;
        continue;
      }
      handle = await open(
        file,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
      );
    } catch {
      missingFiles++;
      continue;
    }
    const lines = createInterface({
      input: handle.createReadStream({ autoClose: false }),
      crlfDelay: Infinity,
    });
    try {
      for await (const line of lines) {
        try {
          if (Buffer.byteLength(line) > 128 * 1024)
            throw new Error('Oversized record');
          const row = JSON.parse(line) as Record<string, unknown>;
          if (
            row.schemaVersion !== 1 ||
            typeof row.runId !== 'string' ||
            typeof row.attemptId !== 'string' ||
            typeof row.at !== 'string'
          )
            throw new Error('Invalid record');
          if (
            !Number.isSafeInteger(row.droppedRecords) ||
            Number(row.droppedRecords) < 0
          )
            throw new Error('Invalid gap counter');
          gaps.set(
            row.runId,
            Math.max(gaps.get(row.runId) ?? 0, Number(row.droppedRecords)),
          );
          if (row.stage === 'attempt') {
            if (
              !['discord', 'web_push'].includes(String(row.channel)) ||
              typeof row.category !== 'string' ||
              typeof row.messageId !== 'string' ||
              !Number.isSafeInteger(row.recipientId) ||
              typeof row.contentKey !== 'string' ||
              !Number.isFinite(Date.parse(row.at))
            )
              throw new Error('Invalid attempt');
            if (attempts.has(row.attemptId)) {
              duplicateRows++;
              continue;
            }
            attempts.set(row.attemptId, {
              id: row.attemptId,
              at: Date.parse(row.at),
              messageId: row.messageId,
              channel: String(row.channel),
              category: row.category,
              recipientId: Number(row.recipientId),
              contentKey: row.contentKey,
              omitted: Boolean(
                (row.payload as { omitted?: string } | null)?.omitted,
              ),
            });
          } else if (row.stage === 'result') {
            if (
              ![
                'provider_accepted',
                'provider_rejected',
                'library_resolved',
                'library_rejected',
              ].includes(String(row.outcome))
            )
              throw new Error('Invalid outcome');
            if (results.has(row.attemptId)) {
              duplicateRows++;
              continue;
            }
            results.set(row.attemptId, String(row.outcome));
          } else throw new Error('Invalid stage');
        } catch {
          invalidRows++;
        }
      }
    } finally {
      lines.close();
      await handle.close();
    }
  }
  const outcomes: Record<string, number> = {};
  const hourly = new Map<
    string,
    {
      channel: string;
      category: string;
      hour: string;
      attempts: number;
      completedInvocations: number;
    }
  >();
  const completed: Attempt[] = [];
  let unfinishedAttempts = 0;
  let orphanResults = 0;
  for (const [id, attempt] of attempts) {
    const hour = new Date(attempt.at).toISOString().slice(0, 13) + ':00:00Z';
    const key = JSON.stringify([attempt.channel, attempt.category, hour]);
    const group = hourly.get(key) ?? {
      channel: attempt.channel,
      category: attempt.category,
      hour,
      attempts: 0,
      completedInvocations: 0,
    };
    group.attempts++;
    const result = results.get(id);
    if (!result) unfinishedAttempts++;
    else {
      outcomes[result] = (outcomes[result] ?? 0) + 1;
      if (
        (attempt.channel === 'web_push' && result === 'provider_accepted') ||
        (attempt.channel === 'discord' && result === 'library_resolved')
      ) {
        group.completedInvocations++;
        completed.push(attempt);
      }
    }
    hourly.set(key, group);
  }
  for (const id of results.keys()) if (!attempts.has(id)) orphanResults++;
  completed.sort((a, b) => a.at - b.at);
  const messages = new Set<string>();
  const previousContent = new Map<string, number>();
  const buckets = new Map<number, Set<string>>([
    [5, new Set()],
    [30, new Set()],
    [60, new Set()],
  ]);
  let completedRecipientMessages = 0;
  let identicalDisplayWithin30Minutes = 0;
  for (const attempt of completed) {
    const recipient = JSON.stringify([
      attempt.channel,
      attempt.recipientId,
      attempt.category,
    ]);
    const identity = JSON.stringify([recipient, attempt.messageId]);
    if (messages.has(identity) || attempt.omitted) continue;
    messages.add(identity);
    completedRecipientMessages++;
    const content = JSON.stringify([recipient, attempt.contentKey]);
    const previous = previousContent.get(content);
    if (previous !== undefined && attempt.at - previous <= 30 * 60_000)
      identicalDisplayWithin30Minutes++;
    previousContent.set(content, attempt.at);
    for (const [minutes, set] of buckets)
      set.add(
        JSON.stringify([
          recipient,
          Math.floor(attempt.at / (minutes * 60_000)),
        ]),
      );
  }
  const reportedDroppedRecords = [...gaps.values()].reduce((a, b) => a + b, 0);
  return {
    scope: 'application_invocations_not_user_receipts',
    quality:
      invalidRows ||
      duplicateRows ||
      missingFiles ||
      unfinishedAttempts ||
      orphanResults ||
      reportedDroppedRecords
        ? 'partial'
        : 'retained_records_only',
    files: files.length,
    attempts: attempts.size,
    outcomes,
    invalidRows,
    duplicateRows,
    missingFiles,
    unfinishedAttempts,
    orphanResults,
    reportedDroppedRecords,
    hourly: [...hourly.values()].sort((a, b) => a.hour.localeCompare(b.hour)),
    modelOnly: {
      completedRecipientMessages,
      identicalDisplayWithin30Minutes,
      categoryBucketUpperBounds: [...buckets].map(([minutes, set]) => ({
        minutes,
        retainedBuckets: set.size,
        possibleReduction: completedRecipientMessages - set.size,
      })),
      caveats: [
        'Not actual notification suppression or user receipts.',
        'Discord library internal retries are unobserved; resolution is not provider acceptance.',
        'Models exclude omitted content and retry duplicates, preserve channel/recipient/category, and do not assess urgency or semantic equivalence.',
        'Retained files can miss evicted history, crash tails and unpersisted gaps; no completeness guarantee.',
      ],
    },
  };
}
