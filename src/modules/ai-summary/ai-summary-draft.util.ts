import { hasSummaryMetadiscourse } from './ai-summary-style.util';

import {
  compactAiSummarySource,
  isClosedClause,
  SUMMARY_LIMIT,
} from './ai-summary-compression.util';
export { SUMMARY_LIMIT };

// Compare ordered, unit-bearing values and legal force, not just digit sets.
const PROTECTED =
  /\d+(?:[,.]\d+)*(?:천억|백억|십억|천만|백만|십만|천|백|만|억|조)?(?:개월|퍼센트|%|년|일|월|세|명|회|배|시간|원|촌|분|주|톤|건|대|km|m)?|한해|한정하여|이외에는|부터|까지|한정된|에만|만을|이상|이하|이내|미만|초과|이전|이후|이외|한하여|한정|제외|예외|않|없|아닌|불가|아니|없이|못하|금지|의무|하여야|해야|[가-힣] 수 있|[가-힣] 수 없|경우|다만|하되|또는|각각/g;
// Preserve risk triggers, delegated restrictions and purpose-limited subjects together.
const PROTECTED_SCOPE =
  /(?:(?:[가-힣]+ ){1,3}인한 )?(?:[가-힣]+[이가] 발생(?:하였|했)거나 )?(?:[가-힣]+ )?(?:우려|위험)[가이] 있는 [가-힣]+|(?:[가-힣]+(?:령|규칙|조례)으로 정하는 )?[가-힣]+에 해당하는 [가-힣]+|(?:[가-힣]+ )?[가-힣]+에 필요한 [가-힣]+|[가-힣]+ 등의 [가-힣]+기관/g;
const GROUP_BOUNDARY = /\s(?:중|가운데)(?:에서(?:도)?|에는|에|의)?\s/;
const ACTION =
  /추가|신설|폐지|철회|제외|확대|축소|상향|하향|완화|강화|연장|단축|부과|허용|금지|면제|지급|공제|감면|포함|삭제|취소|설치|지정|도입|위탁|공개|제출|부여|변경|조정|의무화|규정|명시|마련|적용/g;

function anchors(text: string): string {
  return (
    text
      .replace(/(\d)\s+(?=년|일|월|세|명|원|회|배|시간|%)/g, '$1')
      .replace(/\s+/g, ' ')
      .match(PROTECTED) ?? []
  ).join('|');
}

function terms(text: string): string[] {
  return (text.match(/[가-힣A-Za-z]+/g) ?? [])
    .map((word) =>
      word.length === 2 &&
      word !== '본다' &&
      !/^(?:한다|된다|하도록|하여|하고|하며|되어)$/.test(word)
        ? word
        : word
            .replace(/^만든다$/, '만들')
            .replace(/^본다$/, '보려는')
            .replace(
              /(?:하고자|되도록|하여야|하므로|한다고|하도록|합니다|됩니다|되려는|되어|한다|된다|한다면|하고|하며|하여|하려는|함으로써|시키다|시킨다|으로써|에게는|에서는|에서|으로|에게|에는|까지|부터|은|는|이|가|을|를|의|에|도|로|와|과)$/,
              '',
            ),
    )
    .filter((word) => word.length > 0);
}

// Keep the population, restrictions and target together. A recipient particle
// inside a relative clause does not necessarily mark the end of the group.
function groupScope(text: string): string {
  if (!GROUP_BOUNDARY.test(text)) return '';
  const normalized = text.replaceAll('ㆍ', '·').replace(/\s+/g, ' ');
  const tail = normalized.split(GROUP_BOUNDARY).at(-1)!;
  const action = Array.from(tail.matchAll(ACTION)).at(-1);
  if (!action) return declarativeEnding(normalized);
  return normalized.slice(
    0,
    normalized.length - tail.length + action.index + action[0].length,
  );
}

// A short suffix such as "행위를 한 경우" cannot identify the triggering act.
// Preserve the entire operative prefix through the last condition, including
// its subject, severity, exceptions and the event starting a time period.
function conditionPrefix(text: string): string {
  const boundary =
    /(?:경우(?:에는|에만|에|만|로)?|때에는|(?<!제)한(?:하여|해)|한정하여|에 한정해|범위를 넘어|시점부터|날부터|때부터|때까지|관련하여)(?=[\s,.)]|$)/g;
  let end = 0;
  for (const match of text.matchAll(boundary))
    end = match.index + match[0].length;
  return text.slice(0, end).replaceAll('ㆍ', '·').replace(/\s+/g, ' ').trim();
}

function preservesScope(source: string, candidate: string): boolean {
  return (
    groupScope(source) === groupScope(candidate) &&
    conditionPrefix(source) === conditionPrefix(candidate)
  );
}

// Only isolate a contrast when the missing action is explicit and self-contained.
function proposalClause(source: string): string {
  if (source.match(PROTECTED_SCOPE)) return source;
  const criticism = source.match(
    /(?:지적이|문제가|우려가) 있으므로[,，]?\s+(.+)$/,
  );
  if (
    criticism &&
    /^(?:현행법|현행 법률)/.test(source) &&
    !/\d|한하여|경우|다만|예외/.test(source.slice(0, criticism.index)) &&
    /(?:으나|지만)[,，]?\s/.test(source) &&
    !/^(?:이를|그|해당|이에|이러한|위 )/.test(criticism[1]) &&
    /(?:대상|범위|요건|제도|규정)(?:을|를)\s*(?:확대|축소|변경|완화|추가|개선)/.test(
      criticism[1],
    )
  )
    return criticism[1];
  const missing = source.match(
    /(?:빠져 있어|누락되어 있어)[,，]?\s+(.+(?:포함|추가|명시|신설)하려는 것임[.]?)$/,
  );
  if (
    missing &&
    !/(?:\d|한정|한하여|경우|예외|때에는|다만)/.test(
      source.slice(0, missing.index),
    ) &&
    !/^(?:이를|그|해당|이에)/.test(missing[1])
  )
    return missing[1];
  return source;
}

// A goal after a complete legal operation is context, not a second policy claim.
export function actionEvidence(source: string): string {
  const action = extractAction(source);
  return preservesScope(source, action) ? action : source;
}

function extractAction(source: string): string {
  const clause = proposalClause(source);
  const activation = clause.match(
    /^(.+(?:확대|축소|신설|도입))하고, [가-힣 ]+ 활성화하려는 것임[.]?$/,
  );
  if (
    activation &&
    isClosedClause(activation[1]) &&
    !anchors(clause.slice(activation[1].length)) &&
    !clause.match(PROTECTED_SCOPE)
  )
    return activation[1] + '하려는 것임';
  // A legal fiction ends in "보아"; the following efficiency promise is not an obligation.
  const deemed = clause.match(
    /^(.+(?:된|이루어진) 것으로) 보아 (.+(?:절약|제고|개선)하려는 것임[.]?)$/,
  );
  if (
    deemed &&
    !anchors(deemed[2]) &&
    isClosedClause(deemed[1]) &&
    !/규정|근거|의무|절차를/.test(deemed[2])
  )
    return deemed[1] + ' 보려는 것임';
  const procedural = clause.match(
    /^(.+위탁하도록) 하여 공정한 절차에 따라 [가-힣 ]+이 이루어질 수 있도록\s*하려는 것임[.]?$/,
  );
  if (procedural && isClosedClause(procedural[1]))
    return procedural[1] + ' 하려는 것임';
  const match = clause.match(
    /^(.+(?:보완|이양|구성|정비|영구화|으로 정|로 정|배제|위탁|상향 조정|명문화|확대|축소|정지|의무화|지시|규정|지정|명시|마련|부여|추가|포함|설치|신설|지급|부과|인정|연장|적용|변경|상향|하향|공개|제출|도입|완화|허용|제한|금지|면제|감면|도록 |명확하게 |수 있게 ))(?:함으로써|하여|해)[,，]?\s+(.+)$/,
  );
  if (
    !match ||
    !isClosedClause(match[1]) ||
    anchors(match[2]) ||
    /(?:근거|벌칙|요건|신설|제정|지급|특례|조건|하도록|하되|조항|대상|절차|예산|규정|부과|하기 위해)/.test(
      match[2],
    )
  )
    return clause;
  if (
    !/(?:(?:관리하고 지원|기여|도모|제고|강화|보호|안정|향상|확보|보장|해소|예방|방지|이바지|증진|촉진|실현|경감|완화|개선|조성|확립|진흥|대응|회복|절약|정착|실질화)(?:하려는 것임|하고자 (?:함|하는 것임))|(?:높이|이루|낮추|진작시키)(?:고자 함|려는 것임))[.]?$/.test(
      match[2],
    )
  )
    return clause;
  return match[1] + '하려는 것임';
}

// A retry hint must pass exactly the same checks as a model-authored sentence.
export function retrySentence(source: string): string | null {
  const action = actionEvidence(source);
  const compact = compactAiSummarySource(action);
  if (
    /(?:으로써|^현행법|있으나|위한 것|이를 통해|이에 따라|기여하려|높이고자|하고자 하는 바)/.test(
      compact,
    )
  )
    return null;
  const sentence = declarativeEnding(compact);
  return acceptsDraft(source, sentence) ? sentence : null;
}

function declarativeEnding(text: string): string {
  return text
    .replace(/것으로 보려는 것임[.]?$/, '것으로 본다.')
    .replace(/도록하려는 것임[.]?$/, '도록 한다.')
    .replace(/근거를 만들고자 함[.]?$/, '근거를 만든다.')
    .replace(
      /(?:하려는\s*것(?:임|입니다)|하고자\s*(?:함|합니다|하는 것임))[.]?$/,
      '한다.',
    )
    .replace(/(?:하도록|수 있도록)\s*함[.]?$/, (m) =>
      m.replace(/\s*함[.]?$/, ' 한다.'),
    );
}

/** Validate the draft itself. Never substitute a server-generated sentence. */
export function acceptsDraft(source: string, draft: string): boolean {
  if (
    draft.length < 8 ||
    draft === source ||
    !isClosedClause(draft) ||
    /(?:고자\s*한다|도록한다|하기로한다|[가-힣]적으로한다|으로써|제안이유|법률을 개정|^이에\s|^따라서\s|^현행\s)/.test(
      draft,
    ) ||
    Array.from(draft).length > SUMMARY_LIMIT ||
    !/^[가-힣「“‘0-9A-Za-z]/.test(draft) ||
    !/다\.$/.test(draft) ||
    /[^가-힣ㄱ-ㅎA-Za-z0-9 「」『』“”‘’ㆍ·,.%()∼~]|\.(?!\d|$)|제안이유|현행법|주요내용|법률안|개정안|법안|제안되|발의되|^요약|하려는 것|하고자 함/.test(
      draft,
    ) ||
    hasSummaryMetadiscourse(draft)
  )
    return false;
  // Background before a contrast is not evidence of the proposed change.
  const policy = actionEvidence(source);
  if (!preservesScope(source, draft)) return false;
  if (
    (source.match(PROTECTED_SCOPE) ?? []).join('|') !==
    (draft.match(PROTECTED_SCOPE) ?? []).join('|')
  )
    return false;
  if (
    /(?:절약|추진|회복|해소|강화|개선|확보|진작|활성화)한다[.]$/.test(draft) &&
    /(?:실효성|효율성|원활|통해|보아|위해|기여)/.test(policy)
  )
    return false;
  if (
    /^(?:현행법|현행 법률)/.test(policy) &&
    /(?:있으나|빠져 있어|누락되어)/.test(policy) &&
    /(?:만 포함|있다|규정하고 있다)[.]$/.test(draft)
  )
    return false;

  if (
    /(?:활성화|방지|개선|강화|보호|제고|촉진|예방|도모|기여|확보|보장|회복|대응|유지|해소|안정|경감|확립|조성)(?:한다|합니다)\.$/.test(
      draft,
    ) &&
    /(?:으로써|하여|위하여|통해|위해|하도록|시키고)/.test(policy)
  )
    return false;
  for (const term of [
    '벌칙',
    '과태료',
    '징역',
    '벌금',
    '형사처벌',
    '면제',
    '과징금',
    '부과할 수',
    '금지',
    '예외',
    '한정',
  ]) {
    if (policy.includes(term) && !draft.includes(term)) return false;
  }
  if (/^(?:위|해당|이러한)\s+(?:특례|사항|규정|제도)/.test(draft)) return false;
  if (draft.includes('하도록') && !policy.includes('하도록')) return false;
  if (anchors(policy) !== anchors(draft)) return false;
  // Keep explicit recipients, responsible parties and condition phrases attached.
  for (const match of policy.matchAll(
    /([가-힣]{2,}에게|[가-힣]*(?:장관|기관|법원|사업자|공단|위원회|자치단체|정부)[이가])(?=\s|[,.)]|$)/g,
  )) {
    if (!draft.includes(match[1])) return false;
  }
  for (const match of draft.matchAll(
    /([가-힣]{2,})(에게|가|이|을|를)(?=\s)/g,
  )) {
    const [, noun, role] = match;
    if (
      !policy.includes(match[0]) &&
      (role === '에게' ||
        (/[이가]/.test(role)
          ? policy.includes(noun + '에게') ||
            policy.includes(noun + '을') ||
            policy.includes(noun + '를')
          : policy.includes(noun + '이 ') || policy.includes(noun + '가 ')))
    )
      return false;
  }
  // Normalize inflection and spacing only for matching; never rewrite a claim.
  const normalized = policy.replace(/[ㆍ·]/g, ' ').replace(/\s+/g, ' ');
  const vocabulary = new Set([...terms(normalized), ...normalized.split(' ')]);
  const stemmed = terms(normalized).join('');
  const scope = policy.match(
    /(기한|기간|금액|한도|비율|요건|연령|대상|지위|자격|범위|세율)(?:을|를)?\s*(?:상향|하향|확대|축소|연장|완화)/,
  );
  if (scope && !draft.includes(scope[1])) return false;
  for (const qualifier of policy.match(
    /중증|저소득|미성년|비수도권|무주택|한부모|고위험|장애인|취약계층/g,
  ) ?? []) {
    if (!draft.includes(qualifier)) return false;
  }
  const joined = policy.replace(/\s/g, '').replaceAll('ㆍ', '·');
  const words = terms(draft);
  if (
    words.length < 2 ||
    words.some(
      (word) =>
        !vocabulary.has(word) &&
        !(
          word.length >= 2 &&
          (joined.includes(word) || stemmed.includes(word))
        ),
    )
  )
    return false;
  if (!words.some((word) => word.length >= 2 && joined.includes(word)))
    return false;
  const actions: string[] = policy.match(ACTION) ?? [];
  const claims: string[] = draft.match(ACTION) ?? [];
  if (
    claims.some((action) => !actions.includes(action)) ||
    (actions.length && !claims.length)
  )
    return false;
  if (
    proposalClause(source) !== source &&
    actions.length &&
    !claims.includes(actions.at(-1)!)
  )
    return false;
  if (
    /(?:도모|기여|제고|증진|향상|보장|이바지|촉진|확보|예방|실현)(?:한다|합니다)\.$/.test(
      draft,
    )
  )
    return false;
  return true;
}
