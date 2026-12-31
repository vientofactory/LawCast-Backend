import { hasSummaryMetadiscourse } from './ai-summary-style.util';

export { hasSummaryMetadiscourse } from './ai-summary-style.util';

export interface AiSummarySourceCandidate {
  id: number;
  text: string;
}

const TRAILING_ARTICLE_REFERENCE =
  /\s*\(안\s*(?:법률\s*제\d+호\s+[^()]*?\s+)?제[^()]*(?:\)[가나다라마바사아자차카타파하\d]*)*\)\s*[.!?。]?$/;
const SOURCE_HEADING =
  /^(?:(?:대안의\s*)?(?:제안이유(?:\s*및\s*주요내용)?|주요내용)|참고사항|부대의견|[가-하]\.|\d+[.)])$/;
const COMPLETE_SENTENCE =
  /(?:[.!?。]|(?:함|음|임|됨|둠|습니다|입니다|한다|것이다)(?:\s*\([^()]*\))?[.!?。]?)$/;
const MAIN_CONTENTS_HEADING = /^(?:대안의\s*)?주요내용\s*$/;
const REFERENCES_HEADING = /^(?:참고사항|부대의견)\s*$/;
const PROPOSAL_CONNECTIVE = /^이에(?:\s*따라)?(?:\s*[,，]\s*|\s+)/;
const PROPOSAL_ENDING =
  /(?:려는\s*(?:것임|것입니다)|고자\s*(?:함|합니다|하는\s*(?:것임|것입니다))|하려고\s*함|하도록\s*함)[.!?。]?$/;

/** Segment source text without detaching wrapped conditions or prepending list subheadings. */
function collectSourceSentences(proposalReason: string): string[] {
  // Keep dotted dates and leading list markers intact while separating complete sentences.
  const fragments = proposalReason
    .split(/[\r\n]+/)
    .flatMap((line) => line.trim().split(/(?<=[^\d][.!?。])(?<!^[가-하]\.)\s+/))
    .map((text) => text.trim())
    .filter(Boolean);
  const sentences: string[] = [];
  for (const fragment of fragments) {
    // A list subheading names a topic; it must not be joined to the following policy clause.
    if (
      /^(?:[가-하]\.|\d+[.)])\s+/.test(fragment) &&
      TRAILING_ARTICLE_REFERENCE.test(fragment) &&
      !COMPLETE_SENTENCE.test(
        fragment.replace(TRAILING_ARTICLE_REFERENCE, '').trim(),
      )
    )
      continue;
    const last = sentences.at(-1);
    // Preserve wrapped clauses rather than dropping a condition on the preceding line.
    if (
      last &&
      !SOURCE_HEADING.test(last) &&
      !SOURCE_HEADING.test(fragment) &&
      !COMPLETE_SENTENCE.test(last)
    )
      sentences[sentences.length - 1] = `${last} ${fragment}`;
    else sentences.push(fragment);
  }
  return sentences;
}

/** Remove only the existing connective/citation wrappers and normalize whitespace. */
function cleanSourceStatement(statement: string): string {
  return statement
    .replace(/^(?:대안의\s*)?제안이유(?:\s*및\s*주요내용)?\s+/, '')
    .replace(PROPOSAL_CONNECTIVE, '')
    .replace(/^(?:아울러|또한)(?:\s*[,，]\s*|\s+)/, '')
    .replace(TRAILING_ARTICLE_REFERENCE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Apply the same acceptance policy to overview and main-content source statements. */
function isPolicyStatement(
  text: string,
  explicitProposal: boolean,
  inMainContents: boolean,
): boolean {
  if (text.length < 10 || text.length > 1200 || hasSummaryMetadiscourse(text))
    return false;
  const proposed = PROPOSAL_ENDING.test(text);
  // Keep mixed background/proposal sentences intact so anaphoric actors remain grounded.
  const contrastedProposal = /(?:으나|지만)[,，]?\s+/.test(text) && proposed;
  if (
    /^(?:현행법|현행\s*제도|그런데|그러나|한편)/.test(text) &&
    !((explicitProposal && proposed) || contrastedProposal)
  )
    return false;
  const mainContent =
    inMainContents &&
    /(?:함|됨|둠|있도록|있음)[.!?。]?$/.test(text) &&
    !/(?:규정|운영|시행)하고\s*있음/.test(text);
  return proposed || mainContent;
}

/** Preserve policy subjects, conditions and quantities by selecting complete source sentences. */
export function getAiSummarySourceCandidates(
  proposalReason: string,
): AiSummarySourceCandidate[] {
  let inMainContents = false;
  let inReferences = false;
  const candidates: AiSummarySourceCandidate[] = [];
  const mainContentCandidates: AiSummarySourceCandidate[] = [];
  for (const [index, sentence] of collectSourceSentences(
    proposalReason,
  ).entries()) {
    if (MAIN_CONTENTS_HEADING.test(sentence)) {
      inMainContents = true;
      continue;
    }
    if (REFERENCES_HEADING.test(sentence)) {
      inReferences = true;
      continue;
    }
    if (inReferences) continue;
    const statement = sentence
      .replace(/^[가-하]\.\s*/, '')
      .replace(/^\d+\)\s*/, '')
      .replace(/^(?!\d{1,4}\.\s*\d{1,2}\.)\d+\.\s+/, '');
    const text = cleanSourceStatement(statement);
    if (
      isPolicyStatement(
        text,
        PROPOSAL_CONNECTIVE.test(statement),
        inMainContents,
      )
    )
      (inMainContents ? mainContentCandidates : candidates).push({
        id: index + 1,
        text,
      });
  }
  // A proposal overview preserves policy scope better than an isolated implementation detail.
  return candidates.length ? candidates : mainContentCandidates;
}
