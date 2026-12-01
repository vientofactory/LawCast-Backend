import { BadRequestException, Injectable } from '@nestjs/common';
import { APP_CONSTANTS } from '../../config/app.config';
import { type CachedNotice } from '../../types/cache.types';
import { CrawlingService } from './crawling.service';
import { NoticeArchiveService } from '../notice/notice-archive.service';
import { ChangeTrackingService } from '../change-tracking/change-tracking.service';
import { normalizeNoticeNum } from '../../utils/notice-num.utils';
import {
  API_REQUEST_LIMITS,
  assertNoticeNumsInput,
} from '../../utils/request-limits.utils';
import {
  extractProposerName,
  extractProposerFromSubject,
} from '../../utils/proposer.utils';

import {
  classifyConsultation,
  type ConsultationKind,
} from '../../utils/consultation-kind';

interface ArchivedNoticesQuery {
  page: number;
  limit: number;
  search?: string;
  proposer?: string;
  startDate?: string;
  endDate?: string;
  sortOrder?: 'asc' | 'desc';
  isDone?: boolean;
  consultationStatus?: ConsultationKind;
  noticeNums?: string;
}

@Injectable()
export class NoticesQueryService {
  constructor(
    private readonly crawlingService: CrawlingService,
    private readonly noticeArchiveService: NoticeArchiveService,
    private readonly changeTrackingService: ChangeTrackingService,
  ) {}

  async getArchivedNotices({
    page,
    limit,
    search,
    proposer,
    startDate,
    endDate,
    sortOrder,
    isDone,
    consultationStatus,
    noticeNums,
  }: ArchivedNoticesQuery) {
    const safePage = Math.max(APP_CONSTANTS.API.PAGINATION.MIN_PAGE, page);
    const safeLimit = Math.min(
      APP_CONSTANTS.API.PAGINATION.MAX_LIMIT,
      Math.max(APP_CONSTANTS.API.PAGINATION.MIN_LIMIT, limit),
    );
    const normalizedSearch = (search || '').trim();
    const normalizedProposer = (proposer || '').trim();
    const normalizedSortOrder = this.normalizeSortOrder(sortOrder);
    const parsedNoticeNums = this.parseNoticeNums(noticeNums);
    const parsedDateRange = this.parseDateRange(startDate, endDate);
    const hasDateFilter =
      !!parsedDateRange.startDate || !!parsedDateRange.endDate;

    const cachedNotices = await this.crawlingService.getRecentNotices(
      APP_CONSTANTS.CACHE.MAX_SIZE,
    );

    if (parsedNoticeNums.length > 0) {
      const scopedItems = await this.getArchivedNoticesByNoticeNums({
        page: safePage,
        limit: safeLimit,
        sortOrder: normalizedSortOrder,
        noticeNums: parsedNoticeNums,
        cachedNotices,
        consultationStatus,
      });

      return {
        ...scopedItems,
        search: normalizedSearch,
        proposer: normalizedProposer,
        startDate: parsedDateRange.startDateRaw,
        endDate: parsedDateRange.endDateRaw,
        sortOrder: normalizedSortOrder,
      };
    }

    const searchedCached =
      normalizedSearch || normalizedProposer
        ? cachedNotices.filter((notice) =>
            this.matchesSearchKeyword(
              notice,
              normalizedSearch,
              normalizedProposer,
            ),
          )
        : cachedNotices;

    // When filtering by isDone=true, cache items (active notices) never qualify
    const cacheCandidates: CachedNotice[] =
      hasDateFilter || isDone === true ? [] : searchedCached;

    const normalizedCacheCandidateNums = cacheCandidates
      .map((notice) => normalizeNoticeNum(notice.num))
      .filter((num): num is number => num !== null);

    const existingArchivedNums =
      await this.noticeArchiveService.getExistingNoticeNumSet(
        normalizedCacheCandidateNums,
      );

    const cacheOnlyItems = cacheCandidates
      .filter((notice) => {
        const normalizedNum = normalizeNoticeNum(notice.num);
        if (normalizedNum === null) {
          return true;
        }
        return !existingArchivedNums.has(normalizedNum);
      })
      .map((notice) => this.mapCachedNoticeToListItem(notice))
      .filter(
        (notice) =>
          !consultationStatus ||
          classifyConsultation(notice) === consultationStatus,
      )
      .sort((a, b) =>
        this.compareNoticeNums(a.num, b.num, normalizedSortOrder),
      );

    const archiveFilteredTotal =
      await this.noticeArchiveService.getArchiveNoticesByOffset({
        skip: 0,
        take: 0,
        search: normalizedSearch,
        proposer: normalizedProposer,
        startDate: parsedDateRange.startDate,
        endDate: parsedDateRange.endDate,
        sortOrder: normalizedSortOrder,
        isDone,
        consultationStatus,
      });

    const cacheInsertionEntries = this.buildCacheInsertionEntries({
      cacheOnlyItems,
      sortOrder: normalizedSortOrder,
      archiveTotal: archiveFilteredTotal.total,
    });

    const cacheInsertionMap = new Map(
      cacheInsertionEntries.map((entry) => [entry.position, entry.item]),
    );

    const cacheOnlyCount = cacheOnlyItems.length;
    const globalStart = (safePage - 1) * safeLimit;
    const globalEnd = globalStart + safeLimit;

    const total = cacheOnlyCount + archiveFilteredTotal.total;
    const clampedStart = Math.min(globalStart, total);
    const clampedEnd = Math.min(globalEnd, total);

    const cacheBeforeStart = cacheInsertionEntries.filter(
      (entry) => entry.position < clampedStart,
    ).length;
    const cacheInsidePage = cacheInsertionEntries.filter(
      (entry) => entry.position >= clampedStart && entry.position < clampedEnd,
    ).length;

    const archiveSkip = Math.max(0, clampedStart - cacheBeforeStart);
    const archiveTake = Math.max(
      0,
      clampedEnd - clampedStart - cacheInsidePage,
    );

    const archivePageResult =
      await this.noticeArchiveService.getArchiveNoticesByOffset({
        skip: archiveSkip,
        take: archiveTake,
        search: normalizedSearch,
        proposer: normalizedProposer,
        startDate: parsedDateRange.startDate,
        endDate: parsedDateRange.endDate,
        sortOrder: normalizedSortOrder,
        isDone,
        consultationStatus,
        knownTotal: archiveFilteredTotal.total,
      });

    const totalArchiveCount = archiveFilteredTotal.total;

    // DB is the source of truth for archived rows.
    // Keep archive items as-is to guarantee one-way DB -> cache semantics.
    const archiveItems = archivePageResult.items;

    const items = this.mergePageItems({
      startIndex: clampedStart,
      endIndex: clampedEnd,
      cacheInsertionMap,
      archiveItems,
    });

    const changeEventCountMap =
      await this.changeTrackingService.getChangeEventCountsByNoticeNums(
        items.map((item) => item.num),
      );

    const itemsWithChangeEventCount = items.map((item) => {
      const count = changeEventCountMap.get(item.num);
      return count === undefined ? item : { ...item, changeEventCount: count };
    });

    return {
      items: itemsWithChangeEventCount,
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      search: normalizedSearch,
      proposer: normalizedProposer,
      startDate: parsedDateRange.startDateRaw,
      endDate: parsedDateRange.endDateRaw,
      sortOrder: normalizedSortOrder,
      stats: {
        cacheCount: cachedNotices.length,
        matchedCacheCount: searchedCached.length,
        archiveCount: archivePageResult.total,
        totalArchiveCount,
        mergedCount: total,
      },
    };
  }

  /**
   * Cached (active, not-yet-archived) notices matching the keyword/proposer,
   * excluding any notice number already present in the archive. Extracted from
   * getArchivedNotices' cache-merge step so the semantic board mode can append
   * freshly crawled matches the engine index (built from notice_archives)
   * cannot see. Returns [] when neither a keyword nor a proposer is given.
   */
  async getCacheOnlySearchMatches(params: {
    search?: string;
    proposer?: string;
    noticeNum?: number;
    consultationStatus?: ConsultationKind;
  }): Promise<ReturnType<NoticesQueryService['mapCachedNoticeToListItem']>[]> {
    const search = (params.search || '').trim();
    const proposer = (params.proposer || '').trim();

    if (!search && !proposer && params.noticeNum === undefined) {
      return [];
    }

    const cachedNotices = await this.crawlingService.getRecentNotices(
      APP_CONSTANTS.CACHE.MAX_SIZE,
    );
    const matched = cachedNotices.filter(
      (notice) =>
        (params.noticeNum === undefined ||
          normalizeNoticeNum(notice.num) === params.noticeNum) &&
        this.matchesSearchKeyword(notice, search, proposer),
    );

    const normalizedNums = matched
      .map((notice) => normalizeNoticeNum(notice.num))
      .filter((num): num is number => num !== null);
    const existingArchivedNums =
      await this.noticeArchiveService.getExistingNoticeNumSet(normalizedNums);

    return matched
      .filter((notice) => {
        const normalizedNum = normalizeNoticeNum(notice.num);
        if (normalizedNum === null) {
          return true;
        }
        return !existingArchivedNums.has(normalizedNum);
      })
      .map((notice) => this.mapCachedNoticeToListItem(notice))
      .filter(
        (notice) =>
          !params.consultationStatus ||
          classifyConsultation(notice) === params.consultationStatus,
      )
      .sort((a, b) => b.num - a.num);
  }

  private mapCachedNoticeToListItem(notice: CachedNotice) {
    return {
      num: notice.num,
      subject: notice.subject,
      proposerCategory: notice.proposerCategory,
      committee: notice.committee,
      link: notice.link,
      contentId: notice.contentId ?? null,
      isDone: notice.isDone ?? false,
      noticePeriod: notice.noticePeriod ?? null,
      aiSummary: notice.aiSummary ?? null,
      aiSummaryStatus: notice.aiSummaryStatus ?? 'not_requested',
      attachments: {
        pdfFile: notice.attachments?.pdfFile ?? '',
        hwpFile: notice.attachments?.hwpFile ?? '',
      },
      archiveStartedAt: null,
    };
  }

  private matchesSearchKeyword(
    notice: CachedNotice,
    search?: string,
    proposer?: string,
  ): boolean {
    if (proposer) {
      const extractedNames = [
        ...extractProposerFromSubject(notice.subject),
        ...extractProposerName(notice.proposerCategory),
      ];
      const proposerLower = proposer.toLowerCase();
      const proposerMatch =
        extractedNames.some(
          (name) => name && name.toLowerCase().includes(proposerLower),
        ) ||
        notice.subject.toLowerCase().includes(proposerLower) ||
        (notice.proposerCategory &&
          notice.proposerCategory.toLowerCase().includes(proposerLower));

      if (!proposerMatch) {
        return false;
      }
    }

    if (!search) {
      return true;
    }

    const keyword = search.toLowerCase();
    const extractedProposer = extractProposerFromSubject(notice.subject).join(
      ' ',
    );
    // proposalReason is part of every keyword search — the archive
    // path matches it through FTS, and cached notices carry the same field
    // (getRecentNoticesForCache selects it), so omitting it here would make a
    // bill with a proposalReason-only match appear only after it reaches the archive.
    const target = [
      notice.subject,
      notice.proposerCategory,
      extractedProposer,
      notice.committee,
      notice.proposalReason || '',
      notice.aiSummary || '',
    ]
      .join(' ')
      .toLowerCase();

    return target.includes(keyword);
  }

  private normalizeSortOrder(sortOrder?: 'asc' | 'desc'): 'asc' | 'desc' {
    return sortOrder === 'asc' ? 'asc' : 'desc';
  }

  /**
   * Parse the raw KST date inputs into a Date range. Public so the semantic
   * board mode reuses the exact same range semantics as the keyword path.
   */
  parseDateRange(
    startDate?: string,
    endDate?: string,
  ): {
    startDate?: Date;
    endDate?: Date;
    startDateRaw: string;
    endDateRaw: string;
  } {
    const normalizedStartRaw = (startDate || '').trim();
    const normalizedEndRaw = (endDate || '').trim();
    const parsedStart = this.parseDateInput(normalizedStartRaw, false);
    const parsedEnd = this.parseDateInput(normalizedEndRaw, true);

    return {
      startDate: parsedStart,
      endDate: parsedEnd,
      startDateRaw: parsedStart ? normalizedStartRaw : '',
      endDateRaw: parsedEnd ? normalizedEndRaw : '',
    };
  }

  private parseDateInput(raw: string, endOfDay: boolean): Date | undefined {
    if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      return undefined;
    }

    // Interpret user-supplied dates in KST (UTC+9) since this is a Korean
    // service. e.g., "2026-05-30" start -> 2026-05-29T15:00:00.000Z (UTC)
    //                              end   -> 2026-05-30T14:59:59.999Z (UTC)
    const timeSuffix = endOfDay ? 'T23:59:59.999+09:00' : 'T00:00:00.000+09:00';
    const parsed = new Date(`${raw}${timeSuffix}`);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }

  private parseNoticeNums(raw?: string): number[] {
    if (!raw || raw.trim().length === 0) {
      return [];
    }

    assertNoticeNumsInput(raw);
    const unique = new Set<number>();
    for (const token of raw.split(',')) {
      const normalized = normalizeNoticeNum(token);
      if (normalized !== null) {
        unique.add(normalized);
        if (unique.size > API_REQUEST_LIMITS.MAX_NOTICE_NUMS) {
          throw new BadRequestException(
            `noticeNums must not exceed ${API_REQUEST_LIMITS.MAX_NOTICE_NUMS} values.`,
          );
        }
      }
    }

    return Array.from(unique);
  }

  private async getArchivedNoticesByNoticeNums(params: {
    page: number;
    limit: number;
    sortOrder: 'asc' | 'desc';
    noticeNums: number[];
    cachedNotices: CachedNotice[];
    consultationStatus?: ConsultationKind;
  }): Promise<{
    items: ReturnType<NoticesQueryService['mapCachedNoticeToListItem']>[];
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    stats: {
      cacheCount: number;
      matchedCacheCount: number;
      archiveCount: number;
      totalArchiveCount: number;
      mergedCount: number;
    };
  }> {
    const orderedNoticeNums = [...params.noticeNums].sort((a, b) =>
      params.sortOrder === 'asc' ? a - b : b - a,
    );

    const archiveItems =
      await this.noticeArchiveService.getArchiveNoticesByNoticeNums(
        orderedNoticeNums,
      );
    const archiveItemMap = new Map(
      archiveItems.map((item) => [item.num, item]),
    );

    const cachedNoticeMap = new Map(
      params.cachedNotices.map((notice) => [notice.num, notice]),
    );

    const mergedItems = orderedNoticeNums
      .map((noticeNum) => {
        const archived = archiveItemMap.get(noticeNum);
        if (archived) {
          return archived;
        }

        const cached = cachedNoticeMap.get(noticeNum);
        if (cached) {
          return this.mapCachedNoticeToListItem(cached);
        }

        return null;
      })
      .filter(
        (
          item,
        ): item is ReturnType<
          NoticesQueryService['mapCachedNoticeToListItem']
        > => item !== null,
      );

    const filteredItems = mergedItems.filter(
      (item) =>
        !params.consultationStatus ||
        classifyConsultation(item) === params.consultationStatus,
    );
    const total = filteredItems.length;
    const skip = (params.page - 1) * params.limit;
    const items = filteredItems.slice(skip, skip + params.limit);

    return {
      items,
      page: params.page,
      limit: params.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.limit)),
      stats: {
        cacheCount: params.cachedNotices.length,
        matchedCacheCount: mergedItems.length,
        archiveCount: archiveItems.length,
        totalArchiveCount: archiveItems.length,
        mergedCount: total,
      },
    };
  }

  private compareNoticeNums(
    left: number,
    right: number,
    sortOrder: 'asc' | 'desc',
  ): number {
    return sortOrder === 'asc' ? left - right : right - left;
  }

  private buildCacheInsertionEntries(params: {
    cacheOnlyItems: ReturnType<
      NoticesQueryService['mapCachedNoticeToListItem']
    >[];
    sortOrder: 'asc' | 'desc';
    archiveTotal: number;
  }): {
    position: number;
    item: ReturnType<NoticesQueryService['mapCachedNoticeToListItem']>;
  }[] {
    const entries: {
      position: number;
      item: ReturnType<NoticesQueryService['mapCachedNoticeToListItem']>;
    }[] = [];

    for (let index = 0; index < params.cacheOnlyItems.length; index += 1) {
      const item = params.cacheOnlyItems[index];
      const position =
        params.sortOrder === 'asc' ? params.archiveTotal + index : index;

      entries.push({
        position,
        item,
      });
    }

    return entries.sort((a, b) => a.position - b.position);
  }

  private mergePageItems(params: {
    startIndex: number;
    endIndex: number;
    cacheInsertionMap: Map<
      number,
      ReturnType<NoticesQueryService['mapCachedNoticeToListItem']>
    >;
    archiveItems: Awaited<
      ReturnType<NoticeArchiveService['getArchiveNoticesByOffset']>
    >['items'];
  }): Array<
    | ReturnType<NoticesQueryService['mapCachedNoticeToListItem']>
    | Awaited<
        ReturnType<NoticeArchiveService['getArchiveNoticesByOffset']>
      >['items'][number]
  > {
    const merged: Array<
      | ReturnType<NoticesQueryService['mapCachedNoticeToListItem']>
      | Awaited<
          ReturnType<NoticeArchiveService['getArchiveNoticesByOffset']>
        >['items'][number]
    > = [];

    let archiveCursor = 0;

    for (
      let position = params.startIndex;
      position < params.endIndex;
      position += 1
    ) {
      const cacheItem = params.cacheInsertionMap.get(position);
      if (cacheItem) {
        merged.push(cacheItem);
        continue;
      }

      const archiveItem = params.archiveItems[archiveCursor];
      if (archiveItem) {
        merged.push(archiveItem);
        archiveCursor += 1;
      }
    }

    return merged;
  }
}
