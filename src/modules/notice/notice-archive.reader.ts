import { BadRequestException, NotFoundException } from '@nestjs/common';
import { In, type Repository, type SelectQueryBuilder } from 'typeorm';
import { type CachedNotice } from '../../types/cache.types';
import { type ConsultationKind } from '../../utils/consultation-kind';
import { canonicalizeProposalReason } from '../../utils/proposal-reason.utils';
import { type ChangeTrackingService } from '../change-tracking/change-tracking.service';
import { DEFAULT_TRACKED_FIELDS } from '../change-tracking/change-tracking-diff.utils';
import { NoticeChangeSource } from '../change-tracking/notice-change-source.enum';
import {
  NoticeArchive,
  NOTICE_LIFECYCLE_STATUS,
} from './notice-archive.entity';
import { type NoticeArchiveSnapshotState } from './notice-archive-summary-state.entity';
import {
  NOTICE_ITEM_SELECT,
  mapArchiveEntityToNoticeItem,
  normalizeSortOrder,
} from './notice-archive.helpers';
import {
  legalLookupPrefix,
  selectLegalIdentities,
} from './utils/legal-search-identity.util';
import { applyArchiveSearchFilters } from './notice-archive-search-filters';
import { type NoticeArchiveArtifactSupport } from './utils/notice-archive-artifact-support';
import { getSummaryStateByNoticeNums } from './utils/notice-archive-maintenance-support';
import {
  type ArchiveListQuery,
  type ArchiveOffsetQuery,
  type ArchiveNoticeItem,
  type ArchiveDetailResult,
} from './notice-archive.service';

/** Owns archive response projections; lifecycle and immutable writes stay in the archive service. */
export class NoticeArchiveReader {
  private readonly revisionTrackedFieldPaths = [
    ...DEFAULT_TRACKED_FIELDS,
    // Accept legacy/alias field keys emitted across NSM -> PAL transition paths.
    'contentBillNumber',
    'contentProposer',
    'contentProposalDate',
    'contentReferralDate',
    'contentNoticePeriod',
    'contentProposalSession',
  ] as const;

  /**
   * Chain-head fields the default detail response overlays on top of the
   * immutable snapshot, beyond the list-item subset applied by
   * `applyCurrentOverlayFromDiffchain`.
   *
   * The revision-aware path (`applyRevisionOverlay`) serves every tracked
   * field at `?rev=headRev`, but the default response carried only the
   * list-item subset - so a repair that filled the bill number, proposer,
   * proposal date or proposal session stayed invisible in the UI while
   * `revision.resolvedRev` already pointed at the chain head. `isDone` is
   * deliberately absent: it lives in the summary-state table, mirroring the
   * excluded field of the revision-aware path.
   */
  private readonly detailChainHeadFieldPaths = [
    'billNumber',
    'contentBillNumber',
    'proposer',
    'contentProposer',
    'proposalDate',
    'contentProposalDate',
    'contentCommittee',
    'referralDate',
    'contentReferralDate',
    'noticePeriod',
    'contentNoticePeriod',
    'proposalSession',
    'contentProposalSession',
  ] as const;

  constructor(
    private readonly archiveRepository: Repository<NoticeArchive>,
    private readonly summaryStateRepository:
      Repository<NoticeArchiveSnapshotState> | undefined,
    private readonly changeTrackingService: ChangeTrackingService | undefined,
    private readonly artifactSupport: NoticeArchiveArtifactSupport,
    private readonly logger: { warn(message: string): void },
  ) {}

  private normalizeStableId(value: string | null | undefined): string | null {
    const normalized = value?.trim();
    return normalized && normalized.length > 0 ? normalized : null;
  }

  private getSummaryStateByNoticeNums(nums: number[]) {
    return getSummaryStateByNoticeNums(
      {
        archiveRepository: this.archiveRepository,
        summaryStateRepository: this.summaryStateRepository,
        changeTrackingService: this.changeTrackingService,
        artifactSupport: this.artifactSupport,
        logger: this.logger,
      },
      nums,
    );
  }

  private async queryArchiveNoticeNumsByIsDoneFilter(params: {
    isDone: boolean;
    consultationStatus?: ConsultationKind;
    search?: string;
    proposer?: string;
    startDate?: Date;
    endDate?: Date;
    sortOrder: 'asc' | 'desc';
    skip: number;
    take: number;
    knownTotal?: number;
  }): Promise<{ total: number; noticeNums: number[] }> {
    if (!this.summaryStateRepository) {
      return { total: 0, noticeNums: [] };
    }

    const baseQb = this.archiveRepository.createQueryBuilder('archive').where(
      `EXISTS (
          SELECT 1
          FROM notice_archive_snapshot_states summary
          WHERE summary.notice_num = archive.noticeNum
            AND summary.is_done = :isDone
        )`,
      {
        isDone: params.isDone ? 1 : 0,
      },
    );

    applyArchiveSearchFilters(baseQb, params);

    const hasArchiveFilters = Boolean(
      params.search?.trim() ||
      params.proposer?.trim() ||
      params.startDate ||
      params.endDate ||
      params.consultationStatus,
    );
    const total =
      params.knownTotal !== undefined
        ? params.knownTotal
        : hasArchiveFilters
          ? await baseQb.clone().getCount()
          : await this.summaryStateRepository.count({
              where: { isDone: params.isDone },
            });
    if (params.take <= 0) {
      return { total, noticeNums: [] };
    }

    const rows = await baseQb
      .clone()
      .select('archive.noticeNum', 'noticeNum')
      .orderBy('archive.noticeNum', params.sortOrder === 'asc' ? 'ASC' : 'DESC')
      .offset(params.skip)
      .limit(params.take)
      .getRawMany<{ noticeNum: number }>();

    return {
      total,
      noticeNums: rows.map((row) => Number(row.noticeNum)),
    };
  }

  private createArchiveNoticeItemQueryBuilder(
    alias = 'archive',
  ): SelectQueryBuilder<NoticeArchive> {
    return this.archiveRepository
      .createQueryBuilder(alias)
      .select([
        `${alias}.noticeNum`,
        `${alias}.subject`,
        `${alias}.proposerCategory`,
        `${alias}.committee`,
        `${alias}.assemblyLink`,
        `${alias}.contentId`,
        `${alias}.contentNoticePeriod`,
        `${alias}.attachmentPdfFile`,
        `${alias}.attachmentHwpFile`,
        `${alias}.lifecycleStatus`,
        `${alias}.sourceDeletedAt`,
        `${alias}.archiveStartedAt`,
      ]);
  }

  async applyCurrentOverlayFromDiffchain(
    rows: Array<NoticeArchive | CachedNotice>,
    includeProposalReason = true,
    preloadedFields?: Map<number, Map<string, string | null>>,
  ): Promise<void> {
    if (!this.changeTrackingService || rows.length === 0) {
      return;
    }

    const noticeNums = rows
      .map((row) => ('noticeNum' in row ? row.noticeNum : row.num))
      .filter((num) => Number.isInteger(num) && num > 0);

    if (noticeNums.length === 0) {
      return;
    }

    const latestByNoticeNum =
      preloadedFields ??
      (await this.changeTrackingService.getLatestFieldValuesForFields(
        noticeNums,
        [
          'subject',
          'proposerCategory',
          'committee',
          'contentId',
          'noticePeriod',
          ...(includeProposalReason ? ['proposalReason'] : []),
          'lifecycleStatus',
          'sourceDeletedAt',
        ],
      ));

    for (const row of rows) {
      const noticeNum = 'noticeNum' in row ? row.noticeNum : row.num;
      const fields = latestByNoticeNum.get(noticeNum);
      if (!fields) continue;

      const setRequiredText = (
        fieldPath: 'subject' | 'proposerCategory' | 'committee',
      ) => {
        if (!fields.has(fieldPath)) return;
        const value = fields.get(fieldPath)?.trim();
        if (value) row[fieldPath] = value;
      };
      setRequiredText('subject');
      setRequiredText('proposerCategory');
      setRequiredText('committee');

      if (fields.has('contentId')) {
        row.contentId = this.normalizeStableId(fields.get('contentId'));
      }
      if (fields.has('noticePeriod')) {
        const period = fields.get('noticePeriod') ?? null;
        if ('noticeNum' in row) row.contentNoticePeriod = period;
        else row.noticePeriod = period;
      }
      if (fields.has('proposalReason')) {
        const proposalReason = canonicalizeProposalReason(
          fields.get('proposalReason'),
        );
        row.proposalReason =
          'noticeNum' in row ? (proposalReason ?? '') : proposalReason;
      }

      const latestLifecycleStatus = fields.get('lifecycleStatus') ?? null;
      if (
        'lifecycleStatus' in row &&
        (latestLifecycleStatus === NOTICE_LIFECYCLE_STATUS.ACTIVE ||
          latestLifecycleStatus === NOTICE_LIFECYCLE_STATUS.SOURCE_DELETED ||
          latestLifecycleStatus === NOTICE_LIFECYCLE_STATUS.RENUMBERED)
      ) {
        row.lifecycleStatus = latestLifecycleStatus;
      }

      const latestSourceDeletedAt = fields.get('sourceDeletedAt') ?? null;
      if ('sourceDeletedAt' in row && latestSourceDeletedAt) {
        const parsed = new Date(latestSourceDeletedAt);
        if (!Number.isNaN(parsed.getTime())) {
          row.sourceDeletedAt = parsed;
        }
      }
    }
  }

  private async enrichListRows(rows: NoticeArchive[]): Promise<void> {
    if (this.summaryStateRepository && rows.length > 0) {
      const states = await this.getSummaryStateByNoticeNums(
        rows.map((row) => row.noticeNum),
      );
      for (const row of rows) {
        const state = states.get(row.noticeNum);
        if (!state) continue;
        row.isDone = state.isDone;
        row.aiSummary = state.aiSummary;
        row.aiSummaryStatus = state.aiSummaryStatus;
      }
    }
    // List DTOs never expose proposal bodies, including the visible ranked page.
    await this.applyCurrentOverlayFromDiffchain(rows, false);
  }

  async getArchiveNotices(query: ArchiveListQuery): Promise<{
    items: ArchiveNoticeItem[];
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    search: string;
  }> {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(50, Math.max(1, query.limit || 10));
    const skip = (page - 1) * limit;
    const search = (query.search || '').trim();
    const sortOrder = normalizeSortOrder(query.sortOrder);

    let rows: NoticeArchive[] = [];
    let total: number;

    if (query.isDone !== undefined && this.summaryStateRepository) {
      const paged = await this.queryArchiveNoticeNumsByIsDoneFilter({
        isDone: query.isDone,
        consultationStatus: query.consultationStatus,
        search,
        proposer: query.proposer,
        startDate: query.startDate,
        endDate: query.endDate,
        sortOrder,
        skip,
        take: limit,
      });
      total = paged.total;

      if (paged.noticeNums.length > 0) {
        const fetched = await this.archiveRepository.find({
          where: { noticeNum: In(paged.noticeNums) },
          select: NOTICE_ITEM_SELECT,
        });
        const rank = new Map(
          paged.noticeNums.map((num, idx) => [num, idx] as const),
        );
        rows = fetched.sort(
          (a, b) => (rank.get(a.noticeNum) ?? 0) - (rank.get(b.noticeNum) ?? 0),
        );
      }
    } else {
      const baseQb = this.createArchiveNoticeItemQueryBuilder('archive');
      applyArchiveSearchFilters(baseQb, {
        search,
        consultationStatus: query.consultationStatus,
        proposer: query.proposer,
        startDate: query.startDate,
        endDate: query.endDate,
      });

      const [fetchedRows, fetchedTotal] = await baseQb
        .clone()
        .orderBy('archive.noticeNum', sortOrder === 'asc' ? 'ASC' : 'DESC')
        .offset(skip)
        .limit(limit)
        .getManyAndCount();

      rows = fetchedRows;
      total = fetchedTotal;
    }

    await this.enrichListRows(rows);

    return {
      items: rows.map((row) => mapArchiveEntityToNoticeItem(row)),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      search,
    };
  }

  async listArchiveNotices(search?: string): Promise<ArchiveNoticeItem[]> {
    const normalizedSearch = (search || '').trim();
    const qb = this.createArchiveNoticeItemQueryBuilder('archive');
    applyArchiveSearchFilters(qb, {
      search: normalizedSearch,
    });
    const rows = await qb
      .orderBy('archive.archiveStartedAt', 'DESC')
      .addOrderBy('archive.noticeNum', 'DESC')
      .getMany();

    await this.enrichListRows(rows);

    return rows.map((row) => mapArchiveEntityToNoticeItem(row));
  }

  async findLegalIdentityCandidates(params: {
    query: string;
    limit: number;
    proposer?: string;
    startDate?: Date;
    endDate?: Date;
    isDone?: boolean;
    consultationStatus?: ConsultationKind;
  }): Promise<ReturnType<typeof selectLegalIdentities>> {
    const prefix = legalLookupPrefix(params.query);
    if (!prefix) return { noticeNums: [] };
    const qb = this.archiveRepository
      .createQueryBuilder('archive')
      .select('archive.noticeNum', 'noticeNum')
      .addSelect('archive.subject', 'subject')
      .where('archive.subject >= :prefix AND archive.subject < :upper', {
        prefix,
        upper: String.fromCodePoint(prefix.codePointAt(0)! + 1),
      })
      .orderBy('archive.noticeNum', 'DESC');
    applyArchiveSearchFilters(qb, params);
    this.applyRankedArchiveIsDoneFilter(qb, params.isDone);
    const rows = await qb.getRawMany<{ noticeNum: number; subject: string }>();
    return selectLegalIdentities(params.query, rows, params.limit);
  }

  private applyRankedArchiveIsDoneFilter(
    qb: SelectQueryBuilder<NoticeArchive>,
    isDone: boolean | undefined,
  ): void {
    if (isDone === undefined || !this.summaryStateRepository) return;
    qb.andWhere(
      `EXISTS (
          SELECT 1
          FROM notice_archive_snapshot_states summary
          WHERE summary.notice_num = archive.noticeNum
            AND summary.is_done = :isDone
        )`,
      { isDone: isDone ? 1 : 0 },
    );
  }

  /**
   * Fetch archive notices for a pre-ranked list of notice numbers, preserving
   * that rank order and applying the same archive filters (date range,
   * proposer, isDone) as the keyword search path. The semantic board mode uses
   * this to hydrate engine-ranked notice numbers into card rows without
   * letting `noticeNum` ordering overrule relevance.
   *
   * The bounded filtered set supplies total and deduplication metadata. Only
   * the visible slice needs summary state and current diffchain fields.
   */
  async getArchiveNoticesByRankedNums(params: {
    noticeNums: number[];
    proposer?: string;
    startDate?: Date;
    endDate?: Date;
    isDone?: boolean;
    consultationStatus?: ConsultationKind;
    offset: number;
    limit: number;
  }): Promise<{ items: ArchiveNoticeItem[]; matchingNoticeNums: number[] }> {
    const uniqueNums = Array.from(new Set(params.noticeNums)).filter(
      (num) => Number.isInteger(num) && num > 0,
    );

    if (uniqueNums.length === 0) {
      return { items: [], matchingNoticeNums: [] };
    }

    const qb = this.createArchiveNoticeItemQueryBuilder('archive');
    qb.andWhere('archive.noticeNum IN (:...rankedNoticeNums)', {
      rankedNoticeNums: uniqueNums,
    });

    this.applyRankedArchiveIsDoneFilter(qb, params.isDone);

    applyArchiveSearchFilters(qb, {
      proposer: params.proposer,
      consultationStatus: params.consultationStatus,
      startDate: params.startDate,
      endDate: params.endDate,
    });

    const rows = await qb.getMany();
    const rank = new Map(uniqueNums.map((num, idx) => [num, idx] as const));
    rows.sort(
      (a, b) => (rank.get(a.noticeNum) ?? 0) - (rank.get(b.noticeNum) ?? 0),
    );

    const matchingNoticeNums = rows.map((row) => row.noticeNum);
    const pageRows = rows.slice(params.offset, params.offset + params.limit);

    await this.enrichListRows(pageRows);

    const items = pageRows.map((row) => mapArchiveEntityToNoticeItem(row));
    return { items, matchingNoticeNums };
  }

  async getArchiveNoticesByNoticeNums(
    noticeNums: number[],
  ): Promise<ArchiveNoticeItem[]> {
    const uniqueNums = Array.from(new Set(noticeNums)).filter(
      (num) => Number.isInteger(num) && num > 0,
    );

    if (uniqueNums.length === 0) {
      return [];
    }

    const rows = await this.archiveRepository.find({
      where: { noticeNum: In(uniqueNums) },
      select: NOTICE_ITEM_SELECT,
    });

    if (rows.length === 0) {
      return [];
    }

    const rank = new Map(uniqueNums.map((num, idx) => [num, idx] as const));
    rows.sort(
      (a, b) => (rank.get(a.noticeNum) ?? 0) - (rank.get(b.noticeNum) ?? 0),
    );

    await this.enrichListRows(rows);

    return rows.map((row) => mapArchiveEntityToNoticeItem(row));
  }

  async getArchiveNoticesByOffset(query: ArchiveOffsetQuery): Promise<{
    items: ArchiveNoticeItem[];
    total: number;
    search: string;
  }> {
    const skip = Math.max(0, query.skip || 0);
    const take = Math.max(0, query.take || 0);
    const search = (query.search || '').trim();
    const sortOrder = normalizeSortOrder(query.sortOrder);
    const nonDoneBaseQb = this.createArchiveNoticeItemQueryBuilder('archive');
    applyArchiveSearchFilters(nonDoneBaseQb, {
      search,
      consultationStatus: query.consultationStatus,
      proposer: query.proposer,
      startDate: query.startDate,
      endDate: query.endDate,
    });

    let total: number;
    let rows: NoticeArchive[] = [];

    if (query.isDone !== undefined && this.summaryStateRepository) {
      // Select this filtered page exactly once, with or without a known count.
      const paged = await this.queryArchiveNoticeNumsByIsDoneFilter({
        isDone: query.isDone,
        consultationStatus: query.consultationStatus,
        search,
        proposer: query.proposer,
        startDate: query.startDate,
        endDate: query.endDate,
        sortOrder,
        skip,
        take,
        knownTotal: query.knownTotal,
      });
      total = paged.total;

      if (paged.noticeNums.length > 0) {
        const fetched = await this.archiveRepository.find({
          where: { noticeNum: In(paged.noticeNums) },
          select: NOTICE_ITEM_SELECT,
        });
        const rank = new Map(
          paged.noticeNums.map((num, idx) => [num, idx] as const),
        );
        rows = fetched.sort(
          (a, b) => (rank.get(a.noticeNum) ?? 0) - (rank.get(b.noticeNum) ?? 0),
        );
      }
    } else {
      total = query.knownTotal ?? (await nonDoneBaseQb.clone().getCount());
      if (take > 0) {
        rows = await nonDoneBaseQb
          .clone()
          .orderBy('archive.noticeNum', sortOrder === 'asc' ? 'ASC' : 'DESC')
          .offset(skip)
          .limit(take)
          .getMany();
      }
    }

    if (take === 0) {
      return { items: [], total, search };
    }

    await this.enrichListRows(rows);

    return {
      items: rows.map((row) => mapArchiveEntityToNoticeItem(row)),
      total,
      search,
    };
  }

  async getArchivedNoticeDetail(
    noticeNum: number,
  ): Promise<ArchiveDetailResult | null> {
    return this.artifactSupport.getArchivedNoticeDetail(noticeNum);
  }

  async getArchivedNoticeDetailWithRevision(
    noticeNum: number,
    revRaw?: string,
    options?: { includeTimeline?: boolean },
  ): Promise<{
    detail: ArchiveDetailResult;
    timeline: Awaited<
      ReturnType<ChangeTrackingService['getNoticeChangeTimeline']>
    >;
    revision: {
      requestedRev: number | null;
      resolvedRev: number | null;
      headRev: number | null;
      hasDiffchain: boolean;
      isHistorical: boolean;
      hasLegacyGenesisBoundary: boolean;
      legacyGenesisBoundaryAt: Date | null;
    };
  }> {
    const detail = await this.getArchivedNoticeDetail(noticeNum);
    if (!detail) {
      throw new NotFoundException(
        `의안번호 ${noticeNum}에 해당하는 아카이브 입법예고를 찾을 수 없습니다.`,
      );
    }

    const requestedRev = this.parseRevisionQuery(revRaw);
    const includeTimeline = options?.includeTimeline === true;

    if (!includeTimeline && requestedRev === null) {
      const metadata = this.changeTrackingService
        ? await this.changeTrackingService.getNoticeRevisionMetadata(noticeNum)
        : {
            headRev: null,
            hasLegacyGenesisBoundary: false,
            legacyGenesisBoundaryAt: null,
          };

      const resolvedRev = metadata.headRev;

      // Archive rows are immutable, so repairs (proposalReason backfill,
      // source_deleted detection, renumbering, ...) exist only as appended
      // diffchain events. Without this overlay the default detail response
      // would serve the stale snapshot column while list endpoints already
      // show the chain-head value.
      await this.applyCurrentOverlayToDetail(detail);

      return {
        detail,
        timeline: [],
        revision: {
          requestedRev: null,
          resolvedRev,
          headRev: metadata.headRev,
          hasDiffchain: metadata.headRev !== null,
          isHistorical: false,
          hasLegacyGenesisBoundary: metadata.hasLegacyGenesisBoundary,
          legacyGenesisBoundaryAt: metadata.legacyGenesisBoundaryAt,
        },
      };
    }

    const timeline = this.changeTrackingService
      ? await this.changeTrackingService.getCompleteNoticeChangeTimeline(
          noticeNum,
        )
      : [];

    const eventsAsc = [...timeline].sort(
      (a, b) => a.eventHeight - b.eventHeight,
    );
    const headRev =
      eventsAsc.length > 0 ? eventsAsc[eventsAsc.length - 1].eventHeight : null;

    if (requestedRev !== null && (headRev === null || requestedRev > headRev)) {
      throw new BadRequestException(
        `요청하신 리비전이 유효하지 않습니다. requested_rev=${requestedRev}, head_rev=${headRev ?? 0}`,
      );
    }

    const resolvedRev = requestedRev ?? headRev;
    const excludedOverlayFields =
      requestedRev === null ? new Set<string>(['isDone']) : undefined;
    const detailWithRevision = this.applyRevisionOverlay(
      detail,
      eventsAsc,
      resolvedRev,
      {
        excludedFieldPaths: excludedOverlayFields,
      },
    );
    const legacyGenesisEvent = eventsAsc.find(
      (event) => event.source === NoticeChangeSource.BOOTSTRAP_LEGACY_SEED,
    );

    return {
      detail: detailWithRevision,
      timeline,
      revision: {
        requestedRev,
        resolvedRev,
        headRev,
        hasDiffchain: headRev !== null,
        isHistorical:
          resolvedRev !== null && headRev !== null && resolvedRev < headRev,
        hasLegacyGenesisBoundary: Boolean(legacyGenesisEvent),
        legacyGenesisBoundaryAt: legacyGenesisEvent?.detectedAt ?? null,
      },
    };
  }

  private parseRevisionQuery(revRaw?: string): number | null {
    if (revRaw === undefined || revRaw === null || revRaw.trim() === '') {
      return null;
    }

    const parsed = Number.parseInt(revRaw, 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new BadRequestException('rev 파라미터는 1 이상의 정수여야 합니다.');
    }

    return parsed;
  }

  /**
   * Applies the diffchain head values to a detail payload.
   *
   * The revision-aware path gets chain values from `applyRevisionOverlay`,
   * but the default detail response (no `rev`, no timeline) skips it — this
   * helper gives it the same head overlay the list endpoints apply through
   * `applyCurrentOverlayFromDiffchain`, so a repair that only exists as an
   * appended event (e.g. the proposalReason backfill) is visible to the UI.
   *
   * The response advertises `revision.resolvedRev = headRev`, so the payload
   * must actually carry the head revision's values: after the list-item
   * subset above, every remaining tracked field is read from the chain head
   * and written through `applyTrackedValue` — the same writer
   * `applyRevisionOverlay` uses — so the default response matches
   * `?rev=headRev` instead of silently serving the previous revision.
   *
   * `isDone` is intentionally untouched: it lives in the summary-state table,
   * mirroring the excluded field of the revision-aware path.
   */
  private async applyCurrentOverlayToDetail(
    detail: ArchiveDetailResult,
  ): Promise<void> {
    if (!this.changeTrackingService) {
      return;
    }

    const overlayRow = {
      noticeNum: detail.notice.num,
      subject: detail.notice.subject,
      proposerCategory: detail.notice.proposerCategory,
      committee: detail.notice.committee,
      contentId: detail.notice.contentId,
      proposalReason: detail.originalContent.proposalReason,
      lifecycleStatus: detail.notice.lifecycleStatus,
      sourceDeletedAt: detail.notice.sourceDeletedAt,
    } as unknown as NoticeArchive;

    const latestByField =
      await this.changeTrackingService.getLatestFieldValuesForFields(
        [detail.notice.num],
        [
          'subject',
          'proposerCategory',
          'committee',
          'contentId',
          'proposalReason',
          'lifecycleStatus',
          'sourceDeletedAt',
          ...this.detailChainHeadFieldPaths,
        ],
      );
    await this.applyCurrentOverlayFromDiffchain(
      [overlayRow],
      true,
      latestByField,
    );

    detail.notice.subject = overlayRow.subject;
    detail.notice.proposerCategory = overlayRow.proposerCategory;
    detail.notice.committee = overlayRow.committee;
    detail.notice.contentId = overlayRow.contentId ?? null;
    detail.notice.lifecycleStatus = overlayRow.lifecycleStatus;
    detail.notice.sourceDeletedAt = overlayRow.sourceDeletedAt ?? null;
    detail.originalContent.contentId =
      overlayRow.contentId ?? detail.originalContent.contentId;
    detail.originalContent.proposalReason = overlayRow.proposalReason ?? '';

    const fields = latestByField.get(detail.notice.num);
    if (!fields) {
      return;
    }

    for (const fieldPath of this.detailChainHeadFieldPaths) {
      // A field with no diffchain record was never changed by a repair, so
      // the immutable snapshot value stays authoritative for it.
      if (!fields.has(fieldPath)) {
        continue;
      }

      this.applyTrackedValue(detail, fieldPath, fields.get(fieldPath) ?? null);
    }
  }

  private applyRevisionOverlay(
    base: ArchiveDetailResult,
    eventsAsc: Awaited<
      ReturnType<ChangeTrackingService['getNoticeChangeTimeline']>
    >,
    targetRev: number | null,
    options?: {
      excludedFieldPaths?: ReadonlySet<string>;
    },
  ): ArchiveDetailResult {
    const copied: ArchiveDetailResult = {
      ...base,
      notice: {
        ...base.notice,
        attachments: { ...base.notice.attachments },
      },
      originalContent: { ...base.originalContent },
      archiveMetadata: {
        ...base.archiveMetadata,
        integrity: { ...base.archiveMetadata.integrity },
        http: { ...base.archiveMetadata.http },
      },
      screenshotMeta: { ...base.screenshotMeta },
    };

    const timelineState = new Map<string, string | null>(
      this.revisionTrackedFieldPaths.map((fieldPath) => [fieldPath, null]),
    );
    const firstSeenEventHeight = new Map<string, number>();
    const excludedFieldPaths = options?.excludedFieldPaths;

    for (const event of eventsAsc) {
      for (const detail of event.details) {
        if (!timelineState.has(detail.fieldPath)) {
          continue;
        }

        if (excludedFieldPaths?.has(detail.fieldPath)) {
          continue;
        }

        if (!firstSeenEventHeight.has(detail.fieldPath)) {
          firstSeenEventHeight.set(detail.fieldPath, event.eventHeight);
        }

        if (targetRev === null || event.eventHeight <= targetRev) {
          timelineState.set(detail.fieldPath, detail.afterValue);
        }
      }

      if (targetRev !== null && event.eventHeight > targetRev) {
        break;
      }
    }

    for (const fieldPath of this.revisionTrackedFieldPaths) {
      if (excludedFieldPaths?.has(fieldPath)) {
        continue;
      }

      const seenAt = firstSeenEventHeight.get(fieldPath);

      // Legacy chains may not include some fields at all. Keep base values for
      // never-seen fields instead of forcing null.
      if (seenAt === undefined) {
        continue;
      }

      // If a field first appears after targetRev, it did not exist yet at that
      // historical point, so force it to null.
      if (targetRev !== null && targetRev < seenAt) {
        this.applyTrackedValue(copied, fieldPath, null);
        continue;
      }

      this.applyTrackedValue(
        copied,
        fieldPath,
        timelineState.get(fieldPath) ?? null,
      );
    }

    return copied;
  }

  private applyTrackedValue(
    detail: ArchiveDetailResult,
    fieldPath: string,
    value: string | null,
  ): void {
    const toStringOrNull = (raw: string | null): string | null => {
      if (raw === null) return null;
      const normalized = raw.trim();
      return normalized.length > 0 ? normalized : null;
    };

    const toBooleanOrNull = (raw: string | null): boolean | null => {
      const normalized = toStringOrNull(raw)?.toLowerCase();
      if (!normalized) return null;
      if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
      if (['false', '0', 'no', 'off'].includes(normalized)) return false;
      return null;
    };

    switch (fieldPath) {
      case 'num': {
        const parsed = value === null ? Number.NaN : Number.parseInt(value, 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          detail.notice.num = parsed;
        }
        return;
      }
      case 'subject':
        detail.notice.subject = value ?? '';
        return;
      case 'proposerCategory':
        detail.notice.proposerCategory = value ?? '';
        return;
      case 'committee':
        detail.notice.committee = value ?? '';
        return;
      case 'proposalReason':
        detail.originalContent.proposalReason = value ?? '';
        return;
      case 'billNumber':
      case 'contentBillNumber':
        detail.originalContent.billNumber = toStringOrNull(value);
        return;
      case 'proposer':
      case 'contentProposer':
        detail.originalContent.proposer = toStringOrNull(value);
        return;
      case 'proposalDate':
      case 'contentProposalDate':
        detail.originalContent.proposalDate = toStringOrNull(value);
        return;
      case 'contentCommittee':
        detail.originalContent.committee = toStringOrNull(value);
        return;
      case 'referralDate':
      case 'contentReferralDate':
        detail.originalContent.referralDate = toStringOrNull(value);
        return;
      case 'noticePeriod':
      case 'contentNoticePeriod':
        detail.originalContent.noticePeriod = toStringOrNull(value);
        return;
      case 'proposalSession':
      case 'contentProposalSession':
        detail.originalContent.proposalSession = toStringOrNull(value);
        return;
      case 'isDone': {
        const parsed = toBooleanOrNull(value);
        if (parsed !== null) {
          detail.notice.isDone = parsed;
        }
        return;
      }
      case 'lifecycleStatus': {
        const normalized = toStringOrNull(value);
        if (
          normalized === NOTICE_LIFECYCLE_STATUS.ACTIVE ||
          normalized === NOTICE_LIFECYCLE_STATUS.SOURCE_DELETED ||
          normalized === NOTICE_LIFECYCLE_STATUS.RENUMBERED
        ) {
          detail.notice.lifecycleStatus = normalized;
        }
        return;
      }
      case 'sourceDeletedAt': {
        const normalized = toStringOrNull(value);
        if (!normalized) {
          detail.notice.sourceDeletedAt = null;
          return;
        }

        const parsed = new Date(normalized);
        detail.notice.sourceDeletedAt = Number.isNaN(parsed.getTime())
          ? null
          : parsed;
        return;
      }
      default:
        return;
    }
  }
}
