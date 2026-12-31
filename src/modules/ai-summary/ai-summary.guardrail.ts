import {
  retrySentence,
  acceptsDraft,
  SUMMARY_LIMIT,
} from './ai-summary-draft.util';
import { buildAiSummaryPrompt } from './ai-summary-prompt.util';
import {
  getAiSummarySourceCandidates,
  type AiSummarySourceCandidate,
} from './ai-summary-source.util';

export interface PreparedAiSummary {
  readonly candidates: readonly AiSummarySourceCandidate[];
  readonly prompt: string;
  readonly schema: object;
}

export type AiSummaryInputResult =
  | { status: 'blocked'; reason: 'no_candidates' }
  | { status: 'ready'; prepared: PreparedAiSummary };

export type AiSummaryOutputResult =
  | { status: 'accepted'; summary: string; sourceId: number }
  | {
      status: 'rejected';
      sourceId?: number;
      reason:
        | 'invalid_json'
        | 'invalid_selection'
        | 'unknown_candidate'
        | 'invalid_draft';
    };

/** Blocking input guard: no model work is allowed without an approved source set. */
export function prepareAiSummary(
  title: string,
  proposalReason: string,
): AiSummaryInputResult {
  const candidates = getAiSummarySourceCandidates(proposalReason);
  if (!candidates.length) return { status: 'blocked', reason: 'no_candidates' };
  return {
    status: 'ready',
    prepared: {
      candidates,
      prompt: buildAiSummaryPrompt(title, candidates),
      schema: summarySchema(candidates),
    },
  };
}

/** Output guard: provider schema constraints never replace local trust-boundary validation. */
export function validateAiSummaryOutput(
  raw: unknown,
  prepared: PreparedAiSummary,
): AiSummaryOutputResult {
  let value: unknown;
  try {
    if (typeof raw !== 'string')
      return { status: 'rejected', reason: 'invalid_json' };
    value = JSON.parse(raw);
  } catch {
    return { status: 'rejected', reason: 'invalid_json' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { status: 'rejected', reason: 'invalid_selection' };
  const result = value as Record<string, unknown>;
  if (
    typeof result.passageId !== 'number' ||
    !Number.isInteger(result.passageId)
  )
    return { status: 'rejected', reason: 'invalid_selection' };
  const candidate = prepared.candidates.find(
    (item) => item.id === result.passageId,
  );
  if (!candidate) return { status: 'rejected', reason: 'unknown_candidate' };
  if (Object.keys(result).length !== 2 || typeof result.summary !== 'string')
    return { status: 'rejected', reason: 'invalid_selection' };
  if (!acceptsDraft(candidate.text, result.summary))
    return {
      status: 'rejected',
      reason: 'invalid_draft',
      sourceId: candidate.id,
    };
  return {
    status: 'accepted',
    summary: result.summary,
    sourceId: candidate.id,
  };
}

/** Bind the retry schema and evidence to the same approved passage. */
export function prepareAiSummaryRetry(
  prepared: PreparedAiSummary,
  sourceId?: number,
): PreparedAiSummary {
  const candidate =
    prepared.candidates.find((c) => c.id === sourceId) ??
    prepared.candidates[0];
  const sentence = retrySentence(candidate.text);
  const candidates = [candidate];
  const prompt =
    '[재작성] 목적이나 기대효과를 빼고 실제 변경과 조건을 원문의 용어로 작성합니다.\n' +
    buildAiSummaryPrompt('', candidates);
  const schema = summarySchema(candidates);
  if (!sentence || !/^[가-힣A-Za-z0-9 .,ㆍ·%「」()“”‘’∼]+$/.test(sentence))
    return { candidates, prompt, schema };
  const pattern = sentence
    .split(' ')
    .map((word, i) => {
      const literal = (i ? ' ' : '') + word.replace(/[.()]/g, '[$&]');
      return i &&
        /^(?:보다|더욱|명확히|구체적으로|체계적으로|효율적으로)$/.test(word)
        ? '(' + literal + ')?'
        : literal;
    })
    .join('');
  return {
    candidates,
    prompt,
    schema: summarySchema(candidates, '^' + pattern + '$'),
  };
}

function summarySchema(
  candidates: readonly AiSummarySourceCandidate[],
  pattern?: string,
) {
  return {
    type: 'object',
    properties: {
      passageId: { type: 'integer', enum: candidates.map((c) => c.id) },
      summary: pattern
        ? { type: 'string', pattern }
        : { type: 'string', maxLength: SUMMARY_LIMIT },
    },
    required: ['passageId', 'summary'],
    additionalProperties: false,
  };
}
