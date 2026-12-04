import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { In, MoreThanOrEqual, type Repository } from 'typeorm';
import {
  type AISummaryStatus,
  type CachedNotice,
} from '../../types/cache.types';
import { APP_CONSTANTS } from '../../config/app.config';
import { type ChangeTrackingService } from '../change-tracking/change-tracking.service';
import {
  NoticeArchive,
  NOTICE_LIFECYCLE_STATUS,
} from './notice-archive.entity';
import { NoticeArchiveSnapshotState } from './notice-archive-summary-state.entity';
import { mapArchiveEntityToCachedNotice } from './notice-archive.helpers';

/** Reads summary candidates without writing snapshots, state, or change events. */
export class NoticeArchiveSummaryBackfillReader {
  constructor(
    private readonly archiveRepository: Repository<NoticeArchive>,
    private readonly summaryStateRepository:
      Repository<NoticeArchiveSnapshotState> | undefined,
    private readonly changeTrackingService: ChangeTrackingService | undefined,
    private readonly logger: { warn(message: string): void },
  ) {}

  /**
   * Collects up to `take` backfill candidates whose `aiSummaryStatus` is
   * `status`, walking the result set with a cursor.
   *
   * The cursor advances over the **summary-state** rows (the source of truth
   * for `aiSummaryStatus`), never over the hydrated rows. A hydrated page is
   * legitimately shorter than its cursor page, because rows whose archive is
   * missing or no longer `active` (`source_deleted`/`renumbered`) are dropped
   * from the join. Reading that shorter array as end-of-data stopped the
   * `not_supported` recovery scan for good at the first inactive row and
   * starved every later candidate - see
   * `agent_memories/38-summary-backfill-recovery-wedge/`.
   *
   * The cursor advances by exactly one page per iteration, so callers keep
   * their `skip += batchSize` contract and a short return still means the
   * cursor source is exhausted.
   */
  async collectCandidates(
    status: AISummaryStatus,
    skip: number,
    take: number,
  ): Promise<CachedNotice[]> {
    const pageSize = Math.max(take, 1);
    const candidates: CachedNotice[] = [];
    let cursor = Math.max(skip, 0);

    for (;;) {
      const page = await this.readCursorPage(status, cursor, pageSize);

      if (page.rows.length > 0) {
        candidates.push(
          ...(await this.resolveSummaryBackfillCandidates(page.rows)),
        );
      }

      if (candidates.length >= pageSize || page.cursorCount < pageSize) {
        break;
      }

      cursor += pageSize;
      await yieldToEventLoop();
    }

    return candidates.slice(0, pageSize);
  }

  /**
   * Reads one cursor page of summary-backfill rows.
   *
   * `cursorCount` is how many rows the cursor source returned (the
   * summary-state table, or the archive table when no state repository is
   * wired) and is the only value a caller may compare against the page size to
   * detect the end of the scan. `rows` is the hydrated subset that still has
   * an `active` archive row, so it can be shorter than `cursorCount`.
   *
   * The scan starts at the current Assembly (`BACKFILL_MIN_NOTICE_NUM`): bills
   * archived from earlier Assemblies are historical records whose sources
   * publish no detail page, so a summary pass over them can only re-derive
   * `not_supported`. They are the lowest notice numbers in the table, which put
   * them at the head of every page and spent each pass re-confirming what they
   * already hold.
   */
  async readCursorPage(
    status: AISummaryStatus,
    cursor: number,
    take: number,
  ): Promise<{ cursorCount: number; rows: CachedNotice[] }> {
    if (!this.summaryStateRepository) {
      const rows = await this.archiveRepository.find({
        where: {
          aiSummaryStatus: status,
          noticeNum: MoreThanOrEqual(
            APP_CONSTANTS.ARCHIVE_SYNC.BACKFILL_MIN_NOTICE_NUM,
          ),
        },
        select: {
          noticeNum: true,
          subject: true,
          proposerCategory: true,
          committee: true,
          assemblyLink: true,
          contentId: true,
          proposalReason: true,
          attachmentPdfFile: true,
          attachmentHwpFile: true,
          aiSummary: true,
          aiSummaryStatus: true,
        },
        order: { noticeNum: 'ASC' },
        skip: cursor,
        take,
      });

      return {
        cursorCount: rows.length,
        rows: rows.map((row) => mapArchiveEntityToCachedNotice(row, status)),
      };
    }

    const summaryRows = await this.summaryStateRepository.find({
      where: {
        aiSummaryStatus: status,
        noticeNum: MoreThanOrEqual(
          APP_CONSTANTS.ARCHIVE_SYNC.BACKFILL_MIN_NOTICE_NUM,
        ),
      },
      select: {
        noticeNum: true,
        aiSummary: true,
        aiSummaryStatus: true,
      },
      order: {
        noticeNum: 'ASC',
      },
      skip: cursor,
      take,
    });

    const noticeNums = summaryRows.map((row) => row.noticeNum);
    if (noticeNums.length === 0) {
      return { cursorCount: 0, rows: [] };
    }

    // A lifecycle predicate makes SQLite scan all active archives for a tiny ID page.
    // Hydrate by the unique notice-number index, then preserve the same active-only join.
    const archives = await this.archiveRepository.find({
      where: {
        noticeNum: In(noticeNums),
      },
      select: {
        noticeNum: true,
        lifecycleStatus: true,
        subject: true,
        proposerCategory: true,
        committee: true,
        assemblyLink: true,
        contentId: true,
        proposalReason: true,
        attachmentPdfFile: true,
        attachmentHwpFile: true,
      },
    });

    const archiveByNoticeNum = new Map(
      archives
        .filter(
          (archive) =>
            archive.lifecycleStatus === NOTICE_LIFECYCLE_STATUS.ACTIVE,
        )
        .map((archive) => [archive.noticeNum, archive] as const),
    );

    const rows = summaryRows
      .map((summary) => {
        const archive = archiveByNoticeNum.get(summary.noticeNum);
        if (!archive) {
          return null;
        }

        return mapArchiveEntityToCachedNotice(
          {
            noticeNum: archive.noticeNum,
            subject: archive.subject,
            proposerCategory: archive.proposerCategory,
            committee: archive.committee,
            assemblyLink: archive.assemblyLink,
            contentId: archive.contentId,
            proposalReason: archive.proposalReason ?? '',
            attachmentPdfFile: archive.attachmentPdfFile ?? '',
            attachmentHwpFile: archive.attachmentHwpFile ?? '',
            aiSummary: summary.aiSummary,
            aiSummaryStatus: summary.aiSummaryStatus as AISummaryStatus,
          },
          status,
        );
      })
      .filter((row): row is CachedNotice => row !== null);

    return { cursorCount: summaryRows.length, rows };
  }

  private async resolveSummaryBackfillCandidates(
    rows: CachedNotice[],
  ): Promise<CachedNotice[]> {
    const passthroughRows: CachedNotice[] = [];
    const needChainReasonRows: CachedNotice[] = [];

    for (const row of rows) {
      const snapshotProposalReason = row.proposalReason?.trim() || null;
      if (row.contentId || snapshotProposalReason) {
        passthroughRows.push({
          ...row,
          proposalReason: snapshotProposalReason,
        });
        continue;
      }

      needChainReasonRows.push(row);
    }

    if (needChainReasonRows.length === 0) {
      return passthroughRows;
    }

    const latestProposalReasons = await this.getLatestProposalReasonsForNotices(
      needChainReasonRows.map((row) => row.num),
    );

    const resolvedFromChain: CachedNotice[] = [];
    const unresolvedRows: CachedNotice[] = [];
    for (const row of needChainReasonRows) {
      const latestProposalReason = latestProposalReasons.get(row.num) ?? null;
      if (!latestProposalReason) {
        // Keep unresolved NSM rows in the candidate set so the backfill worker
        // can transition them to UNAVAILABLE instead of starving staging.
        unresolvedRows.push({
          ...row,
          proposalReason: null,
        });
        continue;
      }

      resolvedFromChain.push({
        ...row,
        proposalReason: latestProposalReason,
      });
    }

    return [...passthroughRows, ...resolvedFromChain, ...unresolvedRows];
  }

  private async getLatestProposalReasonsForNotices(
    noticeNums: number[],
  ): Promise<Map<number, string | null>> {
    const uniqueNums = Array.from(new Set(noticeNums));
    const result = new Map<number, string | null>();

    for (const noticeNum of uniqueNums) {
      result.set(noticeNum, null);
    }

    if (uniqueNums.length === 0 || !this.changeTrackingService) {
      return result;
    }

    const svcCompat = this.changeTrackingService as {
      getLatestFieldValues?: (
        nums: number[],
        fieldPath: string,
      ) => Promise<Map<number, string | null>>;
      getLatestFieldValue: (
        num: number,
        fieldPath: string,
      ) => Promise<string | null>;
    };

    if (svcCompat.getLatestFieldValues) {
      try {
        return await svcCompat.getLatestFieldValues(
          uniqueNums,
          'proposalReason',
        );
      } catch (error) {
        this.logger.warn(
          `Failed to load batched proposalReason values from change chain: ${(error as Error).message}`,
        );
      }
    }

    await Promise.all(
      uniqueNums.map(async (noticeNum) => {
        try {
          result.set(
            noticeNum,
            await svcCompat.getLatestFieldValue(noticeNum, 'proposalReason'),
          );
        } catch (error) {
          this.logger.warn(
            `Failed to load latest proposalReason from change chain for notice ${noticeNum}: ${(error as Error).message}`,
          );
        }
      }),
    );

    return result;
  }
}
