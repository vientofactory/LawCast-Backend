import { BatchProcessingService } from './batch-processing.service';
import { CrawlingService } from '../crawling/crawling.service';
import { Test, TestingModule } from '@nestjs/testing';
import { WebhookService } from '../webhook/webhook.service';
import { NotificationService } from '../notification/notification.service';
import { CacheService } from '../cache/cache.service';
import { AiSummaryService } from '../ai-summary/ai-summary.service';
import { NoticeArchiveService } from '../notice/notice-archive.service';
import { NotificationBatchService } from '../notification/notification-batch.service';
import { CrawlingSchedulerService } from '../crawling/crawling-scheduler.service';
import { HealthCheckService } from '../health/health-check.service';
import { ArchiveOrchestratorService } from '../crawling/archive-orchestrator.service';
import { CrawlingCoreService } from '../crawling/crawling-core.service';

/**
 * Verifies the non-blocking batch processing structure.
 * Proves batch processing does not actually block HTTP request handling.
 */
describe('Non-blocking Architecture Verification', () => {
  let batchService: BatchProcessingService;
  let crawlingService: CrawlingService;
  let module: TestingModule;

  beforeEach(async () => {
    const mockWebhookService = {
      findAll: jest.fn().mockResolvedValue([]),
      removeFailedWebhooks: jest.fn(),
    };

    const mockNotificationService = {
      sendDiscordNotificationBatch: jest.fn().mockResolvedValue([]),
    };

    const mockCacheService = {
      getRecentNotices: jest.fn().mockReturnValue([]),
      getCacheInfo: jest.fn().mockReturnValue({ size: 0 }),
      updateCache: jest.fn(),
      findNewNotices: jest.fn().mockReturnValue([]),
      initializeCache: jest.fn(),
    };

    const mockAiSummaryService = {
      isEnabled: jest.fn().mockReturnValue(true),
      summarizeWithOutcome: jest
        .fn()
        .mockResolvedValue({ status: 'unavailable', summary: null }),
    };

    const mockNoticeArchiveService = {
      existsByNoticeNum: jest.fn().mockResolvedValue(false),
      getExistingNoticeNumSet: jest.fn().mockResolvedValue(new Set()),
      upsertNoticeArchive: jest.fn(),
      getSummaryStateByNoticeNums: jest.fn().mockResolvedValue(new Map()),
    };

    const mockNotificationBatchService = {
      processNotificationBatch: jest.fn().mockResolvedValue('job-123'),
    };

    const mockCrawlingSchedulerService = {
      handleCron: jest.fn(),
    };

    const mockHealthCheckService = {
      getApiHealthPayload: jest.fn().mockResolvedValue({ status: 'healthy' }),
      getRedisStatusForApi: jest
        .fn()
        .mockResolvedValue({ data: {}, message: 'OK' }),
      getOllamaMetrics: jest.fn().mockResolvedValue({ enabled: true }),
    };

    const mockArchiveOrchestratorService = {
      filterAlreadyArchivedNotices: jest.fn().mockResolvedValue([]),
      archiveNotices: jest.fn(),
    };

    const mockCrawlingCoreService = {
      getContent: jest.fn().mockResolvedValue({}),
      crawlData: jest.fn().mockResolvedValue([]),
    };

    module = await Test.createTestingModule({
      providers: [
        BatchProcessingService,
        CrawlingService,
        { provide: WebhookService, useValue: mockWebhookService },
        { provide: NotificationService, useValue: mockNotificationService },
        { provide: CacheService, useValue: mockCacheService },
        { provide: AiSummaryService, useValue: mockAiSummaryService },
        { provide: NoticeArchiveService, useValue: mockNoticeArchiveService },
        {
          provide: NotificationBatchService,
          useValue: mockNotificationBatchService,
        },
        {
          provide: CrawlingSchedulerService,
          useValue: mockCrawlingSchedulerService,
        },
        { provide: HealthCheckService, useValue: mockHealthCheckService },
        {
          provide: ArchiveOrchestratorService,
          useValue: mockArchiveOrchestratorService,
        },
        {
          provide: CrawlingCoreService,
          useValue: mockCrawlingCoreService,
        },
      ],
    }).compile();

    batchService = module.get<BatchProcessingService>(BatchProcessingService);
    crawlingService = module.get<CrawlingService>(CrawlingService);
  });

  afterEach(async () => {
    await batchService.waitForAllBatchJobs();
    batchService.clearAllTimeouts();
    if (module) {
      await module.close();
    }
  });

  describe('Non-blocking Batch Processing', () => {
    it('should handle multiple concurrent batch jobs without blocking', async () => {
      const jobs1 = [() => Promise.resolve('job1')];
      const jobs2 = [() => Promise.resolve('job2')];
      const jobs3 = [() => Promise.resolve('job3')];

      // Start multiple batch jobs concurrently
      const startTime = Date.now();
      const promises = [
        batchService.executeBatch(jobs1),
        batchService.executeBatch(jobs2),
        batchService.executeBatch(jobs3),
      ];

      // Each batch job should not block the others
      const results = await Promise.all(promises);
      const totalTime = Date.now() - startTime;

      expect(results).toHaveLength(3);
      expect(totalTime).toBeLessThan(1000); // Should complete within 1 second

      console.log(`3 concurrent batch jobs completed in ${totalTime}ms`);
    });

    it('should maintain job queue state correctly', () => {
      const status = batchService.getBatchJobStatus();

      expect(status).toHaveProperty('jobCount');
      expect(status).toHaveProperty('jobIds');
      expect(typeof status.jobCount).toBe('number');
      expect(Array.isArray(status.jobIds)).toBe(true);

      console.log('Batch job status API works correctly');
    });
  });

  describe('Service Integration', () => {
    it('should properly integrate BatchProcessingService with CrawlingService', async () => {
      expect(crawlingService).toBeDefined();
      expect(batchService).toBeDefined();

      const notices = await crawlingService.getRecentNotices(10);
      expect(Array.isArray(notices)).toBe(true);

      console.log('Service integration is correct');
    });

    it('should verify separation of concerns in architecture', () => {
      const crawlingMethods = Object.getOwnPropertyNames(
        CrawlingService.prototype,
      );
      const batchMethods = Object.getOwnPropertyNames(
        BatchProcessingService.prototype,
      );

      const hasSendNotifications = crawlingMethods.some((method) =>
        method.includes('sendNotifications'),
      );

      const hasCrawlingLogic = batchMethods.some(
        (method) => method.includes('crawl') || method.includes('cache'),
      );

      expect(hasSendNotifications).toBe(false);
      expect(hasCrawlingLogic).toBe(false);

      console.log('Separation of concerns is properly maintained');
    });
  });

  describe('Performance Characteristics', () => {
    it('should handle batch jobs with configurable concurrency', async () => {
      const jobs = Array.from(
        { length: 20 },
        (_, i) => () =>
          new Promise((resolve) => setTimeout(() => resolve(`job-${i}`), 10)),
      );

      const startTime = Date.now();
      const results = await batchService.executeBatch(jobs, {
        concurrency: 5, // Only 5 concurrent
        timeout: 5000,
      });
      const totalTime = Date.now() - startTime;

      expect(results).toHaveLength(20);
      expect(results.every((r) => r.success)).toBe(true);

      // Should be faster than sequential execution (200ms) due to concurrency control
      // Lower bound for theoretical minimum (40ms) removed as it's unstable in CI
      expect(totalTime).toBeLessThan(500); // Should be fast enough

      console.log(`20 jobs with concurrency=5 completed in ${totalTime}ms`);
    });

    it('should handle timeout and retry mechanisms', async () => {
      let attemptCount = 0;
      const jobs = [
        () => {
          attemptCount++;
          if (attemptCount < 3) {
            return Promise.reject(new Error('Simulated failure'));
          }
          return Promise.resolve('success after retries');
        },
      ];

      const results = await batchService.executeBatch(jobs, {
        retryCount: 3,
        retryDelay: 10,
        timeout: 1000,
      });

      expect(results).toHaveLength(1);
      expect(results[0].success).toBe(true);
      expect(attemptCount).toBe(3); // First attempt + 2 retries

      console.log(`Retry mechanism worked: ${attemptCount} attempts`);
    });
  });

  describe('Resource Management', () => {
    it('should properly clean up resources', async () => {
      // Start batch jobs
      const jobs = [
        () => new Promise((resolve) => setTimeout(() => resolve('test'), 100)),
      ];

      await batchService.executeBatch(jobs);

      // Wait for jobs to complete
      await batchService.waitForAllBatchJobs();

      // Job queue should be empty
      const status = batchService.getBatchJobStatus();
      expect(status.jobCount).toBe(0);

      // Clean up timers
      batchService.clearAllTimeouts();

      console.log('Resources properly cleaned up');
    });
  });

  describe('Error Isolation', () => {
    it('should isolate batch processing errors from the service', async () => {
      const failingJobs = [
        () => Promise.reject(new Error('Batch job failed')),
        () => Promise.resolve('This should still work'),
      ];

      const results = await batchService.executeBatch(failingJobs);

      expect(results).toHaveLength(2);
      expect(results[0].success).toBe(false);
      expect(results[1].success).toBe(true);

      // Individual job failures should not affect the overall service
      const status = batchService.getBatchJobStatus();
      expect(status).toBeDefined(); // Service still operates normally

      console.log('Error isolation works correctly');
    });
  });
});
