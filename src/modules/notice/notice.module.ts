import { SharedModule } from '../shared/shared.module';
import { NoticeOgImageService } from './notice-og-image.service';
import { NoticeOgImageController } from './notice-og-image.controller';
import { NoticeSitemapController } from './notice-sitemap.controller';
import { NoticeSitemapService } from './notice-sitemap.service';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { NoticeArchive } from './notice-archive.entity';
import { NoticeArchiveSnapshotState } from './notice-archive-summary-state.entity';
import { NoticeArchiveIntegrityCheck } from './notice-archive-integrity-check.entity';
import { NoticeArchiveIntegrityState } from './notice-archive-integrity-state.entity';
import { NoticeArchiveService } from './notice-archive.service';
import { ProposalStatisticsService } from './proposal-statistics.service';
import { ChangeTrackingModule } from '../change-tracking/change-tracking.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      NoticeArchive,
      NoticeArchiveSnapshotState,
      NoticeArchiveIntegrityCheck,
      NoticeArchiveIntegrityState,
    ]),
    ChangeTrackingModule,
    SharedModule,
  ],
  controllers: [NoticeSitemapController, NoticeOgImageController],
  providers: [
    NoticeArchiveService,
    ProposalStatisticsService,
    NoticeSitemapService,
    NoticeOgImageService,
  ],
  exports: [NoticeArchiveService, ProposalStatisticsService],
})
export class NoticeModule {}
