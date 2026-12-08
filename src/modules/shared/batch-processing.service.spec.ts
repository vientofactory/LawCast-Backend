import { Test, TestingModule } from '@nestjs/testing';
import {
  BatchProcessingService,
  BatchProcessingOptions,
} from './batch-processing.service';
import { WebhookService } from '../webhook/webhook.service';
import { NotificationService } from '../notification/notification.service';

describe('BatchProcessingService', () => {
  let service: BatchProcessingService;
  let module: TestingModule;

  beforeEach(async () => {
    const mockWebhookService = {
      findAll: jest.fn(),
      removeFailedWebhooks: jest.fn(),
    };

    const mockNotificationService = {
      sendDiscordNotificationBatch: jest.fn(),
    };

    module = await Test.createTestingModule({
      providers: [
        BatchProcessingService,
        { provide: WebhookService, useValue: mockWebhookService },
        { provide: NotificationService, useValue: mockNotificationService },
      ],
    }).compile();

    service = module.get<BatchProcessingService>(BatchProcessingService);
  });

  afterEach(async () => {
    // Wait for all batch jobs to complete
    await service.waitForAllBatchJobs();

    // Clear all active timers
    service.clearAllTimeouts();

    // Tear down test module
    if (module) {
      await module.close();
    }
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('executeBatch', () => {
    it('should execute jobs in parallel with concurrency limit', async () => {
      const mockJobs = [
        () => Promise.resolve('result1'),
        () => Promise.resolve('result2'),
        () => Promise.resolve('result3'),
      ];

      const options: BatchProcessingOptions = {
        concurrency: 2,
        timeout: 5000,
      };

      const results = await service.executeBatch(mockJobs, options);

      expect(results).toHaveLength(3);
      expect(results.every((r) => r.success)).toBe(true);
      expect(results[0].data).toBe('result1');
      expect(results[1].data).toBe('result2');
      expect(results[2].data).toBe('result3');
    });

    it('should handle job failures gracefully', async () => {
      const mockJobs = [
        () => Promise.resolve('success'),
        () => Promise.reject(new Error('Job failed')),
      ];

      const results = await service.executeBatch(mockJobs);

      expect(results).toHaveLength(2);
      expect(results[0].success).toBe(true);
      expect(results[0].data).toBe('success');
      expect(results[1].success).toBe(false);
      expect(results[1].error?.message).toBe('Job failed');
    });

    it('should handle job timeouts', async () => {
      let timeoutId: NodeJS.Timeout;
      const mockJobs = [
        () =>
          new Promise((resolve) => {
            timeoutId = setTimeout(() => resolve('success'), 2000);
          }),
      ];

      const options: BatchProcessingOptions = {
        timeout: 1000,
      };

      const results = await service.executeBatch(mockJobs, options);

      // Clear the timeout to avoid hanging processes
      if (timeoutId) {
        clearTimeout(timeoutId);
      }

      expect(results).toHaveLength(1);
      expect(results[0].success).toBe(false);
      expect(results[0].error?.message).toContain('timed out');
    }, 10000);
  });

  describe('getBatchJobStatus', () => {
    it('should return current batch job status', () => {
      const status = service.getBatchJobStatus();

      expect(status).toHaveProperty('jobCount');
      expect(status).toHaveProperty('jobIds');
      expect(Array.isArray(status.jobIds)).toBe(true);
    });
  });

  describe('waitForAllBatchJobs', () => {
    it('should wait for all jobs to complete', async () => {
      const promise = service.waitForAllBatchJobs();
      await expect(promise).resolves.toBeUndefined();
    });
  });

  describe('Graceful Shutdown', () => {
    it('should reject new jobs when shutting down', async () => {
      // Start shutdown process
      const shutdownPromise = service.gracefulShutdown();

      // Try to execute a new batch job
      const mockJobs = [() => Promise.resolve('test')];

      await expect(service.executeBatch(mockJobs)).rejects.toThrow(
        'Service is shutting down, cannot process new jobs',
      );

      await shutdownPromise;
    });

    it('should wait for ongoing jobs during shutdown', async () => {
      jest.useFakeTimers({ now: 0 });
      let jobResolve: (() => void) | undefined;

      try {
        const longRunningJob = () =>
          new Promise<string>((resolve) => {
            jobResolve = () => resolve('completed');
          });
        const jobPromise = service.executeBatch([longRunningJob]);
        const shutdownStartTime = Date.now();
        let shutdownCompleted = false;
        const shutdownPromise = service.gracefulShutdown().then(() => {
          shutdownCompleted = true;
        });

        // Real timers may fire before Date.now records a full 100ms interval.
        setTimeout(() => jobResolve?.(), 100);
        await jest.advanceTimersByTimeAsync(99);
        expect(shutdownCompleted).toBe(false);
        expect(service.getBatchJobStatus().jobCount).toBe(1);

        await jest.advanceTimersByTimeAsync(1);
        await shutdownPromise;
        const results = await jobPromise;

        expect(results[0].success).toBe(true);
        expect(results[0].data).toBe('completed');
        expect(Date.now() - shutdownStartTime).toBeGreaterThanOrEqual(100);
        expect(shutdownCompleted).toBe(true);
      } finally {
        // Release the deferred job even when a pending-state assertion fails.
        await jest.advanceTimersByTimeAsync(0);
        jobResolve?.();
        await jest.advanceTimersByTimeAsync(0);
        service.clearAllTimeouts();
        jest.useRealTimers();
      }
    });

    it('should implement OnApplicationShutdown interface', async () => {
      const shutdownSpy = jest
        .spyOn(service, 'gracefulShutdown')
        .mockResolvedValue();

      await service.onApplicationShutdown('SIGTERM');

      expect(shutdownSpy).toHaveBeenCalledTimes(1);
      shutdownSpy.mockRestore();
    });

    it('should provide detailed batch job status', () => {
      const status = service.getDetailedBatchJobStatus();

      expect(status).toHaveProperty('jobCount');
      expect(status).toHaveProperty('jobIds');
      expect(status).toHaveProperty('isShuttingDown');
      expect(status).toHaveProperty('activeTimeouts');
      expect(typeof status.isShuttingDown).toBe('boolean');
      expect(typeof status.activeTimeouts).toBe('number');
    });

    it('should force shutdown and clear all resources', () => {
      service.forceShutdown();

      expect(service.isServiceShuttingDown()).toBe(true);

      const status = service.getBatchJobStatus();
      expect(status.jobCount).toBe(0);
    });
  });
});
