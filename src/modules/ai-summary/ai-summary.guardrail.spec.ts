import {
  prepareAiSummary,
  validateAiSummaryOutput,
} from './ai-summary.guardrail';

describe('AI summary input and output guardrail decisions', () => {
  const source = '이에 지원 대상에 중증 장애인을 추가하려는 것임.';
  it('blocks input before inference with an explicit reason', () => {
    expect(prepareAiSummary('title', '현행법은 지원을 규정하고 있음.')).toEqual(
      { status: 'blocked', reason: 'no_candidates' },
    );
  });

  it.each([
    [undefined, 'invalid_json'],
    [null, 'invalid_json'],
    [42, 'invalid_json'],
    ['{', 'invalid_json'],
    ['null', 'invalid_selection'],
    ['[]', 'invalid_selection'],
    ['{"passageId":"1"}', 'invalid_selection'],
    ['{"passageId":1.5}', 'invalid_selection'],
    ['{"passageId":1,"text":"invented policy"}', 'invalid_selection'],
    ['{"passageId":2}', 'unknown_candidate'],
  ])('classifies untrusted output without throwing: %s', (raw, reason) => {
    const input = prepareAiSummary('title', source);
    if (input.status !== 'ready') throw new Error('Invalid fixture');
    expect(validateAiSummaryOutput(raw, input.prepared)).toEqual({
      status: 'rejected',
      reason,
    });
  });

  it('binds acceptance to the current run source, not a previous run or provider-supplied text', () => {
    const first = prepareAiSummary('first', source);
    const second = prepareAiSummary(
      'second',
      '배경입니다.\n이에 다른 대상에게 지원을 제공하려는 것임.',
    );
    if (first.status !== 'ready' || second.status !== 'ready')
      throw new Error('Invalid fixture');
    expect(validateAiSummaryOutput('{"passageId":1}', first.prepared)).toEqual({
      status: 'accepted',
      sourceId: 1,
      summary: source.replace(/^이에 /, ''),
    });
    expect(validateAiSummaryOutput('{"passageId":1}', second.prepared)).toEqual(
      { status: 'rejected', reason: 'unknown_candidate' },
    );
  });
});
