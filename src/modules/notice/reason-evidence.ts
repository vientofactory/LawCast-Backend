import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  openSync,
  closeSync,
  readFileSync,
} from 'node:fs';
import { isAbsolute } from 'node:path';
import Database from 'better-sqlite3';
import { isReasonCaptureEnabled } from '../../utils/crawler-activation.utils';
import {
  canonicalizeProposalReason,
  canonicalizeProposalReasonForComparison,
  sameProposalReason,
} from '../../utils/proposal-reason.utils';
import { LoggerUtils } from '../../utils/logger.utils';
import {
  withReasonObserver,
  type ReasonObservation,
} from '../crawling/proposal-reason-capture';

const logger = LoggerUtils.getContextLogger('ReasonEvidence');
const sha = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex');
type Revision = { eventHeight: number; eventHash: string };
type Scope = {
  num: number;
  file: string;
  id?: string;
  head?: Revision;
  origin?: Revision;
  observedReason?: string;
  section?: string;
};
const scope = new AsyncLocalStorage<Scope>();
let version: string;
function parserVersion(): string {
  return (version ??= JSON.parse(
    readFileSync(require.resolve('pal-crawl/package.json'), 'utf8'),
  ).version);
}
const marker = 0x4c435231;

function access<T>(file: string, write: boolean, run: (db: Database) => T): T {
  if (!isAbsolute(file)) throw new Error('Absolute evidence path required');
  if (write && !existsSync(file)) closeSync(openSync(file, 'wx', 0o600));
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.mode & 0o077)
    throw new Error('Private evidence file required');
  const db = new Database(file, {
    fileMustExist: true,
    readonly: !write,
    timeout: 100,
  });
  try {
    if (write && stat.size === 0)
      db.transaction(() => {
        db.exec(`PRAGMA application_id=${marker};
       CREATE TABLE blobs(hash TEXT PRIMARY KEY, bytes BLOB NOT NULL);
       CREATE TABLE observations(id TEXT PRIMARY KEY, num INTEGER NOT NULL, observed TEXT NOT NULL,
          reason_hash TEXT, manifest TEXT NOT NULL, section_hash TEXT REFERENCES blobs(hash));
       CREATE TABLE bindings(id TEXT PRIMARY KEY REFERENCES observations(id), revision INTEGER NOT NULL,event_hash TEXT NOT NULL, appended INTEGER NOT NULL);
       CREATE INDEX bindings_event ON bindings(event_hash,revision);`);
      })();
    if (db.pragma('application_id', { simple: true }) !== marker)
      throw new Error('Not a reason store');
    if (write) {
      // Bound the pilot store to 1 GiB even if a deployment forgets retention.
      const pageSize = Number(db.pragma('page_size', { simple: true }));
      db.pragma('max_page_count = ' + Math.floor(1024 ** 3 / pageSize));
    }
    return run(db);
  } finally {
    db.close();
  }
}

// Reject mismatches rather than removing arbitrary whitespace from legal text.
export function readingLayout(reason: string, text: string): string | null {
  if (!reason || !text) return null;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const first = lines.findIndex((line) => line.trim());
  if (first < 0) return null;
  lines.splice(0, first);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let archived = reason;
  const heading = '제안이유 및 주요내용';
  if (lines[0]?.trim() === heading && lines.length > 1) {
    lines.shift();
    if (
      archived.startsWith(heading) &&
      /^\s/u.test(archived.slice(heading.length))
    )
      archived = archived.slice(heading.length);
    if (lines.find((line) => line.trim())?.trim() === heading) return null;
  }
  const body = lines.join('\n').replace(/^\n+/, '');
  const fold = (value: string) => value.trim().replace(/\s+/gu, ' ');
  if (!body.trim() || fold(body) !== fold(archived) || body === reason)
    return null;
  return body;
}

export function saveEvidence(
  file: string,
  num: number,
  o: ReasonObservation,
): void {
  access(file, true, (db) =>
    db.transaction(() => {
      const put = db.prepare('INSERT OR IGNORE INTO blobs VALUES (?,?)');
      const verify = db.prepare('SELECT 1 FROM blobs WHERE hash=? AND bytes=?');
      const written = new Set<string>();
      const blob = (value: string | Buffer | undefined | null) => {
        if (value == null) return value;
        const data = Buffer.isBuffer(value)
          ? value
          : Buffer.from(value, 'utf16le');
        const key = sha(data);
        if (!written.has(key)) {
          put.run(key, data);
          if (!verify.get(key, data)) throw new Error('Corrupt evidence blob');
          written.add(key);
        }
        return key;
      };
      const section = o.section;
      const sectionHash = section ? blob(section.text) : null;
      const manifest = JSON.stringify({
        parser: 'pal-crawl@' + parserVersion(),
        operation: o.operation,
        lookupId: o.lookupId,
        status: o.status,
        reason: blob(o.reason),
        browserResponseBytes: blob(o.browserResponseBytes),
        dom: o.dom && { ...o.dom, parserInput: blob(o.dom.parserInput) },
        sources: o.sources.map(({ bodyBytes, html, parserInput, ...meta }) => ({
          ...meta,
          bodyBytes: blob(bodyBytes),
          html: blob(html),
          parserInput: blob(parserInput),
        })),
        section: section && {
          rawHtml: blob(section.rawHtml),
          text: sectionHash,
          domText: blob(section.domText),
        },
      });
      const reason = canonicalizeProposalReason(o.reason);
      const eligible = o.status === 'complete' || o.status === 'dom-only';
      const prior = db
        .prepare('SELECT num,observed,manifest FROM observations WHERE id=?')
        .get(o.id) as
        { num: number; observed: string; manifest: string } | undefined;
      if (prior) {
        if (
          prior.num !== num ||
          prior.observed !== o.observedAt ||
          prior.manifest !== manifest
        )
          throw new Error('Conflicting observation');
        return;
      }
      db.prepare('INSERT INTO observations VALUES (?,?,?,?,?,?)').run(
        o.id,
        num,
        o.observedAt,
        reason && sha(reason),
        manifest,
        eligible ? sectionHash : null,
      );
    })(),
  );
}

export function withArchiveEvidence<T>(
  num: number,
  run: () => Promise<T>,
): Promise<T> {
  const file = process.env.CRAWLING_REASON_DB;
  if (!file || !isReasonCaptureEnabled()) return run();
  const state: Scope = { file, num };
  return scope.run(state, () =>
    withReasonObserver((o) => {
      state.id = undefined;
      state.observedReason = undefined;
      state.section = undefined;
      try {
        saveEvidence(file, num, o);
        state.id = o.id;
        if (o.status === 'complete' || o.status === 'dom-only') {
          state.observedReason =
            canonicalizeProposalReason(o.reason) ?? undefined;
          state.section = o.section?.text;
        }
      } catch {
        logger.warn('Evidence write failed; observation unavailable');
      }
    }, run),
  );
}

// Use the event that supplied the diff baseline, never a later head lookup.
export function rememberEvidenceHead(
  num: number,
  head?: Revision,
  origin?: Revision,
): void {
  const state = scope.getStore();
  if (state?.num === num) {
    state.head = head;
    state.origin = origin;
  }
}

export function bindEvidence(
  num: number,
  reason: unknown,
  event?: Revision,
): void {
  const state = scope.getStore();
  const ref = event ?? state?.head;
  if (
    !state?.id ||
    state.num !== num ||
    !ref?.eventHeight ||
    !ref.eventHash ||
    typeof reason !== 'string'
  )
    return;
  try {
    access(state.file, true, (db) =>
      db
        .prepare(
          `INSERT INTO bindings
    SELECT id,?,?,? FROM observations WHERE id=? AND num=? AND reason_hash=?
    ON CONFLICT(id) DO NOTHING`,
        )
        .run(
          ref.eventHeight,
          ref.eventHash,
          event ? 1 : 0,
          state.id,
          num,
          sha(reason),
        ),
    );
  } catch {
    logger.warn('Evidence binding failed; observation remains unlinked');
  }
}

function boundSection(
  file: string,
  num: number,
  reason: string,
  ref: Revision,
  historical: boolean,
): string | undefined {
  return access(file, false, (db) => {
    const row = db
      .prepare(
        `SELECT section_hash,bytes FROM bindings JOIN observations USING(id)
     JOIN blobs ON blobs.hash=section_hash
     WHERE num=? AND revision=? AND event_hash=? AND reason_hash=? AND (appended=1 OR ?=0)
     ORDER BY appended DESC,observed,id LIMIT 1`,
      )
      .get(
        num,
        ref.eventHeight,
        ref.eventHash,
        sha(reason),
        historical ? 1 : 0,
      ) as { section_hash: string; bytes: Buffer } | undefined;
    if (!row || sha(row.bytes) !== row.section_hash) return undefined;
    return row.bytes.toString('utf16le');
  });
}

export function evidenceLayout(
  file: string,
  num: number,
  reason: string,
  ref: Revision,
  historical: boolean,
): string | undefined {
  const section = boundSection(file, num, reason, ref, historical);
  return section ? (readingLayout(reason, section) ?? undefined) : undefined;
}

// A flat prefix is ambiguous. Only the titled side's own captured section
// can establish that it was a separate heading, never an unrelated snapshot.
export function matchesCapturedReason(
  num: number,
  before: string,
  after: string,
  version: number,
): boolean {
  if (sameProposalReason(before, after, version)) return true;
  if (version !== 3 || !before || !after) return false;
  const state = scope.getStore();
  if (
    state?.num !== num ||
    !state.section ||
    state.observedReason !== canonicalizeProposalReason(after)
  )
    return false;
  const fold = canonicalizeProposalReasonForComparison;
  const proves = (section: string | undefined, titled: string, body: string) =>
    !!section &&
    fold(section) === fold(titled) &&
    sameProposalReason(section, body, 3);
  if (proves(state.section, after, before)) return true;
  if (!state.origin || !before.startsWith('제안이유 및 주요내용 '))
    return false;
  try {
    return proves(
      boundSection(state.file, num, before, state.origin, true),
      before,
      after,
    );
  } catch {
    return false;
  }
}

// Resolve evidence before building the event. Replay uses only recorded
// details and the event's version, never a mutable external evidence store.
export function comparisonSnapshot(
  num: number,
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
  version: number,
) {
  const a = before?.proposalReason;
  const b = after.proposalReason;
  if (
    version === 3 &&
    typeof a === 'string' &&
    typeof b === 'string' &&
    a !== b &&
    matchesCapturedReason(num, a, b, version)
  ) {
    return { ...after, proposalReason: a };
  }
  return after;
}
