import { mkdtempSync, rmSync, readFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NotificationPolicyShadow } from './notification-policy-shadow';
import { evaluateChangeNotification } from './change-notification-policy';

describe('read-only notification policy shadow observation', () => {
  let directory: string;
  let sourcePath: string;
  let outputPath: string;
  let writer: DatabaseSync;
  let observer: NotificationPolicyShadow | undefined;

  function append(
    id: number,
    field: string,
    before: string | null,
    after: string | null,
    options: {
      notice?: number;
      height?: number;
      type?: string;
      source?: string;
      previous?: string | null;
    } = {},
  ) {
    writer
      .prepare('INSERT INTO notice_change_events VALUES (?,?,?,?,?,?,?,?,?)')
      .run(
        id,
        options.notice ?? 1,
        options.height ?? id,
        'hash-' + id,
        options.previous === undefined
          ? id === 1
            ? null
            : 'hash-' + (id - 1)
          : options.previous,
        options.type ?? 'updated',
        options.source ?? 'archive:upsert',
        '2026-12-14 00:00:00.000',
        1,
      );
    writer
      .prepare(
        'INSERT INTO notice_change_details(event_id,field_path,before_value,after_value) VALUES (?,?,?,?)',
      )
      .run(id, field, before, after);
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'lawcast-shadow-'));
    sourcePath = join(directory, 'source.sqlite');
    outputPath = join(directory, 'evidence.sqlite');
    writer = new DatabaseSync(sourcePath);
    writer.exec(`CREATE TABLE notice_change_events(id INTEGER PRIMARY KEY,notice_num INTEGER,
      event_height INTEGER,event_hash TEXT,prev_event_hash TEXT,event_type TEXT,source TEXT,
      detected_at TEXT,changed_field_count INTEGER);
      CREATE TABLE notice_change_details(id INTEGER PRIMARY KEY,event_id INTEGER,field_path TEXT,before_value TEXT,after_value TEXT);
      CREATE INDEX details_event ON notice_change_details(event_id);`);
    append(1, 'proposalReason', null, '지원 기준 10원', { type: 'created' });
  });

  afterEach(() => {
    observer?.close();
    observer = undefined;
    writer.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('leaves the source byte-identical and separates historical from prospective observations', () => {
    append(2, 'proposalReason', '지원 기준 10원', '제안이유 지원 기준 10원');
    const baseline = readFileSync(sourcePath);
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    expect(observer.poll().processed).toBe(2);
    expect(readFileSync(sourcePath)).toEqual(baseline);
    expect(observer.samples(false)).toHaveLength(1);
    append(3, 'proposalReason', '제안이유 지원 기준 10원', '지원 기준 20원');
    expect(observer.poll().processed).toBe(1);
    expect(observer.report()).toMatchObject({
      cursor: 3,
      prospectiveEligible: 1,
      violations: 0,
      mergeDecision: 'HOLD',
    });
    const result = observer.evidence
      .prepare('SELECT result_json FROM decisions WHERE event_id=3')
      .get()!;
    expect(JSON.parse(String(result.result_json))).toMatchObject({
      deliver: true,
    });
  });

  it('resumes exactly once after restarting and keeps legitimate global ID gaps', () => {
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    observer.poll();
    observer.close();
    observer = undefined;
    append(4, 'proposalReason', '지원 기준 10원', '지원 기준 20원', {
      height: 2,
      previous: 'hash-1',
    });
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    expect(observer.poll().processed).toBe(1);
    expect(observer.poll().processed).toBe(0);
    expect(
      observer.evidence.prepare('SELECT count(*) n FROM decisions').get()!.n,
    ).toBe(2);
  });

  it('atomically rolls back decisions, notice context and cursor on a pre-commit failure', () => {
    let fail = true;
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
      beforeCommit: () => {
        if (fail) throw new Error('injected');
      },
    });
    expect(() => observer!.poll()).toThrow('injected');
    expect(observer.cursor).toBe(0);
    expect(
      observer.evidence.prepare('SELECT count(*) n FROM decisions').get()!.n,
    ).toBe(0);
    expect(
      observer.evidence.prepare('SELECT count(*) n FROM notice_states').get()!
        .n,
    ).toBe(0);
    fail = false;
    expect(observer.poll().processed).toBe(1);
  });

  it('rejects chain gaps without advancing beyond the last committed event', () => {
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    observer.poll();
    append(3, 'proposalReason', '지원 기준 10원', '지원 기준 20원');
    expect(() => observer!.poll()).toThrow('discontinuity');
    expect(observer.cursor).toBe(1);
    expect(observer.report()).toMatchObject({ mergeDecision: 'HOLD' });
  });

  it('rejects missing details and a regressed or replaced source', () => {
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    observer.poll();
    append(2, 'subject', null, 'A');
    writer.exec('DELETE FROM notice_change_details WHERE event_id=2');
    expect(() => observer!.poll()).toThrow('Incomplete');
    expect(observer.cursor).toBe(1);
    writer.exec(
      "UPDATE notice_change_events SET event_hash='changed' WHERE id=1",
    );
    expect(() => observer!.poll()).toThrow('Committed source cursor changed');
  });

  it('refuses to combine evidence from different candidate artifacts', () => {
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    observer.poll();
    observer.close();
    observer = undefined;
    expect(
      () =>
        new NotificationPolicyShadow(sourcePath, outputPath, {
          fingerprint: 'different',
        }),
    ).toThrow('Candidate changed');
    expect(
      () =>
        new NotificationPolicyShadow(sourcePath, sourcePath, {
          fingerprint: 'candidate',
        }),
    ).toThrow('separate');
    const alias = join(directory, 'source-alias.sqlite');
    linkSync(sourcePath, alias);
    expect(
      () =>
        new NotificationPolicyShadow(sourcePath, alias, {
          fingerprint: 'candidate',
        }),
    ).toThrow('separate');
  });

  it('preserves dispatch exclusions and reconstructs per-notice context from event details', () => {
    append(2, 'isDone', 'false', 'true', { source: 'bootstrap:repair' });
    append(3, 'isDone', 'true', 'false');
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    observer.poll();
    const row = observer.evidence
      .prepare('SELECT input_json,eligible FROM decisions WHERE event_id=3')
      .get()!;
    expect(JSON.parse(String(row.input_json)).before).toMatchObject({
      isDone: 'true',
      proposalReason: '지원 기준 10원',
    });
    expect(
      observer.evidence
        .prepare('SELECT eligible FROM decisions WHERE event_id=2')
        .get()!.eligible,
    ).toBe(0);
    expect(row.eligible).toBe(1);
  });

  it('detects deliberately injected substantive and numeric suppression without treating unreviewed evidence as approval', () => {
    append(2, 'proposalReason', '지원 기준 10원', '지원 기준 20원');
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'fault-control',
      evaluate: (input) => ({
        ...evaluateChangeNotification(input),
        deliver: false,
        visibleFields: [],
      }),
    });
    observer.poll();
    expect(observer.report()).toMatchObject({
      violations: 1,
      mergeDecision: 'HOLD',
      randomProspectiveReviewed: 0,
    });
    const violations = observer.evidence
      .prepare('SELECT violations_json FROM decisions WHERE event_id=2')
      .get()!;
    expect(JSON.parse(String(violations.violations_json))).toContain(
      'numeric_change_dropped',
    );
    expect(() => observer!.review(2, '', 'acceptable', '')).toThrow(
      'Review requires',
    );
    expect(() =>
      observer!.review(1, 'reviewer', 'acceptable', 'creation'),
    ).toThrow('eligible suppressed');
  });

  it('fails a changed historical baseline instead of hiding context conflicts in aggregate counts', () => {
    append(2, 'proposalReason', 'different predecessor', 'new value');
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    observer.poll();
    expect(observer.report()).toMatchObject({
      violations: 1,
      mergeDecision: 'HOLD',
    });
  });

  it('never grants readiness for a small sample, stale heartbeat or uncertain review', () => {
    let now = new Date('2026-12-14T00:00:00Z');
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
      now: () => now,
    });
    observer.poll();
    append(2, 'proposalReason', '지원 기준 10원', '제안이유 지원 기준 10원');
    observer.poll();
    observer.review(2, 'reviewer', 'uncertain', 'Needs domain review');
    now = new Date('2026-12-22T00:00:00Z');
    const report = observer.report();
    expect(report.mergeDecision).toBe('HOLD');
    expect(report.holdReasons).toContain('observer_not_current_and_healthy');
    expect(report.holdReasons).toContain(
      'prospective_random_suppression_review_incomplete',
    );
  });
  it('requires a fully reviewed random prospective cohort and never equates readiness with merging', () => {
    let now = new Date('2026-12-14T00:00:00Z');
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
      now: () => now,
    });
    observer.poll();
    let before = '지원 기준 10원';
    for (let id = 2; id <= 1001; id++) {
      const after = id % 2 === 0 ? '제안이유 지원 기준 10원' : '지원 기준 10원';
      append(id, 'proposalReason', before, after);
      before = after;
    }
    while (observer.poll().processed === 100) {
      /* Drain bounded fixture pages. */
    }
    const samples = observer.samples(true) as Array<{ event_id: number }>;
    expect(samples).toHaveLength(300);
    for (const sample of samples)
      observer.review(
        sample.event_id,
        'reviewer',
        'acceptable',
        'Checked both text versions',
      );
    now = new Date('2026-12-22T00:00:00Z');
    observer.poll();
    expect(observer.report()).toMatchObject({
      mergeDecision: 'READY_FOR_INDEPENDENT_REVIEW',
      randomProspectiveReviewed: 300,
      violations: 0,
    });
    expect(Number(observer.report().zeroMissUpper95)).toBeLessThan(0.01);
    observer.review(
      samples[0].event_id,
      'reviewer',
      'uncertain',
      'Needs a second review',
    );
    expect(observer.report().holdReasons).toContain('uncertain_review');
    observer.review(
      samples[0].event_id,
      'reviewer',
      'false_negative',
      'Found substantive loss',
    );
    expect(observer.report()).toMatchObject({
      confirmedFalseNegatives: 1,
      mergeDecision: 'HOLD',
      zeroMissUpper95: null,
    });
  });
  it('detects a replaced cursor event even when the first anchor and high-water remain unchanged', () => {
    append(2, 'proposalReason', '지원 기준 10원', '지원 기준 20원');
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    observer.poll();
    writer.exec(
      "UPDATE notice_change_events SET event_hash='replaced-tail' WHERE id=2",
    );
    expect(() => observer!.poll()).toThrow('Committed source cursor changed');
    expect(observer.cursor).toBe(2);
  });
  it('keeps a bounded temporary filesystem alongside the read-only source and network isolation', () => {
    const installer = readFileSync(
      join(process.cwd(), 'scripts/install-notification-shadow.sh'),
      'utf8',
    );
    expect(installer).toContain('--tmpfs /tmp:rw,noexec,nosuid,nodev,size=32m');
    expect(installer).toContain(
      '--restart unless-stopped --read-only --network none',
    );
    expect(installer).toContain('src=lawcast_lawcast_db,dst=/source,readonly');
    expect(installer).toContain('Resume candidate fingerprint differs');
  });
});
