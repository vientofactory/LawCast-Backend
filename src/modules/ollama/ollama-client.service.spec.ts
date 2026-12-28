import { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import axios from 'axios';
import {
  OllamaClientService,
  type OllamaGenerateRequest,
} from './ollama-client.service';

jest.mock('axios');

describe('OllamaClientService provider transport', () => {
  const mockPost =
    jest.fn<
      (url: string, payload: unknown) => Promise<{ data: { response: string } }>
    >();
  const mockGet =
    jest.fn<
      (
        url: string,
        config?: unknown,
      ) => Promise<{ data: { models: Array<{ name: string }> } }>
    >();
  const mockedAxios = axios as jest.Mocked<typeof axios>;
  const createService = (
    overrides: Record<string, unknown> = {},
  ): OllamaClientService => {
    mockedAxios.create.mockReturnValue({ post: mockPost, get: mockGet } as any);
    return new OllamaClientService({
      get: (key: string, defaultValue?: unknown) => {
        const values = {
          'ollama.enabled': true,
          'ollama.apiUrl': 'http://localhost:11434',
          'ollama.timeout': 10000,
          'ollama.model': 'gemma3:1b',
          ...overrides,
        };
        return key in values ? values[key] : defaultValue;
      },
    } as ConfigService);
  };
  beforeEach(() => {
    jest.clearAllMocks();
    mockPost
      .mockReset()
      .mockResolvedValue({ data: { response: '{"passageId":1}' } });
    mockGet.mockReset().mockResolvedValue({ data: { models: [] } });
  });

  it('makes one raw request with no policy, retries or summary metrics', async () => {
    const service = createService();
    mockPost.mockResolvedValue({ data: { response: 'untrusted raw output' } });
    const request = {
      prompt: 'arbitrary task',
      format: { type: 'object' },
      options: { temperature: 0, num_predict: 12 },
    };
    expect(await service.generate(request)).toBe('untrusted raw output');
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith('/api/generate', {
      ...request,
      model: 'gemma3:1b',
      stream: false,
    });
    expect(await service.getMetrics()).not.toHaveProperty('summary');
  });

  it('keeps configured model and non-streaming mode authoritative', async () => {
    const service = createService();
    await service.generate({
      prompt: 'request',
      model: 'unexpected model',
      stream: true,
    } as unknown as OllamaGenerateRequest);
    expect(mockPost).toHaveBeenCalledWith(
      '/api/generate',
      expect.objectContaining({ model: 'gemma3:1b', stream: false }),
    );
  });

  it('propagates a transport failure without retrying or applying domain policy', async () => {
    const service = createService();
    const error = new Error('connection refused');
    mockPost.mockRejectedValue(error);
    await expect(service.generate({ prompt: 'request' })).rejects.toBe(error);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect((await service.getMetrics()).health.status).toBe('unhealthy');
  });

  it('leaves a malformed response to the output boundary while reporting HTTP reachability', async () => {
    const service = createService();
    mockPost.mockResolvedValue({ data: {} } as never);
    expect(await service.generate({ prompt: 'request' })).toBeUndefined();
    expect((await service.getMetrics()).health.status).toBe('healthy');
  });

  it('rejects unavailable generation without creating an HTTP client', async () => {
    const service = createService({ 'ollama.enabled': false });
    expect(service.isEnabled()).toBe(false);
    expect(service.isConfigured()).toBe(false);
    await expect(service.generate({ prompt: 'request' })).rejects.toThrow(
      'disabled or misconfigured',
    );
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('bounds health requests separately while retaining the long generation timeout', async () => {
    const service = createService({
      'ollama.timeout': 1800000,
      'ollama.healthTimeoutMs': 2000,
    });
    await service.getMetrics();
    expect(mockedAxios.create).toHaveBeenCalledWith(
      expect.objectContaining({ timeout: 1800000 }),
    );
    expect(mockGet).toHaveBeenCalledWith(
      '/api/tags',
      expect.objectContaining({
        timeout: 2000,
        signal: expect.any(AbortSignal),
      }),
    );
    mockPost.mockResolvedValue({ data: { response: 'raw generation' } });
    expect(await service.generate({ prompt: 'request' })).toBe(
      'raw generation',
    );
    expect(mockPost.mock.calls[0]).toHaveLength(2);
  });

  it.each([0, -1, Infinity, NaN])(
    'uses a finite health deadline for invalid configuration %s',
    async (timeout) => {
      await createService({ 'ollama.healthTimeoutMs': timeout }).getMetrics();
      expect(mockGet).toHaveBeenCalledWith(
        '/api/tags',
        expect.objectContaining({ timeout: 2000 }),
      );
    },
  );

  it('shares failed concurrent health probes and recovers on the next forced check', async () => {
    const service = createService();
    let reject!: (error: Error) => void;
    mockGet.mockImplementationOnce(
      () =>
        new Promise((_resolve, rejectProbe) => {
          reject = rejectProbe;
        }),
    );
    const probes = Array.from({ length: 12 }, () =>
      service.getMetrics({ forceHealthCheck: true }),
    );
    expect(mockGet).toHaveBeenCalledTimes(1);
    reject(new Error('deadline reached'));
    expect(
      (await Promise.all(probes)).every(
        (result) => result.health.status === 'unhealthy',
      ),
    ).toBe(true);
    await service.getMetrics();
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(
      (await service.getMetrics({ forceHealthCheck: true })).health.status,
    ).toBe('healthy');
    expect(mockGet).toHaveBeenCalledTimes(2);
  });
});
