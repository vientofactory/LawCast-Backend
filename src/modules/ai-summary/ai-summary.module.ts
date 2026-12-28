import { Module } from '@nestjs/common';
import { OllamaModule } from '../ollama/ollama.module';
import { AiSummaryService } from './ai-summary.service';

@Module({
  imports: [OllamaModule],
  providers: [AiSummaryService],
  exports: [AiSummaryService],
})
export class AiSummaryModule {}
