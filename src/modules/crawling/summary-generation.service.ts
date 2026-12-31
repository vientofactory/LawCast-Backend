import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { type ITableData } from 'pal-crawl';
import { APP_CONSTANTS } from '../../config/app.config';
import {
  type AISummaryStatus,
  type CachedNotice,
} from '../../types/cache.types';
import { LoggerUtils } from '../../utils/logger.utils';
import { AiSummaryService } from '../ai-summary/ai-summary.service';
import {
  NoticeArchiveService,
  type ArchiveSummaryState,
} from '../notice/notice-archive.service';
import { CrawlingCoreService } from './crawling-core.service';
import {
  AI_SUMMARY_STATUS,
  isSummaryNotRequested,
  isSummaryUnavailable,
} from './utils/ai-summary-status.utils';

/** Own notice source resolution, cache/state decisions and statuses, not model execution. */
@Injectable()
export class SummaryGenerationService {
  private readonly logger = LoggerUtils.getContextLogger(
    SummaryGenerationService.name,
  );
  // A live title can differ from the list title. Associate the returned deadline
  // with the list snapshot, never with a notice number alone.
  private readonly deferredSources = new Map<
    number,
    { fingerprint: string; retryAt: number; status: AISummaryStatus }
  >();
  private readonly LOG_PREFIX = {
    OLLAMA: '[Ollama]',
  };

  constructor(
    private aiSummaryService: AiSummaryService,
    private crawlingCoreService: CrawlingCoreService,
    private noticeArchiveService: NoticeArchiveService,
  ) {}

  /**
   * Adds summaries to the provided notices.
   * @param notices The list of notices to enrich with summaries.
   * @param existingNotices A map of notice numbers to existing cached notices, used for cache lookups.
   * @param archiveSummaryStates A map of notice numbers to their archive summary states, used for archive lookups.
   * @param options Additional options for logging and retry behavior.
   * @returns A new list of notices with summaries added where applicable.
   */
  async enrichNoticesWithSummary(
    notices: ITableData[],
    existingNotices: Map<number, CachedNotice> = new Map(),
    archiveSummaryStates: Map<number, ArchiveSummaryState> = new Map(),
    options: {
      logOllamaActivity?: boolean;
      phase?: string;
      retryUnavailableArchiveSummary?: boolean;
    } = {},
  ): Promise<CachedNotice[]> {
    const {
      logOllamaActivity = false,
      phase = 'runtime',
      retryUnavailableArchiveSummary = false,
    } = options;

    const summaryConcurrency = APP_CONSTANTS.CRAWLING.SUMMARY_CONCURRENCY;

    return this.mapWithConcurrency(
      notices,
      summaryConcurrency,
      async (notice, index) => {
        const existingNotice = existingNotices.get(notice.num);
        const cachedSummary = existingNotice?.aiSummary;

        if (cachedSummary?.trim()) {
          if (logOllamaActivity) {
            this.logOllama(
              `Skipping notice ${index + 1}/${notices.length} (cache hit: num=${notice.num})`,
              phase,
            );
          }

          return {
            ...notice,
            aiSummary: cachedSummary,
            aiSummaryStatus: AI_SUMMARY_STATUS.READY,
          };
        }

        const archivedSummaryState = archiveSummaryStates.get(notice.num);

        // Skip generation only for terminal states (ready / not_supported).
        // `not_requested` means the row has not entered the summary pipeline yet.
        if (
          archivedSummaryState &&
          !isSummaryNotRequested(archivedSummaryState.aiSummaryStatus)
        ) {
          const shouldRetry =
            retryUnavailableArchiveSummary &&
            isSummaryUnavailable(archivedSummaryState.aiSummaryStatus);
          if (!shouldRetry) {
            if (logOllamaActivity) {
              this.logOllama(
                `Skipping notice ${index + 1}/${notices.length} (archive hit: num=${notice.num})`,
                phase,
              );
            }

            return {
              ...notice,
              aiSummary: archivedSummaryState.aiSummary,
              aiSummaryStatus: archivedSummaryState.aiSummaryStatus,
            };
          }

          if (logOllamaActivity) {
            this.logOllama(
              `Retry summary ${index + 1}/${notices.length} (archive unavailable: num=${notice.num})`,
              phase,
            );
          }
        }

        const summaryResult = await this.generateSummaryForNotice(notice, {
          logOllamaActivity,
          phase,
          index,
          total: notices.length,
        });

        return {
          ...notice,
          aiSummary: summaryResult.aiSummary,
          aiSummaryStatus: summaryResult.aiSummaryStatus,
        };
      },
    );
  }

  /**
   * Generates a summary for a single notice.
   * @param notice The notice to generate a summary for.
   * @param options Additional options for logging and progress tracking.
   * @returns An object containing the generated summary and its status.
   */
  async generateSummaryForNotice(
    notice: ITableData | CachedNotice,
    options: {
      logOllamaActivity?: boolean;
      phase?: string;
      index?: number;
      total?: number;
    } = {},
  ): Promise<{ aiSummary: string | null; aiSummaryStatus: AISummaryStatus }> {
    const {
      logOllamaActivity = false,
      phase = 'runtime',
      index,
      total,
    } = options;

    const progressLabel =
      typeof index === 'number' && typeof total === 'number'
        ? `${index + 1}/${total}`
        : '?/?';

    if (!this.isAiSummaryEnabled()) {
      if (logOllamaActivity) {
        this.logOllama(
          `Skip summary ${progressLabel} (num=${notice.num}) - AI summary disabled`,
          phase,
        );
      }

      return {
        aiSummary: null,
        aiSummaryStatus: AI_SUMMARY_STATUS.NOT_REQUESTED,
      };
    }

    if (!notice.contentId) {
      // NsmLmSts bills (proposing status) have no contentId but may have proposalReason
      // stored in the archive snapshot or, after bootstrap repair, in the change chain.
      const latestReason = await this.resolveSummaryProposalReason(
        notice,
        null,
      );

      if (!latestReason) {
        if (logOllamaActivity) {
          this.logOllama(
            `Skip summary ${progressLabel} (num=${notice.num}) - no contentId and no proposalReason available in archive or change chain`,
            phase,
          );
        }
        return {
          aiSummary: null,
          aiSummaryStatus: AI_SUMMARY_STATUS.NOT_SUPPORTED,
        };
      }

      if (logOllamaActivity) {
        this.logOllama(
          `Request summary ${progressLabel} (num=${notice.num}, NsmLmSts resolved reason)`,
          phase,
        );
      }

      try {
        return await this.summarizeResolvedSource(
          notice.subject,
          latestReason,
          {
            logOllamaActivity,
            phase,
            progressLabel,
            identity: `num=${notice.num}`,
          },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (logOllamaActivity) {
          this.warnOllama(
            `Summary failed ${progressLabel} (num=${notice.num}): ${message}`,
            phase,
          );
        }
        this.logger.warn(
          `Failed to generate summary for notice ${notice.num}: ${message}`,
        );
        return {
          aiSummary: null,
          aiSummaryStatus: AI_SUMMARY_STATUS.UNAVAILABLE,
        };
      }
    }

    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          notice.contentId,
          notice.subject,
          (notice as CachedNotice).proposalReason?.trim() ?? '',
        ]),
      )
      .digest('hex');
    const cached = this.deferredSources.get(notice.num);
    if (cached) {
      if (cached.fingerprint === fingerprint && cached.retryAt > Date.now()) {
        return { aiSummary: null, aiSummaryStatus: cached.status };
      }
      this.deferredSources.delete(notice.num);
    }
    try {
      const content = await this.crawlingCoreService.getContent(
        notice.contentId,
      );

      // A contentId row is not guaranteed to carry its `proposalReason` in the
      // live PAL payload: the text can live only in the archive snapshot or in
      // the change chain, where a LIKMS repair appended it after the initial
      // archive. Resolve those sources before declaring the row unsupported.
      const proposalReason = await this.resolveSummaryProposalReason(
        notice,
        content?.proposalReason,
      );

      if (!proposalReason) {
        if (logOllamaActivity) {
          this.logOllama(
            `Skip summary ${progressLabel} (contentId=${notice.contentId}) - no proposalReason in content payload, archive snapshot, or change chain`,
            phase,
          );
        }

        return {
          aiSummary: null,
          aiSummaryStatus: AI_SUMMARY_STATUS.NOT_SUPPORTED,
        };
      }

      if (logOllamaActivity) {
        this.logOllama(
          `Request summary ${progressLabel} (contentId=${notice.contentId})`,
          phase,
        );
      }

      return await this.summarizeResolvedSource(
        content?.title || notice.subject,
        proposalReason,
        {
          logOllamaActivity,
          phase,
          progressLabel,
          identity: `contentId=${notice.contentId}`,
          source: { num: notice.num, fingerprint },
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      if (logOllamaActivity) {
        this.warnOllama(
          `Summary failed ${progressLabel} (contentId=${notice.contentId}): ${message}`,
          phase,
        );
      }

      this.logger.warn(
        `Failed to generate summary for contentId ${notice.contentId}: ${message}`,
      );
      return {
        aiSummary: null,
        aiSummaryStatus: AI_SUMMARY_STATUS.UNAVAILABLE,
      };
    }
  }

  /** Share inference/result mapping without moving source resolution or caller error boundaries. */
  private async summarizeResolvedSource(
    title: string,
    proposalReason: string,
    context: {
      logOllamaActivity: boolean;
      phase: string;
      progressLabel: string;
      identity: string;
      source?: { num: number; fingerprint: string };
    },
  ): Promise<{ aiSummary: string | null; aiSummaryStatus: AISummaryStatus }> {
    const result = await this.aiSummaryService.summarizeWithOutcome(
      title,
      proposalReason,
    );
    const { summary, status } = result;
    if (context.logOllamaActivity) {
      this.logOllama(
        `Response summary ${context.progressLabel} (${context.identity}, success=${!!summary})`,
        context.phase,
      );
    }
    const aiSummaryStatus =
      status === 'accepted'
        ? AI_SUMMARY_STATUS.READY
        : status === 'unavailable'
          ? AI_SUMMARY_STATUS.UNAVAILABLE
          : AI_SUMMARY_STATUS.NOT_SUPPORTED;
    if (context.source && result.status !== 'accepted' && result.retryAt) {
      if (this.deferredSources.size >= APP_CONSTANTS.CACHE.MAX_SIZE) {
        this.deferredSources.delete(this.deferredSources.keys().next().value!);
      }
      this.deferredSources.set(context.source.num, {
        fingerprint: context.source.fingerprint,
        retryAt: result.retryAt,
        status: aiSummaryStatus,
      });
    }
    return { aiSummary: summary, aiSummaryStatus };
  }

  /**
   * Resolves the `proposalReason` a summary request should use.
   *
   * Precedence:
   * 1. `liveReason` - the reason carried by a freshly fetched source payload.
   * 2. `notice.proposalReason` - a reason the caller already resolved (archive
   *    snapshot or a recovery fetch).
   * 3. The latest reason recorded in the change chain, which is where a LIKMS
   *    repair lands when the snapshot column was archived empty.
   *
   * @param notice The notice the summary is generated for.
   * @param liveReason The reason from the live payload, when one was fetched.
   * @returns The resolved reason, or `null` when no source carries one.
   */
  private async resolveSummaryProposalReason(
    notice: ITableData | CachedNotice,
    liveReason: string | null | undefined,
  ): Promise<string | null> {
    const trimmedLiveReason = liveReason?.trim();
    if (trimmedLiveReason) {
      return trimmedLiveReason;
    }

    const storedReason = (notice as CachedNotice).proposalReason?.trim();
    if (storedReason) {
      return storedReason;
    }

    const chainedReason =
      await this.noticeArchiveService.getLatestProposalReasonForNotice(
        notice.num,
      );

    return chainedReason?.trim() || null;
  }

  /**
   * Checks if AI summary generation is enabled.
   * @returns A boolean indicating whether AI summary generation is enabled.
   */
  isAiSummaryEnabled(): boolean {
    return this.aiSummaryService.isEnabled();
  }

  /**
   * Gets the log prefix for Ollama-related messages.
   * @param phase Optional phase to include in the prefix.
   * @returns The log prefix string.
   */
  private getOllamaPrefix(phase?: string): string {
    if (!phase) {
      return this.LOG_PREFIX.OLLAMA;
    }

    return `${this.LOG_PREFIX.OLLAMA}[${phase}]`;
  }

  /**
   * Logs an Ollama-related message.
   * @param message The message to log.
   * @param phase Optional phase to include in the log prefix.
   */
  private logOllama(message: string, phase?: string): void {
    this.logger.log(`${this.getOllamaPrefix(phase)} ${message}`);
  }

  /**
   * Logs a warning for Ollama-related messages.
   * @param message The warning message to log.
   * @param phase Optional phase to include in the log prefix.
   */
  private warnOllama(message: string, phase?: string): void {
    this.logger.warn(`${this.getOllamaPrefix(phase)} ${message}`);
  }

  /**
   * Maps an array of items to a new array using a mapper function with concurrency control.
   * @param items The array of items to map.
   * @param concurrency The maximum number of concurrent operations.
   * @param mapper The async mapper function to apply to each item.
   * @returns A promise that resolves to an array of mapped results.
   */
  private async mapWithConcurrency<T, R>(
    items: T[],
    concurrency: number,
    mapper: (item: T, index: number) => Promise<R>,
  ): Promise<R[]> {
    if (items.length === 0) {
      return [];
    }

    const limit = Math.max(1, concurrency);
    const results = new Array<R>(items.length);
    let nextIndex = 0;

    const worker = async () => {
      while (true) {
        const currentIndex = nextIndex;
        nextIndex += 1;

        if (currentIndex >= items.length) {
          return;
        }

        results[currentIndex] = await mapper(items[currentIndex], currentIndex);
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, () => worker()),
    );

    return results;
  }
}
