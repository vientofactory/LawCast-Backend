import {
  buildAiSummaryPrompt,
  getAiSummaryTransparencyInfo,
} from './ai-summary-prompt.util';
import { getAiSummarySourceCandidates } from './ai-summary-source.util';

describe('AI summary prompt transparency', () => {
  it('exposes the same drafting template used by the service', () => {
    const template = getAiSummaryTransparencyInfo().prompt;
    expect(template).toContain('{{법률안명}}');
    expect(template).toContain('{{제안이유 및 주요내용}}');
    expect(template.split('\n').slice(0, -1)).toEqual(
      buildAiSummaryPrompt('title', []).split('\n').slice(0, -1),
    );
    expect(getAiSummaryTransparencyInfo().policy).toContain('직접 작성');
  });

  it('includes only actual source candidates in the selection data', () => {
    const prompt = buildAiSummaryPrompt(
      '법률안명',
      getAiSummarySourceCandidates(
        '현행법은 지원을 규정하고 있음.\n이에 지원 대상에 중증 장애인을 추가하려는 것임.',
      ),
    );
    const data = JSON.parse(prompt.split('\n').at(-1) ?? '') as {
      title: string;
      candidates: unknown[];
    };
    expect(data.title).toBe('법률안명');
    expect(data.candidates).toEqual([
      { id: 2, text: '지원 대상에 중증 장애인을 추가하려는 것임.' },
    ]);
  });

  it('requests a bounded authored summary with source evidence', () => {
    const prompt = buildAiSummaryPrompt('title', []);
    for (const rule of [
      '160자',
      '직접 작성',
      '허용·의무',
      'passageId',
      'summary',
    ])
      expect(prompt).toContain(rule);
  });
});
