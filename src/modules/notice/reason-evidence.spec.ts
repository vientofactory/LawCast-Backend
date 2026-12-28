import {
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  captureHttpReason,
  type ReasonObservation,
} from '../crawling/proposal-reason-capture';
import {
  matchesCapturedReason,
  bindEvidence,
  evidenceLayout,
  readingLayout,
  rememberEvidenceHead,
  saveEvidence,
  withArchiveEvidence,
} from './reason-evidence';

const original = process.env;
const bytes = Buffer.from([0xb0, 0xa1, 0x00, 0xff]);
const html =
  '<pre id="prntSummary">제안이유 및 주요내용<br>가<br><br>  나</pre>';
const source = {
  source: 'likms',
  kind: 'fragment',
  role: 'bill-info',
  fetchedAt: '2026-12-28T00:00:00Z',
  availability: 'complete',
  decodedCharset: 'cp949',
  bodyBytes: bytes,
  html,
  parserInput: html,
  providesProposalReason: true,
} as const;
const observation: ReasonObservation = {
  id: 'sample',
  observedAt: source.fetchedAt,
  operation: 'likms-retry',
  lookupId: 'PRC_X',
  reason: '가 나',
  sources: [source],
  provider: source,
  section: null,
  status: 'partial',
};
const ref = { eventHeight: 2, eventHash: 'a'.repeat(64) };
let dir: string, file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-evidence-'));
  file = join(dir, 'sources.sqlite');
  process.env = {
    ...original,
    CRAWLING_REASON_DB: file,
    CRAWLING_REASON_CAPTURE_ENABLED: '1',
  };
});
afterEach(() => {
  process.env = original;
  rmSync(dir, { recursive: true, force: true });
});
it('reopens identical bytes, deduplicates payloads and rejects conflicting retries', () => {
  saveEvidence(file, 1, observation);
  saveEvidence(file, 1, observation);
  saveEvidence(file, 1, { ...observation, id: 'second' });
  expect(() =>
    saveEvidence(file, 1, { ...observation, reason: 'other' }),
  ).toThrow('Conflicting observation');
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const db = new Database(file, { readonly: true });
  try {
    expect(db.prepare('select count(*) from observations').pluck().get()).toBe(
      2,
    );
    expect(db.prepare('select count(*) from blobs').pluck().get()).toBe(3);
    expect(
      db
        .prepare(
          "select bytes from blobs where hash=(select json_extract(manifest,'$.sources[0].bodyBytes') from observations limit 1)",
        )
        .pluck()
        .get(),
    ).toEqual(bytes);
  } finally {
    db.close();
  }
});
async function capture(num: number, append: boolean) {
  return withArchiveEvidence(num, async () => {
    const reason = await captureHttpReason(
      'likms-retry',
      'PRC_X',
      Promise.resolve({ data: '가 나', sources: [source] }),
    );
    rememberEvidenceHead(num, ref);
    bindEvidence(num, reason, append ? ref : undefined);
    return reason;
  });
}
it('requires matching notice, revision, hash and reason and rejects corrupted text', async () => {
  await Promise.all([capture(1, true), capture(2, false)]);
  expect(evidenceLayout(file, 1, '가 나', ref, true)).toBe('가\n\n  나');
  expect(evidenceLayout(file, 2, '가 나', ref, true)).toBeUndefined();
  expect(evidenceLayout(file, 2, '가 나', ref, false)).toBe('가\n\n  나');
  expect(evidenceLayout(file, 3, '가 나', ref, false)).toBeUndefined();
  expect(evidenceLayout(file, 1, '가 다', ref, false)).toBeUndefined();
  expect(
    evidenceLayout(file, 1, '가 나', { ...ref, eventHeight: 1 }, false),
  ).toBeUndefined();
  expect(
    evidenceLayout(file, 1, '가 나', { ...ref, eventHash: 'other' }, false),
  ).toBeUndefined();
  const db = new Database(file);
  db.exec("UPDATE blobs SET bytes=X'00'");
  db.close();
  expect(evidenceLayout(file, 1, '가 나', ref, false)).toBeUndefined();
});
it('preserves the required result and never writes into a foreign file', async () => {
  writeFileSync(file, 'unrelated', { mode: 0o600 });
  await expect(capture(1, true)).resolves.toBe('가 나');
  expect(readFileSync(file, 'utf8')).toBe('unrelated');
});
it.each([
  ['AB', 'A\nB'],
  ['5년', '10년'],
  ['A', '제안이유 및 주요내용\n제안이유 및 주요내용\nA'],
  ['A', ''],
  ['A', 'A'],
])('declines unsafe or unnecessary layout #%#', (a, b) =>
  expect(readingLayout(a, b)).toBeNull(),
);
it('removes only a standalone duplicate and preserves internal spacing', () => {
  expect(
    readingLayout('제안이유 및 주요내용 A B', '제안이유 및 주요내용\nA\n\n  B'),
  ).toBe('A\n\n  B');
});

it('requires proof on the titled side and rejects stale or corrupted evidence', async () => {
  const flat = '제안이유 및 주요내용 가 나';
  const observe = (reason: string) =>
    captureHttpReason(
      'detail',
      '1',
      Promise.resolve({ data: { proposalReason: reason }, sources: [source] }),
    );
  await withArchiveEvidence(1, async () => {
    await observe(flat);
    expect(matchesCapturedReason(1, '가 나', flat, 2)).toBe(false);
    expect(matchesCapturedReason(1, '가 나', flat, 3)).toBe(true);
    expect(matchesCapturedReason(2, '가 나', flat, 3)).toBe(false);
    expect(matchesCapturedReason(1, '가 다', flat, 3)).toBe(false);
    bindEvidence(1, flat, ref);
  });
  await withArchiveEvidence(1, async () => {
    await observe('가 나');
    expect(matchesCapturedReason(1, flat, '가 나', 3)).toBe(false);
    rememberEvidenceHead(1, ref, { ...ref, eventHash: 'wrong' });
    expect(matchesCapturedReason(1, flat, '가 나', 3)).toBe(false);
    rememberEvidenceHead(1, ref, ref);
    expect(matchesCapturedReason(1, flat, '가 나', 3)).toBe(true);
    const db = new Database(file);
    db.exec("UPDATE blobs SET bytes=X'00'");
    db.close();
    expect(matchesCapturedReason(1, flat, '가 나', 3)).toBe(false);
  });
});

it('backs up the browser response separately from DOM without inventing HTTP sources', () => {
  saveEvidence(file, 1, {
    ...observation,
    operation: 'browser',
    dom: { kind: 'rendered-dom', source: 'nsm', parserInput: html },
    sources: [],
    provider: undefined,
    browserResponseBytes: bytes,
    status: 'unrecognized',
  });
  const backup = join(dir, 'copy.sqlite');
  const db = new Database(file, { readonly: true });
  try {
    db.prepare('VACUUM INTO ?').run(backup);
  } finally {
    db.close();
  }
  const copy = new Database(backup, { readonly: true });
  try {
    expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
    const manifest = JSON.parse(
      copy.prepare('select manifest from observations').pluck().get() as string,
    );
    const read = copy.prepare('select bytes from blobs where hash=?').pluck();
    expect(read.get(manifest.browserResponseBytes)).toEqual(bytes);
    expect(read.get(manifest.dom.parserInput)).toEqual(
      Buffer.from(html, 'utf16le'),
    );
    expect(manifest.sources).toEqual([]);
  } finally {
    copy.close();
  }
});
