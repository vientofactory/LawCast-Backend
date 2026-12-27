import {
  buildAiSummaryPrompt,
  getAiSummaryTransparencyInfo,
} from './ai-summary-prompt.util';
import { getAiSummarySourceCandidates } from './ai-summary-source.util';

describe('AI summary prompt transparency', () => {
  it('exposes the same source-selection template used by the service', () => {
    const template = getAiSummaryTransparencyInfo().prompt;
    expect(template).toContain('{{법률안명}}');
    expect(template).toContain('{{제안이유 및 주요내용}}');
    expect(template.split('\n').slice(0, -1)).toEqual(
      buildAiSummaryPrompt('title', []).split('\n').slice(0, -1),
    );
    expect(getAiSummaryTransparencyInfo().policy).toContain('문장 하나를 선택');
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

  it('prefers policy coverage before brevity without asking for rewriting', () => {
    const prompt = buildAiSummaryPrompt('title', []);
    expect(prompt).toContain('여러 핵심 조치를 함께 담은 후보');
    expect(prompt).toContain(
      '핵심 조치와 주체·조건·수치의 보존을 간결함보다 우선',
    );
    expect(prompt).toContain(
      '같은 핵심 조치를 담은 후보끼리는 더 간결하고 독립적으로 이해되는 문장',
    );
    expect(prompt).toContain(
      '문장을 새로 쓰거나 주체·조건·수치·기간을 바꾸지 않습니다.',
    );
  });
});
