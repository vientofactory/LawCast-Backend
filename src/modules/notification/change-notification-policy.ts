import { classifyConsultation } from '../../utils/consultation-kind';

export const NOTIFICATION_POLICY_FIELDS = [
  'num',
  'contentId',
  'subject',
  'proposerCategory',
  'committee',
  'proposalReason',
  'billNumber',
  'proposer',
  'proposalDate',
  'contentCommittee',
  'referralDate',
  'noticePeriod',
  'proposalSession',
  'isDone',
  'lifecycleStatus',
  'sourceDeletedAt',
] as const;

type Snapshot = Readonly<Record<string, unknown>>;
export interface NotificationPolicyDetail {
  fieldPath: string;
  beforeValue?: unknown;
  afterValue?: unknown;
}
export interface NotificationPolicyInput {
  changedFields: readonly string[];
  details?: readonly NotificationPolicyDetail[];
  before?: Snapshot;
  after?: Snapshot;
  detectedAt?: string;
  eventType?: string;
}
export type FieldDecisionKind =
  | 'equivalent'
  | 'presentation_only'
  | 'management_only'
  | 'substantive'
  | 'unknown';
export interface NotificationFieldDecision {
  fieldPath: string;
  kind: FieldDecisionKind;
  reason: string;
}
export interface NotificationPolicyResult {
  policyVersion: 6;
  deliver: boolean;
  visibleFields: string[];
  fieldDecisions: NotificationFieldDecision[];
  semanticEvents: string[];
  reason: 'meaningful_change' | 'no_meaningful_change' | 'incomplete_input';
}

const knownFields = new Set<string>(NOTIFICATION_POLICY_FIELDS);
const lifecycleStates = new Set(['active', 'source_deleted', 'renumbered']);
const maxTextLength = 100_000;
// Only exact label pairs repeatedly observed in both committee fields are aliases.
const committeeLabels = new Map([
  ['재정경제기획', '재정경제기획위원회'],
  ['기후위기 특별', '기후위기 특별위원회'],
]);

const heading =
  '(?:제\\s*안\\s*이\\s*유\\s*및\\s*주\\s*요\\s*내\\s*용|제\\s*안\\s*이\\s*유(?!\\s*및)|주\\s*요\\s*내\\s*용)';
const headingLine = new RegExp(`^\\s*${heading}\\s*[:：]?\\s*$`, 'u');
const headingPrefix = new RegExp(
  `^\\s*${heading}(?:\\s*[:：]\\s*|\\s+|(?=[「｢⌜])|$)`,
  'u',
);

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length <= maxTextLength
    ? value.trim()
    : null;
}
function spaced(value: string): string {
  return value
    .replace(/[\u200b\u2060\ufeff]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}
function compact(value: string): string {
  return value.replace(/[\s\u200b\u2060\ufeff]/gu, '');
}
function numbers(value: string): string {
  return JSON.stringify(value.match(/\d+(?:[.,]\d+)*/gu) ?? []);
}
function proposalLayout(value: string): string {
  let result = value;
  // Preserve interior headings when comparing flattened layouts.
  for (let i = 0; i < 4; i++) {
    const next = result.replace(headingPrefix, '');
    if (next === result) break;
    result = next;
  }
  return compact(result);
}
function proposalBody(value: string): string {
  const result = value
    .replace(/\r\n?|[\u2028\u2029]/gu, '\n')
    .split('\n')
    .filter((line) => !headingLine.test(line))
    .join('\n');
  return proposalLayout(result);
}
function damagedLawQuotePositions(clean: string, damaged: string): Set<number> {
  const quotePositions = new Set<number>();
  for (const match of clean.matchAll(
    /｢[^｢｣⌜⌟？]{1,300}｣|⌜[^｢｣⌜⌟？]{1,300}⌟/gu,
  )) {
    const start = match.index;
    const end = start + match[0].length - 1;
    if (
      /법(?:률|률안)?$/u.test(match[0].slice(1, -1)) &&
      damaged[start] === '？' &&
      damaged[end] === '？'
    ) {
      quotePositions.add(start);
      quotePositions.add(end);
    }
  }
  return quotePositions;
}
function isObservedSeparatorAt(
  clean: string,
  i: number,
  separators: ReadonlySet<string>,
  hangul: RegExp,
): boolean {
  return (
    separators.has(clean[i]) &&
    hangul.test(clean[i - 1] ?? '') &&
    hangul.test(clean[i + 1] ?? '') &&
    (clean[i] !== '⋅' ||
      (hangul.test(clean[i - 2] ?? '') && hangul.test(clean[i + 2] ?? '')))
  );
}
function matchesPunctuationLoss(
  clean: string,
  damaged: string,
  separators: ReadonlySet<string>,
  hangul: RegExp,
): boolean {
  if (clean.length !== damaged.length) return false;
  const quotePositions = damagedLawQuotePositions(clean, damaged);
  let changed = false;
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === damaged[i]) continue;
    if (damaged[i] !== '？') return false;
    if (
      !quotePositions.has(i) &&
      !isObservedSeparatorAt(clean, i, separators, hangul)
    )
      return false;
    changed = true;
  }
  return changed;
}
function sameObservedPunctuationLoss(a: string, b: string): boolean {
  // These exact glyphs repeatedly become U+FF1F in the local change corpus.
  const separators = new Set(['ㆍ', '‧', '․', '⋅', '･', '·']);
  const hangul = /^[가-힣]$/u;
  return (
    matchesPunctuationLoss(a, b, separators, hangul) ||
    matchesPunctuationLoss(b, a, separators, hangul)
  );
}
function sameSeparatorStyle(a: string, b: string): boolean {
  const normalize = (value: string) =>
    value.replace(/(?<=[가-힣])・(?=[가-힣])/gu, '·');
  return normalize(a) === normalize(b);
}
function comparableCommitteeValue(value: unknown): string | null {
  if (value === null) return '';
  return text(value);
}
function duplicatesCommitteeChange(
  before: unknown,
  after: unknown,
  input: NotificationPolicyInput,
): boolean {
  const primary = input.details?.find(
    (detail) => detail.fieldPath === 'committee',
  );
  if (!primary) return false;
  const a = comparableCommitteeValue(before);
  const b = comparableCommitteeValue(primary.beforeValue);
  const x = text(after);
  const y = text(primary.afterValue);
  return a !== null && b !== null && a === b && Boolean(x) && x === y;
}
function booleanValue(value: unknown): boolean | undefined {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}
function noticeNumber(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  const s = text(value);
  return s && /^[1-9]\d*$/u.test(s) && Number.isSafeInteger(Number(s))
    ? s
    : null;
}
function dateValue(value: string): string | null {
  const match = value.match(
    /^(\d{4})([.\-/])\s*(\d{1,2})\2\s*(\d{1,2})(\.)?$/u,
  );
  if (!match || (match[5] && match[2] !== '.')) return null;
  const year = Number(match[1]);
  const month = Number(match[3]);
  const day = Number(match[4]);
  if (year < 1000) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return null;
  return `${match[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
function periodValue(value: string): string | null {
  const match = value.match(/^(.+?)\s*(?:[~～〜–—]|\s+-\s+)\s*(.+)$/u);
  if (!match) return null;
  const start = dateValue(match[1].trim());
  const end = dateValue(match[2].trim());
  return start && end && start <= end ? `${start}/${end}` : null;
}
function sessionValue(value: string): string | null {
  const s = compact(value);
  if (numbers(value) !== numbers(s)) return null;
  const match = s.match(
    /^(?:제([1-9]\d*)대(?:\((\d{4})~(\d{4})\))?)?제([1-9]\d*)회(?:국회)?(?:\((정기회|임시회)\))?$/u,
  );
  if (!match) return null;
  if (
    match[2] &&
    (Number(match[2]) < 1000 || Number(match[2]) > Number(match[3]))
  )
    return null;
  // Missing assembly, term or kind is retained rather than guessed from the session number.
  return JSON.stringify(match.slice(1).map((part) => part ?? null));
}
function instant(value: unknown): number | null {
  const s = text(value);
  if (!s) return null;
  const match = s.match(
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|([+-])(\d{2}):(\d{2}))$/u,
  );
  if (
    !match ||
    !dateValue(match[1]) ||
    Number(match[2]) > 23 ||
    Number(match[3]) > 59 ||
    Number(match[4]) > 59 ||
    Number(match[6] ?? 0) > 23 ||
    Number(match[7] ?? 0) > 59
  )
    return null;
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}
type FieldDecisionResult = (
  kind: FieldDecisionKind,
  reason: string,
) => NotificationFieldDecision;
function decideBoolean(
  before: unknown,
  after: unknown,
  result: FieldDecisionResult,
): NotificationFieldDecision {
  const a = booleanValue(before);
  const b = booleanValue(after);
  return a === undefined || b === undefined
    ? result('unknown', 'invalid_boolean')
    : a === b
      ? result('equivalent', 'same_boolean')
      : result('substantive', 'boolean_transition');
}
function decideNoticeNumber(
  before: unknown,
  after: unknown,
  result: FieldDecisionResult,
): NotificationFieldDecision {
  const a = noticeNumber(before);
  const b = noticeNumber(after);
  return !a || !b
    ? result('unknown', 'invalid_notice_number')
    : a === b
      ? result('equivalent', 'same_notice_number')
      : result('substantive', 'identity_changed');
}
function decideCommittee(
  a: string,
  b: string,
  result: FieldDecisionResult,
): NotificationFieldDecision {
  const x = spaced(a);
  const y = spaced(b);
  if (!x || !y) return result('unknown', 'missing_display_text');
  return (committeeLabels.get(x) ?? x) === (committeeLabels.get(y) ?? y)
    ? result('presentation_only', 'same_committee_label')
    : result('substantive', 'institution_changed');
}
function decideProposalReason(
  a: string,
  b: string,
  result: FieldDecisionResult,
): NotificationFieldDecision {
  if (numbers(a) !== numbers(b))
    return result('substantive', 'numeric_tokens_changed');
  const x = proposalBody(a);
  const y = proposalBody(b);
  if (!x || !y) return result('unknown', 'missing_proposal_body');
  if (
    compact(a) === compact(b) ||
    proposalLayout(a) === proposalLayout(b) ||
    x === y
  )
    return result('presentation_only', 'same_proposal_body');
  if (
    sameObservedPunctuationLoss(x, y) ||
    sameObservedPunctuationLoss(proposalLayout(a), proposalLayout(b)) ||
    sameObservedPunctuationLoss(compact(a), compact(b))
  )
    return result('presentation_only', 'observed_punctuation_loss');
  if (
    sameSeparatorStyle(x, y) ||
    sameSeparatorStyle(proposalLayout(a), proposalLayout(b)) ||
    sameSeparatorStyle(compact(a), compact(b))
  ) {
    return result('presentation_only', 'same_separator_style');
  }
  return result('substantive', 'proposal_text_changed');
}
function decideSessionDifference(
  x: string,
  y: string,
  result: FieldDecisionResult,
): NotificationFieldDecision {
  const beforeParts = JSON.parse(x) as Array<string | null>;
  const afterParts = JSON.parse(y) as Array<string | null>;
  const conflict = beforeParts.some(
    (part, index) =>
      part !== null && afterParts[index] !== null && part !== afterParts[index],
  );
  return conflict
    ? result('substantive', 'session_information_conflict')
    : result('unknown', 'session_information_changed');
}
function decideTypedValue(
  field: string,
  a: string,
  b: string,
  result: FieldDecisionResult,
): NotificationFieldDecision {
  const parse =
    field === 'noticePeriod'
      ? periodValue
      : field === 'proposalSession'
        ? sessionValue
        : dateValue;
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return result('unknown', 'unparsed_value');
  if (field === 'proposalSession' && x !== y) {
    return decideSessionDifference(x, y, result);
  }
  return x === y
    ? result('equivalent', 'same_typed_value')
    : result('substantive', 'typed_value_changed');
}
function decideDeletionTimestamp(
  a: string,
  b: string,
  result: FieldDecisionResult,
  input: NotificationPolicyInput,
): NotificationFieldDecision {
  const x = instant(a);
  const y = instant(b);
  if (x === null || y === null) return result('unknown', 'unparsed_instant');
  if (x === y) return result('equivalent', 'same_instant');
  if (
    input.before?.lifecycleStatus === 'source_deleted' &&
    input.after?.lifecycleStatus === 'source_deleted'
  )
    return result('management_only', 'deletion_timestamp_correction');
  return result('unknown', 'deletion_context_missing_or_changed');
}
function decideTitle(
  a: string,
  b: string,
  result: FieldDecisionResult,
): NotificationFieldDecision {
  // Parenthesis-boundary spacing does not alter title or sponsor identity.
  const title = (value: string) => spaced(value).replace(/\s+\(/gu, '(');
  return title(a) && title(b) && title(a) === title(b)
    ? result('presentation_only', 'same_title_parenthesis_spacing')
    : result('substantive', 'text_changed');
}
function decideLifecycle(
  a: string,
  b: string,
  result: FieldDecisionResult,
): NotificationFieldDecision {
  if (!lifecycleStates.has(a) || !lifecycleStates.has(b))
    return result('unknown', 'unknown_lifecycle');
  return a === b
    ? result('equivalent', 'same_lifecycle')
    : result('substantive', 'lifecycle_transition');
}
function decideIdentifier(
  a: string,
  b: string,
  result: FieldDecisionResult,
): NotificationFieldDecision {
  return a === b
    ? result('equivalent', 'same_identifier')
    : result('substantive', 'identifier_changed');
}
function decideDisplayText(
  a: string,
  b: string,
  result: FieldDecisionResult,
): NotificationFieldDecision {
  return spaced(a) && spaced(b) && spaced(a) === spaced(b)
    ? result('presentation_only', 'same_display_text')
    : result('substantive', 'text_changed');
}
function decide(
  detail: NotificationPolicyDetail,
  input: NotificationPolicyInput,
): NotificationFieldDecision {
  const { fieldPath: field, beforeValue: before, afterValue: after } = detail;
  const result = (
    kind: FieldDecisionKind,
    reason: string,
  ): NotificationFieldDecision => ({ fieldPath: field, kind, reason });
  if (!knownFields.has(field)) return result('unknown', 'unrecognized_field');
  if (field === 'isDone') return decideBoolean(before, after, result);
  if (field === 'num') return decideNoticeNumber(before, after, result);
  if (
    field === 'contentCommittee' &&
    duplicatesCommitteeChange(before, after, input)
  ) {
    return result('presentation_only', 'duplicate_committee_change');
  }
  const a = text(before);
  const b = text(after);
  if (!a || !b) return result('unknown', 'missing_or_invalid_value');
  switch (field) {
    case 'committee':
    case 'contentCommittee':
      return decideCommittee(a, b, result);
    case 'proposalReason':
      return decideProposalReason(a, b, result);
    case 'proposalDate':
    case 'referralDate':
    case 'noticePeriod':
    case 'proposalSession':
      return decideTypedValue(field, a, b, result);
    case 'sourceDeletedAt':
      return decideDeletionTimestamp(a, b, result, input);
    case 'lifecycleStatus':
      return decideLifecycle(a, b, result);
    case 'subject':
      return decideTitle(a, b, result);
    case 'contentId':
    case 'billNumber':
      return decideIdentifier(a, b, result);
    default:
      return decideDisplayText(a, b, result);
  }
}
function snapshotConflict(input: NotificationPolicyInput): boolean {
  return (input.details ?? []).some((d) =>
    [
      [input.before, d.beforeValue],
      [input.after, d.afterValue],
    ].some(([snapshot, value]) => {
      if (
        !snapshot ||
        typeof snapshot !== 'object' ||
        !Object.hasOwn(snapshot, d.fieldPath)
      )
        return false;
      const actual = (snapshot as Snapshot)[d.fieldPath];
      if (Object.is(actual, value)) return false;
      if (typeof actual === 'boolean' || typeof actual === 'number') {
        return String(actual) !== value;
      }
      return true;
    }),
  );
}
function appendExplicitSemanticEvent(
  input: NotificationPolicyInput,
  fields: NotificationFieldDecision[],
  events: Set<string>,
): void {
  if (input.eventType && input.eventType !== 'updated') {
    // The builder also labels updates to already-invalidated snapshots as invalidated.
    const stableInvalidation =
      input.before &&
      input.after &&
      text(input.before.lifecycleStatus) ===
        text(input.after.lifecycleStatus) &&
      ['source_deleted', 'renumbered'].includes(
        text(input.before.lifecycleStatus) ?? '',
      ) &&
      fields.every((field) =>
        ['equivalent', 'presentation_only', 'management_only'].includes(
          field.kind,
        ),
      );
    if (input.eventType !== 'invalidated' || !stableInvalidation) {
      events.add(
        input.eventType === 'invalidated'
          ? 'invalidated'
          : 'unclassified_event',
      );
    }
  }
}
function appendDoneSemanticEvent(
  d: NotificationPolicyDetail,
  events: Set<string>,
): void {
  const a = booleanValue(d.beforeValue);
  const b = booleanValue(d.afterValue);
  if (a !== undefined && b !== undefined && a !== b)
    events.add(b ? 'consultation_ended' : 'consultation_reopened');
}
function appendTargetSemanticEvent(
  d: NotificationPolicyDetail,
  events: Set<string>,
): void {
  if (!text(d.beforeValue)) events.add('pal_target_available');
  else if (text(d.beforeValue) !== text(d.afterValue))
    events.add('identity_changed');
}
function appendDetailSemanticEvents(
  d: NotificationPolicyDetail,
  decision: NotificationFieldDecision | undefined,
  events: Set<string>,
): void {
  if (d.fieldPath === 'isDone') appendDoneSemanticEvent(d, events);
  if (d.fieldPath === 'noticePeriod' && decision?.kind === 'substantive')
    events.add('period_changed');
  if (d.fieldPath === 'contentId' && text(d.afterValue)) {
    appendTargetSemanticEvent(d, events);
  }
  if (
    ['num', 'billNumber'].includes(d.fieldPath) &&
    decision?.kind === 'substantive'
  )
    events.add('identity_changed');
}
function appendLifecycleSemanticEvents(
  input: NotificationPolicyInput,
  events: Set<string>,
): void {
  const lifecycleDetail = input.details?.find(
    (d) => d.fieldPath === 'lifecycleStatus',
  );
  const beforeState = text(
    input.before?.lifecycleStatus ?? lifecycleDetail?.beforeValue,
  );
  const afterState = text(
    input.after?.lifecycleStatus ?? lifecycleDetail?.afterValue,
  );
  if (beforeState !== afterState) {
    if (afterState === 'source_deleted') events.add('source_deleted');
    if (afterState === 'renumbered') events.add('renumbered');
    if (
      afterState === 'active' &&
      ['source_deleted', 'renumbered'].includes(String(beforeState))
    )
      events.add('source_restored');
  }
}
function classifySnapshotConsultation(snapshot: Snapshot, today: string) {
  const period = text(snapshot.noticePeriod);
  // Do not infer consultation from a partially parsed period.
  if (period && !periodValue(period)) return 'unknown';
  const done = booleanValue(snapshot.isDone);
  const id = snapshot.contentId;
  if (id !== null && id !== undefined && typeof id !== 'string')
    return 'unknown';
  return classifyConsultation(
    {
      contentId: id as string | null | undefined,
      isDone: done,
      noticePeriod: period,
    },
    today,
  );
}
function appendConsultationSemanticEvents(
  input: NotificationPolicyInput,
  events: Set<string>,
): void {
  const detected = instant(input.detectedAt);
  if (detected === null || !input.before || !input.after) return;
  const today = new Date(detected + 9 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  const a = classifySnapshotConsultation(input.before, today);
  const b = classifySnapshotConsultation(input.after, today);
  if (a === b || a === 'unknown' || b === 'unknown') return;
  if (b === 'open')
    events.add(
      a === 'ended' ? 'consultation_reopened' : 'consultation_available',
    );
  if (b === 'ended') events.add('consultation_ended');
  if (b === 'scheduled') events.add('consultation_scheduled');
}
function semanticEvents(
  input: NotificationPolicyInput,
  fields: NotificationFieldDecision[],
): string[] {
  const events = new Set<string>();
  appendExplicitSemanticEvent(input, fields, events);
  for (const d of input.details ?? []) {
    const decision = fields.find((f) => f.fieldPath === d.fieldPath);
    if (
      decision?.kind === 'equivalent' ||
      decision?.kind === 'presentation_only' ||
      decision?.kind === 'management_only'
    )
      continue;
    appendDetailSemanticEvents(d, decision, events);
  }
  appendLifecycleSemanticEvents(input, events);
  appendConsultationSemanticEvents(input, events);
  return [...events];
}

/** Evaluate notification meaning without modifying events, snapshots or transport state. */
export function evaluateChangeNotification(
  input: NotificationPolicyInput,
): NotificationPolicyResult {
  const names = input.changedFields;
  const ds = input.details;
  const valid =
    Array.isArray(names) &&
    names.length > 0 &&
    names.every((n) => typeof n === 'string') &&
    new Set(names).size === names.length &&
    Array.isArray(ds) &&
    ds.length === names.length &&
    ds.every(
      (d) =>
        d && typeof d.fieldPath === 'string' && names.includes(d.fieldPath),
    ) &&
    new Set(ds.map((d) => d.fieldPath)).size === ds.length;
  if (!valid || snapshotConflict(input)) {
    return {
      policyVersion: 6,
      deliver: true,
      visibleFields: Array.isArray(names)
        ? [...new Set(names.filter((name) => typeof name === 'string'))]
        : [],
      fieldDecisions: [],
      semanticEvents: [],
      reason: 'incomplete_input',
    };
  }
  const fieldDecisions = ds!.map((d) => decide(d, input));
  const visibleFields = fieldDecisions
    .filter((f) => f.kind === 'substantive' || f.kind === 'unknown')
    .map((f) => f.fieldPath);
  const events = semanticEvents(input, fieldDecisions);
  const deliver = visibleFields.length > 0 || events.length > 0;
  return {
    policyVersion: 6,
    deliver,
    visibleFields,
    fieldDecisions,
    semanticEvents: events,
    reason: deliver ? 'meaningful_change' : 'no_meaningful_change',
  };
}
