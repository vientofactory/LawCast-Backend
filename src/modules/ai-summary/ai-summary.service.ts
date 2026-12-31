import { createHash } from 'node:crypto';
import { APP_CONSTANTS } from '../../config/app.config';
import { CacheService } from '../cache/cache.service';
import { Injectable } from '@nestjs/common';
import { LoggerUtils } from '../../utils/logger.utils';
import {
  OllamaClientService,
  type OllamaRuntimeMetrics,
} from '../ollama/ollama-client.service';
import {
  AI_SUMMARY_MODEL_NUM_PREDICT,
  AI_SUMMARY_MODEL_TEMPERATURE,
} from './ai-summary-prompt.util';
import {
  type PreparedAiSummary,
  prepareAiSummary,
  validateAiSummaryOutput,
  prepareAiSummaryRetry,
} from './ai-summary.guardrail';

export interface AiSummaryRuntimeMetrics extends OllamaRuntimeMetrics {
  summary: {
    total: number;
    success: number;
    failed: number;
    skipped: number;
    inputBlocked: number;
    outputRejected: number;
    transportFailed: number;
    retryDeferred: number;
    successRate: number;
    lastLatencyMs: number | null;
    lastSuccessAt: string | null;
    lastFailureAt: string | null;
    lastError: string | null;
  };
}

export type SummaryOutcome =
  | { status: 'accepted'; summary: string }
  | {
      status: 'blocked' | 'rejected' | 'unavailable';
      summary: null;
      retryAt?: number;
    };

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const TRANSPORT_DELAYS = [5 * MINUTE, 30 * MINUTE, 6 * 60 * MINUTE, DAY];
type RetryState = {
  status: 'rejected' | 'unavailable';
  failures: number;
  retryAt: number;
};

@Injectable()
export class AiSummaryService {
  private readonly logger = LoggerUtils.getContextLogger(AiSummaryService.name);
  private summaryTotal = 0;
  private summarySuccess = 0;
  private summaryFailed = 0;
  private summarySkipped = 0;
  private inputBlocked = 0;
  private outputRejected = 0;
  private transportFailed = 0;
  private retryDeferred = 0;
  // Keep only hashes and deadlines; Redis may return a miss on connection loss.
  private readonly localRetries = new Map<string, RetryState>();
  private lastSummaryLatencyMs: number | null = null;
  private lastSummarySuccessAt: Date | null = null;
  private lastSummaryFailureAt: Date | null = null;
  private lastSummaryError: string | null = null;

  private readonly pending = new Map<string, Promise<SummaryOutcome>>();

  constructor(
    private readonly ollamaClient: OllamaClientService,
    private readonly cache: CacheService,
  ) {}

  isEnabled(): boolean {
    return this.ollamaClient.isEnabled();
  }

  /** Run the summary policy with blocking input/output guards and at most two model calls. */
  async summarizeProposal(
    title: string,
    proposalReason: string,
  ): Promise<string | null> {
    return (await this.summarizeWithOutcome(title, proposalReason)).summary;
  }

  async summarizeWithOutcome(
    title: string,
    proposalReason: string,
  ): Promise<SummaryOutcome> {
    if (!this.ollamaClient.isConfigured()) {
      this.summarySkipped += 1;
      return { status: 'unavailable', summary: null };
    }
    const input = prepareAiSummary(title, proposalReason);
    if (input.status === 'blocked') {
      this.inputBlocked++;
      this.summarySkipped += 1;
      return { status: 'blocked', summary: null };
    }
    // Never store proposal text. A new model, source or prompt gets a fresh budget.
    const key =
      'summary:retry:v1:' +
      createHash('sha256')
        .update(
          JSON.stringify([
            this.ollamaClient.model,
            proposalReason,
            input.prepared.prompt,
          ]),
        )
        .digest('hex');
    const running = this.pending.get(key);
    if (running) return running;
    const task = this.runEligible(key, input.prepared);
    this.pending.set(key, task);
    try {
      return await task;
    } finally {
      this.pending.delete(key);
    }
  }

  private remember(key: string, state: RetryState): void {
    this.localRetries.delete(key);
    if (this.localRetries.size >= APP_CONSTANTS.CACHE.MAX_SIZE) {
      this.localRetries.delete(this.localRetries.keys().next().value!);
    }
    this.localRetries.set(key, state);
  }

  private async runEligible(
    key: string,
    prepared: PreparedAiSummary,
  ): Promise<SummaryOutcome> {
    let prior = this.localRetries.get(key);
    if (!prior || prior.retryAt <= Date.now()) {
      const shared = await this.cache.getObject<RetryState>(key);
      if (shared && (!prior || shared.retryAt >= prior.retryAt)) {
        prior = shared;
        this.remember(key, shared);
      } else if (prior && prior.retryAt + DAY <= Date.now()) {
        this.localRetries.delete(key);
        prior = undefined;
      }
    }
    if (prior && prior.retryAt > Date.now()) {
      this.summarySkipped++;
      this.retryDeferred++;
      return { status: prior.status, summary: null, retryAt: prior.retryAt };
    }
    const result = await this.generate(prepared);
    if (result.status === 'accepted') {
      if (prior) {
        this.localRetries.delete(key);
        await this.cache.deleteKey(key);
      }
    } else if (
      result.status === 'rejected' ||
      result.status === 'unavailable'
    ) {
      const failures =
        prior?.status === 'unavailable' && result.status === 'unavailable'
          ? Math.min(prior.failures + 1, TRANSPORT_DELAYS.length)
          : 1;
      const delay =
        result.status === 'rejected' ? DAY : TRANSPORT_DELAYS[failures - 1];
      // Keep the count beyond the cooldown so a later scheduler pass backs off.
      const state = {
        status: result.status,
        failures,
        retryAt: Date.now() + delay,
      };
      this.remember(key, state);
      await this.cache.setObject<RetryState>(key, state, delay + DAY);
      return { ...result, retryAt: state.retryAt };
    }
    return result;
  }

  private async generate(prepared: PreparedAiSummary): Promise<SummaryOutcome> {
    this.summaryTotal += 1;
    const startedAt = Date.now();
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const raw = await this.ollamaClient.generate({
          prompt: prepared.prompt,
          format: prepared.schema,
          options: {
            temperature: AI_SUMMARY_MODEL_TEMPERATURE,
            num_predict: AI_SUMMARY_MODEL_NUM_PREDICT,
          },
        });
        const output = validateAiSummaryOutput(raw, prepared);
        if (output.status === 'accepted') {
          this.lastSummaryLatencyMs = Date.now() - startedAt;
          this.summarySuccess += 1;
          this.lastSummarySuccessAt = new Date();
          this.lastSummaryError = null;
          return { status: 'accepted', summary: output.summary };
        }
        if (attempt === 0)
          prepared = prepareAiSummaryRetry(prepared, output.sourceId);
        // Log only decision metadata, never the source, prompt or raw provider response.
        this.logger.debug(
          `Output guard rejected attempt ${attempt + 1}: ${output.reason}`,
        );
      }
      this.lastSummaryLatencyMs = Date.now() - startedAt;
      this.summaryFailed += 1;
      this.lastSummaryFailureAt = new Date();
      this.outputRejected++;
      this.lastSummaryError = 'Summary rejected by output guard';
      this.logger.warn(this.lastSummaryError);
      return { status: 'rejected', summary: null };
    } catch (error) {
      this.transportFailed++;
      this.summaryFailed += 1;
      this.lastSummaryFailureAt = new Date();
      this.lastSummaryError =
        error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Failed to summarize proposal: ${this.lastSummaryError}`,
      );
      return { status: 'unavailable', summary: null };
    }
  }

  async getMetrics(
    options: { forceHealthCheck?: boolean } = {},
  ): Promise<AiSummaryRuntimeMetrics> {
    const transport = await this.ollamaClient.getMetrics(options);
    return {
      ...transport,
      summary: {
        total: this.summaryTotal,
        success: this.summarySuccess,
        failed: this.summaryFailed,
        skipped: this.summarySkipped,
        inputBlocked: this.inputBlocked,
        outputRejected: this.outputRejected,
        transportFailed: this.transportFailed,
        retryDeferred: this.retryDeferred,
        successRate:
          this.summaryTotal > 0
            ? Number(
                ((this.summarySuccess / this.summaryTotal) * 100).toFixed(1),
              )
            : 0,
        lastLatencyMs: this.lastSummaryLatencyMs,
        lastSuccessAt: this.lastSummarySuccessAt?.toISOString() || null,
        lastFailureAt: this.lastSummaryFailureAt?.toISOString() || null,
        lastError: this.lastSummaryError,
      },
    };
  }
}
