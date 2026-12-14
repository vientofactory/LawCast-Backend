import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { existsSync, realpathSync, statSync } from 'node:fs';
import {
  evaluateChangeNotification,
  type NotificationPolicyInput,
} from './change-notification-policy';

interface EventRow {
  id: number;
  notice_num: number;
  event_height: number;
  event_hash: string;
  prev_event_hash: string | null;
  event_type: string;
  source: string | null;
  detected_at: string;
  changed_field_count: number;
}
interface DetailRow {
  field_path: string;
  before_value: string | null;
  after_value: string | null;
}
interface NoticeState {
  height: number;
  hash: string;
  values: Record<string, unknown>;
}

export interface ShadowOptions {
  fingerprint: string;
  now?: () => Date;
  evaluate?: typeof evaluateChangeNotification;
  beforeCommit?: () => void;
}

/** Owns a separate evidence database; the source connection is always read-only. */
export class NotificationPolicyShadow {
  private readonly source: DatabaseSync;
  readonly evidence: DatabaseSync;
  private readonly now: () => Date;
  private readonly evaluate: typeof evaluateChangeNotification;

  constructor(
    sourcePath: string,
    evidencePath: string,
    private readonly options: ShadowOptions,
  ) {
    if (
      sourcePath === evidencePath ||
      (existsSync(evidencePath) &&
        (realpathSync(sourcePath) === realpathSync(evidencePath) ||
          (statSync(sourcePath).ino === statSync(evidencePath).ino &&
            statSync(sourcePath).dev === statSync(evidencePath).dev)))
    )
      throw new Error('Evidence must be separate');
    this.now = options.now ?? (() => new Date());
    this.evaluate = options.evaluate ?? evaluateChangeNotification;
    this.source = new DatabaseSync(sourcePath, {
      readOnly: true,
      timeout: 250,
    });
    this.source.exec('PRAGMA query_only=ON');
    this.evidence = new DatabaseSync(evidencePath, { timeout: 1000 });
    this.evidence.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notice_states (notice_num INTEGER PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS decisions (
        event_id INTEGER PRIMARY KEY, notice_num INTEGER NOT NULL,
        event_hash TEXT NOT NULL, detected_at TEXT NOT NULL, observed_at TEXT NOT NULL,
        prospective INTEGER NOT NULL, eligible INTEGER NOT NULL, deliver INTEGER NOT NULL,
        input_json TEXT NOT NULL, result_json TEXT NOT NULL, violations_json TEXT NOT NULL,
        sample_rank TEXT NOT NULL, elapsed_ms REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cycles (
        id INTEGER PRIMARY KEY, at TEXT NOT NULL, cursor INTEGER NOT NULL,
        high_water INTEGER NOT NULL, read_ms REAL NOT NULL, rss_bytes INTEGER NOT NULL,
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS reviews (
        event_id INTEGER PRIMARY KEY REFERENCES decisions(event_id),
        reviewer TEXT NOT NULL, verdict TEXT NOT NULL, rationale TEXT NOT NULL,
        reviewed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_shadow_sampling ON decisions(prospective,eligible,deliver,sample_rank);
    `);
    const fingerprint = this.meta('fingerprint');
    if (fingerprint && fingerprint !== options.fingerprint) {
      this.close();
      throw new Error('Candidate changed: use a new evidence directory');
    }
    if (!fingerprint) {
      const first = this.first();
      this.evidence.exec('BEGIN IMMEDIATE');
      try {
        this.setMeta('fingerprint', options.fingerprint);
        this.setMeta('startedAt', this.now().toISOString());
        this.setMeta('initialHighWater', String(this.highWater()));
        this.setMeta('anchor', JSON.stringify(first));
        this.setMeta('cursor', '0');
        this.evidence.exec('COMMIT');
      } catch (error) {
        this.evidence.exec('ROLLBACK');
        throw error;
      }
    }
  }

  private meta(key: string): string | undefined {
    return this.evidence
      .prepare('SELECT value FROM metadata WHERE key=?')
      .get(key)?.value as string | undefined;
  }

  private setMeta(key: string, value: string): void {
    this.evidence
      .prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)')
      .run(key, value);
  }

  private highWater(): number {
    return Number(
      this.source
        .prepare('SELECT coalesce(max(id),0) id FROM notice_change_events')
        .get()!.id,
    );
  }

  private first(): unknown {
    return (
      this.source
        .prepare(
          'SELECT id,event_hash FROM notice_change_events ORDER BY id LIMIT 1',
        )
        .get() ?? null
    );
  }

  get cursor(): number {
    const cursor = Number(this.meta('cursor'));
    if (!Number.isSafeInteger(cursor) || cursor < 0)
      throw new Error('Invalid evidence cursor');
    return cursor;
  }

  /** One short WAL snapshot precedes one atomic evidence/checkpoint transaction. */
  poll(limit = 100): { processed: number; highWater: number; readMs: number } {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Batch size must be between 1 and 100');
    }
    const at = this.now().toISOString();
    let highWater = 0;
    let readMs = 0;
    try {
      const started = performance.now();
      this.source.exec('BEGIN');
      let batch: Array<{ event: EventRow; details: DetailRow[] }>;
      try {
        highWater = this.highWater();
        if (this.cursor > 0) {
          const sourceHead = this.source
            .prepare('SELECT event_hash FROM notice_change_events WHERE id=?')
            .get(this.cursor);
          const recordedHead = this.evidence
            .prepare('SELECT event_hash FROM decisions WHERE event_id=?')
            .get(this.cursor);
          if (!sourceHead || sourceHead.event_hash !== recordedHead?.event_hash)
            throw new Error('Committed source cursor changed');
        }
        if (
          JSON.stringify(this.first()) !== this.meta('anchor') ||
          highWater < this.cursor
        ) {
          throw new Error('Source history changed or regressed');
        }
        const rows = this.source
          .prepare(
            `SELECT id,notice_num,event_height,event_hash,
          prev_event_hash,event_type,source,detected_at,changed_field_count
          FROM notice_change_events WHERE id>? AND id<=? ORDER BY id LIMIT ?`,
          )
          .all(this.cursor, highWater, limit) as unknown as EventRow[];
        const details = this.source
          .prepare(`SELECT field_path,before_value,after_value
          FROM notice_change_details WHERE event_id=? ORDER BY id`);
        batch = rows.map((event) => ({
          event,
          details: details.all(event.id) as unknown as DetailRow[],
        }));
      } finally {
        this.source.exec('ROLLBACK');
      }
      readMs = performance.now() - started;
      this.evidence.exec('BEGIN IMMEDIATE');
      try {
        for (const { event, details } of batch) this.record(event, details, at);
        this.options.beforeCommit?.();
        this.evidence
          .prepare(
            `INSERT INTO cycles(at,cursor,high_water,read_ms,rss_bytes)
          VALUES (?,?,?,?,?)`,
          )
          .run(at, this.cursor, highWater, readMs, process.memoryUsage().rss);
        this.evidence.exec('COMMIT');
      } catch (error) {
        this.evidence.exec('ROLLBACK');
        throw error;
      }
      return { processed: batch.length, highWater, readMs };
    } catch (error) {
      this.evidence
        .prepare(
          `INSERT INTO cycles(at,cursor,high_water,read_ms,rss_bytes,error)
        VALUES (?,?,?,?,?,?)`,
        )
        .run(
          at,
          this.cursor,
          highWater,
          readMs,
          process.memoryUsage().rss,
          String(error),
        );
      throw error;
    }
  }

  private record(event: EventRow, details: DetailRow[], at: string): void {
    const row = this.evidence
      .prepare('SELECT state FROM notice_states WHERE notice_num=?')
      .get(event.notice_num);
    const state = row
      ? (JSON.parse(String(row.state)) as NoticeState)
      : undefined;
    if (
      event.event_height !== (state?.height ?? 0) + 1 ||
      (state && event.prev_event_hash !== state.hash)
    ) {
      throw new Error(`Notice chain discontinuity at event ${event.id}`);
    }
    if (
      details.length !== event.changed_field_count ||
      new Set(details.map((d) => d.field_path)).size !== details.length
    ) {
      throw new Error(`Incomplete or duplicate details at event ${event.id}`);
    }
    const before = { ...state?.values };
    const violations: string[] = [];
    for (const detail of details) {
      if (
        Object.hasOwn(before, detail.field_path) &&
        before[detail.field_path] !== detail.before_value
      ) {
        violations.push('baseline_overlay_mismatch');
      }
      before[detail.field_path] = detail.before_value;
    }
    const after = { ...before };
    for (const detail of details) after[detail.field_path] = detail.after_value;
    const input: NotificationPolicyInput = {
      changedFields: details.map((d) => d.field_path),
      details: details.map((d) => ({
        fieldPath: d.field_path,
        beforeValue: d.before_value,
        afterValue: d.after_value,
      })),
      before,
      after,
      eventType: event.event_type,
      detectedAt: new Date(
        event.detected_at.includes('T')
          ? event.detected_at
          : event.detected_at.replace(' ', 'T') + 'Z',
      ).toISOString(),
    };
    const eligible =
      event.event_type !== 'created' &&
      !event.source?.toLowerCase().startsWith('bootstrap:') &&
      ![
        'archive:updateNsmHtmlAndDetail',
        'archive:likmsProposalReason',
      ].includes(event.source ?? '');
    const started = performance.now();
    const result = this.evaluate(input);
    const elapsedMs = performance.now() - started;
    if (eligible) {
      for (const field of result.fieldDecisions) {
        if (
          ['substantive', 'unknown'].includes(field.kind) &&
          (!result.deliver || !result.visibleFields.includes(field.fieldPath))
        ) {
          violations.push('important_field_dropped');
        }
      }
      if (result.semanticEvents.length && !result.deliver)
        violations.push('semantic_event_dropped');
      for (const detail of details) {
        if (result.visibleFields.includes(detail.field_path)) continue;
        const numbers = (value: string | null) =>
          JSON.stringify(value?.match(/\d+(?:[.,]\d+)*/gu) ?? []);
        if (
          ['proposalReason', 'subject', 'billNumber', 'num'].includes(
            detail.field_path,
          ) &&
          numbers(detail.before_value) !== numbers(detail.after_value)
        ) {
          violations.push('numeric_change_dropped');
        }
      }
    }
    const rank = createHash('sha256')
      .update(`lawcast-shadow-v1:${event.event_hash}`)
      .digest('hex');
    this.evidence
      .prepare(`INSERT INTO decisions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        event.id,
        event.notice_num,
        event.event_hash,
        event.detected_at,
        at,
        Number(event.id > Number(this.meta('initialHighWater'))),
        Number(eligible),
        Number(result.deliver),
        JSON.stringify(input),
        JSON.stringify(result),
        JSON.stringify(violations),
        rank,
        elapsedMs,
      );
    this.evidence
      .prepare('INSERT OR REPLACE INTO notice_states VALUES (?,?)')
      .run(
        event.notice_num,
        JSON.stringify({
          height: event.event_height,
          hash: event.event_hash,
          values: after,
        }),
      );
    this.setMeta('cursor', String(event.id));
  }

  report(): Record<string, unknown> {
    const groups = this.evidence
      .prepare(
        `SELECT prospective,eligible,deliver,count(*) count
      FROM decisions GROUP BY prospective,eligible,deliver`,
      )
      .all();
    const latest =
      this.evidence
        .prepare('SELECT * FROM cycles ORDER BY id DESC LIMIT 1')
        .get() ?? null;
    const violations = Number(
      this.evidence
        .prepare(
          "SELECT count(*) n FROM decisions WHERE eligible=1 AND violations_json!='[]'",
        )
        .get()!.n,
    );
    const live = Number(
      this.evidence
        .prepare(
          'SELECT count(*) n FROM decisions WHERE eligible=1 AND prospective=1',
        )
        .get()!.n,
    );
    const sampled = this.evidence
      .prepare(
        `SELECT event_id FROM decisions
      WHERE eligible=1 AND prospective=1 AND deliver=0 ORDER BY sample_rank LIMIT 300`,
      )
      .all()
      .map((r) => Number(r.event_id));
    const reviews = this.evidence
      .prepare(
        `SELECT r.* FROM reviews r JOIN decisions d USING(event_id)
      WHERE d.prospective=1 AND d.eligible=1 AND d.deliver=0`,
      )
      .all();
    const reviewed = sampled.filter((id) =>
      reviews.some(
        (r) => Number(r.event_id) === id && r.verdict === 'acceptable',
      ),
    );
    const falseNegatives = reviews.filter(
      (r) => r.verdict === 'false_negative',
    ).length;
    const ageHours =
      (this.now().getTime() - new Date(this.meta('startedAt')!).getTime()) /
      3600000;
    const latency = this.evidence
      .prepare(
        'SELECT elapsed_ms FROM decisions WHERE eligible=1 ORDER BY elapsed_ms',
      )
      .all();
    const p = (quantile: number) =>
      latency.length
        ? Number(
            latency[
              Math.min(
                latency.length - 1,
                Math.floor(latency.length * quantile),
              )
            ].elapsed_ms,
          )
        : null;
    const reasons: string[] = [];
    if (ageHours < 168) reasons.push('less_than_7_days');
    if (live < 1000)
      reasons.push('fewer_than_1000_prospective_eligible_events');
    if (sampled.length < 300 || reviewed.length < 300)
      reasons.push('prospective_random_suppression_review_incomplete');
    if (falseNegatives) reasons.push('confirmed_false_negative');
    if (reviews.some((r) => r.verdict === 'uncertain'))
      reasons.push('uncertain_review');
    if (violations) reasons.push('mechanical_invariant_violation');
    if (
      !latest ||
      latest.error ||
      Number(latest.cursor) !== Number(latest.high_water) ||
      this.now().getTime() - new Date(String(latest.at)).getTime() > 300000
    )
      reasons.push('observer_not_current_and_healthy');
    return {
      observedAt: this.now().toISOString(),
      startedAt: this.meta('startedAt'),
      fingerprint: this.meta('fingerprint'),
      initialHighWater: Number(this.meta('initialHighWater')),
      cursor: this.cursor,
      latestCycle: latest,
      groups,
      ageHours,
      prospectiveEligible: live,
      violations,
      confirmedFalseNegatives: falseNegatives,
      randomProspectiveSampleSize: sampled.length,
      randomProspectiveReviewed: reviewed.length,
      zeroMissUpper95:
        falseNegatives === 0 &&
        reviewed.length === 300 &&
        sampled.length === 300
          ? 1 - Math.pow(0.05, 1 / reviewed.length)
          : null,
      policyLatencyMs: { p50: p(0.5), p95: p(0.95), p99: p(0.99) },
      semanticEventCoverage: this.evidence
        .prepare(
          `SELECT d.prospective,j.value semantic_event,count(*) count
        FROM decisions d,json_each(json_extract(d.result_json,'$.semanticEvents')) j
        WHERE d.eligible=1 GROUP BY d.prospective,j.value`,
        )
        .all(),
      fieldReasonCounts: this.evidence
        .prepare(
          `SELECT d.prospective,json_extract(j.value,'$.reason') reason,count(*) count
        FROM decisions d,json_each(json_extract(d.result_json,'$.fieldDecisions')) j
        WHERE d.eligible=1 GROUP BY d.prospective,reason`,
        )
        .all(),
      mergeDecision: reasons.length ? 'HOLD' : 'READY_FOR_INDEPENDENT_REVIEW',
      holdReasons: reasons,
      limitations: [
        'Counterfactual event decisions, not actual notification receipts or runtime suppression state.',
        'Mechanical invariants do not establish legal significance or false-negative absence.',
        'The random prospective sample is a separate review queue; no automatic labels are assigned.',
      ],
    };
  }

  samples(prospective: boolean, limit = 300): unknown[] {
    return this.evidence
      .prepare(
        `SELECT event_id,notice_num,detected_at,prospective,input_json,result_json
      FROM decisions WHERE eligible=1 AND deliver=0 AND prospective=? ORDER BY sample_rank LIMIT ?`,
      )
      .all(Number(prospective), Math.min(300, Math.max(0, limit)));
  }

  review(
    eventId: number,
    reviewer: string,
    verdict: string,
    rationale: string,
  ): void {
    if (
      !reviewer.trim() ||
      !rationale.trim() ||
      !['acceptable', 'false_negative', 'uncertain'].includes(verdict)
    )
      throw new Error('Review requires identity, verdict and rationale');
    if (
      !this.evidence
        .prepare(
          'SELECT 1 FROM decisions WHERE event_id=? AND eligible=1 AND deliver=0',
        )
        .get(eventId)
    )
      throw new Error('Review must identify an eligible suppressed event');
    this.evidence
      .prepare('INSERT OR REPLACE INTO reviews VALUES (?,?,?,?,?)')
      .run(eventId, reviewer, verdict, rationale, this.now().toISOString());
  }

  close(): void {
    this.source.close();
    this.evidence.close();
  }
}
