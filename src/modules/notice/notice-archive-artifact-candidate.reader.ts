import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  And,
  IsNull,
  LessThan,
  MoreThanOrEqual,
  Raw,
  type Repository,
} from 'typeorm';
import { APP_CONSTANTS } from '../../config/app.config';
import { type ChangeTrackingService } from '../change-tracking/change-tracking.service';
import {
  NoticeArchive,
  NOTICE_LIFECYCLE_STATUS,
} from './notice-archive.entity';

/** Bounded rotating scans keep excluded or repeatedly failing heads from starving older artifacts. */
export class NoticeArchiveArtifactCandidateReader {
  private readonly cursors: Record<'pal' | 'nsm', number | null> = {
    pal: null,
    nsm: null,
  };
  constructor(
    private readonly archiveRepository: Repository<NoticeArchive>,
    private readonly changeTrackingService: ChangeTrackingService,
  ) {}

  async getMissingSnapshotArtifacts(
    limit: number,
    nsmLimit = limit,
  ): Promise<{
    pal: Array<{ num: number; assemblyLink: string }>;
    nsm: Array<{ num: number }>;
  }> {
    if (limit <= 0) return { pal: [], nsm: [] };
    const [pal, nsm] = await Promise.all([
      this.scan('pal', limit),
      this.scan('nsm', Math.min(limit, nsmLimit)),
    ]);
    return {
      pal: pal.map((row) => ({
        num: row.noticeNum,
        assemblyLink: row.assemblyLink,
      })),
      nsm: nsm.map((row) => ({ num: row.noticeNum })),
    };
  }

  private async scan(
    source: 'pal' | 'nsm',
    limit: number,
  ): Promise<NoticeArchive[]> {
    if (limit <= 0) return [];
    const result: NoticeArchive[] = [];
    const scanBudget = Math.max(100, limit);
    let scanned = 0;
    while (scanned < scanBudget) {
      const take = Math.min(100, Math.max(20, limit), scanBudget - scanned);
      const cursor = this.cursors[source];
      const floor = MoreThanOrEqual(
        APP_CONSTANTS.ARCHIVE_SYNC.BACKFILL_MIN_NOTICE_NUM,
      );
      const rows = await this.archiveRepository.find({
        select:
          source === 'pal'
            ? { noticeNum: true, assemblyLink: true }
            : { noticeNum: true },
        where: {
          noticeNum: cursor === null ? floor : And(floor, LessThan(cursor)),
          sourceHtml: IsNull(),
          contentId:
            source === 'pal'
              ? Raw((alias) => `${alias} IS NOT NULL`)
              : IsNull(),
          lifecycleStatus: NOTICE_LIFECYCLE_STATUS.ACTIVE,
        },
        order: { noticeNum: 'DESC' },
        take,
      });
      const contentIds =
        source === 'nsm' && rows.length > 0
          ? await this.changeTrackingService.getLatestFieldValues(
              rows.map((row) => row.noticeNum),
              'contentId',
            )
          : new Map<number, string | null>();
      for (const row of rows) {
        this.cursors[source] = row.noticeNum;
        scanned++;
        const eligible =
          source === 'pal'
            ? Boolean(row.assemblyLink?.trim())
            : !contentIds.get(row.noticeNum)?.trim();
        if (eligible) result.push(row);
        if (result.length >= limit) return result;
      }
      if (rows.length < take) {
        // Restart from the newest row on the next run; never loop around within this run.
        this.cursors[source] = null;
        break;
      }
      if (scanned < scanBudget) await yieldToEventLoop();
    }
    return result;
  }
}
