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
  prepareAiSummary,
  validateAiSummaryOutput,
  buildAiSummaryRetryPrompt,
} from './ai-summary.guardrail';

export interface AiSummaryRuntimeMetrics extends OllamaRuntimeMetrics {
  summary: {
    total: number;
    success: number;
    failed: number;
    skipped: number;
    successRate: number;
    lastLatencyMs: number | null;
    lastSuccessAt: string | null;
    lastFailureAt: string | null;
    lastError: string | null;
  };
}

@Injectable()
export class AiSummaryService {
  private readonly logger = LoggerUtils.getContextLogger(AiSummaryService.name);
  private summaryTotal = 0;
  private summarySuccess = 0;
  private summaryFailed = 0;
  private summarySkipped = 0;
  private lastSummaryLatencyMs: number | null = null;
  private lastSummarySuccessAt: Date | null = null;
  private lastSummaryFailureAt: Date | null = null;
  private lastSummaryError: string | null = null;

  constructor(private readonly ollamaClient: OllamaClientService) {}

  isEnabled(): boolean {
    return this.ollamaClient.isEnabled();
  }

  /** Run the summary policy with blocking input/output guards and at most two model calls. */
  async summarizeProposal(
    title: string,
    proposalReason: string,
  ): Promise<string | null> {
    if (!this.ollamaClient.isConfigured()) {
      this.summarySkipped += 1;
      return null;
    }
    const input = prepareAiSummary(title, proposalReason);
    if (input.status === 'blocked') {
      this.summarySkipped += 1;
      return null;
    }
    const { prepared } = input;
    this.summaryTotal += 1;
    const startedAt = Date.now();
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const raw = await this.ollamaClient.generate({
          prompt:
            attempt === 0
              ? prepared.prompt
              : buildAiSummaryRetryPrompt(prepared),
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
          return output.summary;
        }
        // Log only decision metadata, never the source, prompt or raw provider response.
        this.logger.debug(
          `Output guard rejected attempt ${attempt + 1}: ${output.reason}`,
        );
      }
      this.lastSummaryLatencyMs = Date.now() - startedAt;
      this.summaryFailed += 1;
      this.lastSummaryFailureAt = new Date();
      this.lastSummaryError = 'Summary rejected by output guard';
      this.logger.warn(this.lastSummaryError);
      return null;
    } catch (error) {
      this.summaryFailed += 1;
      this.lastSummaryFailureAt = new Date();
      this.lastSummaryError =
        error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Failed to summarize proposal: ${this.lastSummaryError}`,
      );
      return null;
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
