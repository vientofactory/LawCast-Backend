import { Module } from '@nestjs/common';
import { BatchProcessingService } from './batch-processing.service';
import { RecaptchaService } from './recaptcha.service';
import { PackagesService } from './packages.service';
import { SqliteRuntimeTuningService } from './sqlite-runtime-tuning.service';
import { ApiReadRateLimitService } from './api-read-rate-limit.service';
import { CacheInfraModule } from '../cache/cache.module';

@Module({
  imports: [CacheInfraModule],
  providers: [
    BatchProcessingService,
    RecaptchaService,
    PackagesService,
    SqliteRuntimeTuningService,
    ApiReadRateLimitService,
  ],
  exports: [
    BatchProcessingService,
    RecaptchaService,
    PackagesService,
    ApiReadRateLimitService,
  ],
})
export class SharedModule {}
