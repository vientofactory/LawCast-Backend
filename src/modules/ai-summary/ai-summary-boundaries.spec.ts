import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('AI summary ownership boundaries', () => {
  it('keeps the provider client independent of legislative policy and retry orchestration', () => {
    const source = readFileSync(
      join(__dirname, '../ollama/ollama-client.service.ts'),
      'utf8',
    );
    expect(source).not.toMatch(
      /ai-summary|summarizeProposal|summaryTotal|prepareAiSummary/,
    );
    expect(source).not.toMatch(/for\s*\([^)]*attempt/);
  });
  it('keeps guardrails pure and consumers independent of raw transport', () => {
    for (const path of [
      'ai-summary.guardrail.ts',
      'ai-summary-source.util.ts',
      'ai-summary-style.util.ts',
      'ai-summary-draft.util.ts',
      'ai-summary-compression.util.ts',
    ]) {
      expect(readFileSync(join(__dirname, path), 'utf8')).not.toMatch(
        /axios|@nestjs|\.\.\/ollama|fetch\(/,
      );
    }
    for (const path of [
      '../crawling/summary-generation.service.ts',
      '../health/health-check.service.ts',
    ]) {
      expect(readFileSync(join(__dirname, path), 'utf8')).not.toMatch(
        /from ['"][^'"]*\/ollama\//,
      );
    }
  });
});
