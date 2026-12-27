import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import { LoggerUtils } from '../../utils/logger.utils';

export interface OllamaGenerateRequest {
  prompt: string;
  format?: object;
  options?: { temperature?: number; num_predict?: number };
}

interface OllamaGenerateResponse {
  response?: unknown;
}

interface OllamaTagsResponse {
  models?: Array<{
    name?: string;
  }>;
}

export enum AIHealthStatus {
  Disabled = 'disabled',
  Misconfigured = 'misconfigured',
  Unknown = 'unknown',
  Healthy = 'healthy',
  Unhealthy = 'unhealthy',
}

export type OllamaHealthStatus =
  (typeof AIHealthStatus)[keyof typeof AIHealthStatus];

export interface OllamaRuntimeMetrics {
  enabled: boolean;
  configured: boolean;
  model: string | null;
  health: {
    status: OllamaHealthStatus;
    lastCheckedAt: string | null;
    lastLatencyMs: number | null;
    availableModelCount: number | null;
    error: string | null;
  };
}

@Injectable()
export class OllamaClientService {
  private readonly logger = LoggerUtils.getContextLogger(
    OllamaClientService.name,
  );
  private readonly client: AxiosInstance | null;
  private readonly enabled: boolean;
  private readonly model: string;
  private readonly healthCacheTtlMs = 30000;

  private healthStatus: OllamaHealthStatus = AIHealthStatus.Unknown;
  private lastHealthCheckedAt: Date | null = null;
  private lastHealthLatencyMs: number | null = null;
  private availableModelCount: number | null = null;
  private lastHealthError: string | null = null;
  private readonly healthTimeoutMs: number;
  private healthCheckInFlight: Promise<void> | null = null;

  constructor(private configService: ConfigService) {
    this.enabled = !!this.configService.get<boolean>('ollama.enabled', false);
    const apiUrl = this.configService.get<string>('ollama.apiUrl');
    const timeout = this.configService.get<number>('ollama.timeout', 10000);
    const healthTimeout = Number(
      this.configService.get<number>('ollama.healthTimeoutMs', 2000),
    );
    this.healthTimeoutMs =
      Number.isFinite(healthTimeout) && healthTimeout > 0
        ? healthTimeout
        : 2000;

    this.model = this.configService.get<string>('ollama.model', '');

    if (!this.enabled || !apiUrl || !this.model) {
      this.client = null;
      this.healthStatus = this.enabled
        ? AIHealthStatus.Misconfigured
        : AIHealthStatus.Disabled;
      this.logger.log(
        'Ollama is disabled or misconfigured. Set OLLAMA_ENABLED=true with OLLAMA_API_URL and OLLAMA_MODEL to enable it.',
      );
      return;
    }

    // Base HTTP Client for Ollama REST API
    this.client = axios.create({
      baseURL: apiUrl,
      timeout,
      headers: {
        'Content-Type': 'application/json',
      },
    });
  }

  isConfigured(): boolean {
    return !!this.client;
  }

  /** One raw provider request; domain policy, acceptance and retries belong to the caller. */
  async generate(request: OllamaGenerateRequest): Promise<unknown> {
    if (!this.client) throw new Error('Ollama is disabled or misconfigured');
    const startedAt = Date.now();
    try {
      const response = await this.client.post<OllamaGenerateResponse>(
        '/api/generate',
        {
          ...request,
          model: this.model,
          stream: false,
        },
      );
      this.healthStatus = AIHealthStatus.Healthy;
      this.lastHealthCheckedAt = new Date();
      this.lastHealthLatencyMs = Date.now() - startedAt;
      this.lastHealthError = null;
      return response.data?.response;
    } catch (error) {
      this.healthStatus = AIHealthStatus.Unhealthy;
      this.lastHealthCheckedAt = new Date();
      this.lastHealthError =
        error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  async getMetrics(
    options: { forceHealthCheck?: boolean } = {},
  ): Promise<OllamaRuntimeMetrics> {
    await this.refreshHealthStatus(options.forceHealthCheck ?? false);

    return {
      enabled: this.enabled,
      configured: !!this.client,
      model: this.model?.trim() ? this.model : null,
      health: {
        status: this.healthStatus,
        lastCheckedAt: this.lastHealthCheckedAt?.toISOString() || null,
        lastLatencyMs: this.lastHealthLatencyMs,
        availableModelCount: this.availableModelCount,
        error: this.lastHealthError,
      },
    };
  }

  private async refreshHealthStatus(forceHealthCheck: boolean): Promise<void> {
    if (!this.enabled) {
      this.healthStatus = AIHealthStatus.Disabled;
      return;
    }

    if (!this.client) {
      this.healthStatus = AIHealthStatus.Misconfigured;
      return;
    }

    if (
      !forceHealthCheck &&
      this.lastHealthCheckedAt &&
      Date.now() - this.lastHealthCheckedAt.getTime() < this.healthCacheTtlMs
    ) {
      return;
    }

    if (this.healthCheckInFlight) return this.healthCheckInFlight;
    const check = this.performHealthCheck();
    this.healthCheckInFlight = check;
    try {
      await check;
    } finally {
      if (this.healthCheckInFlight === check) this.healthCheckInFlight = null;
    }
  }

  private async performHealthCheck(): Promise<void> {
    const startedAt = Date.now();
    try {
      // Bound connection stalls as well as response waits without changing generation deadlines.
      const response = await this.client.get<OllamaTagsResponse>('/api/tags', {
        timeout: this.healthTimeoutMs,
        signal: AbortSignal.timeout(this.healthTimeoutMs),
      });
      this.healthStatus = AIHealthStatus.Healthy;
      this.lastHealthCheckedAt = new Date();
      this.lastHealthLatencyMs = Date.now() - startedAt;
      this.availableModelCount = Array.isArray(response.data?.models)
        ? response.data.models.length
        : 0;
      this.lastHealthError = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.healthStatus = AIHealthStatus.Unhealthy;
      this.lastHealthCheckedAt = new Date();
      this.lastHealthLatencyMs = Date.now() - startedAt;
      this.lastHealthError = message;
    }
  }
}
