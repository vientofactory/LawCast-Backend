import { createCache } from 'cache-manager';
import { CacheService } from '../modules/cache/cache.service';
import createConfig from '../config/app.config';
import { prepareAiSummary } from '../modules/ai-summary/ai-summary.guardrail';
import {
  AI_SUMMARY_MODEL_TEMPERATURE,
  AI_SUMMARY_MODEL_NUM_PREDICT,
} from '../modules/ai-summary/ai-summary-prompt.util';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { OllamaClientService } from '../modules/ollama/ollama-client.service';
import { AiSummaryService } from '../modules/ai-summary/ai-summary.service';

interface Sample {
  noticeNum: number;
  title: string;
  proposalReason: string;
  reasonSha256: string;
}

async function main(): Promise<void> {
  const [input, output] = process.argv.slice(2);
  if (!input || !output)
    throw new Error(
      'Usage: ts-node src/scripts/evaluate-ai-summary.ts INPUT OUTPUT',
    );
  const samples = JSON.parse(readFileSync(resolve(input), 'utf8')) as Sample[];
  if (!Array.isArray(samples) || samples.length > 50)
    throw new Error('Expected at most 50 samples');
  const { model } = createConfig().ollama;
  const client = new OllamaClientService(
    new ConfigService({
      ollama: {
        enabled: true,
        apiUrl: 'http://localhost:11434',
        model,
        timeout: 1800000,
      },
    }),
  );
  const service = new AiSummaryService(client, new CacheService(createCache()));
  const generate = client.generate.bind(client);
  let raw = '';
  let guided = false;
  let prompt: string;
  let attempts: string[] = [];
  client.generate = async (request) => {
    guided = JSON.stringify(request.format).includes('"pattern"');
    prompt = request.prompt;
    const response = await generate(request);
    raw =
      typeof response === 'string'
        ? response
        : (JSON.stringify(response) ?? '');
    attempts.push(raw);
    return response;
  };
  const results: unknown[] = [];
  for (const sample of samples) {
    raw = '';
    prompt = '';
    attempts = [];
    const start = Date.now();
    const summary = await service.summarizeProposal(
      sample.title,
      sample.proposalReason,
    );
    const input = prepareAiSummary(sample.title, sample.proposalReason);
    const selection =
      summary === null ? null : (JSON.parse(raw) as { passageId: number });
    const sourceText =
      input.status === 'ready'
        ? (input.prepared.candidates.find(
            (candidate) => candidate.id === selection?.passageId,
          )?.text ?? null)
        : null;
    const mode =
      summary === null
        ? attempts.length
          ? 'failed'
          : 'blocked'
        : summary === sourceText
          ? 'source'
          : attempts.length === 1
            ? 'draft'
            : guided
              ? 'guided'
              : 'retry';
    results.push({
      ...sample,
      prompt,
      raw,
      attempts,
      summary,
      sourceText,
      mode,
      elapsedMs: Date.now() - start,
    });
    writeFileSync(
      resolve(output),
      JSON.stringify(
        {
          model,
          temperature: AI_SUMMARY_MODEL_TEMPERATURE,
          numPredict: AI_SUMMARY_MODEL_NUM_PREDICT,
          results,
        },
        null,
        2,
      ),
    );
    console.log(
      `${sample.noticeNum}: ${summary ?? '[rejected]'} (${Date.now() - start}ms)`,
    );
  }
  if (results.length !== samples.length)
    throw new Error('Incomplete evaluation');
}
void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
