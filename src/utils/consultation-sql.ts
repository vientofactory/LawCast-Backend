import { classifyConsultation } from './consultation-kind';

/** Register on each SQLite connection; the explicit KST date keeps the function deterministic. */
export function prepareConsultationDatabase(db: {
  function(
    name: string,
    options: { deterministic: boolean },
    fn: (...args: any[]) => string,
  ): unknown;
}): void {
  db.function(
    'notice_consultation_kind',
    { deterministic: true },
    (
      contentId: string | null,
      link: string,
      isDone: number,
      noticePeriod: string | null,
      today: string,
    ) =>
      classifyConsultation(
        { contentId, link, isDone: isDone === 1, noticePeriod },
        today,
      ),
  );
}

/** A JSON wrapper distinguishes an explicit null update from an absent update. */
function currentField(field: string, fallback: string): string {
  return `json_extract(COALESCE((
    SELECT json_object('value', detail.after_value)
    FROM notice_change_events event CROSS JOIN notice_change_details detail
    WHERE event.notice_num = archive.noticeNum AND detail.event_id = event.id
      AND detail.field_path IN (${field})
    ORDER BY event.event_height DESC, detail.id DESC LIMIT 1
  ), json_object('value', ${fallback})), '$.value')`;
}

export function consultationKindSql(): string {
  // SQLite evaluates function arguments eagerly. CASE must guard the history
  // reads too, not just the classifier body, for persisted completed notices.
  return `CASE WHEN EXISTS (
    SELECT 1 FROM notice_archive_snapshot_states summary
    WHERE summary.notice_num = archive.noticeNum AND summary.is_done = 1
  ) THEN 'ended' ELSE notice_consultation_kind(
    ${currentField("'contentId'", 'archive.contentId')},
    archive.assemblyLink,
    0,
    ${currentField("'noticePeriod'", 'archive.contentNoticePeriod')},
    :consultationToday) END`;
}
