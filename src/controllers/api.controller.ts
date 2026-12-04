import {
  CONSULTATION_KINDS,
  parseConsultationKind,
} from '../utils/consultation-kind';
import {
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  Controller,
  BadRequestException,
  Delete,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  DefaultValuePipe,
  ParseIntPipe,
  HttpStatus,
  HttpCode,
  Req,
  Res,
  NotFoundException,
  StreamableFile,
  UseFilters,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { WebhookService } from '../modules/webhook/webhook.service';
import { CrawlingService } from '../modules/crawling/crawling.service';
import { HealthCheckService } from '../modules/health/health-check.service';
import { BatchProcessingService } from '../modules/shared/batch-processing.service';
import { NoticeArchiveService } from '../modules/notice/notice-archive.service';
import { NoticesQueryService } from '../modules/crawling/notices-query.service';
import { NoticeSearchService } from '../modules/crawling/notice-search.service';
import {
  NoticesHybridSearchService,
  type BoardSearchMode,
} from '../modules/semantic-search/notices-hybrid-search.service';
import { CreateWebhookDto } from '../modules/webhook/dto/create-webhook.dto';
import { ApiResponseUtils } from '../utils/api-response.utils';
import { APP_CONSTANTS } from '../config/app.config';
import { RuntimeStatsService } from '../modules/health/runtime-stats.service';
import { ArchiveSyncService } from '../modules/crawling/archive-sync.service';
import { PackagesService } from '../modules/shared/packages.service';
import { ChangeTrackingService } from '../modules/change-tracking/change-tracking.service';
import { CronJobsService } from '../modules/scheduling/cronjobs.service';
import {
  CHANGE_EVENT_TYPE,
  type ChangeEventType,
} from '../modules/change-tracking/notice-change-event.entity';
import { WebhookRegistrationService } from '../modules/notification/webhook-registration.service';
import { WebPushSubscriptionService } from '../modules/notification/web-push-subscription.service';
import { WebPushNotificationService } from '../modules/notification/web-push-notification.service';
import { WebPushRegistrationService } from '../modules/notification/web-push-registration.service';
import { CreateWebPushSubscriptionDto } from '../modules/notification/dto/create-web-push-subscription.dto';
import { RemoveWebPushSubscriptionDto } from '../modules/notification/dto/remove-web-push-subscription.dto';
import { UpdateWebPushPreferencesDto } from '../modules/notification/dto/update-web-push-preferences.dto';
import { IpMaskingUtil } from '../modules/discussions/utils/ip-masking.util';
import {
  assertNoticeNumsInput,
  assertSearchLength,
  assertValidPage,
} from '../utils/request-limits.utils';
import { ApiReadRateLimitService } from '../modules/shared/api-read-rate-limit.service';
import { ApiReadRateLimitFilter } from '../modules/shared/api-read-rate-limit.filter';
import {
  parseIsoDate,
  parsePositiveInteger,
} from '../utils/query-parsing.utils';

@ApiTags('LawCast')
@Controller('api')
@UseFilters(ApiReadRateLimitFilter)
export class ApiController {
  constructor(
    private readonly configService: ConfigService,
    private readonly webhookRegistrationService: WebhookRegistrationService,
    private readonly webPushRegistrationService: WebPushRegistrationService,
    private readonly webPushSubscriptionService: WebPushSubscriptionService,
    private readonly webPushNotificationService: WebPushNotificationService,
    private readonly webhookService: WebhookService,
    private readonly crawlingService: CrawlingService,
    private readonly healthCheckService: HealthCheckService,
    private readonly batchProcessingService: BatchProcessingService,
    private readonly noticeArchiveService: NoticeArchiveService,
    private readonly noticesQueryService: NoticesQueryService,
    private readonly noticeSearchService: NoticeSearchService,
    private readonly runtimeStatsService: RuntimeStatsService,
    private readonly archiveSyncService: ArchiveSyncService,
    private readonly packagesService: PackagesService,
    private readonly changeTrackingService: ChangeTrackingService,
    private readonly cronJobsService: CronJobsService,
    private readonly apiReadRateLimitService: ApiReadRateLimitService,
    private readonly noticesHybridSearchService: NoticesHybridSearchService,
  ) {}

  private readonly nodeEnv: string = this.configService.get<string>('nodeEnv');

  @Post('webhooks')
  @HttpCode(HttpStatus.CREATED)
  async createWebhook(
    @Body() createWebhookDto: CreateWebhookDto,
    @Req() req: Request,
  ) {
    return this.webhookRegistrationService.registerWebhook(
      createWebhookDto,
      req,
    );
  }

  @Get('push/public-key')
  async getWebPushPublicKey() {
    return ApiResponseUtils.success(
      this.webPushNotificationService.getPublicConfig(),
    );
  }

  @Get('push/subscriptions/discussions/:threadId/status')
  @ApiQuery({ name: 'endpoint', required: false, type: String })
  async getDiscussionWebPushStatus(
    @Param('threadId', ParseIntPipe) threadId: number,
    @Query('endpoint') endpoint: string,
    @Req() req: Request,
  ) {
    if (!endpoint?.trim()) {
      return ApiResponseUtils.success({ isBound: false });
    }

    const authorId = IpMaskingUtil.authorIdFromIp(
      IpMaskingUtil.requireClientIp(req),
      `thread:${threadId}`,
    );
    const isBound =
      await this.webPushSubscriptionService.isEndpointBoundToDiscussion(
        endpoint,
        threadId,
        authorId,
      );
    return ApiResponseUtils.success({ isBound });
  }

  @Get('push/subscriptions/notice-status')
  @ApiQuery({ name: 'endpoint', required: false, type: String })
  async getNoticeWebPushStatus(@Query('endpoint') endpoint: string) {
    return ApiResponseUtils.success(
      endpoint
        ? await this.webPushSubscriptionService.getNoticeStatus(endpoint)
        : { enabled: false, requiresResubscription: false },
    );
  }

  @Patch('push/subscriptions/preferences')
  async updateWebPushPreferences(@Body() dto: UpdateWebPushPreferencesDto) {
    await this.webPushSubscriptionService.setNoticeNotificationsEnabled(
      dto.endpoint,
      dto.noticeNotificationsEnabled,
    );
    return ApiResponseUtils.success(
      { noticeNotificationsEnabled: dto.noticeNotificationsEnabled },
      '웹 푸시 알림 설정이 변경되었습니다.',
    );
  }

  @Delete('push/subscriptions/discussions/:threadId')
  async removeDiscussionWebPushBinding(
    @Param('threadId', ParseIntPipe) threadId: number,
    @Body() dto: RemoveWebPushSubscriptionDto,
    @Req() req: Request,
  ) {
    const authorId = IpMaskingUtil.authorIdFromIp(
      IpMaskingUtil.requireClientIp(req),
      `thread:${threadId}`,
    );
    await this.webPushSubscriptionService.deactivateDiscussionBinding(
      dto.endpoint,
      threadId,
      authorId,
    );
    return ApiResponseUtils.success(
      { success: true },
      '이 스레드 인용 알림이 해지되었습니다.',
    );
  }

  @Post('push/subscriptions')
  @HttpCode(HttpStatus.CREATED)
  async createWebPushSubscription(
    @Body() createDto: CreateWebPushSubscriptionDto,
    @Req() req: Request,
  ) {
    return this.webPushRegistrationService.registerSubscription(createDto, req);
  }

  @Delete('push/subscriptions')
  @HttpCode(HttpStatus.OK)
  async removeWebPushSubscription(
    @Body() removeDto: RemoveWebPushSubscriptionDto,
  ) {
    return this.webPushRegistrationService.unregisterSubscription(removeDto);
  }

  @Get('notices/recent')
  async getRecentNotices() {
    const notices = await this.crawlingService.getRecentNotices(
      APP_CONSTANTS.CACHE.NOTICES_RECENT_LIMIT,
    );
    if (notices.length === 0) return ApiResponseUtils.success(notices);

    // Crawl cache entries can omit completion and period evidence. Reuse the
    // board reader's current summary/diffchain overlay, in one bounded batch.
    const archived =
      await this.noticeArchiveService.getArchiveNoticesByNoticeNums(
        notices.map((notice) => notice.num),
      );
    const byNum = new Map(archived.map((notice) => [notice.num, notice]));
    return ApiResponseUtils.success(
      notices.map((notice) => {
        const current = byNum.get(notice.num);
        if (!current) return notice;
        return {
          ...notice,
          contentId: current.contentId,
          isDone: current.isDone,
          noticePeriod: current.noticePeriod,
        };
      }),
    );
  }

  @Get('notices/keywords')
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', default: 8 },
  })
  async getQuickKeywordSuggestions(
    @Query('limit', new DefaultValuePipe(8), ParseIntPipe) limit: number,
  ) {
    const suggestions =
      await this.crawlingService.getQuickKeywordSuggestions(limit);
    return ApiResponseUtils.success(suggestions);
  }

  @Get('notices/archive')
  @ApiQuery({
    name: 'page',
    required: false,
    schema: { type: 'integer', default: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', default: 20 },
  })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'proposer', required: false, type: String })
  @ApiQuery({
    name: 'startDate',
    required: false,
    schema: { type: 'string', format: 'date' },
  })
  @ApiQuery({
    name: 'endDate',
    required: false,
    schema: { type: 'string', format: 'date' },
  })
  @ApiQuery({ name: 'sortOrder', required: false, enum: ['asc', 'desc'] })
  @ApiQuery({ name: 'isDone', required: false, type: Boolean })
  @ApiQuery({
    name: 'consultationStatus',
    required: false,
    enum: [...CONSULTATION_KINDS],
  })
  @ApiQuery({ name: 'noticeNums', required: false, type: String })
  @ApiQuery({
    name: 'searchMode',
    required: false,
    enum: ['keyword', 'semantic', 'auto'],
  })
  async getArchivedNotices(
    @Req() req: Request,
    @Query(
      'page',
      new DefaultValuePipe(APP_CONSTANTS.API.PAGINATION.MIN_PAGE),
      ParseIntPipe,
    )
    page: number,
    @Query(
      'limit',
      new DefaultValuePipe(APP_CONSTANTS.API.PAGINATION.DEFAULT_LIMIT),
      ParseIntPipe,
    )
    limit: number,
    @Query('search') search?: string,
    @Query('proposer') proposer?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('isDone') isDoneRaw?: string,
    @Query('noticeNums') noticeNums?: string,
    @Query('searchMode') searchModeRaw?: string,
    @Query('consultationStatus') consultationStatusRaw?: string,
  ) {
    assertValidPage(page);
    assertSearchLength(search);
    assertSearchLength(proposer);
    assertNoticeNumsInput(noticeNums);
    await this.apiReadRateLimitService.assertAllowed(req, 'expensive');
    const isDone =
      isDoneRaw === 'true' ? true : isDoneRaw === 'false' ? false : undefined;
    const searchMode = this.parseSearchMode(searchModeRaw);
    const consultationStatus = parseConsultationKind(consultationStatusRaw);
    if (consultationStatusRaw && !consultationStatus)
      throw new BadRequestException('Invalid consultationStatus');
    // Scoped notice-number lists (digest view) have no query to rank, so they
    // always take the keyword path.
    if (searchMode !== 'keyword' && !(noticeNums || '').trim()) {
      const hybridResult = await this.noticesHybridSearchService.search({
        searchMode,
        search: search || '',
        proposer,
        startDate,
        endDate,
        sortOrder: sortOrder === 'asc' ? 'asc' : 'desc',
        isDone,
        consultationStatus,
        page,
        limit,
      });
      return ApiResponseUtils.success(hybridResult);
    }
    const archiveResult = await this.noticesQueryService.getArchivedNotices({
      page,
      limit,
      search,
      proposer,
      startDate,
      endDate,
      sortOrder: sortOrder === 'asc' ? 'asc' : 'desc',
      isDone,
      consultationStatus,
      noticeNums,
    });
    return ApiResponseUtils.success(archiveResult);
  }

  /**
   * `searchMode` is lenient like the board's other query params: only the
   * explicit `semantic`/`auto` values switch paths, everything else (including
   * absent, `keyword`, or garbage) keeps the existing keyword behavior so the
   * endpoint stays backward compatible.
   */
  private parseSearchMode(raw?: string): BoardSearchMode {
    const value = (raw ?? '').trim().toLowerCase();
    return value === 'semantic' || value === 'auto' ? value : 'keyword';
  }

  @Get('notices/search')
  @ApiQuery({ name: 'q', required: false, type: String })
  @ApiQuery({ name: 'proposer', required: false, type: String })
  @ApiQuery({
    name: 'page',
    required: false,
    schema: { type: 'integer', default: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', default: 20 },
  })
  @ApiQuery({ name: 'includeDone', required: false, type: Boolean })
  async searchNotices(
    @Req() req: Request,
    @Query('q') q: string,
    @Query('proposer') proposerQuery: string,
    @Query(
      'page',
      new DefaultValuePipe(APP_CONSTANTS.API.PAGINATION.MIN_PAGE),
      ParseIntPipe,
    )
    page: number,
    @Query(
      'limit',
      new DefaultValuePipe(APP_CONSTANTS.API.PAGINATION.DEFAULT_LIMIT),
      ParseIntPipe,
    )
    limit: number,
    @Query('includeDone') includeDoneRaw?: string,
  ) {
    assertValidPage(page);
    assertSearchLength(q);
    assertSearchLength(proposerQuery);
    await this.apiReadRateLimitService.assertAllowed(req, 'expensive');
    const keyword = (q || '').trim();
    const proposer = (proposerQuery || '').trim();
    if (!keyword && !proposer) {
      return ApiResponseUtils.success({
        items: [],
        total: 0,
        page,
        limit,
        totalPages: 1,
        keyword: '',
        proposer: '',
        source: 'archive',
      });
    }
    const includeDone = includeDoneRaw !== 'false';
    const result = await this.noticeSearchService.searchNotices({
      keyword,
      proposer: proposer || undefined,
      page,
      limit,
      includeDone,
    });
    return ApiResponseUtils.success(result);
  }

  @Get('notices/:num/detail')
  @ApiQuery({ name: 'rev', required: false, schema: { type: 'integer' } })
  @ApiQuery({ name: 'includeTimeline', required: false, type: Boolean })
  async getNoticeDetail(
    @Param('num', ParseIntPipe) num: number,
    @Query('rev') revRaw?: string,
    @Query('includeTimeline') includeTimeline?: string,
  ) {
    const { detail, timeline, revision } =
      await this.noticeArchiveService.getArchivedNoticeDetailWithRevision(
        num,
        revRaw,
        { includeTimeline: includeTimeline === 'true' },
      );

    return ApiResponseUtils.success({
      ...detail,
      aiSummaryEnabled: !!this.configService.get<boolean>(
        'ollama.enabled',
        false,
      ),
      revision,
      ...(includeTimeline === 'true'
        ? {
            changes: {
              noticeNum: num,
              items: timeline,
              count: timeline.length,
            },
          }
        : {
            changesCount: timeline.length,
          }),
    });
  }

  @Get('notices/:num/changes')
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', default: 20 },
  })
  @ApiQuery({
    name: 'beforeHeight',
    required: false,
    schema: { type: 'integer' },
  })
  async getNoticeChanges(
    @Param('num', ParseIntPipe) num: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @Query('beforeHeight', new ParseIntPipe({ optional: true }))
    beforeHeight?: number,
  ) {
    const page = await this.changeTrackingService.getNoticeChangeTimelinePage({
      noticeNum: num,
      limit,
      beforeHeight,
    });

    return ApiResponseUtils.success({
      noticeNum: num,
      ...page,
    });
  }

  @Get('notices/changes')
  @ApiQuery({
    name: 'page',
    required: false,
    schema: { type: 'integer', default: 1 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', default: 20 },
  })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'noticeNum', required: false, schema: { type: 'integer' } })
  @ApiQuery({ name: 'eventType', required: false, type: String })
  @ApiQuery({ name: 'sortOrder', required: false, enum: ['asc', 'desc'] })
  @ApiQuery({
    name: 'excludeLegacyGenesisSource',
    required: false,
    type: Boolean,
  })
  @ApiQuery({ name: 'excludeIsDoneEvents', required: false, type: Boolean })
  @ApiQuery({ name: 'comparableOnly', required: false, type: Boolean })
  @ApiQuery({
    name: 'fromEventId',
    required: false,
    schema: { type: 'integer' },
  })
  @ApiQuery({ name: 'toEventId', required: false, schema: { type: 'integer' } })
  @ApiQuery({ name: 'fromDetectedAt', required: false, type: String })
  @ApiQuery({ name: 'toDetectedAt', required: false, type: String })
  @ApiQuery({
    name: 'anchorEventId',
    required: false,
    schema: { type: 'integer' },
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  async getRecentNoticeChanges(
    @Req() req: Request,
    @Query(
      'page',
      new DefaultValuePipe(APP_CONSTANTS.API.PAGINATION.MIN_PAGE),
      ParseIntPipe,
    )
    page: number,
    @Query(
      'limit',
      new DefaultValuePipe(APP_CONSTANTS.API.PAGINATION.DEFAULT_LIMIT),
      ParseIntPipe,
    )
    limit: number,
    @Query('search') search?: string,
    @Query('noticeNum') noticeNumRaw?: string,
    @Query('eventType') eventTypeRaw?: string,
    @Query('sortOrder') sortOrderRaw?: string,
    @Query('excludeLegacyGenesisSource') excludeLegacyGenesisSourceRaw?: string,
    @Query('excludeIsDoneEvents') excludeIsDoneEventsRaw?: string,
    @Query('comparableOnly') comparableOnlyRaw?: string,
    @Query('fromEventId') fromEventIdRaw?: string,
    @Query('toEventId') toEventIdRaw?: string,
    @Query('fromDetectedAt') fromDetectedAtRaw?: string,
    @Query('toDetectedAt') toDetectedAtRaw?: string,
    @Query('anchorEventId') anchorEventIdRaw?: string,
    @Query('cursor') cursor?: string,
  ) {
    assertValidPage(page);
    assertSearchLength(search);
    await this.apiReadRateLimitService.assertAllowed(req, 'expensive');
    const allowedEventTypes: ChangeEventType[] = [
      CHANGE_EVENT_TYPE.UPDATED,
      CHANGE_EVENT_TYPE.INVALIDATED,
    ];

    const eventType = allowedEventTypes.includes(
      eventTypeRaw as ChangeEventType,
    )
      ? (eventTypeRaw as ChangeEventType)
      : undefined;
    const noticeNum = parsePositiveInteger(noticeNumRaw);
    const sortOrder = sortOrderRaw === 'asc' ? 'asc' : 'desc';

    const excludeLegacyGenesisSource = excludeLegacyGenesisSourceRaw === 'true';
    const excludeIsDoneEvents = excludeIsDoneEventsRaw === 'true';
    const comparableOnly = comparableOnlyRaw === 'true';
    const fromEventId = parsePositiveInteger(fromEventIdRaw);
    const toEventId = parsePositiveInteger(toEventIdRaw);
    const fromDetectedAt = parseIsoDate(fromDetectedAtRaw);
    const toDetectedAt = parseIsoDate(toDetectedAtRaw);
    const anchorEventId = parsePositiveInteger(anchorEventIdRaw);

    const result = await this.changeTrackingService.getRecentChanges({
      page,
      limit,
      search,
      noticeNum,
      eventType,
      sortOrder,
      excludeLegacyGenesisSource,
      excludeIsDoneEvents,
      comparableOnly,
      fromEventId,
      toEventId,
      fromDetectedAt,
      toDetectedAt,
      anchorEventId,
      cursor,
    });

    return ApiResponseUtils.success(result);
  }

  @Get('notices/changes/summary')
  async getComparableNoticeChangesSummary() {
    const summary =
      await this.changeTrackingService.getComparableChangeSummary();
    return ApiResponseUtils.success(summary);
  }

  @Get('notices/:num/screenshot')
  @ApiOkResponse({
    content: {
      'image/png': { schema: { type: 'string', format: 'binary' } },
      'image/jpeg': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiNotFoundResponse()
  async getNoticeScreenshot(
    @Param('num', ParseIntPipe) num: number,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result =
      await this.noticeArchiveService.getScreenshotByNoticeNum(num);

    if (!result) {
      throw new NotFoundException(
        `의안번호 ${num}에 해당하는 스크린샷을 찾을 수 없습니다.`,
      );
    }

    const mimeType = result.format === 'png' ? 'image/png' : 'image/jpeg';

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return new StreamableFile(result.blob);
  }

  @Get('notices/:num/export')
  @ApiOkResponse({
    content: {
      'application/zip': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiNotFoundResponse()
  async exportNoticeArchive(
    @Param('num', ParseIntPipe) num: number,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.noticeArchiveService.buildArchiveExportZip(num);

    if (!result) {
      throw new NotFoundException(`Archive not found for notice ${num}`);
    }

    const { zipBuffer, zipFileName } = result;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${zipFileName}"`,
    );
    res.setHeader('Cache-Control', 'no-store');
    return new StreamableFile(zipBuffer);
  }

  @Get('stats')
  @ApiQuery({ name: 'view', required: false, type: String })
  async getStats(@Query('view') view?: string) {
    if (view === 'runtime') {
      return ApiResponseUtils.success({
        nodeRuntime: this.runtimeStatsService.getNodeRuntimeStats(),
      });
    }
    if (view === 'home') {
      return ApiResponseUtils.success(
        await this.runtimeStatsService.getHomeStats(
          this.crawlingService,
          this.noticeArchiveService,
          this.changeTrackingService,
          !!this.configService.get<boolean>('ollama.enabled', false),
        ),
      );
    }
    const stats = await this.runtimeStatsService.getAggregatedStats(
      { nodeEnv: this.nodeEnv },
      this.webhookService,
      this.crawlingService,
      this.noticeArchiveService,
      this.archiveSyncService,
      this.changeTrackingService,
      this.webPushSubscriptionService,
      this.cronJobsService,
    );
    return ApiResponseUtils.success(stats);
  }

  @Get('crawling-transparency')
  async getCrawlingTransparency() {
    const transparency = await this.runtimeStatsService.getTransparencyStats();
    return ApiResponseUtils.success(transparency);
  }

  @Get('batch/status')
  async getBatchStatus() {
    const status = this.batchProcessingService.getBatchStatusForApi({
      nodeEnv: this.nodeEnv,
    });
    return ApiResponseUtils.success(
      status,
      'Batch processing status retrieved successfully',
    );
  }

  @Get('health')
  async getHealth() {
    const healthPayload = await this.crawlingService.getApiHealthPayload({
      nodeEnv: this.nodeEnv,
    });
    return ApiResponseUtils.success(
      { ...healthPayload, version: this.packagesService.getVersion().version },
      'LawCast API is healthy',
    );
  }

  @Get('webhooks/stats/detailed')
  async getDetailedWebhookStats() {
    const stats = await this.webhookService.getDetailedStatsForApi({
      nodeEnv: this.nodeEnv,
    });
    return ApiResponseUtils.success(
      stats,
      'Detailed webhook statistics retrieved successfully',
    );
  }

  @Get('webhooks/system-health')
  async getSystemHealth() {
    const systemHealth = await this.webhookService.getSystemHealthForApi({
      nodeEnv: this.nodeEnv,
    });
    return ApiResponseUtils.success(
      systemHealth,
      'System health status retrieved successfully',
    );
  }

  @Get('redis/status')
  async getRedisStatus() {
    const redisStatusPayload = await this.crawlingService.getRedisStatusForApi({
      nodeEnv: this.nodeEnv,
    });
    return ApiResponseUtils.success(
      redisStatusPayload.data,
      redisStatusPayload.message,
    );
  }

  @Get('redis/connection')
  async checkRedisConnection() {
    const isConnected = await this.crawlingService.isRedisConnected();

    return ApiResponseUtils.success(
      {
        connected: isConnected,
        timestamp: new Date().toISOString(),
      },
      isConnected ? 'Redis is connected' : 'Redis connection failed',
    );
  }

  @Get('version')
  @ApiOkResponse({
    schema: {
      type: 'object',
      required: ['success', 'data'],
      properties: {
        success: { type: 'boolean', example: true },
        data: {
          type: 'object',
          required: ['version', 'buildEnv'],
          properties: {
            version: { type: 'string' },
            buildEnv: {
              type: 'string',
              enum: ['env', 'package.json', 'fallback'],
            },
          },
        },
      },
    },
  })
  getVersion() {
    return ApiResponseUtils.success(this.packagesService.getVersion());
  }

  @Get('packages')
  getPackages() {
    return ApiResponseUtils.success(this.packagesService.getPackages());
  }
}
