/** Calendar evidence takes precedence over a missing PAL identifier. */
export interface ConsultationInput {
  contentId?: string | null;
  link?: string;
  isDone?: boolean | null;
  noticePeriod?: string | null;
}

export const CONSULTATION_KINDS = [
  'pre_notice',
  'open',
  'ended',
  'scheduled',
  'unknown',
] as const;
export type ConsultationKind = (typeof CONSULTATION_KINDS)[number];

export function parseConsultationKind(
  value: string | null | undefined,
): ConsultationKind | undefined {
  return CONSULTATION_KINDS.find((kind) => kind === value);
}

export function getConsultationToday(): string {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function periodDates(period: string | null | undefined): string[] {
  const dates = [
    ...(period || '').matchAll(/(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/g),
  ].map(
    (match) =>
      `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`,
  );
  return dates.every((date) => {
    const parsed = new Date(`${date}T00:00:00Z`);
    return (
      Number.isFinite(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === date
    );
  })
    ? dates
    : [];
}

export function classifyConsultation(
  notice: ConsultationInput,
  today = getConsultationToday(),
): ConsultationKind {
  if (notice.isDone === true) return 'ended';
  const dates = periodDates(notice.noticePeriod);
  const end = dates.at(-1);
  if (dates.length >= 2 && dates[0] > end!) return 'unknown';
  if (end && end < today) return 'ended';
  if (dates.length >= 2 && dates[0] > today) return 'scheduled';
  if (end) return 'open';

  let hasTarget = Boolean(notice.contentId?.trim());
  if (notice.contentId === undefined && notice.link) {
    try {
      const url = new URL(notice.link);
      hasTarget =
        url.hostname === 'pal.assembly.go.kr' &&
        Boolean(url.searchParams.get('lgsltPaId')?.trim());
    } catch {
      // An invalid URL does not establish an opinion target.
    }
  }
  if (hasTarget) return notice.isDone === false ? 'open' : 'unknown';
  // Missing or malformed evidence must not assert that consultation never occurred.
  return notice.contentId !== undefined &&
    notice.isDone === false &&
    !notice.noticePeriod?.trim()
    ? 'pre_notice'
    : 'unknown';
}
