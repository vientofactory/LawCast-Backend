import fs from 'node:fs';
import { open, readdir, lstat, type FileHandle } from 'node:fs/promises';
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

type BaseRow = Record<string, unknown> & {
  runId: string;
  attemptId: string;
  at: string;
  droppedRecords: number;
};

type Ledger = {
  attempts: Map<string, Attempt>;
  results: Map<string, string>;
  gaps: Map<string, number>;
  invalidRows: number;
  duplicateRows: number;
  missingFiles: number;
};

type HourlyGroup = {
  channel: string;
  category: string;
  hour: string;
  attempts: number;
  completedInvocations: number;
};

/** Summarize retained invocation records, not hypothetical change events or receipts. */
export async function analyzeDeliveryJournal(directory: string) {
  const ledger: Ledger = {
    attempts: new Map(),
    results: new Map(),
    gaps: new Map(),
    invalidRows: 0,
    duplicateRows: 0,
    missingFiles: 0,
  };
  const files = (await readdir(directory))
    .filter((name) => /^delivery-\d{13}-[a-f0-9-]{36}\.jsonl$/.test(name))
    .sort();
  for (const name of files)
    await readJournalFile(path.join(directory, name), ledger);
  const summary = summarizeAttempts(ledger);
  const orphanResults = [...ledger.results.keys()].filter(
    (id) => !ledger.attempts.has(id),
  ).length;
  const reportedDroppedRecords = [...ledger.gaps.values()].reduce(
    (a, b) => a + b,
    0,
  );
  const partial =
    ledger.invalidRows ||
    ledger.duplicateRows ||
    ledger.missingFiles ||
    summary.unfinishedAttempts ||
    orphanResults ||
    reportedDroppedRecords;
  return {
    scope: 'application_invocations_not_user_receipts',
    quality: partial ? 'partial' : 'retained_records_only',
    files: files.length,
    attempts: ledger.attempts.size,
    outcomes: summary.outcomes,
    invalidRows: ledger.invalidRows,
    duplicateRows: ledger.duplicateRows,
    missingFiles: ledger.missingFiles,
    unfinishedAttempts: summary.unfinishedAttempts,
    orphanResults,
    reportedDroppedRecords,
    hourly: [...summary.hourly.values()].sort((a, b) =>
      a.hour.localeCompare(b.hour),
    ),
    modelOnly: modelCompletedMessages(summary.completed),
  };
}

async function openJournalFile(file: string): Promise<FileHandle | null> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024)
      return null;
    return await open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return null;
  }
}

async function readJournalFile(file: string, ledger: Ledger): Promise<void> {
  const handle = await openJournalFile(file);
  if (!handle) {
    ledger.missingFiles++;
    return;
  }
  const lines = createInterface({
    input: handle.createReadStream({ autoClose: false }),
    crlfDelay: Infinity,
  });
  try {
    for await (const line of lines) ingestLine(line, ledger);
  } finally {
    lines.close();
    await handle.close();
  }
}

function parseBaseRow(line: string): BaseRow {
  if (Buffer.byteLength(line) > 128 * 1024) throw new Error('Oversized record');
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
  return row as BaseRow;
}

function ingestLine(line: string, ledger: Ledger): void {
  try {
    const row = parseBaseRow(line);
    ledger.gaps.set(
      row.runId,
      Math.max(ledger.gaps.get(row.runId) ?? 0, Number(row.droppedRecords)),
    );
    if (row.stage === 'attempt') ingestAttempt(row, ledger);
    else if (row.stage === 'result') ingestResult(row, ledger);
    else throw new Error('Invalid stage');
  } catch {
    ledger.invalidRows++;
  }
}

function ingestAttempt(row: BaseRow, ledger: Ledger): void {
  if (
    !['discord', 'web_push'].includes(String(row.channel)) ||
    typeof row.category !== 'string' ||
    typeof row.messageId !== 'string' ||
    !Number.isSafeInteger(row.recipientId) ||
    typeof row.contentKey !== 'string' ||
    !Number.isFinite(Date.parse(row.at))
  )
    throw new Error('Invalid attempt');
  if (ledger.attempts.has(row.attemptId)) {
    ledger.duplicateRows++;
    return;
  }
  ledger.attempts.set(row.attemptId, {
    id: row.attemptId,
    at: Date.parse(row.at),
    messageId: row.messageId,
    channel: String(row.channel),
    category: row.category,
    recipientId: Number(row.recipientId),
    contentKey: row.contentKey,
    omitted: Boolean((row.payload as { omitted?: string } | null)?.omitted),
  });
}

function ingestResult(row: BaseRow, ledger: Ledger): void {
  if (
    ![
      'provider_accepted',
      'provider_rejected',
      'library_resolved',
      'library_rejected',
    ].includes(String(row.outcome))
  )
    throw new Error('Invalid outcome');
  if (ledger.results.has(row.attemptId)) {
    ledger.duplicateRows++;
    return;
  }
  ledger.results.set(row.attemptId, String(row.outcome));
}

function isCompletedInvocation(attempt: Attempt, result: string): boolean {
  return (
    (attempt.channel === 'web_push' && result === 'provider_accepted') ||
    (attempt.channel === 'discord' && result === 'library_resolved')
  );
}

function summarizeAttempts(ledger: Ledger) {
  const outcomes: Record<string, number> = {};
  const hourly = new Map<string, HourlyGroup>();
  const completed: Attempt[] = [];
  let unfinishedAttempts = 0;
  for (const [id, attempt] of ledger.attempts) {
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
    const result = ledger.results.get(id);
    if (!result) unfinishedAttempts++;
    else {
      outcomes[result] = (outcomes[result] ?? 0) + 1;
      if (isCompletedInvocation(attempt, result)) {
        group.completedInvocations++;
        completed.push(attempt);
      }
    }
    hourly.set(key, group);
  }
  return { outcomes, hourly, completed, unfinishedAttempts };
}

function modelCompletedMessages(completed: Attempt[]) {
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
  return {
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
  };
}
