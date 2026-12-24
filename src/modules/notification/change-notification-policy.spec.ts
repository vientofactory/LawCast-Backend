import { describe, expect, it, jest } from '@jest/globals';
import {
  evaluateChangeNotification,
  NOTIFICATION_POLICY_FIELDS,
  type NotificationPolicyInput,
} from './change-notification-policy';

const { DEFAULT_TRACKED_FIELDS } = jest.requireActual<{
  DEFAULT_TRACKED_FIELDS: readonly string[];
}>('../change-tracking/change-tracking-diff.utils');

function input(
  fieldPath: string,
  beforeValue: unknown,
  afterValue: unknown,
  extra: Partial<NotificationPolicyInput> = {},
): NotificationPolicyInput {
  return {
    changedFields: [fieldPath],
    details: [{ fieldPath, beforeValue, afterValue }],
    ...extra,
  };
}

function decision(field: string, before: unknown, after: unknown) {
  return evaluateChangeNotification(input(field, before, after));
}

describe('independent change notification policy', () => {
  it.each([
    ['본문', '제안이유 및 주요내용「법률」 본문', true],
    ['「법률」 본문', '제안이유 및 주요내용「법률」 본문', false],
    ['｢상법｣ 본문', '제안이유｢상법｣ 본문', false],
    ['주요내용을 검토함', '검토함', true],
    ['신체적・정신적 고통', '신체적·정신적 고통', false],
    ['경비원・청소원・미화원', '경비원·청소원·미화원', false],
    ['a・b', 'a·b', true],
    ['1・2', '1·2', true],
    ['신체적・정신적 고통', '신체적·경제적 고통', true],
    ['10원 신체적・정신적', '20원 신체적·정신적', true],
  ])(
    'handles measured heading and separator style boundaries: %s',
    (before, after, deliver) => {
      expect(decision('proposalReason', before, after).deliver).toBe(deliver);
      expect(decision('proposalReason', after, before).deliver).toBe(deliver);
    },
  );
  it.each([
    [null, '', '보건복지위원회', '보건복지위원회', true],
    ['국토교통부', '국토교통부', '국토교통위원회', '국토교통위원회', true],
    ['', '', '보건복지위원회', '법제사법위원회', false],
    ['', '국토교통부', '국토교통위원회', '국토교통위원회', false],
    [undefined, null, '보건복지위원회', '보건복지위원회', false],
    ['', '', 123, '보건복지위원회', false],
    [{}, {}, '보건복지위원회', '보건복지위원회', false],
    ['이전', '이전', '', '', false],
  ])(
    'projects committee details only when both transitions match: %s',
    (a, b, x, y, duplicate) => {
      const data: NotificationPolicyInput = {
        changedFields: ['committee', 'contentCommittee'],
        details: [
          { fieldPath: 'committee', beforeValue: a, afterValue: x },
          { fieldPath: 'contentCommittee', beforeValue: b, afterValue: y },
        ],
      };
      const result = evaluateChangeNotification(data);
      expect(result.deliver).toBe(true);
      expect(result.visibleFields).toContain('committee');
      expect(result.visibleFields.includes('contentCommittee')).toBe(
        !duplicate,
      );
    },
  );
  it('retains a lone committee detail and incomplete primary payload', () => {
    expect(
      decision('contentCommittee', null, '보건복지위원회').visibleFields,
    ).toEqual(['contentCommittee']);
    const result = evaluateChangeNotification({
      changedFields: ['committee', 'contentCommittee'],
      details: [
        {
          fieldPath: 'contentCommittee',
          beforeValue: null,
          afterValue: '보건복지위원회',
        },
      ],
    });
    expect(result.reason).toBe('incomplete_input');
    expect(result.visibleFields).toContain('contentCommittee');
  });

  it.each(['ㆍ', '‧', '․', '⋅', '･', '·'])(
    'suppresses observed separator loss in Hangul text: %s',
    (separator) => {
      const before = `출자${separator}출연을 지원함.`;
      const after = '제안이유 및 주요내용 출자？출연을 지원함.';
      expect(decision('proposalReason', before, after).deliver).toBe(false);
      expect(decision('proposalReason', after, before).deliver).toBe(false);
    },
  );

  it.each([
    [
      '｢소방시설 설치 및 관리에 관한 법률 일부개정법률안｣을 의결함.',
      '？소방시설 설치 및 관리에 관한 법률 일부개정법률안？을 의결함.',
    ],
    [
      '⌜환경오염시설의 통합관리에 관한 법률⌟을 개정함.',
      '？환경오염시설의 통합관리에 관한 법률？을 개정함.',
    ],
    [
      '｢상법｣과 ｢민법｣에 따라 출자ㆍ출연함.',
      '？상법？과 ？민법？에 따라 출자？출연함.',
    ],
  ])('suppresses paired law-title quote loss: %s', (before, after) => {
    expect(decision('proposalReason', before, after).deliver).toBe(false);
    expect(decision('proposalReason', after, before).deliver).toBe(false);
  });

  it.each([
    ['동의합니까？', '동의합니까ㆍ'],
    ['동의합니까?', '동의합니까ㆍ'],
    ['출자ㆍ출연', '출자?출연'],
    ['출자ㆍ출연', '출자출연'],
    ['출자출연', '출자？출연'],
    ['1ㆍ2', '1？2'],
    ['1대‧1조', '1대？1조'],
    ['a⋅b', 'a？b'],
    ['가⋅나', '가？나'],
    ['R▒D를 지원함.', 'R&D를 지원함.'],
    ['M▒A를 지원함.', 'M&A를 지원함.'],
    ['본문\u0001', '본문'],
    ['출자・출연', '출자？출연'],
    ['출자·출연', '출자？출연'],
    ['｢상법｣을 개정함.', '？상법｣을 개정함.'],
    ['｢상법｣을 개정함.', '｢상법？을 개정함.'],
    ['｢상법⌟을 개정함.', '？상법？을 개정함.'],
    ['｢질문｣에 답함.', '？질문？에 답함.'],
    ['｢상법｣', '？민법？'],
    ['출자ㆍ출연을 허용함.', '출자？출연을 금지함.'],
    ['출자ㆍ출연은 10원임.', '출자？출연은 20원임.'],
    ['출자ㆍ출연과 심의？조정', '출자？출연과 심의ㆍ조정'],
    ['출자�출연', '출자ㆍ출연'],
    ['ㆍ출연', '？출연'],
    ['출자ㆍ', '출자？'],
  ])(
    'retains uncertain or substantive punctuation differences: %s',
    (before, after) => {
      expect(decision('proposalReason', before, after).deliver).toBe(true);
      expect(decision('proposalReason', after, before).deliver).toBe(true);
    },
  );

  it('does not apply proposal punctuation rules to title identity', () => {
    expect(decision('subject', '출자ㆍ출연법', '출자？출연법').deliver).toBe(
      true,
    );
  });

  it.each([
    [
      '본문을 개선함.\n주요내용\n가. 20만원을 지급함.',
      '제안이유 및 주요내용 본문을 개선함.주요내용가. 20만원을 지급함.',
      false,
    ],
    [
      '본문을 개선함.\n주요내용\n가. 20만원을 지급함.',
      '제안이유 및 주요내용 본문을 개선함.주요내용가. 30만원을 지급함.',
      true,
    ],
    [
      '본문을 개선함.\n주요내용\n가. 허용함.',
      '제안이유 및 주요내용 본문을 개선함.주요내용가. 금지함.',
      true,
    ],
    ['본문 속 주요내용 문구', '본문 속 문구', true],
  ])(
    'compares prefix-only heading variants while preserving interior content: %s',
    (before, after, deliver) => {
      expect(decision('proposalReason', before, after).deliver).toBe(deliver);
      expect(decision('proposalReason', after, before).deliver).toBe(deliver);
    },
  );

  it.each([
    [
      '제안이유\n규제 절차를 개선함.\n주요내용\n가. 심의를 간소화함.',
      '제안이유 규제 절차를 개선함. 주요내용가. 심의를 간소화함.',
    ],
    [
      '제안이유\n공제를 정비함.\n주요내용\n가. 대상 업종을 정함.',
      '제안이유 공제를 정비함.주요내용가. 대상 업종을 정함.',
    ],
  ])(
    'suppresses flattened section headings without changing body characters: %s',
    (before, after) => {
      expect(decision('proposalReason', before, after).deliver).toBe(false);
      expect(decision('proposalReason', after, before).deliver).toBe(false);
    },
  );

  it.each([
    ['국민연금법 일부개정법률안(정부)', '국민연금법 일부개정법률안 (정부)'],
    ['법률안(김의원 등 10인)', '법률안\n(김의원 등 10인)'],
  ])(
    'suppresses only spacing before existing title parentheses: %s',
    (before, after) => {
      expect(decision('subject', before, after).deliver).toBe(false);
      expect(decision('subject', after, before).deliver).toBe(false);
    },
  );

  it.each([
    ['subject', '법률안(정부)', '법률안(의원)'],
    ['subject', '법률안', '법률안(정부)'],
    ['subject', '가 나법(정부)', '가나법 (정부)'],
    [
      'proposalReason',
      '제안이유\n10원\n주요내용\n지급한다',
      '제안이유 1 0원 주요내용지급한다',
    ],
    [
      'proposalReason',
      '제안이유\n본문\n주요내용\n허용한다',
      '제안이유 본문 주요내용허용하지 않는다',
    ],
    [
      'proposalReason',
      '제안이유\n본문\n주요내용\n가. 권리를 보장한다',
      '제안이유 본문 주요내용가.',
    ],
    ['proposalReason', '제안이유\n주요내용', '제안이유 주요내용'],
  ])(
    'retains identity, token, body and empty-section changes: %s',
    (field, before, after) => {
      expect(decision(field, before, after).deliver).toBe(true);
    },
  );

  it('owns exactly every currently tracked field', () => {
    expect([...NOTIFICATION_POLICY_FIELDS].sort()).toEqual(
      [...DEFAULT_TRACKED_FIELDS].sort(),
    );
  });

  it.each([
    ['본문 ‧ 조문', '본문 ？ 조문'],
    ['본문 내용', '본문내용'],
    ['본문\r\n내용', '본문 내용'],
    ['본\u00a0문\u200b내용', '본문내용'],
    ['본문', '제안이유\n본문'],
    ['제안이유\n본문', '본문'],
    ['본문', '제안이유 및 주요내용 본문'],
    ['제안이유 및 주요내용 본문', '본문'],
    ['제안이유\n본문', '제안이유 및 주요내용 본문'],
    ['제안이유\n본문\n주요내용\n조문', '본문 조문'],
    ['제안이유： 본문', '본문'],
  ])(
    'suppresses presentation-only proposal text: %s => %s',
    (before, after) => {
      expect(decision('proposalReason', before, after).deliver).toBe(false);
      expect(decision('proposalReason', after, before).deliver).toBe(false);
    },
  );

  it.each([
    ['제안이유를 검토한다', '검토한다'],
    ['제안이유 및 주요내용을 검토한다', '및 주요내용을 검토한다'],
    ['본문 속 제안이유 문구', '본문 속 문구'],
    ['제안이유', '주요내용'],
    ['제2조를 개정', '제1조를 개정'],
    ['하여야 한다', '하여서는 아니 된다'],
    ['기관A가 처리', '기관B가 처리'],
    ['본문', '제안이유\n본문 수정'],
    ['1 0원', '10원'],
    ['1\n2', '12'],
    ['1,000원', '1000원'],
    ['개정법률안', '법률안'],
  ])(
    'keeps meaningful or ambiguous proposal text: %s => %s',
    (before, after) => {
      expect(decision('proposalReason', before, after).deliver).toBe(true);
    },
  );

  it.each([
    ['proposalDate', '2026. 12. 1.', '2026-12-01'],
    ['referralDate', '2026/2/28', '2026-02-28'],
    ['noticePeriod', '2026.12.1. ~ 2026.12.10.', '2026-12-01 - 2026-12-10'],
    ['noticePeriod', '2026-12-01 ~ 2026-12-10', '2026/12/1 ～ 2026/12/10'],
    [
      'proposalSession',
      '제 22 대 제 439 회 (임시회)',
      '제22대 제439회(임시회)',
    ],
    ['num', 2223000, '2223000'],
    ['isDone', false, 'false'],
    ['contentId', ' abc ', 'abc'],
    ['committee', ' 법제 사법위원회 ', '법제 사법위원회'],
    ['contentCommittee', '법제\n사법위원회', '법제 사법위원회'],
    ['proposer', '홍길동  등 10인', '홍길동 등 10인'],
    ['proposerCategory', ' 의원 ', '의원'],
    ['subject', '법률안  제목', '법률안 제목'],
    ['billNumber', ' 01234 ', '01234'],
    ['lifecycleStatus', ' active ', 'active'],
    ['sourceDeletedAt', '2026-12-01T09:00:00+09:00', '2026-12-01T00:00:00Z'],
  ])('suppresses verified field equivalence: %s', (field, before, after) => {
    expect(decision(field, before, after).deliver).toBe(false);
  });

  it.each([
    ['proposalDate', '2026-12-01', '2026-12-02'],
    ['proposalDate', '2026-02-30', '2026-03-02'],
    ['proposalDate', '2024-02-29', '2024-02-28'],
    ['proposalDate', '2026-12-01 오전', '2026-12-01'],
    ['noticePeriod', '2026-12-01~2026-12-10', '2026-12-01~2026-12-09'],
    ['noticePeriod', '2026-12-01~2026-12-10', '2026-12-02~2026-12-10'],
    ['noticePeriod', '2026-12-10~2026-12-01', '2026-12-01~2026-12-10'],
    ['noticePeriod', '2026-12-01~2026-12-10 18:00', '2026-12-01~2026-12-10'],
    ['noticePeriod', '2026-12-01', '2026-12-01~2026-12-10'],
    ['proposalSession', '제22대 제439회(임시회)', '제23대 제439회(임시회)'],
    ['proposalSession', '제22대 제439회(임시회)', '제22대 제439회(정기회)'],
    ['proposalSession', '제439회', '제22대 제439회'],
    ['billNumber', '01234', '1234'],
    ['num', '01234', 1234],
    ['proposer', '홍길동 등 10인', '홍길동 등 11인'],
    ['proposer', '홍길동, 김길동', '김길동, 홍길동'],
    ['proposerCategory', '의원', '정부'],
    ['committee', '법제사법위원회', '법제위원회'],
    ['subject', '법률안(적용대상 A)', '법률안(적용대상 B)'],
    ['subject', '법률안 일부개정', '법률안 전부개정'],
    ['isDone', 'false', 'true'],
    ['isDone', 'true', 'false'],
    ['isDone', 'FALSE', false],
    ['sourceDeletedAt', '2026-12-01 00:00:00', '2026-12-01T00:00:00Z'],
    ['futureField', 'a', 'b'],
    ['futureField', 'same', 'same'],
  ])(
    'keeps substantive or unproven equivalence: %s',
    (field, before, after) => {
      expect(decision(field, before, after).deliver).toBe(true);
    },
  );

  it.each(NOTIFICATION_POLICY_FIELDS)(
    'keeps missing and cleared values for %s',
    (field) => {
      expect(decision(field, null, 'value').deliver).toBe(true);
      expect(decision(field, 'value', null).deliver).toBe(true);
      expect(decision(field, undefined, 'value').deliver).toBe(true);
      expect(decision(field, '', 'value').deliver).toBe(true);
    },
  );

  it.each([
    { changedFields: ['subject'] },
    { changedFields: [], details: [] },
    {
      changedFields: ['subject', 'committee'],
      details: [{ fieldPath: 'subject', beforeValue: 'a', afterValue: 'a' }],
    },
    {
      changedFields: ['subject'],
      details: [{ fieldPath: 'committee', beforeValue: 'a', afterValue: 'a' }],
    },
    {
      changedFields: ['subject', 'subject'],
      details: [{ fieldPath: 'subject', beforeValue: 'a', afterValue: 'a' }],
    },
    {
      changedFields: ['subject'],
      details: [
        { fieldPath: 'subject', beforeValue: 'a', afterValue: 'a' },
        { fieldPath: 'subject', beforeValue: 'a', afterValue: 'a' },
      ],
    },
  ] satisfies NotificationPolicyInput[])(
    'fails open for incomplete field contracts %#',
    (value) => {
      expect(evaluateChangeNotification(value).deliver).toBe(true);
    },
  );

  it('keeps malformed runtime values without stringifying them', () => {
    for (const value of [{}, [], NaN, Infinity, true]) {
      expect(decision('subject', value, value).deliver).toBe(true);
    }
  });

  it('keeps unexpectedly large proposal text', () => {
    expect(
      decision('proposalReason', 'a'.repeat(100_001), 'a'.repeat(100_001))
        .deliver,
    ).toBe(true);
  });

  it('projects only noise out of a mixed event', () => {
    const result = evaluateChangeNotification({
      changedFields: ['proposalReason', 'noticePeriod'],
      details: [
        {
          fieldPath: 'proposalReason',
          beforeValue: '본문',
          afterValue: '제안이유 본문',
        },
        {
          fieldPath: 'noticePeriod',
          beforeValue: '2026-12-01~2026-12-10',
          afterValue: '2026-12-01~2026-12-09',
        },
      ],
    });
    expect(result.deliver).toBe(true);
    expect(result.visibleFields).toEqual(['noticePeriod']);
    expect(result.semanticEvents).toContain('period_changed');
  });

  it.each([
    ['isDone', 'false', 'true', 'consultation_ended'],
    ['isDone', 'true', 'false', 'consultation_reopened'],
    ['lifecycleStatus', 'active', 'source_deleted', 'source_deleted'],
    ['lifecycleStatus', 'active', 'renumbered', 'renumbered'],
    ['lifecycleStatus', 'source_deleted', 'active', 'source_restored'],
    ['contentId', null, 'PAL-1', 'pal_target_available'],
    ['contentId', 'PAL-1', 'PAL-2', 'identity_changed'],
    ['num', 1, 2, 'identity_changed'],
    ['billNumber', '001', '002', 'identity_changed'],
  ])('protects directed semantic events: %s', (field, before, after, event) => {
    expect(decision(field, before, after).semanticEvents).toContain(event);
  });

  it('suppresses deletion timestamp corrections only with stable deleted context', () => {
    const base = input(
      'sourceDeletedAt',
      '2026-12-01T00:00:00Z',
      '2026-12-02T00:00:00Z',
    );
    expect(evaluateChangeNotification(base).deliver).toBe(true);
    expect(
      evaluateChangeNotification({
        ...base,
        before: { lifecycleStatus: 'source_deleted' },
        after: { lifecycleStatus: 'source_deleted' },
      }).deliver,
    ).toBe(false);
    expect(
      evaluateChangeNotification({
        ...base,
        before: { lifecycleStatus: 'active' },
        after: { lifecycleStatus: 'source_deleted' },
      }).semanticEvents,
    ).toContain('source_deleted');
  });

  it('keeps an explicit invalidation even when every visible detail is equivalent', () => {
    const result = evaluateChangeNotification(
      input(
        'sourceDeletedAt',
        '2026-12-01T00:00:00Z',
        '2026-12-01T09:00:00+09:00',
        { eventType: 'invalidated' },
      ),
    );
    expect(result.deliver).toBe(true);
    expect(result.semanticEvents).toContain('invalidated');
  });

  it('keeps mismatched context instead of trusting a partial payload', () => {
    expect(
      evaluateChangeNotification(
        input('subject', 'same', 'same', { before: { subject: 'different' } }),
      ).deliver,
    ).toBe(true);
  });

  it('does not compare consultation using the wall clock', () => {
    const result = evaluateChangeNotification(
      input('noticePeriod', '2026-12-01~2026-12-10', '2026-12-01~2026-12-11', {
        detectedAt: '2026-12-11T00:00:00Z',
        before: {
          isDone: false,
          contentId: 'PAL-1',
          noticePeriod: '2026-12-01~2026-12-10',
        },
        after: {
          isDone: false,
          contentId: 'PAL-1',
          noticePeriod: '2026-12-01~2026-12-11',
        },
      }),
    );
    expect(result.semanticEvents).toContain('consultation_reopened');
  });

  it('is deterministic, symmetric for presentation, and does not mutate frozen inputs', () => {
    const value = input('proposalReason', '본문', '제안이유 본문');
    Object.freeze(value.details?.[0]);
    Object.freeze(value.details);
    Object.freeze(value.changedFields);
    Object.freeze(value);
    expect(evaluateChangeNotification(value)).toEqual(
      evaluateChangeNotification(value),
    );
  });
});

describe('regressions derived from local SQLite history', () => {
  // Bodies and personal names are minimized; IDs refer to the local snapshot, not production IDs.
  const cases: ReadonlyArray<
    readonly [number, string, unknown, unknown, boolean]
  > = [
    [50575, 'proposalDate', '2026. 7. 30.', '2026-07-30', false],
    [50574, 'proposalDate', '2026. 7. 2.', '2026-07-02', false],
    [
      55549,
      'noticePeriod',
      '2026-12-02~2026-12-11',
      '2026-12-02~2026-12-16',
      true,
    ],
    [
      52975,
      'noticePeriod',
      '2026-11-09~2026-11-10',
      '2026-11-09~2026-11-20',
      true,
    ],
    [56968, 'proposalSession', '제440회', '제22대(2024~2028)제440회', true],
    [
      50575,
      'proposalSession',
      '제437회 국회(임시회)',
      '제22대(2024~2028)제437회',
      true,
    ],
    [56861, 'isDone', 'false', 'true', true],
    [47469, 'lifecycleStatus', 'active', 'source_deleted', true],
    [47467, 'sourceDeletedAt', null, '2026-08-28T21:52:05.284Z', true],
    [49503, 'contentCommittee', '행정안전부', '행정안전위원회', true],
    [56971, 'contentCommittee', null, '국방위원회', true],
    [56971, 'referralDate', null, '2026-12-11', true],
    [56971, 'noticePeriod', null, '2026-12-11~2026-12-21', true],
    [56173, 'subject', '법률안제목', '법률안 제목', true],
    [55383, 'proposer', '대표A 등 10인', '대표B 등 10인', true],
    [56490, 'proposalReason', '기준본문 제2조', '기준본문 제1조', true],
    [
      56489,
      'proposalReason',
      '기준본문, 대상',
      '제안이유\n기준본문 및 대상',
      true,
    ],
    [56479, 'proposalReason', '기준 본문', '기준본문', false],
    [53501, 'proposalReason', '기준본문 법률', '기준본문 「법률」', true],
    [
      53512,
      'proposalReason',
      '기준본문 법률',
      '기준본문 기후에너지환경부 「법률」',
      true,
    ],
    [53738, 'proposalReason', '기준본문 ･ 대상', '기준본문 ㆍ 대상', true],
    [
      56662,
      'proposalReason',
      '기준본문.(안 제52조의7 신설)',
      '기준 본문(안 제52조의7 신설) .',
      true,
    ],
    [
      56971,
      'proposalReason',
      '기준본문\n대상',
      '제안이유 및 주요내용 기준본문 대상',
      false,
    ],
  ];

  it.each(cases)(
    'preserves the decision for local event %i field %s',
    (_id, field, before, after, deliver) => {
      expect(decision(field, before, after).deliver).toBe(deliver);
    },
  );

  it('keeps an observed PAL transition after removing text noise and duplicate committee detail', () => {
    const result = evaluateChangeNotification({
      changedFields: [
        'contentId',
        'committee',
        'proposalReason',
        'contentCommittee',
        'referralDate',
        'noticePeriod',
      ],
      details: [
        { fieldPath: 'contentId', beforeValue: null, afterValue: 'PAL-TARGET' },
        { fieldPath: 'committee', beforeValue: '', afterValue: '국방위원회' },
        {
          fieldPath: 'proposalReason',
          beforeValue: '기준본문\n대상',
          afterValue: '제안이유 및 주요내용 기준본문 대상',
        },
        {
          fieldPath: 'contentCommittee',
          beforeValue: null,
          afterValue: '국방위원회',
        },
        {
          fieldPath: 'referralDate',
          beforeValue: null,
          afterValue: '2026-12-11',
        },
        {
          fieldPath: 'noticePeriod',
          beforeValue: null,
          afterValue: '2026-12-11~2026-12-21',
        },
      ],
    });
    expect(result.deliver).toBe(true);
    expect(result.visibleFields).not.toContain('proposalReason');
    expect(result.visibleFields).toEqual([
      'contentId',
      'committee',
      'referralDate',
      'noticePeriod',
    ]);
    expect(result.semanticEvents).toContain('pal_target_available');
  });
});

describe('context and time boundaries', () => {
  it('does not infer a transition merely because the consultation is now ended', () => {
    const snapshot = {
      isDone: false,
      contentId: 'PAL',
      noticePeriod: '2026-12-01~2026-12-10',
    };
    const result = evaluateChangeNotification(
      input('subject', 'same', 'same', {
        before: snapshot,
        after: snapshot,
        detectedAt: '2026-12-11T00:00:00Z',
      }),
    );
    expect(result.deliver).toBe(false);
    expect(result.semanticEvents).toEqual([]);
  });

  it('uses the detection date in KST at the UTC midnight boundary', () => {
    const result = evaluateChangeNotification(
      input('contentId', null, 'PAL', {
        detectedAt: '2026-12-10T15:00:00Z',
        before: { isDone: false, contentId: null },
        after: {
          isDone: false,
          contentId: 'PAL',
          noticePeriod: '2026-12-12~2026-12-20',
        },
      }),
    );
    expect(result.semanticEvents).toContain('consultation_scheduled');
    expect(result.semanticEvents).not.toContain('consultation_available');
  });

  it('does not derive consultation from malformed conditions after a valid date', () => {
    const result = evaluateChangeNotification(
      input(
        'noticePeriod',
        '2026-12-01~2026-12-10',
        '2026-12-01~2026-12-11 18:00',
        {
          detectedAt: '2026-12-11T00:00:00Z',
          before: {
            isDone: false,
            contentId: 'PAL',
            noticePeriod: '2026-12-01~2026-12-10',
          },
          after: {
            isDone: false,
            contentId: 'PAL',
            noticePeriod: '2026-12-01~2026-12-11 18:00',
          },
        },
      ),
    );
    expect(result.deliver).toBe(true);
    expect(result.semanticEvents).not.toContain('consultation_reopened');
    expect(result.fieldDecisions[0].kind).toBe('unknown');
  });

  it('accepts boolean and numeric snapshot scalars matching persisted string details', () => {
    expect(
      evaluateChangeNotification(
        input('isDone', 'false', 'false', {
          before: { isDone: false },
          after: { isDone: false },
        }),
      ).reason,
    ).toBe('no_meaningful_change');
    expect(
      evaluateChangeNotification(
        input('num', '123', '123', {
          before: { num: 123 },
          after: { num: 123 },
        }),
      ).reason,
    ).toBe('no_meaningful_change');
  });

  it('keeps empty display-only and unknown lifecycle values', () => {
    expect(decision('subject', '\u200b', '\u2060').deliver).toBe(true);
    expect(
      decision('lifecycleStatus', 'future_state', 'future_state').deliver,
    ).toBe(true);
  });

  it.each([
    ['2026-02-30T00:00:00Z', '2026-03-02T00:00:00Z'],
    ['2026-12-01T24:00:00Z', '2026-12-02T00:00:00Z'],
    ['2026-12-01T00:00:00+25:00', '2026-12-01T00:00:00Z'],
  ])('keeps invalid instants instead of allowing date rollover: %s', (a, b) => {
    expect(decision('sourceDeletedAt', a, b).deliver).toBe(true);
  });
});

describe('mechanical refinements discovered by whole-history replay', () => {
  it.each([
    ['committee', '재정경제기획위원회', '재정경제기획'],
    ['contentCommittee', '재정경제기획', '재정경제기획위원회'],
    ['committee', '기후위기 특별위원회', '기후위기 특별'],
    ['contentCommittee', '기후위기 특별', '기후위기 특별위원회'],
  ])(
    'suppresses a specifically observed committee label pair for %s',
    (field, a, b) => {
      expect(decision(field, a, b).deliver).toBe(false);
      expect(decision(field, b, a).deliver).toBe(false);
    },
  );

  it.each([
    ['기후에너지환경', '기후에너지환경노동위원회'],
    ['재정경제부', '재정경제기획위원회'],
    ['행정안전부', '행정안전위원회'],
    ['기후위기 특별', '기후위기 특별조사위원회'],
    ['알수없는기관', '알수없는기관위원회'],
  ])(
    'does not generalize observed suffix aliases to different institutions: %s',
    (a, b) => {
      expect(decision('committee', a, b).deliver).toBe(true);
      expect(decision('contentCommittee', a, b).deliver).toBe(true);
    },
  );

  it.each([
    ['제437회 국회(임시회)', '제437회(임시회)'],
    ['제22대(2024~2028) 제437회', '제22대 (2024 ~ 2028) 제437회'],
    [
      '제22대(2024~2028)제437회 국회(임시회)',
      '제22대(2024~2028) 제437회(임시회)',
    ],
  ])('compares all explicitly present session information: %s', (a, b) => {
    expect(decision('proposalSession', a, b).deliver).toBe(false);
  });

  it.each([
    ['제437회 국회(임시회)', '제22대(2024~2028)제437회'],
    ['제22대(2024~2028)제437회', '제22대(2020~2024)제437회'],
    ['제22대(2024~2028)제437회', '제23대(2024~2028)제437회'],
    ['제22대(2028~2024)제437회', '제22대(2024~2028)제437회'],
    ['제22대(2024~2028)제437회(임시회)', '제22대(2024~2028)제437회(정기회)'],
    ['제22대(2024~2028)제4 37회', '제22대(2024~2028)제437회'],
  ])('keeps session augmentation, loss and conflicts: %s', (a, b) => {
    expect(decision('proposalSession', a, b).deliver).toBe(true);
  });

  it('keeps title decorations without a verified source-specific identity contract', () => {
    const decorated = '예시법 일부개정법률안(대표A의원 등 10인)';
    const plain = '예시법 일부개정법률안';
    const context = { proposer: '대표A의원 등 10인' };
    expect(
      evaluateChangeNotification(
        input('subject', decorated, plain, { before: context, after: context }),
      ).deliver,
    ).toBe(true);
    expect(decision('subject', decorated, plain).deliver).toBe(true);
  });

  it.each([
    ['대표B의원 등 10인', '대표B의원 등 10인'],
    ['대표A의원 등 10인', '대표A의원 등 11인'],
    ['대표A의원 등 10인', null],
  ])(
    'keeps title sponsor changes with missing or conflicting corroboration: %s',
    (before, after) => {
      const result = evaluateChangeNotification(
        input('subject', '예시법(대표A의원 등 10인)', '예시법', {
          before: { proposer: before },
          after: { proposer: after },
        }),
      );
      expect(result.deliver).toBe(true);
    },
  );

  it('keeps representative and count changes in decorated titles', () => {
    expect(
      decision(
        'subject',
        '예시법(대표A의원 등 10인)',
        '예시법(대표B의원 등 10인)',
      ).deliver,
    ).toBe(true);
    expect(
      decision(
        'subject',
        '예시법(대표A의원 등 10인)',
        '예시법(대표A의원 등 11인)',
      ).deliver,
    ).toBe(true);
    expect(
      decision('subject', '예시법(적용대상 A)', '예시법(적용대상 B)').deliver,
    ).toBe(true);
  });

  it('normalizes lifecycle labels before deriving directional events', () => {
    expect(
      decision('lifecycleStatus', ' active ', ' source_deleted ')
        .semanticEvents,
    ).toContain('source_deleted');
    expect(
      decision('lifecycleStatus', ' source_deleted ', ' active ')
        .semanticEvents,
    ).toContain('source_restored');
    expect(
      decision('lifecycleStatus', ' active ', ' renumbered ').semanticEvents,
    ).toContain('renumbered');
  });
});

describe('bounded session evidence and institution alias guards', () => {
  it('distinguishes unparsed sessions from understood but incomplete session evidence', () => {
    const result = decision(
      'proposalSession',
      '제437회 국회(임시회)',
      '제22대(2024~2028) 제437회',
    );
    expect(result.fieldDecisions[0]).toMatchObject({
      kind: 'unknown',
      reason: 'session_information_changed',
    });
    expect(result.deliver).toBe(true);
    expect(
      decision(
        'proposalSession',
        '제22대(2024~2028) 제437회',
        '제23대(2024~2028) 제437회',
      ).fieldDecisions[0].kind,
    ).toBe('substantive');
  });

  it('does not treat arbitrary object-property names as institution aliases', () => {
    expect(decision('committee', 'constructor', '재정경제기획').deliver).toBe(
      true,
    );
    expect(decision('committee', '__proto__', '기후위기 특별').deliver).toBe(
      true,
    );
  });
});

describe('policy revision identity', () => {
  it('stamps both normal and incomplete decisions with the refined policy version', () => {
    expect(
      decision('committee', '재정경제기획', '재정경제기획위원회').policyVersion,
    ).toBe(6);
    expect(
      evaluateChangeNotification({ changedFields: ['committee'] })
        .policyVersion,
    ).toBe(6);
  });
});

describe('already invalidated snapshot update semantics', () => {
  it('suppresses same-instant corrections only when invalid lifecycle is known stable', () => {
    const data = input(
      'sourceDeletedAt',
      '2026-12-01T00:00:00Z',
      '2026-12-01T09:00:00+09:00',
      { eventType: 'invalidated' },
    );
    expect(evaluateChangeNotification(data).deliver).toBe(true);
    expect(
      evaluateChangeNotification({
        ...data,
        before: { lifecycleStatus: 'source_deleted' },
        after: { lifecycleStatus: 'source_deleted' },
      }).deliver,
    ).toBe(false);
    expect(
      evaluateChangeNotification({
        ...data,
        before: { lifecycleStatus: 'active' },
        after: { lifecycleStatus: 'active' },
      }).deliver,
    ).toBe(true);
  });

  it('preserves content changes on already invalidated snapshots', () => {
    const result = evaluateChangeNotification(
      input('proposalReason', '본문A', '본문B', {
        eventType: 'invalidated',
        before: { lifecycleStatus: 'source_deleted' },
        after: { lifecycleStatus: 'source_deleted' },
      }),
    );
    expect(result.deliver).toBe(true);
    expect(result.visibleFields).toEqual(['proposalReason']);
  });
});
