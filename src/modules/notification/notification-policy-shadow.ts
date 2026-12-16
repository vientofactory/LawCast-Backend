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
  upgradeFromFingerprint?: string;
  now?: () => Date;
  evaluate?: typeof evaluateChangeNotification;
  beforeCommit?: () => void;
}

export type ShadowReviewTarget = 'event_suppression' | 'digest_projection';

const projectionPredicate = `d.deliver=1 AND EXISTS
  (SELECT 1 FROM omitted_fields f WHERE f.event_id=d.event_id)`;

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
      try {
        if (fingerprint !== options.upgradeFromFingerprint)
          throw new Error('Candidate changed: use a new evidence directory');
        this.upgrade(fingerprint);
      } catch (error) {
        this.close();
        throw error;
      }
    } else if (options.upgradeFromFingerprint) {
      this.close();
      throw new Error(
        'Upgrade requires the exact previous, different fingerprint',
      );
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
    // The cohorts are disjoint, so one event still owns exactly one review.
    if (
      !this.evidence
        .prepare('PRAGMA table_info(reviews)')
        .all()
        .some((column) => column.name === 'target')
    )
      this.evidence.exec(
        "ALTER TABLE reviews ADD COLUMN target TEXT NOT NULL DEFAULT 'event_suppression'",
      );
    this.evidence.exec(`CREATE VIEW IF NOT EXISTS omitted_fields AS
      SELECT d.event_id,d.prospective,d.deliver,j.value field_path,
        json_extract(f.value,'$.kind') kind,json_extract(f.value,'$.reason') reason
      FROM decisions d,json_each(d.input_json,'$.changedFields') j
      LEFT JOIN json_each(d.result_json,'$.fieldDecisions') f
        ON json_extract(f.value,'$.fieldPath')=j.value
      WHERE d.eligible=1 AND NOT EXISTS
        (SELECT 1 FROM json_each(d.result_json,'$.visibleFields') v WHERE v.value=j.value)`);
  }

  /** Only an explicit upgrade of a copied ledger may retain its original cohort. */
  private upgrade(previousFingerprint: string): void {
    this.evidence.exec('BEGIN IMMEDIATE');
    try {
      // Prove exact decision parity for every recorded input, not just a policy version label.
      for (const row of this.evidence
        .prepare(
          'SELECT input_json,result_json FROM decisions ORDER BY event_id',
        )
        .iterate()) {
        const actual = this.evaluate(JSON.parse(String(row.input_json)));
        if (JSON.stringify(actual) !== String(row.result_json))
          throw new Error(
            'Upgrade changes recorded policy decisions; start a new cohort',
          );
      }
      this.setMeta('previousFingerprint', previousFingerprint);
      this.setMeta('fingerprint', this.options.fingerprint);
      this.setMeta('observerUpgradedAt', this.now().toISOString());
      this.evidence.exec('COMMIT');
    } catch (error) {
      this.evidence.exec('ROLLBACK');
      throw error;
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
    const suppression = this.reviewSummary('event_suppression');
    const projection = this.reviewSummary('digest_projection');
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
    if (suppression.sampleSize < 300 || suppression.reviewed < 300)
      reasons.push('prospective_random_suppression_review_incomplete');
    if (projection.sampleSize < 300 || projection.reviewed < 300)
      reasons.push('prospective_random_projection_review_incomplete');
    if (suppression.falseNegatives || projection.falseNegatives)
      reasons.push('confirmed_false_negative');
    if (suppression.uncertain || projection.uncertain)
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
      confirmedFalseNegatives:
        suppression.falseNegatives + projection.falseNegatives,
      randomProspectiveSampleSize: suppression.sampleSize,
      randomProspectiveReviewed: suppression.reviewed,
      zeroMissUpper95: suppression.zeroMissUpper95,
      digestProjection: {
        ...projection,
        groups: this.evidence
          .prepare(
            `SELECT d.prospective,count(*) events,
          sum(json_array_length(d.input_json,'$.changedFields')) inputFields,
          sum(json_array_length(d.result_json,'$.visibleFields')) visibleFields,
          sum((SELECT count(*) FROM omitted_fields f WHERE f.event_id=d.event_id)) omittedFields
          FROM decisions d WHERE eligible=1 AND ${projectionPredicate}
          GROUP BY d.prospective`,
          )
          .all(),
      },
      omittedFieldCounts: this.evidence
        .prepare(
          `SELECT prospective,deliver,
        field_path,kind,reason,count(*) count FROM omitted_fields
        GROUP BY prospective,deliver,field_path,kind,reason`,
        )
        .all(),
      observerUpgradedAt: this.meta('observerUpgradedAt') ?? null,
      previousFingerprint: this.meta('previousFingerprint') ?? null,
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
        'Suppression and digest projection use separate event-level random review cohorts; all omitted fields of a sampled event require review.',
        'Each confidence bound applies only to its own cohort, not independent fields or the combined policy; no automatic labels are assigned.',
      ],
    };
  }

  private reviewSummary(target: ShadowReviewTarget): {
    sampleSize: number;
    reviewed: number;
    falseNegatives: number;
    uncertain: number;
    zeroMissUpper95: number | null;
  } {
    const sampled = this.sampleIds(true, 300, target);
    const reviews = this.evidence
      .prepare('SELECT * FROM reviews WHERE target=?')
      .all(target);
    const reviewed = sampled.filter((id) =>
      reviews.some(
        (r) => Number(r.event_id) === id && r.verdict === 'acceptable',
      ),
    ).length;
    const falseNegatives = reviews.filter(
      (r) => r.verdict === 'false_negative',
    ).length;
    const uncertain = reviews.filter((r) => r.verdict === 'uncertain').length;
    return {
      sampleSize: sampled.length,
      reviewed,
      falseNegatives,
      uncertain,
      zeroMissUpper95:
        sampled.length === 300 &&
        reviewed === 300 &&
        !falseNegatives &&
        !uncertain
          ? 1 - Math.pow(0.05, 1 / reviewed)
          : null,
    };
  }

  private sampleIds(
    prospective: boolean,
    limit: number,
    target: ShadowReviewTarget,
  ): number[] {
    this.assertTarget(target);
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 300)
      throw new Error('Sample limit must be between 0 and 300');
    return this.evidence
      .prepare(
        `SELECT event_id FROM decisions d
      WHERE eligible=1 AND prospective=? AND ${target === 'event_suppression' ? 'deliver=0' : projectionPredicate}
      ORDER BY sample_rank,event_id LIMIT ?`,
      )
      .all(Number(prospective), limit)
      .map((row) => Number(row.event_id));
  }

  samples(
    prospective: boolean,
    limit = 300,
    target: ShadowReviewTarget = 'event_suppression',
  ): unknown[] {
    return this.sampleIds(prospective, limit, target).map((id) => {
      const row = this.evidence
        .prepare(
          `SELECT event_id,notice_num,event_hash,detected_at,
        prospective,input_json,result_json FROM decisions WHERE event_id=?`,
        )
        .get(id)!;
      const input = JSON.parse(
        String(row.input_json),
      ) as NotificationPolicyInput;
      const result = JSON.parse(String(row.result_json)) as ReturnType<
        typeof evaluateChangeNotification
      >;
      return {
        ...row,
        target,
        visibleFields: result.visibleFields,
        omittedFields: input.changedFields
          .filter((field) => !result.visibleFields.includes(field))
          .map((field) => ({
            fieldPath: field,
            ...input.details?.find((detail) => detail.fieldPath === field),
            ...result.fieldDecisions.find(
              (decision) => decision.fieldPath === field,
            ),
          })),
      };
    });
  }

  private assertTarget(target: string): asserts target is ShadowReviewTarget {
    if (!['event_suppression', 'digest_projection'].includes(target))
      throw new Error('Invalid review target');
  }

  review(
    eventId: number,
    reviewer: string,
    verdict: string,
    rationale: string,
    target: ShadowReviewTarget = 'event_suppression',
  ): void {
    this.assertTarget(target);
    if (
      !Number.isSafeInteger(eventId) ||
      !reviewer.trim() ||
      !rationale.trim() ||
      !['acceptable', 'false_negative', 'uncertain'].includes(verdict)
    )
      throw new Error('Review requires identity, verdict and rationale');
    if (
      !this.evidence
        .prepare(
          `SELECT 1 FROM decisions d WHERE event_id=? AND eligible=1 AND
          ${target === 'event_suppression' ? 'deliver=0' : projectionPredicate}`,
        )
        .get(eventId)
    )
      throw new Error(
        'Review must identify an eligible suppressed event or matching digest projection',
      );
    this.evidence
      .prepare(
        'INSERT OR REPLACE INTO reviews(event_id,reviewer,verdict,rationale,reviewed_at,target) VALUES (?,?,?,?,?,?)',
      )
      .run(
        eventId,
        reviewer,
        verdict,
        rationale,
        this.now().toISOString(),
        target,
      );
  }

  close(): void {
    this.source.close();
    this.evidence.close();
  }
}
