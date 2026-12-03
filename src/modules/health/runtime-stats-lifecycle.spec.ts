import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { monitorEventLoopDelay } from 'node:perf_hooks';

type EventLoopHistogram = ReturnType<typeof monitorEventLoopDelay>;
import { RuntimeStatsService } from './runtime-stats.service';

jest.mock('node:perf_hooks', () => ({
  ...jest.requireActual<typeof import('node:perf_hooks')>('node:perf_hooks'),
  monitorEventLoopDelay: jest.fn(),
}));

function createHistogram() {
  return {
    enable: jest.fn(),
    disable: jest.fn(),
    reset: jest.fn(),
    percentile: jest.fn(() => 12_000_000),
    min: 1_000_000,
    max: 20_000_000,
    mean: 5_000_000,
    stddev: 2_000_000,
    exceeds: 0,
  };
}

describe('RuntimeStatsService monitor ownership', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(monitorEventLoopDelay).mockReset();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  const createService = () =>
    new RuntimeStatsService({} as never, {} as never, {} as never);

  it('starts only one histogram and interval when initialized repeatedly', () => {
    const histogram = createHistogram();
    jest
      .mocked(monitorEventLoopDelay)
      .mockReturnValue(histogram as unknown as EventLoopHistogram);
    const service = createService();
    service.onModuleInit();
    service.onModuleInit();
    expect(monitorEventLoopDelay).toHaveBeenCalledTimes(1);
    expect(histogram.enable).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);
    service.onModuleDestroy();
  });

  it('preserves telemetry and disables its histogram exactly once on shutdown', () => {
    const histogram = createHistogram();
    jest
      .mocked(monitorEventLoopDelay)
      .mockReturnValue(histogram as unknown as EventLoopHistogram);
    const service = createService();
    service.onModuleInit();
    jest.advanceTimersByTime(2000);
    expect(service.getNodeRuntimeStats().eventLoopDelay).toEqual({
      min: 1,
      max: 20,
      mean: 5,
      stddev: 2,
      percentiles: { p50: 12, p90: 12, p99: 12 },
      exceeds: 0,
      lastUpdated: Date.now(),
    });
    expect(histogram.reset).toHaveBeenCalledTimes(1);
    service.onModuleDestroy();
    service.onModuleDestroy();
    expect(histogram.disable).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(2000);
    expect(histogram.reset).toHaveBeenCalledTimes(1);
  });

  it('permits teardown before initialization and a fresh monitor after shutdown', () => {
    const first = createHistogram();
    const second = createHistogram();
    jest
      .mocked(monitorEventLoopDelay)
      .mockReturnValueOnce(first as unknown as EventLoopHistogram)
      .mockReturnValueOnce(second as unknown as EventLoopHistogram);
    const service = createService();
    service.onModuleDestroy();
    expect(monitorEventLoopDelay).not.toHaveBeenCalled();
    service.onModuleInit();
    service.onModuleDestroy();
    service.onModuleInit();
    expect(first.disable).toHaveBeenCalledTimes(1);
    expect(second.enable).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);
    service.onModuleDestroy();
    expect(second.disable).toHaveBeenCalledTimes(1);
  });
});
