import { CacheInfraModule } from '../cache/cache.module';
import { Module } from '@nestjs/common';
import { OllamaModule } from '../ollama/ollama.module';
import { AiSummaryService } from './ai-summary.service';

@Module({
  imports: [OllamaModule, CacheInfraModule],
  providers: [AiSummaryService],
  exports: [AiSummaryService],
})
export class AiSummaryModule {}
