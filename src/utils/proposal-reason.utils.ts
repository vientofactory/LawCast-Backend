export function canonicalizeProposalReason(
  value: string | null | undefined,
): string | null {
  const normalized = value
    ?.replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .replace(/[\u200b\u2060]/gu, '')
        .replace(/\s+/gu, ' ')
        .trim(),
    )
    .join('\n')
    .trim();

  return normalized && normalized.length > 0 ? normalized : null;
}

export function canonicalizeProposalReasonForComparison(
  value: string | null | undefined,
): string | null {
  return canonicalizeProposalReason(value)?.replace(/\s+/gu, ' ') ?? null;
}

// The write gate must never participate in replay of an existing event.
export function reasonWriteVersion(): 2 | 3 {
  return process.env.PROPOSAL_REASON_CANON_VERSION === '3' ? 3 : 2;
}

function standaloneBody(value: string | null | undefined): string | null {
  const heading = '제안이유 및 주요내용';
  const text = canonicalizeProposalReason(value);
  if (!text?.startsWith(heading + '\n')) return null;
  const body = text.slice(heading.length).trimStart();
  return body && !body.startsWith(heading) ? body : null;
}

// A space after a flattened prefix is not evidence of a heading boundary.
export function sameProposalReason(
  left: string | null | undefined,
  right: string | null | undefined,
  version: number,
): boolean {
  const a = canonicalizeProposalReasonForComparison(left);
  const b = canonicalizeProposalReasonForComparison(right);
  if (a === b) return true;
  if (version !== 3 || !a || !b) return false;
  return (
    canonicalizeProposalReasonForComparison(standaloneBody(left)) === b ||
    canonicalizeProposalReasonForComparison(standaloneBody(right)) === a
  );
}

export function nonemptyReason(
  value: string | null | undefined,
): string | null {
  return canonicalizeProposalReason(value) ? value : null;
}
