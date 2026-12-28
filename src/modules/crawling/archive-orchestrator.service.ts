import {
  matchesCapturedReason,
  withArchiveEvidence,
} from '../notice/reason-evidence';
import { Injectable, OnApplicationShutdown, Optional } from '@nestjs/common';
import { type INsmBillItem } from 'pal-crawl';
import { APP_CONSTANTS } from '../../config/app.config';
import { type CachedNotice } from '../../types/cache.types';
import { CacheService } from '../cache/cache.service';
import {
  NoticeArchiveService,
  type ArchiveHttpMetadata,
} from '../notice/notice-archive.service';
import { computeSha256 } from '../notice/notice-archive.helpers';
import {
  CrawlingCoreService,
  NsmBillDeletedError,
} from './crawling-core.service';
import {
  SourceDeletionDetectedAs,
  SourceDeletionDetectionMethod,
} from './archive-detection-metadata.enum';
import { DiscordBridgeService } from '../discord-bridge/discord-bridge.service';
import { BridgeLogLevel } from '../discord-bridge/discord-bridge.types';
import { delayMs } from '../../utils/async-delay.utils';
import { logAndBridge } from '../../utils/bridge-log.utils';
import { LoggerUtils } from '../../utils/logger.utils';
import { normalizeNoticeNum } from '../../utils/notice-num.utils';
import {
  describeNsmDeletionDetectionDisabled,
  isNsmDeletionDetectionEnabled,
} from '../../utils/source-deletion-detection.utils';
import {
  isNsmCrawlerEnabled,
  isPalCrawlerEnabled,
} from '../../utils/crawler-activation.utils';
import { fetchHtmlPage } from '../../utils/http-fetch.utils';
import { createCrawlerFetchHeaders } from '../../utils/browser-request-headers.util';
import {
  canonicalizeProposalReason,
  reasonWriteVersion,
} from '../../utils/proposal-reason.utils';
import { ArchiveOrchestratorScreenshotCoordinator } from './utils/archive-orchestrator-screenshot-coordinator';
import {
  ScreenshotFailureReason,
  classifyScreenshotError,
  formatScreenshotCaptureError,
} from './utils/screenshot-failure-classifier.util';

const SNAPSHOT_ARTIFACT_BACKFILL_LIMIT = 200;
/** Browser-driven, so far smaller than the PAL cap to bound Chromium pressure. */
const NSM_SNAPSHOT_ARTIFACT_BACKFILL_MAX_PER_RUN = 20;

export enum ArchiveReason {
  NEW_NOTICES = 'new-notices',
  FULL_SYNC_NEW_NOTICES = 'full-sync-new-notices',
  NSM_PAL_UPGRADE = 'nsm-pal-upgrade',
  PAL_RECOMPARE = 'pal-recompare',
}

type ArchiveRunReason = (typeof ArchiveReason)[keyof typeof ArchiveReason];

interface ArchiveRunOptions {
  reason?: ArchiveRunReason;
}

export enum NsmArchiveReason {
  NEW_SYNC_ONLY_BILLS = 'new-sync-only-bills',
  NEW_PENDING_BILLS = 'new-pending-bills',
  EXISTING_PENDING_RECOMPARE = 'existing-pending-recompare',
}

type NsmPendingArchiveReason =
  (typeof NsmArchiveReason)[keyof typeof NsmArchiveReason];

interface NsmPendingArchiveOptions {
  reason?: NsmPendingArchiveReason;
}

export interface NsmDetailCrawlProgressState {
  status: 'idle' | 'running';
  reason: NsmPendingArchiveReason | null;
  startedAt: string | null;
  lastUpdatedAt: string | null;
  lastCompletedAt: string | null;
  totalItems: number;
  processedItems: number;
  succeededItems: number;
  failedItems: number;
  currentIndex: number;
  currentNoticeNum: number | null;
  currentBillNo: string | null;
}

@Injectable()
export class ArchiveOrchestratorService implements OnApplicationShutdown {
  private readonly logger = LoggerUtils.getContextLogger(
    ArchiveOrchestratorService.name,
  );
  private readonly screenshotCoordinator: ArchiveOrchestratorScreenshotCoordinator;
  private isSnapshotArtifactBackfillRunning = false;
  private readonly nsmDetailCrawlProgressState: NsmDetailCrawlProgressState = {
    status: 'idle',
    reason: null,
    startedAt: null,
    lastUpdatedAt: null,
    lastCompletedAt: null,
    totalItems: 0,
    processedItems: 0,
    succeededItems: 0,
    failedItems: 0,
    currentIndex: 0,
    currentNoticeNum: null,
    currentBillNo: null,
  };

  constructor(
    private readonly cacheService: CacheService,
    private noticeArchiveService: NoticeArchiveService,
    private crawlingCoreService: CrawlingCoreService,
    @Optional() private discordBridge: DiscordBridgeService,
  ) {
    this.screenshotCoordinator = new ArchiveOrchestratorScreenshotCoordinator({
      cacheService: this.cacheService,
      noticeArchiveService: this.noticeArchiveService,
      crawlingCoreService: this.crawlingCoreService,
      logger: this.logger,
      discordBridge: this.discordBridge,
    });
  }

  private normalizeHeaderValue(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
  }

  private getArchiveStartLog(
    count: number,
    reason: ArchiveRunReason,
  ): { level: BridgeLogLevel; message: string } {
    switch (reason) {
      case ArchiveReason.FULL_SYNC_NEW_NOTICES:
        return {
          level: BridgeLogLevel.DEBUG,
          message: `Full sync archiving new notices: **${count}** item(s)`,
        };
      case ArchiveReason.NSM_PAL_UPGRADE:
        return {
          level: BridgeLogLevel.DEBUG,
          message: `Refreshing archived notices (NSM->PAL upgrade): **${count}** item(s)`,
        };
      case ArchiveReason.PAL_RECOMPARE:
        return {
          level: BridgeLogLevel.DEBUG,
          message: `Re-comparing archived notices for drift: **${count}** item(s)`,
        };
      case ArchiveReason.NEW_NOTICES:
      default:
        return {
          level: BridgeLogLevel.LOG,
          message: `Archiving **${count}** notice(s)`,
        };
    }
  }

  private getNsmPendingArchiveStartLog(
    count: number,
    reason: NsmPendingArchiveReason,
  ): { level: BridgeLogLevel; message: string } {
    switch (reason) {
      case NsmArchiveReason.NEW_SYNC_ONLY_BILLS:
        return {
          level: BridgeLogLevel.DEBUG,
          message: `Archiving **${count}** NSM bill(s) for sync without pending notification`,
        };
      case NsmArchiveReason.EXISTING_PENDING_RECOMPARE:
        return {
          level: BridgeLogLevel.DEBUG,
          message: `Re-scanning archived pending bills from NsmLmSts: **${count}** item(s)`,
        };
      case NsmArchiveReason.NEW_PENDING_BILLS:
      default:
        return {
          level: BridgeLogLevel.LOG,
          message: `Archiving **${count}** pending bill(s) from NsmLmSts`,
        };
    }
  }

  getNsmDetailCrawlProgressState(): NsmDetailCrawlProgressState {
    return { ...this.nsmDetailCrawlProgressState };
  }

  private startNsmDetailCrawlRun(
    reason: NsmPendingArchiveReason,
    totalItems: number,
  ): void {
    const now = new Date().toISOString();
    this.nsmDetailCrawlProgressState.status = 'running';
    this.nsmDetailCrawlProgressState.reason = reason;
    this.nsmDetailCrawlProgressState.startedAt = now;
    this.nsmDetailCrawlProgressState.lastUpdatedAt = now;
    this.nsmDetailCrawlProgressState.lastCompletedAt = null;
    this.nsmDetailCrawlProgressState.totalItems = totalItems;
    this.nsmDetailCrawlProgressState.processedItems = 0;
    this.nsmDetailCrawlProgressState.succeededItems = 0;
    this.nsmDetailCrawlProgressState.failedItems = 0;
    this.nsmDetailCrawlProgressState.currentIndex = 0;
    this.nsmDetailCrawlProgressState.currentNoticeNum = null;
    this.nsmDetailCrawlProgressState.currentBillNo = null;
  }

  private markNsmDetailCrawlCurrent(
    index: number,
    noticeNum: number,
    billNo: string | null | undefined,
  ): void {
    this.nsmDetailCrawlProgressState.currentIndex = index;
    this.nsmDetailCrawlProgressState.currentNoticeNum = noticeNum;
    this.nsmDetailCrawlProgressState.currentBillNo = billNo?.trim() || null;
    this.nsmDetailCrawlProgressState.lastUpdatedAt = new Date().toISOString();
  }

  private finishNsmDetailCrawlItem(success: boolean): void {
    this.nsmDetailCrawlProgressState.processedItems += 1;
    if (success) {
      this.nsmDetailCrawlProgressState.succeededItems += 1;
    } else {
      this.nsmDetailCrawlProgressState.failedItems += 1;
    }
    this.nsmDetailCrawlProgressState.lastUpdatedAt = new Date().toISOString();
  }

  private endNsmDetailCrawlRun(): void {
    const now = new Date().toISOString();
    this.nsmDetailCrawlProgressState.status = 'idle';
    this.nsmDetailCrawlProgressState.currentIndex = 0;
    this.nsmDetailCrawlProgressState.currentNoticeNum = null;
    this.nsmDetailCrawlProgressState.currentBillNo = null;
    this.nsmDetailCrawlProgressState.lastUpdatedAt = now;
    this.nsmDetailCrawlProgressState.lastCompletedAt = now;
  }

  /**
   * Re-captures the source snapshot for archived rows whose `sourceHtml` is
   * still NULL (first capture failed). Only NULL columns are filled, so the
   * immutability guarantee for already-captured snapshots is preserved.
   *
   * NSM rows are browser-driven, so they are processed serially and capped per
   * run; PAL rows use plain HTTP and run with bounded concurrency.
   */
  async backfillMissingSnapshotArtifacts(
    limit: number = SNAPSHOT_ARTIFACT_BACKFILL_LIMIT,
  ): Promise<{
    palScanned: number;
    palFilled: number;
    nsmScanned: number;
    nsmFilled: number;
    failed: number;
  }> {
    const empty = {
      palScanned: 0,
      palFilled: 0,
      nsmScanned: 0,
      nsmFilled: 0,
      failed: 0,
    };

    if (this.isSnapshotArtifactBackfillRunning) {
      return empty;
    }

    this.isSnapshotArtifactBackfillRunning = true;
    try {
      const targets =
        await this.noticeArchiveService.getNoticesWithMissingSnapshotArtifacts(
          limit,
          Math.min(limit, NSM_SNAPSHOT_ARTIFACT_BACKFILL_MAX_PER_RUN),
        );
      // A disabled crawler must not have its snapshot artifacts backfilled:
      // skip the matching source's targets so no snapshot write happens for it.
      const palTargets = isPalCrawlerEnabled() ? targets.pal : [];
      const nsmTargets = isNsmCrawlerEnabled()
        ? targets.nsm.slice(0, NSM_SNAPSHOT_ARTIFACT_BACKFILL_MAX_PER_RUN)
        : [];

      if (palTargets.length === 0 && nsmTargets.length === 0) {
        return empty;
      }

      const result = {
        ...empty,
        palScanned: palTargets.length,
        nsmScanned: nsmTargets.length,
      };

      const concurrency =
        this.noticeArchiveService.getRecommendedWriteConcurrency?.(5) ?? 5;

      for (let i = 0; i < palTargets.length; i += concurrency) {
        const chunk = palTargets.slice(i, i + concurrency);
        const filled = await Promise.all(
          chunk.map(async (target) => {
            try {
              const capture = await this.captureNoticePageSource(
                target.assemblyLink,
              );
              await this.noticeArchiveService.updateSourceHtml(
                target.num,
                capture.html,
                capture.sha256,
                capture.httpMetadata,
              );
              return true;
            } catch (error) {
              this.logger.warn(
                `Snapshot artifact backfill failed for notice ${target.num}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
              return false;
            }
          }),
        );

        result.palFilled += filled.filter(Boolean).length;
        result.failed += filled.filter((ok) => !ok).length;
      }

      for (let idx = 0; idx < nsmTargets.length; idx++) {
        if (idx > 0) {
          await delayMs(APP_CONSTANTS.SCREENSHOT.NSM_INTER_CAPTURE_DELAY_MS);
        }

        const billNo = nsmTargets[idx].num.toString();
        await withArchiveEvidence(nsmTargets[idx].num, async () => {
          try {
            const full =
              await this.crawlingCoreService.captureNsmDetailFull(billNo);
            const html = full.html?.trim() ? full.html : '';

            if (!html) {
              result.failed += 1;
              return;
            }

            const screenshot = full.screenshot?.length
              ? full.screenshot
              : undefined;

            await this.noticeArchiveService.updateNsmHtmlAndDetail(
              nsmTargets[idx].num,
              {
                html,
                sha256: computeSha256(html),
                proposalReason:
                  canonicalizeProposalReason(full.detail?.proposalReason) ?? '',
                proposalSession: full.detail?.session?.trim() || null,
                billNumber: full.detail?.billNo?.trim() || null,
                proposer: full.detail?.proposer?.trim() || null,
                proposalDate: full.detail?.proposalDate?.trim() || null,
                httpMetadata: {
                  // The page the capture really opened (likms with
                  // `CRAWLING_NSM_SOURCE=likms`), so a stored row names the
                  // portal its snapshot and screenshot came from.
                  requestUrl: full.requestUrl,
                  responseUrl: full.responseUrl,
                  fetchedAt: new Date().toISOString(),
                  statusCode: full.statusCode,
                },
                screenshotBlob: screenshot,
                screenshotFormat: screenshot ? 'jpeg' : undefined,
              },
            );

            if (!screenshot) {
              await this.noticeArchiveService.recordScreenshotCaptureFailure(
                nsmTargets[idx].num,
                formatScreenshotCaptureError(
                  ScreenshotFailureReason.SCREENSHOT_FAILED,
                ),
              );
            }

            result.nsmFilled += 1;
          } catch (error) {
            // A deleted source page can never be re-captured; the lifecycle
            // pipeline owns that transition, so it is not a backfill failure.
            if (error instanceof NsmBillDeletedError) {
              return;
            }

            result.failed += 1;
            this.logger.warn(
              `Snapshot artifact backfill failed for NSM bill ${billNo}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        });
      }

      logAndBridge({
        logger: this.logger,
        method: 'log',
        message:
          `Snapshot artifact backfill: pal ${result.palFilled}/${result.palScanned}, ` +
          `nsm ${result.nsmFilled}/${result.nsmScanned}, failed=${result.failed}`,
        context: ArchiveOrchestratorService.name,
        discordBridge: this.discordBridge,
        bridgeLevel: BridgeLogLevel.DEBUG,
        bridgeMessage:
          `Snapshot artifact backfill: PAL **${result.palFilled}/${result.palScanned}**, ` +
          `NSM **${result.nsmFilled}/${result.nsmScanned}**, failed **${result.failed}**`,
        metadata: result,
      });

      return result;
    } finally {
      this.isSnapshotArtifactBackfillRunning = false;
    }
  }

  /**
   * Queues archived notices that still have no screenshot for re-capture.
   * The screenshot drain loop fills only NULL screenshot columns.
   */
  async backfillMissingScreenshots(): Promise<void> {
    await this.screenshotCoordinator.backfillMissingScreenshots();
  }

  /**
   * Archives the given notices by fetching their content and source HTML, then saving them to the archive database. This method processes notices in batches
   * to optimize performance and resource usage.
   * @param notices An array of notices to be archived.
   * @returns The number of notices successfully saved to the archive.
   */
  async archiveNotices(
    notices: CachedNotice[],
    options?: ArchiveRunOptions,
  ): Promise<number> {
    // Backstop: PAL-originated notices must not be written to the archive
    // (snapshot) nor produce diffchain events (change tracking) when the PAL
    // crawler is disabled. Collection entry points already short-circuit, so
    // this only guards against a stray caller.
    if (!isPalCrawlerEnabled()) {
      logAndBridge({
        logger: this.logger,
        method: 'log',
        message: `PAL crawler disabled (CRAWLING_PAL_ENABLED); skipping archive of ${notices.length} notice(s)`,
        context: ArchiveOrchestratorService.name,
        discordBridge: this.discordBridge,
        bridgeLevel: BridgeLogLevel.DEBUG,
        bridgeMessage: `PAL crawler disabled; skipped archiving **${notices.length}** notice(s)`,
      });
      return 0;
    }

    if (notices.length === 0) {
      return 0;
    }

    this.noticeArchiveService.beginChangeNotificationCollection();

    try {
      const reason = options?.reason ?? ArchiveReason.NEW_NOTICES;
      // Only new detections capture inline; recompare/upgrade runs revisit rows
      // that already have an image, so a browser session would be wasted.
      const shouldCaptureScreenshotInline =
        reason === ArchiveReason.NEW_NOTICES ||
        reason === ArchiveReason.FULL_SYNC_NEW_NOTICES;
      const startLog = this.getArchiveStartLog(notices.length, reason);
      logAndBridge({
        method: 'log',
        message: `Archive run started (${reason}) count=${notices.length}`,
        logger: this.logger,
        context: ArchiveOrchestratorService.name,
        discordBridge: this.discordBridge,
        bridgeLevel: startLog.level,
        bridgeMessage: startLog.message,
        metadata: { count: notices.length, reason },
      });

      const concurrency =
        this.noticeArchiveService.getRecommendedWriteConcurrency?.(5) ?? 5;
      let savedCount = 0;

      for (let i = 0; i < notices.length; i += concurrency) {
        const chunk = notices.slice(i, i + concurrency);

        const chunkResults = await Promise.all(
          chunk.map((notice) =>
            withArchiveEvidence(notice.num, async () => {
              // Outer guard: any unexpected throw must not reject the whole Promise.all chunk
              try {
                let proposalReason = '';
                let sourceTitle: string | null = notice.subject;
                let contentBillNumber: string | null = null;
                let contentProposer: string | null = null;
                let contentProposalDate: string | null = null;
                let contentCommittee: string | null = null;
                let contentReferralDate: string | null = null;
                let contentNoticePeriod: string | null = null;
                let contentProposalSession: string | null = null;
                let sourceHtml: string | null = null;
                let sourceHtmlSha256: string | null = null;
                let httpMetadata: ArchiveHttpMetadata | null = null;
                let capturedScreenshot: Buffer | null = null;
                let screenshotCaptureError: unknown = null;
                const archivedAt = new Date();

                if (notice.contentId) {
                  try {
                    const content = await this.crawlingCoreService.getContent(
                      notice.contentId,
                    );
                    proposalReason =
                      canonicalizeProposalReason(content?.proposalReason) ?? '';
                    sourceTitle = content?.title?.trim() || notice.subject;
                    contentBillNumber = content?.billNumber?.trim() || null;
                    contentProposer = content?.proposer?.trim() || null;
                    contentProposalDate = content?.proposalDate?.trim() || null;
                    contentCommittee = content?.committee?.trim() || null;
                    contentReferralDate = content?.referralDate?.trim() || null;
                    contentNoticePeriod = content?.noticePeriod?.trim() || null;
                    contentProposalSession =
                      content?.proposalSession?.trim() || null;
                  } catch (error) {
                    const message =
                      error instanceof Error ? error.message : String(error);
                    logAndBridge({
                      method: 'warn',
                      message: `Failed to fetch original content for archive notice ${notice.num}: ${message}`,
                      logger: this.logger,
                      context: ArchiveOrchestratorService.name,
                      discordBridge: this.discordBridge,
                      bridgeLevel: BridgeLogLevel.VERBOSE,
                      bridgeMessage: `Content fetch failed for notice **${notice.num}**: ${message}`,
                      metadata: {
                        noticeNum: notice.num,
                        contentId: notice.contentId,
                      },
                    });
                  }
                }

                try {
                  const sourceCapture = await this.captureNoticePageSource(
                    notice.link,
                  );
                  sourceHtml = sourceCapture.html;
                  sourceHtmlSha256 = sourceCapture.sha256;
                  httpMetadata = sourceCapture.httpMetadata;
                } catch (error) {
                  const message =
                    error instanceof Error ? error.message : String(error);
                  logAndBridge({
                    method: 'warn',
                    message: `Failed to capture source HTML for archive notice ${notice.num}: ${message}`,
                    logger: this.logger,
                    context: ArchiveOrchestratorService.name,
                    discordBridge: this.discordBridge,
                    bridgeLevel: BridgeLogLevel.VERBOSE,
                    bridgeMessage: `HTML capture failed for notice **${notice.num}**: ${message}`,
                    metadata: { noticeNum: notice.num, link: notice.link },
                  });
                }

                // PAL HTML is plain HTTP, so capture the image in the same pass
                // rather than deferring it to the screenshot backfill.
                if (shouldCaptureScreenshotInline && notice.contentId) {
                  try {
                    capturedScreenshot =
                      await this.crawlingCoreService.captureContentScreenshot(
                        notice.contentId,
                        false,
                      );
                  } catch (error) {
                    screenshotCaptureError = error;
                  }
                }

                try {
                  await this.noticeArchiveService.upsertNoticeArchive(notice, {
                    proposalReason,
                    title: sourceTitle,
                    billNumber: contentBillNumber,
                    proposer: contentProposer,
                    proposalDate: contentProposalDate,
                    committee: contentCommittee,
                    referralDate: contentReferralDate,
                    noticePeriod: contentNoticePeriod,
                    proposalSession: contentProposalSession,
                    sourceHtml,
                    htmlSha256: sourceHtmlSha256,
                    archivedAt,
                    httpMetadata,
                    screenshotBlob: capturedScreenshot,
                    screenshotFormat: capturedScreenshot ? 'jpeg' : null,
                  });

                  if (
                    shouldCaptureScreenshotInline &&
                    notice.contentId &&
                    !capturedScreenshot
                  ) {
                    await this.recordInlineScreenshotFailure(
                      notice.num,
                      screenshotCaptureError,
                      ScreenshotFailureReason.SIZE_LIMIT,
                    );
                  }

                  return notice;
                } catch (error) {
                  const message =
                    error instanceof Error ? error.message : String(error);
                  this.logger.error(
                    `Failed to archive notice ${notice.num}: ${message}`,
                    error,
                  );
                  return null;
                }
              } catch (error) {
                // Catch-all for unexpected throws outside the inner try/catch blocks
                const message =
                  error instanceof Error ? error.message : String(error);
                this.logger.error(
                  `Unexpected error while archiving notice ${notice.num}: ${message}`,
                  error,
                );
                return null;
              }
            }),
          ),
        );

        const saved = chunkResults.filter((r): r is CachedNotice => r !== null);
        savedCount += saved.length;
      }

      await this.noticeArchiveService.flushQueuedChangeNotifications();

      return savedCount;
    } finally {
      await this.noticeArchiveService.endChangeNotificationCollection();
    }
  }

  /**
   * Logs and records an inline screenshot capture failure with its classified
   * reason (which embeds the raw error text for operators). `nullReason`
   * distinguishes PAL size-limit from NSM generic failures.
   */
  private async recordInlineScreenshotFailure(
    noticeNum: number,
    captureError: unknown,
    nullReason: ScreenshotFailureReason,
  ): Promise<void> {
    const reason = captureError
      ? classifyScreenshotError(captureError)
      : nullReason;
    const rawMessage =
      captureError instanceof Error ? captureError.message : undefined;
    const formattedError = formatScreenshotCaptureError(reason, rawMessage);

    this.logger.warn(
      `Inline screenshot capture failed for notice ${noticeNum}: ${formattedError}`,
    );
    await this.noticeArchiveService.recordScreenshotCaptureFailure(
      noticeNum,
      formattedError,
    );
  }

  /**
   * Archives NsmLmSts pending bills ("proposed" status) by fetching their
   * full detail page (proposalReason, proposalInfo, session, etc.) and
   * persisting everything to the archive database.
   *
   * Unlike `archiveNotices`, this method fetches NsmLmSts detail directly
   * rather than relying on a pal.assembly.go.kr contentId (which does not
   * exist yet for bills that have not entered the formal legislative-notice
   * process).
   *
   * The screenshot is captured in the same Puppeteer session, mirroring the
   * inline capture `archiveNotices` performs for newly detected notices.
   *
   * @param items Raw INsmBillItem entries returned by NsmLmSts list pages.
   * @returns Successfully archived CachedNotice objects with `proposalReason`
   *   populated, ready for AI summary generation by the caller.
   */
  async archiveNsmBillItems(
    items: INsmBillItem[],
    options?: NsmPendingArchiveOptions,
  ): Promise<CachedNotice[]> {
    // Backstop: NSM bills must not be written to the archive (snapshot) nor
    // produce diffchain events (change tracking) when the NSM crawler is
    // disabled. Collection entry points already short-circuit, so this only
    // guards against a stray caller.
    if (!isNsmCrawlerEnabled()) {
      logAndBridge({
        logger: this.logger,
        method: 'log',
        message: `NSM crawler disabled (CRAWLING_NSM_ENABLED); skipping archive of ${items.length} NSM bill(s)`,
        context: ArchiveOrchestratorService.name,
        discordBridge: this.discordBridge,
        bridgeLevel: BridgeLogLevel.DEBUG,
        bridgeMessage: `NSM crawler disabled; skipped archiving **${items.length}** bill(s)`,
      });
      return [];
    }

    if (items.length === 0) {
      return [];
    }

    const reason = options?.reason ?? NsmArchiveReason.NEW_PENDING_BILLS;
    this.startNsmDetailCrawlRun(reason, items.length);
    this.noticeArchiveService.beginChangeNotificationCollection();

    try {
      const startLog = this.getNsmPendingArchiveStartLog(items.length, reason);
      logAndBridge({
        method: 'log',
        message: `NSM archive run started (${reason}) count=${items.length}`,
        logger: this.logger,
        context: ArchiveOrchestratorService.name,
        discordBridge: this.discordBridge,
        bridgeLevel: startLog.level,
        bridgeMessage: startLog.message,
        metadata: { count: items.length, reason },
      });

      const allArchived: CachedNotice[] = [];

      // Process NSM items sequentially to avoid rate-limiting on
      // opinion.lawmaking.go.kr.  Each iteration opens a Puppeteer browser
      // so concurrent sessions from the same IP would trigger the Waitingroom
      // anti-bot / rate limiter.  NSM_INTER_CAPTURE_DELAY_MS is applied between
      // items (matching the same guard used in drainScreenshotQueue).
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const notice = CrawlingCoreService.nsmBillToCachedNotice(item);

        // Inter-item delay for every item after the first.
        if (idx > 0) {
          await delayMs(APP_CONSTANTS.SCREENSHOT.NSM_INTER_CAPTURE_DELAY_MS);
        }

        this.markNsmDetailCrawlCurrent(idx + 1, notice.num, item.billNo);

        const collect = async (): Promise<CachedNotice | null> => {
          try {
            const archivedAt = new Date();

            // Single Puppeteer session: HTML capture + screenshot + detail parse.
            // Previously these required getNsmDetail (plain HTTP, often blocked by
            // Waitingroom) + captureNsmDetailHtml (Puppeteer #1) + a deferred
            // captureNsmDetailScreenshot (Puppeteer #2).  captureNsmDetailFull
            // collapses all three into one browser launch.
            let proposalReason = '';
            let sourceTitle: string | null = item.billName;
            let contentBillNumber: string | null = null;
            let contentProposer: string | null = null;
            let contentProposalDate: string | null = null;
            let contentCommittee: string | null = null;
            let contentReferralDate: string | null = null;
            let contentNoticePeriod: string | null = null;
            let contentProposalSession: string | null = null;
            let sourceHtml: string | null = null;
            let sourceHtmlSha256: string | null = null;
            let httpMetadata: ArchiveHttpMetadata | null = null;
            let capturedScreenshot: Buffer | null = null;
            let captureError: unknown = null;

            try {
              const full = await this.crawlingCoreService.captureNsmDetailFull(
                item.billNo,
              );

              // HTML / metadata
              sourceHtml = full.html;
              sourceHtmlSha256 = computeSha256(full.html);
              httpMetadata = {
                // The page the capture really opened. `notice.link` is the
                // list's link to the bill, which does not have to be the page
                // the snapshot and its screenshot came from.
                requestUrl: full.requestUrl,
                responseUrl: full.responseUrl,
                fetchedAt: new Date().toISOString(),
                statusCode: full.statusCode,
              };

              // Detail fields parsed from the same page HTML
              if (full.detail) {
                const detail = full.detail as typeof full.detail & {
                  committee?: string;
                  referralDate?: string;
                  noticePeriod?: string;
                };

                proposalReason =
                  canonicalizeProposalReason(full.detail.proposalReason) ?? '';
                sourceTitle = full.detail.proposalInfo?.trim() || item.billName;
                contentBillNumber = full.detail.billNo?.trim() || null;
                contentProposer = full.detail.proposer?.trim() || null;
                contentProposalDate = full.detail.proposalDate?.trim() || null;
                contentCommittee =
                  detail.committee?.trim() || notice.committee || null;
                contentReferralDate = detail.referralDate?.trim() || null;
                contentNoticePeriod = detail.noticePeriod?.trim() || null;
                contentProposalSession = full.detail.session?.trim() || null;
              }

              // Screenshot captured in the same session
              capturedScreenshot = full.screenshot;
            } catch (error) {
              captureError = error;
              const message =
                error instanceof Error ? error.message : String(error);

              // A single Puppeteer-observed deletion signal can be a false
              // positive (session/anti-bot error pages reuse the same
              // template), so require an independent HTTP probe confirmation
              // before marking source_deleted — mirrors the backfill path.
              if (error instanceof NsmBillDeletedError) {
                // Runtime kill switch: skip source_deleted handling entirely
                // (no probe request, no event) when deletion detection is
                // disabled via CRAWLING_NSM_DELETION_DETECTION_ENABLED.
                if (!isNsmDeletionDetectionEnabled()) {
                  logAndBridge({
                    logger: this.logger,
                    method: 'log',
                    message: `Skipping source_deleted handling for bill ${item.billNo} during NSM archive: ${describeNsmDeletionDetectionDisabled()}`,
                    context: ArchiveOrchestratorService.name,
                    discordBridge: this.discordBridge,
                    bridgeLevel: BridgeLogLevel.VERBOSE,
                    bridgeMessage: `Skipped source_deleted handling for bill **${item.billNo}** (notice=${notice.num}): ${describeNsmDeletionDetectionDisabled()}`,
                    metadata: {
                      billNo: item.billNo,
                      noticeNum: notice.num,
                      responseUrl: error.responseUrl,
                      detectionDisabled: true,
                    },
                  });
                  return null;
                }

                const probeAlertMessage =
                  await this.crawlingCoreService.probeNsmDeletedBillAlert(
                    item.billNo,
                  );

                if (!probeAlertMessage) {
                  logAndBridge({
                    logger: this.logger,
                    method: 'warn',
                    message: `captureNsmDetailFull deletion signal not confirmed for bill ${item.billNo} during NSM archive; skipped source_deleted event`,
                    context: ArchiveOrchestratorService.name,
                    discordBridge: this.discordBridge,
                    bridgeLevel: BridgeLogLevel.WARN,
                    bridgeMessage: `NSM archive deletion signal was not confirmed for bill **${item.billNo}** (notice=${notice.num}); skipped source_deleted event`,
                    metadata: {
                      billNo: item.billNo,
                      noticeNum: notice.num,
                      responseUrl: error.responseUrl,
                      detectedAs: SourceDeletionDetectedAs.UNCONFIRMED,
                      detectionMethod:
                        SourceDeletionDetectionMethod.NSM_ERROR_WITHOUT_HTTP_PROBE_CONFIRMATION,
                    },
                  });
                  return null;
                }

                await this.appendSourceDeletedAndFlushNotifications(notice.num);
                logAndBridge({
                  logger: this.logger,
                  method: 'warn',
                  message: `captureNsmDetailFull detected deleted bill ${item.billNo} during NSM archive, marked source_deleted`,
                  context: ArchiveOrchestratorService.name,
                  discordBridge: this.discordBridge,
                  bridgeLevel: BridgeLogLevel.WARN,
                  bridgeMessage: `NSM archive detected deleted bill **${item.billNo}** (notice=${notice.num}), marked source_deleted`,
                  metadata: {
                    billNo: item.billNo,
                    noticeNum: notice.num,
                    responseUrl: error.responseUrl,
                    detectedAs: SourceDeletionDetectedAs.SOURCE_DELETED,
                    detectionMethod:
                      SourceDeletionDetectionMethod.NSM_ERROR_CONFIRMED_VIA_HTTP_PROBE,
                  },
                });
                return null;
              }

              logAndBridge({
                logger: this.logger,
                method: 'warn',
                message: `captureNsmDetailFull failed for bill ${item.billNo}: ${message}`,
                context: ArchiveOrchestratorService.name,
                discordBridge: this.discordBridge,
                bridgeLevel: BridgeLogLevel.VERBOSE,
                bridgeMessage: `NsmLmSts full capture failed for bill **${item.billNo}**: ${message}`,
                metadata: { billNo: item.billNo },
              });

              // Record the screenshot capture failure so the UI can display
              // the reason instead of silently showing "not yet captured".
              // Without this, the notice is archived with NULL screenshot and
              // NULL capture status, leaving the system unable to distinguish
              // between "not yet attempted" and "permanently failed".
              await this.noticeArchiveService.recordScreenshotCaptureFailure(
                notice.num,
                `captureNsmDetailFull failed: ${message}`,
              );
            }

            try {
              await this.noticeArchiveService.upsertNoticeArchive(notice, {
                proposalReason,
                title: sourceTitle,
                billNumber: contentBillNumber,
                proposer: contentProposer,
                proposalDate: contentProposalDate,
                committee: contentCommittee,
                referralDate: contentReferralDate,
                noticePeriod: contentNoticePeriod,
                proposalSession: contentProposalSession,
                sourceHtml,
                htmlSha256: sourceHtmlSha256,
                archivedAt,
                httpMetadata,
                screenshotBlob: capturedScreenshot,
                screenshotFormat: capturedScreenshot ? 'jpeg' : null,
              });

              if (!capturedScreenshot) {
                await this.recordInlineScreenshotFailure(
                  notice.num,
                  captureError,
                  ScreenshotFailureReason.SCREENSHOT_FAILED,
                );
              }

              const enriched: CachedNotice = {
                ...notice,
                proposalReason: proposalReason || null,
              };
              return enriched;
            } catch (error) {
              const message =
                error instanceof Error ? error.message : String(error);
              this.logger.error(
                `Failed to archive pending bill ${item.billNo}: ${message}`,
                error,
              );
              return null;
            }
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            this.logger.error(
              `Unexpected error while archiving pending bill ${item.billNo}: ${message}`,
              error,
            );
            return null;
          }
        };
        const result = await withArchiveEvidence(notice.num, collect);

        this.finishNsmDetailCrawlItem(result !== null);

        if (result !== null) {
          allArchived.push(result);
        }
      }

      await this.noticeArchiveService.flushQueuedChangeNotifications();

      return allArchived;
    } finally {
      this.endNsmDetailCrawlRun();
      await this.noticeArchiveService.endChangeNotificationCollection();
    }
  }

  /**
   * Enqueues notices for background screenshot capture.
   * Safe to call from outside this class (e.g. bootstrap backfill).
   * If a drain loop is already running the items are appended to the queue
   * and will be processed automatically - no second Puppeteer instance starts.
   */
  scheduleScreenshots(
    items: Array<{
      num: number;
      contentId: string;
      isDone: boolean;
      nsmBillNo?: string;
    }>,
  ): void {
    this.screenshotCoordinator.scheduleScreenshots(items);
  }

  /**
   * Drain loop: processes every notice in `screenshotQueue` one at a time
   * (sequential, bounded Puppeteer memory) until the queue is empty.
   * Sets `isCaptureRunning` for the duration so concurrent archiving cycles
   * that call `scheduleScreenshots` simply append to the queue instead of
   * spawning a second loop.
   */
  async onApplicationShutdown(signal?: string): Promise<void> {
    await this.screenshotCoordinator.handleShutdown(signal);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // proposalReason on-demand retry
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Recovers `proposalReason` for a single bill that was archived with an
   * empty value on the first attempt.
   *
   * Called by the proposalReason retry queue in CrawlingSchedulerService.
   * Two paths:
   * - contentId present (PAL-origin notice): read the reason from the National
   *   Assembly Bill Information System via LikmsCrawler — plain HTTP, no browser
   *   session.
   * - contentId missing (NSM-origin notice): the browser-based NsmLmSts detail
   *   capture, including its double-confirmed deletion probe.
   *
   * @returns The trimmed `proposalReason` string on success, or `null` when
   *   the fetch fails or the source still has no reason text.
   */
  async fetchAndUpdateProposalReason(
    num: number,
    billNo: string,
    contentId?: string | null,
  ): Promise<string | null> {
    return withArchiveEvidence(num, () =>
      this.recoverReason(num, billNo, contentId),
    );
  }

  private async recoverReason(
    num: number,
    billNo: string,
    contentId?: string | null,
  ): Promise<string | null> {
    const normalizedContentId = contentId?.trim() ?? '';
    if (normalizedContentId) {
      return this.fetchProposalReasonViaLikms(num, billNo, normalizedContentId);
    }

    // NSM-origin rows (no contentId) are recovered through the NSM detail
    // capture. Skip that browser path entirely when the NSM crawler is off.
    if (!isNsmCrawlerEnabled()) {
      LoggerUtils.debugDev(
        ArchiveOrchestratorService.name,
        `proposalReason backfill skipped for notice ${num}: NSM crawler is disabled (CRAWLING_NSM_ENABLED)`,
      );
      return null;
    }

    const normalizedBillNo = billNo.trim();
    if (!normalizedBillNo) {
      this.logger.warn(
        `proposalReason backfill skipped: empty billNo for notice ${num}`,
      );
      return null;
    }

    try {
      const full =
        await this.crawlingCoreService.captureNsmDetailFull(normalizedBillNo);
      const detail = full.detail as typeof full.detail & {
        committee?: string;
        referralDate?: string;
        noticePeriod?: string;
      };
      const proposalReason =
        canonicalizeProposalReason(full.detail?.proposalReason) ?? '';
      const proposalSession = full.detail?.session?.trim() || null;
      const billNumber = full.detail?.billNo?.trim() || null;
      const proposer = full.detail?.proposer?.trim() || null;
      const proposalDate = full.detail?.proposalDate?.trim() || null;
      const committee = detail?.committee?.trim() || null;
      const referralDate = detail?.referralDate?.trim() || null;
      const noticePeriod = detail?.noticePeriod?.trim() || null;

      // The retry already paid for a full capture, so hand every snapshot
      // artifact to the archive; only still-NULL columns are actually filled.
      const capturedHtml = full.html?.trim() ? full.html : '';
      const capturedScreenshot = full.screenshot?.length
        ? full.screenshot
        : undefined;

      await this.noticeArchiveService.updateNsmHtmlAndDetail(num, {
        html: capturedHtml,
        sha256: capturedHtml ? computeSha256(capturedHtml) : '',
        proposalReason,
        billNumber,
        proposer,
        proposalDate,
        committee,
        referralDate,
        noticePeriod,
        proposalSession,
        httpMetadata: capturedHtml
          ? {
              requestUrl: full.requestUrl,
              responseUrl: full.responseUrl,
              fetchedAt: new Date().toISOString(),
              statusCode: full.statusCode,
            }
          : null,
        screenshotBlob: capturedScreenshot,
        screenshotFormat: capturedScreenshot ? 'jpeg' : undefined,
      });

      if (!capturedScreenshot) {
        await this.noticeArchiveService.recordScreenshotCaptureFailure(
          num,
          formatScreenshotCaptureError(
            ScreenshotFailureReason.SCREENSHOT_FAILED,
          ),
        );
      }

      if (!proposalReason) {
        LoggerUtils.debugDev(
          ArchiveOrchestratorService.name,
          `[WARN] proposalReason backfill still empty for bill ${normalizedBillNo}`,
        );
        return null;
      }

      const latestReason =
        await this.noticeArchiveService.getLatestProposalReasonForNotice(num);
      if (
        !latestReason ||
        !matchesCapturedReason(
          num,
          latestReason,
          proposalReason,
          reasonWriteVersion(),
        )
      ) {
        this.logger.warn(
          `proposalReason backfill verification failed for bill ${normalizedBillNo} (notice=${num})`,
        );
        return null;
      }

      LoggerUtils.logDev(
        ArchiveOrchestratorService.name,
        `proposalReason backfill succeeded for bill ${normalizedBillNo} (${proposalReason.length} chars${proposalSession ? `, session=${proposalSession}` : ''})`,
      );
      return proposalReason;
    } catch (error) {
      if (error instanceof NsmBillDeletedError) {
        // Runtime kill switch: skip source_deleted handling entirely when
        // deletion detection is disabled via
        // CRAWLING_NSM_DELETION_DETECTION_ENABLED.
        if (!isNsmDeletionDetectionEnabled()) {
          logAndBridge({
            method: 'log',
            message: `Skipping source_deleted handling for bill ${normalizedBillNo} during proposalReason backfill: ${describeNsmDeletionDetectionDisabled()}`,
            logger: this.logger,
            context: ArchiveOrchestratorService.name,
            discordBridge: this.discordBridge,
            bridgeLevel: BridgeLogLevel.VERBOSE,
            bridgeMessage: `Skipped source_deleted handling for bill **${normalizedBillNo}** (notice=${num}): ${describeNsmDeletionDetectionDisabled()}`,
            metadata: {
              noticeNum: num,
              billNo: normalizedBillNo,
              responseUrl: error.responseUrl,
              detectionDisabled: true,
            },
          });
          return null;
        }

        const probeAlertMessage =
          await this.crawlingCoreService.probeNsmDeletedBillAlert(
            normalizedBillNo,
          );

        if (!probeAlertMessage) {
          logAndBridge({
            method: 'warn',
            message: `proposalReason backfill deletion signal not confirmed for bill ${normalizedBillNo}; skipping source_deleted event`,
            logger: this.logger,
            context: ArchiveOrchestratorService.name,
            discordBridge: this.discordBridge,
            bridgeLevel: BridgeLogLevel.WARN,
            bridgeMessage: `proposalReason backfill deletion signal was not confirmed for bill **${normalizedBillNo}**; skipped source_deleted event`,
            metadata: {
              noticeNum: num,
              billNo: normalizedBillNo,
              responseUrl: error.responseUrl,
              detectedAs: SourceDeletionDetectedAs.UNCONFIRMED,
              detectionMethod:
                SourceDeletionDetectionMethod.NSM_ERROR_WITHOUT_HTTP_PROBE_CONFIRMATION,
            },
          });
          return null;
        }

        await this.appendSourceDeletedAndFlushNotifications(num);

        const message = probeAlertMessage;
        logAndBridge({
          method: 'warn',
          message: `proposalReason backfill confirmed deleted NSM bill ${normalizedBillNo}: ${message}`,
          logger: this.logger,
          context: ArchiveOrchestratorService.name,
          discordBridge: this.discordBridge,
          bridgeLevel: BridgeLogLevel.WARN,
          bridgeMessage: `proposalReason backfill confirmed deleted NSM bill **${normalizedBillNo}**: ${message}`,
          metadata: {
            noticeNum: num,
            billNo: normalizedBillNo,
            responseUrl: error.responseUrl,
            detectedAs: SourceDeletionDetectedAs.SOURCE_DELETED,
            detectionMethod:
              SourceDeletionDetectionMethod.NSM_ERROR_CONFIRMED_VIA_HTTP_PROBE,
          },
        });
        return null;
      }

      const message = error instanceof Error ? error.message : String(error);
      const isTimeoutError = /timeout/i.test(message);
      // The timeout fallback probe is part of deletion detection, so it is
      // skipped when CRAWLING_NSM_DELETION_DETECTION_ENABLED is off.
      if (isTimeoutError && isNsmDeletionDetectionEnabled()) {
        const deletionAlertMessage =
          await this.crawlingCoreService.probeNsmDeletedBillAlert(
            normalizedBillNo,
          );
        if (deletionAlertMessage) {
          await this.appendSourceDeletedAndFlushNotifications(num);

          logAndBridge({
            method: 'warn',
            message: `proposalReason backfill detected deleted NSM bill ${normalizedBillNo} via HTTP probe: ${deletionAlertMessage}`,
            logger: this.logger,
            context: ArchiveOrchestratorService.name,
            discordBridge: this.discordBridge,
            bridgeLevel: BridgeLogLevel.WARN,
            bridgeMessage: `proposalReason backfill detected deleted NSM bill **${normalizedBillNo}** via HTTP probe: ${deletionAlertMessage}`,
            metadata: {
              noticeNum: num,
              billNo: normalizedBillNo,
              detectedAs: SourceDeletionDetectedAs.SOURCE_DELETED,
              detectionMethod:
                SourceDeletionDetectionMethod.HTTP_PROBE_AFTER_TIMEOUT,
            },
          });
          return null;
        }
      }

      logAndBridge({
        method: 'warn',
        message: `proposalReason backfill failed for bill ${normalizedBillNo}: ${message}`,
        logger: this.logger,
        context: ArchiveOrchestratorService.name,
        discordBridge: this.discordBridge,
        bridgeLevel: BridgeLogLevel.WARN,
        bridgeMessage: `proposalReason backfill failed for bill **${normalizedBillNo}**: ${message}`,
        metadata: { noticeNum: num, billNo: normalizedBillNo },
      });
      return null;
    }
  }

  /**
   * Recovers the proposalReason of a PAL-origin notice (contentId present)
   * from the National Assembly Bill Information System
   * (likms.assembly.go.kr) through LikmsCrawler.
   *
   * Unlike the NSM path this never touches snapshot artifacts: PAL rows
   * already captured source HTML/screenshot inline, and archive rows are
   * immutable, so the recovered reason is appended to the diffchain only.
   *
   * @returns The canonicalized `proposalReason` on success, or `null` when
   *   likms returned nothing or the repair could not be persisted.
   */
  private async fetchProposalReasonViaLikms(
    num: number,
    billNo: string,
    contentId: string,
  ): Promise<string | null> {
    try {
      const rawProposalReason =
        await this.crawlingCoreService.getProposalReasonViaLikms(contentId);
      const proposalReason =
        canonicalizeProposalReason(rawProposalReason) ?? '';

      if (!proposalReason) {
        LoggerUtils.debugDev(
          ArchiveOrchestratorService.name,
          `[WARN] proposalReason backfill still empty for contentId ${contentId} (notice=${num})`,
        );
        return null;
      }

      await this.noticeArchiveService.appendLikmsProposalReasonRepair(
        num,
        proposalReason,
      );

      const latestReason =
        await this.noticeArchiveService.getLatestProposalReasonForNotice(num);
      if (
        !latestReason ||
        !matchesCapturedReason(
          num,
          latestReason,
          proposalReason,
          reasonWriteVersion(),
        )
      ) {
        this.logger.warn(
          `proposalReason backfill verification failed for contentId ${contentId} (notice=${num})`,
        );
        return null;
      }

      LoggerUtils.logDev(
        ArchiveOrchestratorService.name,
        `proposalReason backfill succeeded via likms for contentId ${contentId} (${proposalReason.length} chars)`,
      );
      return proposalReason;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logAndBridge({
        method: 'warn',
        message: `proposalReason backfill (likms) failed for contentId ${contentId}: ${message}`,
        logger: this.logger,
        context: ArchiveOrchestratorService.name,
        discordBridge: this.discordBridge,
        bridgeLevel: BridgeLogLevel.WARN,
        bridgeMessage: `proposalReason backfill (likms) failed for contentId **${contentId}**: ${message}`,
        metadata: { noticeNum: num, billNo, contentId },
      });
      return null;
    }
  }

  /**
   * Appends a source_deleted invalidation event and flushes queued
   * change-notification payloads immediately so retry-driven deletions
   * are not left waiting on timer-based flush.
   */
  private async appendSourceDeletedAndFlushNotifications(
    noticeNum: number,
  ): Promise<void> {
    try {
      await this.noticeArchiveService.appendSourceDeletedEventByNoticeNum(
        noticeNum,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `failed to append source_deleted event for notice ${noticeNum}: ${message}`,
      );
      return;
    }

    try {
      await this.noticeArchiveService.flushQueuedChangeNotifications();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `failed to flush change notifications after source_deleted invalidation for notice ${noticeNum}: ${message}`,
      );
    }
  }

  /**
   * Probes a batch of existing archived NSM bills via their detail pages to
   * detect bills that the NSM portal has deleted but the list API still returns.
   *
   * This catches the gap where markSourceDeletedByMissingNsmNums (list-based)
   * misses bills that are still in the NSM list but have "안건정보가 없습니다"
   * on their detail page.
   *
   * Uses captureNsmDetailFull (Puppeteer) which handles the Waitingroom.
   * A capture failure (NsmBillDeletedError or otherwise) is only confirmed
   * as deletion via a separate, independent HTTP probe.
   */
  async probeExistingNsmBillsForSourceDeletion(
    limit: number = 50,
  ): Promise<number> {
    // A disabled NSM crawler must not run the NSM detail probe at all (no
    // candidate query, no Puppeteer captures, no HTTP probes).
    if (!isNsmCrawlerEnabled()) {
      logAndBridge({
        logger: this.logger,
        method: 'log',
        message:
          'NSM detail probe skipped: NSM crawler is disabled (CRAWLING_NSM_ENABLED)',
        context: ArchiveOrchestratorService.name,
        discordBridge: this.discordBridge,
        bridgeLevel: BridgeLogLevel.DEBUG,
        bridgeMessage:
          'NSM detail probe skipped: NSM crawler is disabled (CRAWLING_NSM_ENABLED)',
      });
      return 0;
    }

    // Runtime kill switch: skip the whole probe batch (candidate query,
    // Puppeteer captures and HTTP probes) when deletion detection is
    // disabled via CRAWLING_NSM_DELETION_DETECTION_ENABLED.
    if (!isNsmDeletionDetectionEnabled()) {
      logAndBridge({
        logger: this.logger,
        method: 'log',
        message: `NSM detail probe skipped: ${describeNsmDeletionDetectionDisabled()}`,
        context: ArchiveOrchestratorService.name,
        discordBridge: this.discordBridge,
        bridgeLevel: BridgeLogLevel.DEBUG,
        bridgeMessage: `NSM detail probe skipped: ${describeNsmDeletionDetectionDisabled()}`,
      });
      return 0;
    }

    // Probe ALL content_bill_number IS NULL bills first (high priority),
    // then fill remaining slots with rotating broader pool.
    const candidates =
      await this.noticeArchiveService.getActiveNsmBillsForProbe(limit);

    if (candidates.length === 0) return 0;

    logAndBridge({
      logger: this.logger,
      method: 'log',
      message: `NSM detail probe starting: ${candidates.length} candidates [${candidates
        .slice(0, 5)
        .map((c) => c.noticeNum)
        .join(', ')}${candidates.length > 5 ? '...' : ''}]`,
      context: ArchiveOrchestratorService.name,
      discordBridge: this.discordBridge,
      bridgeLevel: BridgeLogLevel.DEBUG,
      bridgeMessage: `NSM detail probe starting: **${candidates.length}** candidate(s)`,
      metadata: { candidateCount: candidates.length },
    });

    let markedCount = 0;
    let probedCount = 0;
    for (const candidate of candidates) {
      const billNo =
        candidate.contentBillNumber ?? candidate.noticeNum.toString();
      probedCount++;

      try {
        await this.crawlingCoreService.captureNsmDetailFull(billNo);
        // No error — bill is alive on NSM detail page.
        LoggerUtils.debugDev(
          'ArchiveOrchestratorService',
          `NSM detail probe [${probedCount}/${candidates.length}] bill ${billNo}: alive`,
        );
      } catch (error) {
        // Regardless of whether Puppeteer threw NsmBillDeletedError or some
        // other error (timeout, Waitingroom), a single capture is not enough
        // evidence of deletion — session/anti-bot error pages can reuse the
        // same 'Bill information not found' template. Always require an independent
        // HTTP probe confirmation before marking source_deleted.
        const detectionMethod =
          error instanceof NsmBillDeletedError
            ? SourceDeletionDetectionMethod.NSM_ERROR_CONFIRMED_VIA_HTTP_PROBE
            : SourceDeletionDetectionMethod.HTTP_PROBE_AFTER_TIMEOUT;
        const probeMessage =
          await this.crawlingCoreService.probeNsmDeletedBillAlert(billNo);
        if (probeMessage) {
          await this.appendSourceDeletedAndFlushNotifications(
            candidate.noticeNum,
          );
          markedCount++;
          logAndBridge({
            logger: this.logger,
            method: 'warn',
            message: `NSM detail probe [${probedCount}/${candidates.length}] confirmed deleted bill ${billNo} via HTTP probe (notice=${candidate.noticeNum}): ${probeMessage}`,
            context: ArchiveOrchestratorService.name,
            discordBridge: this.discordBridge,
            bridgeLevel: BridgeLogLevel.WARN,
            bridgeMessage: `NSM detail probe confirmed deleted bill **${billNo}** (notice=${candidate.noticeNum}), marked source_deleted: ${probeMessage}`,
            metadata: {
              billNo,
              noticeNum: candidate.noticeNum,
              detectedAs: SourceDeletionDetectedAs.SOURCE_DELETED,
              detectionMethod,
            },
          });
        } else {
          const msg = error instanceof Error ? error.message : String(error);
          logAndBridge({
            logger: this.logger,
            method: 'debug',
            message: `NSM detail probe [${probedCount}/${candidates.length}] bill ${billNo}: skipped (${msg.slice(0, 80)})`,
            context: ArchiveOrchestratorService.name,
            discordBridge: this.discordBridge,
            bridgeLevel: BridgeLogLevel.VERBOSE,
            bridgeMessage: `NSM detail probe deletion signal was not confirmed for bill **${billNo}** (notice=${candidate.noticeNum})`,
            metadata: {
              billNo,
              noticeNum: candidate.noticeNum,
              detectedAs: SourceDeletionDetectedAs.UNCONFIRMED,
              detectionMethod:
                SourceDeletionDetectionMethod.NSM_ERROR_WITHOUT_HTTP_PROBE_CONFIRMATION,
            },
          });
        }
      }
    }

    logAndBridge({
      logger: this.logger,
      method: 'log',
      message: `NSM detail probe done: probed=${probedCount}, marked=${markedCount}`,
      context: ArchiveOrchestratorService.name,
      discordBridge: this.discordBridge,
      bridgeLevel: BridgeLogLevel.DEBUG,
      bridgeMessage: `NSM detail probe done: probed **${probedCount}**, marked **${markedCount}**`,
      metadata: { probedCount, markedCount },
    });
    return markedCount;
  }

  /**
   * Filters out notices that have already been archived.
   * @param notices An array of notices to be filtered.
   * @returns A promise that resolves to an array of notices that are not yet archived.
   */
  async filterAlreadyArchivedNotices<T extends { num: number }>(
    notices: T[],
  ): Promise<T[]> {
    if (notices.length === 0) {
      return [];
    }

    const normalizedNums = notices
      .map((notice) => normalizeNoticeNum(notice.num))
      .filter((num): num is number => num !== null);

    if (normalizedNums.length === 0) {
      return notices;
    }

    const existingNoticeNums =
      await this.noticeArchiveService.getExistingNoticeNumSet(normalizedNums);

    const filtered = notices.filter((notice) => {
      const normalizedNum = normalizeNoticeNum(notice.num);
      if (normalizedNum === null) {
        return true;
      }
      return !existingNoticeNums.has(normalizedNum);
    });

    logAndBridge({
      method: 'verbose',
      message: `archive filter stats total=${notices.length} new=${filtered.length} alreadyArchived=${notices.length - filtered.length}`,
      context: ArchiveOrchestratorService.name,
      discordBridge: this.discordBridge,
      bridgeLevel: BridgeLogLevel.VERBOSE,
      bridgeMessage: `Archive filter: **${filtered.length}** new out of **${notices.length}** (${notices.length - filtered.length} already archived)`,
      metadata: {
        total: notices.length,
        newCount: filtered.length,
        alreadyArchived: notices.length - filtered.length,
      },
    });

    return filtered;
  }

  /**
   * Fetches the HTML source of the notice page and captures relevant HTTP metadata.
   * @param link The URL of the notice page to capture.
   * @returns An object containing the captured HTML, its SHA-256 hash, and HTTP metadata.
   * @throws Will throw an error if the fetch operation fails, returns a non-2xx status,
   *   or if the captured HTML is empty.
   */
  private async captureNoticePageSource(link: string): Promise<{
    html: string;
    sha256: string;
    httpMetadata: ArchiveHttpMetadata;
  }> {
    const { userAgent, customHeaders } = createCrawlerFetchHeaders();
    const response = await fetchHtmlPage(link, {
      userAgent,
      customHeaders,
      timeoutMs: 15000,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `HTTP ${response.status} ${response.statusText} fetching ${link}`,
      );
    }

    const html = response.data;

    if (!html.trim()) {
      throw new Error('Captured HTML is empty');
    }

    return {
      html,
      sha256: computeSha256(html),
      httpMetadata: {
        requestUrl: link,
        responseUrl:
          response.request?.res?.responseUrl ?? response.config.url ?? link,
        fetchedAt: new Date().toISOString(),
        statusCode: response.status,
        contentType: this.normalizeHeaderValue(
          response.headers['content-type'],
        ),
        etag: this.normalizeHeaderValue(response.headers.etag),
        lastModified: this.normalizeHeaderValue(
          response.headers['last-modified'],
        ),
      },
    };
  }
}
