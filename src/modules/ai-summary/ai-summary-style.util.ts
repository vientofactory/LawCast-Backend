const BILL_PATTERN =
  '(?:법률안|법안|개정\\s*법률안|제정\\s*법률안|개정안|제정안)';

const SUMMARY_METADISCOURSE_PATTERNS = [
  new RegExp(
    `^(?:(?:이|본|해당|이번)\\s*)?(?:${BILL_PATTERN}|법)(?:은|는|의|에서는|으로)\\s*`,
  ),
  new RegExp(`${BILL_PATTERN}(?:은|는|의\\s*주요\\s*내용은|에서는)\\s*`),
  /(?:법률?|법률안)(?:의)?\s*(?:일부\s*|전부\s*)?개정(?:으로|을\s*통해|에\s*따라)/,
  new RegExp(
    `${BILL_PATTERN}(?:이|가|을|를)?\\s*(?:제안|발의|제출|제시)(?:되었|됐|하였|했|합니다|되었습니다|됩니다)`,
  ),
  new RegExp(
    `${BILL_PATTERN}(?:이|가|을|를)?\\s*(?:제안|발의|제출|제시)(?:하고자\\s*(?:함|하는\\s*(?:것임|것입니다))|하려는\\s*(?:것임|것입니다)|함)[.!?。]?$`,
  ),
  /안이\s*(?:제안|발의|제출)(?:되|됐)/,
  /개정(?:하|되|했|해(?:서|도|야)?(?=\s|[,.!?。]|$))/,
  /(?:내용|취지)(?:입니다|이다)(?:[.!?。]|$)|(?:내용|취지)(?:을|를)\s*담고\s*있|골자로\s*(?:합니다|하는)/,
  new RegExp(`${BILL_PATTERN}(?:입니다|이다|임|으로|을|를)\\s*(?:[.!?。]|$)`),
];

/** Reject legislative introductions, not substantive policy nouns such as legal aid. */
export function hasSummaryMetadiscourse(summary: string): boolean {
  return SUMMARY_METADISCOURSE_PATTERNS.some((pattern) =>
    pattern.test(summary),
  );
}
