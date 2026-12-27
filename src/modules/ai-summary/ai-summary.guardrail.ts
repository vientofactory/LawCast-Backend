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
      reason: 'invalid_json' | 'invalid_selection' | 'unknown_candidate';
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
      schema: {
        type: 'object',
        properties: {
          passageId: {
            type: 'integer',
            enum: candidates.map((candidate) => candidate.id),
          },
        },
        required: ['passageId'],
        additionalProperties: false,
      },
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
    Object.keys(result).length !== 1 ||
    typeof result.passageId !== 'number' ||
    !Number.isInteger(result.passageId)
  )
    return { status: 'rejected', reason: 'invalid_selection' };
  const candidate = prepared.candidates.find(
    (item) => item.id === result.passageId,
  );
  return candidate
    ? { status: 'accepted', summary: candidate.text, sourceId: candidate.id }
    : { status: 'rejected', reason: 'unknown_candidate' };
}

export function buildAiSummaryRetryPrompt(prepared: PreparedAiSummary): string {
  return `${prepared.prompt}\n\n[재선택]\n후보 목록에 실제로 있는 id 하나만 선택하여 passageId로 출력합니다. 문장을 작성하지 않습니다.`;
}
