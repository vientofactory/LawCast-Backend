import { prepareConsultationDatabase } from './utils/consultation-sql';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { CacheModule } from '@nestjs/cache-manager';
import { createRedisCacheStore } from './modules/cache/cache-keyv.util';
import { ApiController } from './controllers/api.controller';
import { Webhook } from './modules/webhook/webhook.entity';
import { ApiProposalStatsController } from './controllers/api-proposal-stats.controller';
import { NoticeArchive } from './modules/notice/notice-archive.entity';
import { NoticeArchiveSnapshotState } from './modules/notice/notice-archive-summary-state.entity';
import { NoticeArchiveIntegrityCheck } from './modules/notice/notice-archive-integrity-check.entity';
import { NoticeArchiveIntegrityState } from './modules/notice/notice-archive-integrity-state.entity';
import { NoticeChangeEvent } from './modules/change-tracking/notice-change-event.entity';
import { NoticeChangeDetail } from './modules/change-tracking/notice-change-detail.entity';
import { WebPushSubscription } from './modules/notification/web-push-subscription.entity';
import { DiscussionWebPushBinding } from './modules/notification/discussion-web-push-binding.entity';
import { DiscussionThread } from './modules/discussions/entities/discussion-thread.entity';
import { DiscussionComment } from './modules/discussions/entities/discussion-comment.entity';
import { migrations } from './migrations';
import appConfig from './config/app.config';
// Feature modules
import { CacheInfraModule } from './modules/cache/cache.module';
import { SharedModule } from './modules/shared/shared.module';
import { NoticeModule } from './modules/notice/notice.module';
import { WebhookModule } from './modules/webhook/webhook.module';
import { NotificationModule } from './modules/notification/notification.module';
import { CrawlingModule } from './modules/crawling/crawling.module';
import { HealthModule } from './modules/health/health.module';
import { SchedulingModule } from './modules/scheduling/scheduling.module';
import { OllamaModule } from './modules/ollama/ollama.module';
import { SemanticSearchModule } from './modules/semantic-search/semantic-search.module';
import { DiscordBridgeModule } from './modules/discord-bridge/discord-bridge.module';
import { ChangeTrackingModule } from './modules/change-tracking/change-tracking.module';
import { DiscussionsModule } from './modules/discussions/discussions.module';
import { AdminNoticesModule } from './modules/admin-notices/admin-notices.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [appConfig],
      envFilePath: [
        '.env',
        '.env.local',
        '.env.development',
        '.env.production',
      ],
    }),
    CacheModule.registerAsync({
      isGlobal: true,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const redisUrl = configService.get<string>('redis.url');
        const keyPrefix = configService.get<string>('redis.keyPrefix');
        return {
          stores: [createRedisCacheStore(redisUrl, keyPrefix)],
        };
      },
    }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        type: 'better-sqlite3',
        prepareDatabase: prepareConsultationDatabase,
        database: configService.get<string>('database.path'),
        entities: [
          Webhook,
          NoticeArchive,
          NoticeArchiveSnapshotState,
          NoticeArchiveIntegrityCheck,
          NoticeArchiveIntegrityState,
          NoticeChangeEvent,
          NoticeChangeDetail,
          WebPushSubscription,
          DiscussionWebPushBinding,
          DiscussionThread,
          DiscussionComment,
        ],
        synchronize: false,
        migrationsRun: false,
        migrationsTableName: 'migrations',
        migrations,
      }),
    }),
    ScheduleModule.forRoot(),
    // Infrastructure
    CacheInfraModule,
    SharedModule,
    // Feature modules
    NoticeModule,
    WebhookModule,
    NotificationModule,
    CrawlingModule,
    HealthModule,
    SchedulingModule,
    ChangeTrackingModule,
    DiscussionsModule,
    AdminNoticesModule,
    // Third-party integration modules
    OllamaModule,
    SemanticSearchModule,
    DiscordBridgeModule,
  ],
  controllers: [ApiController, ApiProposalStatsController],
})
export class AppModule {}
