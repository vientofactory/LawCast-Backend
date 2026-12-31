const PROPOSAL_ENDING =
  /(?:하려는\s*것(?:임|입니다)|하고자\s*(?:하는\s*것(?:임|입니다)|함))[.!?。]?$/;
const EXPECTED_OUTCOME =
  /(?:기여|도모|제고|확보|강화|증진|향상|해소|보호|경감|방지|예방|이바지|촉진|보장|실현|정착|조성)(?:하려는\s*것(?:임|입니다)|하고자\s*함)[.!?。]?$/;
const ACTION_VERBS =
  '규정|명시|공제|포함|신설|마련|추가|확대|축소|완화|강화|보완|설립|설치|지원|금지|허용|제한|지정|변경|조정|제도화|의무화|정비|연장|삭제|적용|부과|도입|공개|배정|한정|정';
const PURPOSE_BOUNDARY = new RegExp(
  `(함으로써|됨으로써|둠으로써|시킴으로써| 하여|(?:${ACTION_VERBS})하여)[,，]?\\s+`,
);
// Omission must not detach a retained claim from a later qualification or modality.
const SHARED_QUALIFIER =
  /\d|경우|한하여|한정|한해|한한다|다만|예외|제외|배제|않|아니|없는|없이|금지|면제|의무|하여야|해야|할\s*수|수\s*있|수\s*없|못|불가|불허|도록|하되|이상|이하|미만|초과|기한|기간|때|까지|조건|요건|근거|방안|검토|계획|추진|예정|논의|내용|목적|대신|전제|원칙|범위|단서|이내|하거나|또는|혹은|주장|의견|보도|전망|것을|것이|것은|에만|만을|만이|(?:해당|이|그)\s*(?:조치|지원|공제|규정|금액|행위|특례|의무|기간|기준|권한|대상|경우|사업|방법|제도|법률|내용|결정|승인|허가|취소)/;
export const SUMMARY_LIMIT = 160;
const CONCRETE_POLICY_ENDING =
  /(?:규정|명시|신설|제정|설립|설치|공제|추가|삭제|폐지|지정|부과|공개|배정|이관|위임|이양|취소|환수|지급|금지|허용|면제|의무화|제도화|도입|등록|공표|제출|승인|정지|인정|포함|부착|통보|청구|신청|수립|연동|제외|적용|입법|임명|위탁|청취|배제|요청|보고|발급|송금|운행|관리|권고|몰수|추징|대비|설정)(?:시키|되)?(?:하도록|할\s*수\s*있도록|되도록|하지\s*(?:못|않)하도록)?$/;
const CONNECTIVE_ENDINGS: Readonly<Record<string, string>> = {
  됨으로써: '된다.',
  둠으로써: '둔다.',
  시킴으로써: '시킨다.',
  ' 하여': ' 한다.',
  함으로써: '한다.',
};

/** Reject cuts inside quoted terms, citations and parenthetical qualifications. */
export function isClosedClause(text: string): boolean {
  for (const [open, close] of [
    ['(', ')'],
    ['（', '）'],
    ['[', ']'],
    ['「', '」'],
    ['『', '』'],
    ['“', '”'],
    ['‘', '’'],
  ]) {
    if (text.split(open).length !== text.split(close).length) return false;
  }
  return (
    (text.match(/"/g) ?? []).length % 2 === 0 &&
    (text.match(/'/g) ?? []).length % 2 === 0
  );
}

/** Keep complete source prefixes and reject detectable shared qualifications. */
function canOmitTail(prefix: string, tail: string): boolean {
  return (
    prefix.trim().length >= 10 &&
    isClosedClause(prefix) &&
    !/하여|으로써|으로서/.test(
      prefix.replace(/(?:위|대|관|비|의|인|한)하여/g, ''),
    ) &&
    !SHARED_QUALIFIER.test(tail) &&
    !/하는\s*(?:사람|자|기관|단체|기업|시설|경우|행위|것|대상|신청인|이용자|피해자|근로자|사업주|노인|장애인|청년)/.test(
      tail,
    ) &&
    !/(?:받[은을]|이수[한할]|취득[한할]|승인된|지정된|등록된|설치된|신청[한할]|완료[한할]|선출된|선정된|제출[한할]|공개[한할]|거주[한할]|납부[한할]|수료[한할])\s*(?:사람|자|기관|시설|경우|기업|단체|지역|대상|신청인|사업자)/.test(
      tail,
    )
  );
}

/** Require a concrete operative predicate, not a benefit inferred from a purpose clause. */
function hasOperativePredicate(summary: string): boolean {
  const body = summary
    .replace(/[.!?。]$/, '')
    .replace(/한다$/, '')
    .replace(/된다$/, '되')
    .replace(/둔다$/, '두')
    .replace(/시킨다$/, '시키')
    .trim();
  const clause =
    body.split(/(?:하고|하며|하는\s+한편)[,，]?\s+|[,，]\s+/).at(-1) ?? '';
  if (CONCRETE_POLICY_ENDING.test(clause)) return true;
  // Bind an ambiguous predicate to its final object, not an earlier legal noun.
  const object =
    [...clause.matchAll(/([가-힣]+)(?:을|를)\s*/g)].at(-1)?.[1] ?? '';
  if (
    /(?:대상|범위|기간|기한|연령|세율|세액|비율|금액|상한|하한|규정|의무|형량|벌금|과태료|기준|자격|요건|응시|지위|구간)$/.test(
      object,
    ) &&
    /(?:강화|확대|축소|완화|상향|하향|조정|연장|한정|제한)(?:하도록)?$/.test(
      clause,
    )
  )
    return true;
  // A typed value can follow an embedded relative clause with its own object.
  if (
    /(?:금액|비율|기준|기한|기간|연령|세율|지위|구간)(?:으로|로)\s*(?:조정|상향|하향|확대|축소|연장)$/.test(
      clause,
    )
  )
    return true;
  if (
    /(?:근거|규정|기준|절차|계획|기금|기구|조항|제도)$/.test(object) &&
    /마련$/.test(clause)
  )
    return true;
  if (
    /(?:규정|기준|절차|조항|사항|제도)$/.test(object) &&
    /정비(?:하도록)?$/.test(clause)
  )
    return true;
  if (/(?:조항|규정|제도|절차|미비점)$/.test(object) && /보완$/.test(clause))
    return true;
  if (/(?:재원|예산|기금)$/.test(object) && /확충$/.test(clause)) return true;
  if (
    /(?:정보시스템|데이터베이스|연계체계|전담조직)$/.test(object) &&
    /구축$/.test(clause)
  )
    return true;
  if (
    /(?:권한|의무|자격|지위|권)$/.test(object) &&
    /부여(?:하도록|할\s*수\s*있도록)?$/.test(clause)
  )
    return true;
  if (/(?:책임|의무|비용)$/.test(object) && /부담하도록$/.test(clause))
    return true;
  if (
    /(?:기한|기간|금액|세율|상한|하한|기준|자격|연령|비율|지침|정년)$/.test(
      object,
    ) &&
    /(?:으로|로|달리)\s*정(?:하도록)?$/.test(clause)
  )
    return true;
  if (
    /(?:비용|금액|보조금|재정|경비)$/.test(object) &&
    /지원(?:하도록)?$/.test(clause)
  )
    return true;
  if (
    /(?:지원|제공|처리|받)(?:을|를)?\s*(?:할|을)?\s*수\s*있도록$/.test(clause)
  )
    return true;
  if (
    /(?:조치|처분|결정|검사|신고|증명)(?:을|를)\s*(?:하도록|할\s*수\s*있도록)?$/.test(
      clause,
    )
  )
    return true;
  if (/(?:벌금|징역|금고)에\s*처하도록$/.test(clause)) return true;
  if (/(?:대상자|대상|기관|법인|자격|지위)(?:으로|로)\s*보도록$/.test(clause))
    return true;
  if (/(?:위원장|의장|대표|책임자|담당자)[^.!?。]{0,40}맡도록$/.test(clause))
    return true;
  if (/(?:직|지위|직무)(?:을|를)\s*그만두도록$/.test(clause)) return true;
  if (/(?:법률|법령|조례|대통령령)(?:으로|로)\s*정$/.test(clause)) return true;
  return (
    /(?:위원회|센터|기구|기관|기금|규정)$/.test(object) && /두$/.test(clause)
  );
}

/** Drop complete trailing policy axes rather than reconstructing a shorter claim. */
function shortenPolicyPrefix(text: string): string {
  if (
    text.length <= SUMMARY_LIMIT ||
    /(?:현행|으나|지만|빠져 있어|누락되어)/.test(text)
  )
    return text;
  let selected = '';
  for (const match of text.matchAll(/(?:하고|하며|하는\s+한편)[,，]?\s+/g)) {
    const prefix = text.slice(0, match.index);
    const tail = text.slice(match.index + match[0].length);
    const summary = `${prefix}한다.`;
    if (
      summary.length >= 25 &&
      summary.length <= SUMMARY_LIMIT &&
      canOmitTail(prefix, tail) &&
      hasOperativePredicate(summary) &&
      !/하기\s*(?:위하여|위해)/.test(prefix)
    )
      selected = summary;
  }
  return selected || text;
}

/** Normalize only the statutory-body frame explicitly evidenced by both source phrases. */
function normalizeStatutoryBody(source: string): string | null {
  const match = source.match(
    /^([가-힣A-Za-z·]+(?:위원회|협의회|기관|기구|재단|공단|센터))(을|를)\s*법률에\s*상향함으로써\s+법률상\s*기구로서/,
  );
  if (!match || !PROPOSAL_ENDING.test(source) || SHARED_QUALIFIER.test(source))
    return null;
  return `${match[1]}${match[2]} 법률상 기구로 규정한다.`;
}

/** Information may be omitted; every retained policy clause remains source-owned. */
export function compactAiSummarySource(source: string): string {
  const statutoryBody = normalizeStatutoryBody(source);
  if (statutoryBody) return statutoryBody;
  let edited = source;
  const boundary = PURPOSE_BOUNDARY.exec(source);
  if (boundary) {
    const prefix = source.slice(0, boundary.index);
    const tail = source.slice(boundary.index + boundary[0].length);
    const ending = boundary[1];
    const replacement =
      CONNECTIVE_ENDINGS[ending] ?? `${ending.slice(0, -2)}한다.`;
    const candidate = `${prefix}${replacement}`;
    if (
      PROPOSAL_ENDING.test(tail) &&
      canOmitTail(prefix, tail) &&
      hasOperativePredicate(candidate)
    )
      edited = candidate;
  }
  const shortened = shortenPolicyPrefix(edited);
  if (shortened !== source) return shortened;
  // Unprocessed outcomes must not become asserted effects through ending normalization.
  if (
    EXPECTED_OUTCOME.test(source) ||
    /으로써|으로서|(?<!한)하여|두어|통해/.test(source)
  )
    return source;
  if (/(?:포함|결함|직함|성함|군함|어둠)[.!?。]?$/.test(source)) return source;
  const normalized = source
    .replace(/하고자\s*(?:하는\s*것(?:임|입니다)|함|합니다)[.!?。]?$/, '한다.')
    .replace(/하려는\s*것(?:임|입니다)[.!?。]?$/, '한다.')
    .replace(/함[.!?。]?$/, '한다.')
    .replace(/됨[.!?。]?$/, '된다.')
    .replace(/둠[.!?。]?$/, '둔다.');
  return normalized === source || hasOperativePredicate(normalized)
    ? normalized
    : source;
}
