import {
  mkdtempSync,
  rmSync,
  readFileSync,
  linkSync,
  writeFileSync,
  cpSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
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

  function addSubject(id: number, before: string, after: string): void {
    writer
      .prepare(
        'UPDATE notice_change_events SET changed_field_count=changed_field_count+1 WHERE id=?',
      )
      .run(id);
    writer
      .prepare(
        'INSERT INTO notice_change_details(event_id,field_path,before_value,after_value) VALUES (?,?,?,?)',
      )
      .run(id, 'subject', before, after);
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

  it('measures duplicate committee projection without suppressing the institution change', () => {
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    observer.poll();
    append(2, 'committee', null, '국방위원회');
    writer
      .prepare(
        'UPDATE notice_change_events SET changed_field_count=2 WHERE id=2',
      )
      .run();
    writer
      .prepare(
        'INSERT INTO notice_change_details(event_id,field_path,before_value,after_value) VALUES (2,?,?,?)',
      )
      .run('contentCommittee', null, '국방위원회');
    const original = readFileSync(sourcePath);
    observer.poll();
    expect(readFileSync(sourcePath)).toEqual(original);
    expect(observer.report().violations).toBe(0);
    expect(observer.report().digestProjection).toMatchObject({
      groups: expect.arrayContaining([
        {
          prospective: 1,
          events: 1,
          inputFields: 2,
          visibleFields: 1,
          omittedFields: 1,
        },
      ]),
    });
    const row = observer.evidence
      .prepare('SELECT result_json FROM decisions WHERE event_id=2')
      .get()!;
    expect(JSON.parse(String(row.result_json))).toMatchObject({
      deliver: true,
      visibleFields: ['committee'],
    });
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
    let subject = 'Alpha';
    for (let id = 2; id <= 1001; id++) {
      const after = id % 2 === 0 ? '제안이유 지원 기준 10원' : '지원 기준 10원';
      append(id, 'proposalReason', before, after);
      if (id % 2 === 0) {
        const nextSubject = subject === 'Alpha' ? 'Beta' : 'Alpha';
        addSubject(id, subject, nextSubject);
        subject = nextSubject;
      }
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
    expect(observer.report().holdReasons).toContain(
      'prospective_random_projection_review_incomplete',
    );
    expect(observer.report().digestProjection).toMatchObject({
      sampleSize: 300,
      reviewed: 0,
      zeroMissUpper95: null,
    });
    const projections = observer.samples(
      true,
      300,
      'digest_projection',
    ) as Array<{ event_id: number }>;
    for (const sample of projections)
      observer.review(
        sample.event_id,
        'reviewer',
        'acceptable',
        'Checked every omitted field against the original values',
        'digest_projection',
      );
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
  it('counts mixed digest projections and exports every omitted field with original values', () => {
    append(2, 'proposalReason', '지원 기준 10원', '제안이유 지원 기준 10원');
    addSubject(2, 'Alpha', 'Beta');
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    observer.poll();
    append(3, 'proposalReason', '제안이유 지원 기준 10원', '지원 기준 10원');
    addSubject(3, 'Beta', 'Gamma');
    observer.poll();
    append(4, 'subject', 'Gamma', 'Delta');
    append(5, 'proposalReason', '지원 기준 10원', '제안이유 지원 기준 10원', {
      source: 'bootstrap:repair',
    });
    addSubject(5, 'Delta', 'Epsilon');
    observer.poll();
    expect(observer.samples(true)).toHaveLength(0);
    expect(observer.samples(false, 300, 'digest_projection')).toHaveLength(1);
    expect(observer.samples(true, 300, 'digest_projection')).toEqual([
      expect.objectContaining({
        event_id: 3,
        target: 'digest_projection',
        visibleFields: ['subject'],
        omittedFields: [
          {
            fieldPath: 'proposalReason',
            beforeValue: '제안이유 지원 기준 10원',
            afterValue: '지원 기준 10원',
            kind: 'presentation_only',
            reason: 'same_proposal_body',
          },
        ],
      }),
    ]);
    expect(observer.report().digestProjection).toMatchObject({
      groups: [
        {
          prospective: 0,
          events: 1,
          inputFields: 2,
          visibleFields: 1,
          omittedFields: 1,
        },
        {
          prospective: 1,
          events: 1,
          inputFields: 2,
          visibleFields: 1,
          omittedFields: 1,
        },
      ],
      sampleSize: 1,
      reviewed: 0,
      zeroMissUpper95: null,
    });
    expect(observer.report().omittedFieldCounts).toContainEqual(
      expect.objectContaining({
        prospective: 1,
        deliver: 1,
        field_path: 'proposalReason',
        count: 1,
      }),
    );
    expect(() =>
      observer!.review(
        3,
        'reviewer',
        'acceptable',
        'All omitted fields checked',
      ),
    ).toThrow('matching digest projection');
    expect(() =>
      observer!.review(
        4,
        'reviewer',
        'acceptable',
        'No omissions',
        'digest_projection',
      ),
    ).toThrow('matching digest projection');
    observer.review(
      2,
      'reviewer',
      'acceptable',
      'Historical review',
      'digest_projection',
    );
    expect(observer.report().digestProjection).toMatchObject({ reviewed: 0 });
    observer.review(
      3,
      'reviewer',
      'uncertain',
      'Needs domain review',
      'digest_projection',
    );
    expect(observer.report().holdReasons).toContain('uncertain_review');
    observer.review(
      3,
      'reviewer',
      'false_negative',
      'Important omitted text',
      'digest_projection',
    );
    expect(observer.report()).toMatchObject({
      confirmedFalseNegatives: 1,
      digestProjection: { falseNegatives: 1, zeroMissUpper95: null },
      mergeDecision: 'HOLD',
    });
  });

  it('detects numeric loss inside a delivered mixed event independently of whole-event suppression', () => {
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'fault-control',
      evaluate: (input) => {
        const result = evaluateChangeNotification(input);
        return {
          ...result,
          visibleFields: result.visibleFields.filter(
            (field) => field !== 'proposalReason',
          ),
        };
      },
    });
    observer.poll();
    append(2, 'proposalReason', '지원 기준 10원', '지원 기준 20원');
    addSubject(2, 'Alpha', 'Beta');
    observer.poll();
    expect(observer.report()).toMatchObject({
      violations: 1,
      mergeDecision: 'HOLD',
      digestProjection: { sampleSize: 1 },
    });
    const row = observer.evidence
      .prepare('SELECT deliver,violations_json FROM decisions WHERE event_id=2')
      .get()!;
    expect(row.deliver).toBe(1);
    expect(JSON.parse(String(row.violations_json))).toEqual(
      expect.arrayContaining([
        'important_field_dropped',
        'numeric_change_dropped',
      ]),
    );
  });

  it('upgrades a copied ledger only after exact decision replay and retains cohort, cursor and old reviews', () => {
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'old',
    });
    observer.poll();
    append(2, 'proposalReason', '지원 기준 10원', '제안이유 지원 기준 10원');
    observer.poll();
    observer.review(2, 'reviewer', 'acceptable', 'Original review');
    const original = observer.report();
    observer.evidence.exec('ALTER TABLE reviews DROP COLUMN target');
    observer.close();
    observer = undefined;
    const copy = join(directory, 'copy.sqlite');
    cpSync(outputPath, copy);
    observer = new NotificationPolicyShadow(sourcePath, copy, {
      fingerprint: 'new',
      upgradeFromFingerprint: 'old',
    });
    expect(observer.report()).toMatchObject({
      cursor: 2,
      startedAt: original.startedAt,
      initialHighWater: 1,
      previousFingerprint: 'old',
      fingerprint: 'new',
      randomProspectiveReviewed: 1,
    });
    expect(observer.poll().processed).toBe(0);
    const old = new DatabaseSync(outputPath, { readOnly: true });
    expect(
      old.prepare("SELECT value FROM metadata WHERE key='fingerprint'").get()!
        .value,
    ).toBe('old');
    old.close();
  });

  it('rejects changed candidate replay and rolls back the upgrade metadata', () => {
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'old',
    });
    observer.poll();
    observer.close();
    observer = undefined;
    expect(
      () =>
        new NotificationPolicyShadow(sourcePath, outputPath, {
          fingerprint: 'new',
          upgradeFromFingerprint: 'old',
          evaluate: (input) => ({
            ...evaluateChangeNotification(input),
            deliver: false,
          }),
        }),
    ).toThrow('changes recorded policy decisions');
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'old',
    });
    expect(observer.report()).toMatchObject({
      fingerprint: 'old',
      previousFingerprint: null,
      cursor: 1,
    });
  });

  it('keeps projection sampling deterministic through restarts and rejects invalid targets and limits', () => {
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    observer.poll();
    append(2, 'proposalReason', '지원 기준 10원', '제안이유 지원 기준 10원');
    addSubject(2, 'Alpha', 'Beta');
    observer.poll();
    const samples = observer.samples(true, 300, 'digest_projection');
    observer.review(
      2,
      'reviewer',
      'acceptable',
      'Both fields checked',
      'digest_projection',
    );
    observer.close();
    observer = undefined;
    observer = new NotificationPolicyShadow(sourcePath, outputPath, {
      fingerprint: 'candidate',
    });
    expect(observer.samples(true, 300, 'digest_projection')).toEqual(samples);
    expect(observer.report().digestProjection).toMatchObject({
      reviewed: 1,
      zeroMissUpper95: null,
    });
    expect(() => observer!.samples(true, -1)).toThrow('Sample limit');
    expect(() =>
      observer!.review(
        2,
        'reviewer',
        'acceptable',
        'Invalid',
        'invalid' as never,
      ),
    ).toThrow('Invalid review target');
  });

  it('validates mixed-target CLI review batches atomically and publishes both projection queues', () => {
    const cliDirectory = join(directory, 'cli');
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [
          '-r',
          'ts-node/register',
          'scripts/notification-policy-shadow.ts',
          sourcePath,
          cliDirectory,
          ...args,
        ],
        { encoding: 'utf8' },
      );
    expect(run('once').status).toBe(0);
    append(2, 'proposalReason', '지원 기준 10원', '제안이유 지원 기준 10원');
    addSubject(2, 'Alpha', 'Beta');
    append(3, 'proposalReason', '제안이유 지원 기준 10원', '지원 기준 10원');
    expect(run('once').status).toBe(0);
    const queue = JSON.parse(
      readFileSync(
        join(cliDirectory, 'review-projection-prospective.json'),
        'utf8',
      ),
    );
    expect(queue).toHaveLength(1);
    expect(queue[0].target).toBe('digest_projection');
    expect(
      JSON.parse(
        readFileSync(
          join(cliDirectory, 'review-projection-baseline.json'),
          'utf8',
        ),
      ),
    ).toEqual([]);
    const file = join(directory, 'reviews.json');
    const first = {
      eventId: 2,
      target: 'digest_projection',
      reviewer: 'reviewer',
      verdict: 'acceptable',
      rationale: 'Checked all omissions',
    };
    writeFileSync(file, JSON.stringify([first, { ...first, eventId: 3 }]));
    expect(run('review', file).status).toBe(1);
    const evidence = new DatabaseSync(join(cliDirectory, 'evidence.sqlite'), {
      readOnly: true,
    });
    expect(evidence.prepare('SELECT count(*) n FROM reviews').get()!.n).toBe(0);
    writeFileSync(
      file,
      JSON.stringify([
        first,
        { ...first, eventId: 3, target: 'event_suppression' },
      ]),
    );
    expect(run('review', file).status).toBe(0);
    expect(evidence.prepare('SELECT count(*) n FROM reviews').get()!.n).toBe(2);
    evidence.close();
  }, 30000);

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
    expect(installer).toContain('chmod 0555 "$directory"');
    expect(installer).toContain('chmod 0444 observer.cjs');
    const upgrade = readFileSync(
      join(process.cwd(), 'scripts/upgrade-notification-shadow.sh'),
      'utf8',
    );
    expect(upgrade).toContain('source.backup(target)');
    expect(upgrade).toContain('chmod 0555 "$directory"');
    expect(upgrade).toContain('chmod 0444 observer.cjs');
    expect(upgrade).toContain("'Policy/helper changed: start a new cohort'");
    expect(upgrade).toContain('trap rollback EXIT');
    expect(upgrade).toContain('docker rename "$archive" "$name"');
    expect(upgrade).toContain('test "$health" = healthy');
    expect(upgrade).toContain(
      '--mount type=volume,src=lawcast_lawcast_db,dst=/source,readonly',
    );
  });
});
