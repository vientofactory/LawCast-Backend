import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  statSync,
} from 'node:fs';
import { resolve, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  NotificationPolicyShadow,
  type ShadowReviewTarget,
} from '../src/modules/notification/notification-policy-shadow';

const [source, output, mode = 'watch', reviewFile] = process.argv.slice(2);
if (
  !source ||
  !output ||
  !['watch', 'once', 'review', 'upgrade'].includes(mode)
) {
  throw new Error(
    'Usage: notification-policy-shadow SOURCE_DB OUTPUT_DIRECTORY [watch|once|review FILE|upgrade PREVIOUS_SHA256]',
  );
}
const directory = resolve(output);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const evidence = resolve(directory, 'evidence.sqlite');
if (resolve(source) === evidence || dirname(resolve(source)) === directory) {
  throw new Error('Source and evidence directories must be separate');
}
const fingerprint = createHash('sha256')
  .update(readFileSync(resolve(process.argv[1])))
  .digest('hex');
if (
  mode === 'upgrade' &&
  (!reviewFile ||
    !/^[a-f0-9]{64}$/.test(reviewFile) ||
    !statSync(evidence).isFile())
)
  throw new Error(
    'Upgrade requires a copied evidence database and exact previous SHA256',
  );
const observer = new NotificationPolicyShadow(resolve(source), evidence, {
  fingerprint,
  ...(mode === 'upgrade' ? { upgradeFromFingerprint: reviewFile } : {}),
});
let stopping = false;
const shutdown = new AbortController();
process.on('SIGTERM', () => {
  stopping = true;
  shutdown.abort();
});
process.on('SIGINT', () => {
  stopping = true;
  shutdown.abort();
});
function publish(name: string, value: unknown): void {
  const path = resolve(directory, name);
  writeFileSync(path + '.tmp', JSON.stringify(value, null, 2) + '\n', {
    mode: 0o600,
  });
  renameSync(path + '.tmp', path);
}
async function main(): Promise<void> {
  let cycles = 0;
  try {
    if (mode === 'upgrade') {
      publish('report.json', observer.report());
      console.log(
        JSON.stringify({
          upgradedFrom: reviewFile,
          fingerprint,
          cursor: observer.cursor,
        }),
      );
      return;
    }
    if (mode === 'review') {
      if (!reviewFile) throw new Error('Review JSON file is required');
      const rows: unknown = JSON.parse(readFileSync(reviewFile, 'utf8'));
      if (!Array.isArray(rows) || rows.length > 300)
        throw new Error('Review file must contain at most 300 records');
      observer.evidence.exec('BEGIN IMMEDIATE');
      try {
        const seen = new Set<number>();
        for (const item of rows as Array<Record<string, unknown>>) {
          if (
            !item ||
            !Number.isSafeInteger(item.eventId) ||
            typeof item.reviewer !== 'string' ||
            typeof item.verdict !== 'string' ||
            typeof item.rationale !== 'string' ||
            (item.target !== undefined &&
              !['event_suppression', 'digest_projection'].includes(
                String(item.target),
              )) ||
            item.rationale.length > 4000 ||
            seen.has(Number(item.eventId))
          )
            throw new Error('Invalid or duplicate review record');
          seen.add(Number(item.eventId));
          observer.review(
            Number(item.eventId),
            item.reviewer,
            item.verdict,
            item.rationale,
            (item.target ?? 'event_suppression') as ShadowReviewTarget,
          );
        }
        observer.evidence.exec('COMMIT');
      } catch (error) {
        observer.evidence.exec('ROLLBACK');
        throw error;
      }
      publish('report.json', observer.report());
      return;
    }
    do {
      let processed = 0;
      try {
        // Stop before accumulating an unbounded evidence store; never discard prior evidence.
        if (
          ['', '-wal'].reduce((bytes, suffix) => {
            try {
              return bytes + statSync(evidence + suffix).size;
            } catch {
              return bytes;
            }
          }, 0) >
          2 * 1024 ** 3
        )
          throw new Error('Evidence exceeds the 2 GiB collection budget');
        const cycle = observer.poll();
        processed = cycle.processed;
        if (processed < 100 || ++cycles % 50 === 0 || stopping) {
          const report = observer.report();
          publish('report.json', report);
          publish('review-prospective.json', observer.samples(true));
          publish('review-baseline.json', observer.samples(false));
          publish(
            'review-projection-prospective.json',
            observer.samples(true, 300, 'digest_projection'),
          );
          publish(
            'review-projection-baseline.json',
            observer.samples(false, 300, 'digest_projection'),
          );
          console.log(
            JSON.stringify({
              at: new Date().toISOString(),
              cursor: observer.cursor,
              ...cycle,
              mergeDecision: report.mergeDecision,
            }),
          );
        }
      } catch (error) {
        const report = observer.report();
        publish('report.json', {
          ...report,
          observerError: String(error),
          mergeDecision: 'HOLD',
          holdReasons: [...(report.holdReasons as string[]), 'observer_error'],
        });
        console.error(
          JSON.stringify({
            at: new Date().toISOString(),
            error: String(error),
          }),
        );
        if (mode === 'once') throw error;
      }
      if (mode === 'once' && processed < 100) break;
      if (!stopping)
        await delay(processed === 100 ? 50 : 60000, undefined, {
          signal: shutdown.signal,
        }).catch((error: unknown) => {
          if (!stopping) throw error;
        });
    } while (!stopping);
  } finally {
    observer.close();
  }
}
void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
