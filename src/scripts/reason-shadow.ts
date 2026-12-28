import { readingLayout } from '../modules/notice/reason-evidence';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { extractProposalReasonSource, type RenderedDomInput } from 'pal-crawl';
import { buildDiffEvent } from '../modules/change-tracking/change-tracking-event-builder';
import { canonicalizeProposalReason } from '../utils/proposal-reason.utils';

interface Row {
  num: number;
  reason: string | null;
  base: string;
  html: string | null;
  source: string;
  hash: string | null;
}
const db = new Database(process.argv[2], {
  readonly: true,
  fileMustExist: true,
});
const counts: Record<string, number> = {};
function count(key: string, n = 1) {
  counts[key] = (counts[key] ?? 0) + n;
}
const seen = new Set<string>();
const fold = (v: string) => v.replace(/\s+/gu, ' ').trim();
const strip = (v: string) =>
  v.replace(/^제안이유 및 주요내용(?=\s)/u, '').trim();
const rows = db.prepare(`
WITH changes AS (SELECT e.notice_num, d.after_value,row_number() over(partition by e.notice_num order by e.event_height desc,d.id desc) AS rn
FROM notice_change_details d JOIN notice_change_events e ON e.id=d.event_id WHERE d.field_path='proposalReason')
SELECT a.noticeNum num, a.proposalReason base, CASE WHEN c.rn IS NULL THEN a.proposalReason ELSE c.after_value END reason,
a.source_html html, a.source_html_sha256 hash,
CASE WHEN a.http_metadata_json LIKE '%likms.assembly.go.kr%' THEN 'likms'
WHEN a.http_metadata_json LIKE '%opinion.lawmaking.go.kr%' THEN 'nsm'
WHEN a.http_metadata_json LIKE '%pal.assembly.go.kr%' THEN 'pal' ELSE 'unknown' END source
FROM notice_archives a LEFT JOIN changes c ON a.noticeNum=c.notice_num AND c.rn=1`);
try {
  for (const row of rows.iterate() as Iterable<Row>) {
    count('rows');
    const before = row.reason ?? '';
    if (before !== row.base) count('overlayDifferent');
    if (!before) count('missingReason');
    if (before && !before.includes('\n')) count('singleLine');
    if (/^제안이유 및 주요내용(?=\s)/u.test(before)) count('heading');
    if (!row.html) {
      count('missingHtml');
      continue;
    }
    const size = Buffer.byteLength(row.html);
    const hash = createHash('sha256').update(row.html).digest('hex');
    count('bytes', size);
    if (!seen.has(hash)) {
      seen.add(hash);
      count('distinctBytes', size);
    }
    if (hash !== row.hash) {
      count('hashMissingOrMismatch');
      continue;
    }
    // Historical snapshots do not prove which HTTP response supplied a field.
    const site =
      row.source === 'unknown'
        ? row.html.includes('prntSummary')
          ? 'likms'
          : row.html.includes('card-wrap')
            ? 'pal'
            : 'nsm'
        : row.source;
    count('candidate:' + site);
    const input: RenderedDomInput = {
      source: site as RenderedDomInput['source'],
      kind: 'rendered-dom',
      parserInput: row.html,
    };
    const section = extractProposalReasonSource(input);
    if (!section) {
      count('noSection:' + site);
      continue;
    }
    const text = section.text;
    if (!before || !text) {
      count('missingSide');
      continue;
    }
    const a = fold(before),
      b = fold(text);
    const category =
      before === text
        ? 'identical'
        : a === b
          ? before.replace(/\r\n?|\n/g, ' ') === text.replace(/\r\n?|\n/g, ' ')
            ? 'lineBreak'
            : 'whitespace'
          : strip(a) === strip(b)
            ? strip(before) === strip(text)
              ? 'headingOnly'
              : 'compound'
            : a.replace(/\s/g, '') === b.replace(/\s/g, '')
              ? 'tokenBoundary'
              : 'unresolvedContent';
    count(category);
    const event = (reason: string, canonVersion = 2, other = false) =>
      buildDiffEvent({
        noticeNum: row.num,
        detectedAt: new Date(0),
        beforeSnapshot: { proposalReason: before, committee: 'A' },
        afterSnapshot: {
          proposalReason: canonicalizeProposalReason(reason),
          committee: other ? 'B' : 'A',
        },
        canonVersion,
      });
    const v2 = event(text);
    const v3 = event(text, 3);
    count('compared');
    if (v2.shouldAppend) count('naiveAppend');
    if (v3.shouldAppend) {
      count('v3Append');
      count('pending:' + category + ':' + site);
      // Triage only. Never feed these lossy keys into comparison or replay.
      const compact = (value: string) => strip(value).replace(/\s/gu, '');
      const x = compact(a);
      const y = compact(b);
      const digits = (v: string) => v.match(/[0-9]+/g)?.join('|') ?? '';
      const negatives = (v: string) =>
        v.match(/아니|않|없|금지|제외|불가/gu)?.join('|') ?? '';
      const risk =
        category === 'tokenBoundary' || x === y
          ? 'boundaryOrHeading'
          : digits(x) !== digits(y)
            ? 'numeric'
            : negatives(x) !== negatives(y)
              ? 'negativeOrException'
              : x.includes(y) || y.includes(x)
                ? 'containment'
                : 'other';
      count('review:' + category + ':' + risk);
      if (before !== row.base) {
        count('pendingOverlay');
        if (fold(row.base ?? '') === b) {
          count('matchesInitialOnly');
          count('initial:' + category);
        } else count('differentFromBoth:' + category);
      } else {
        count('noOverlayDifference:' + category);
      }
    }
    if (!v2.shouldAppend && v3.shouldAppend) count('added');
    if (v2.shouldAppend && !v3.shouldAppend) count('ignored:' + category);
    const mixed = event(text, 3, true);
    if (!mixed.diff.details.some((d) => d.fieldPath === 'committee'))
      count('lostOtherField');
    if (
      !v3.shouldAppend &&
      mixed.eventHash !== event(before, 3, true).eventHash
    )
      count('mixedHashMismatch');
    if (event(before, 3).shouldAppend) count('versionOnlyAppend');
    const layout = readingLayout(before, text);
    if (layout) {
      count('potentialLayout');
      if (event(layout).shouldAppend) count('layoutUnsafeForTracking');
    }
    if (event(before).shouldAppend) count('baselineAppend');
  }
  console.log(JSON.stringify({ ...counts, distinct: seen.size }));
} finally {
  db.close();
}
