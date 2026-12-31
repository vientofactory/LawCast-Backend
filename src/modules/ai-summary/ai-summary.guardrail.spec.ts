import {
  prepareAiSummary,
  prepareAiSummaryRetry,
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
    expect(
      validateAiSummaryOutput(
        '{"passageId":1,"summary":"지원 대상에 중증 장애인을 추가한다."}',
        first.prepared,
      ),
    ).toEqual({
      status: 'accepted',
      sourceId: 1,
      summary: '지원 대상에 중증 장애인을 추가한다.',
    });
    expect(
      validateAiSummaryOutput(
        '{"passageId":1,"summary":"지원 대상에 중증 장애인을 추가한다."}',
        second.prepared,
      ),
    ).toEqual({ status: 'rejected', reason: 'unknown_candidate' });
  });
});

describe('Model-authored summary evidence', () => {
  const source =
    '이에 정부가 60세 이상인 주민에게 수당을 지급할 수 있도록 근거를 마련하여 생활 안정을 도모하려는 것임.';
  function check(summary: string) {
    const input = prepareAiSummary('title', source);
    if (input.status !== 'ready') throw new Error('Invalid fixture');
    return validateAiSummaryOutput(
      JSON.stringify({ passageId: 1, summary }),
      input.prepared,
    );
  }
  it('publishes the verified draft rather than the selected passage', () => {
    const summary =
      '60세 이상인 주민에게 정부가 수당을 지급할 수 있도록 근거를 마련한다.';
    expect(check(summary)).toMatchObject({ status: 'accepted', summary });
  });
  it.each([
    '정부가 60세 이상인 주민에게 수당을 지급한다.',
    '정부가 65세 이상인 주민에게 수당을 지급할 수 있도록 근거를 마련한다.',
    '법률안은 정부가 60세 이상인 주민에게 수당을 지급할 수 있도록 근거를 마련한다.',
    '정부가 60세 이상인 주민에게 연금을 지급할 수 있도록 근거를 마련한다.',
    '정부가 60세 이상인 주민에게 수당을 지급할 수 있도록 근거를 마련한다. 추가한다.',
    '정부가 60세 이상인 주민에게 수당을 지급할 수 있도록 ' +
      '수당 '.repeat(60) +
      '근거를 마련한다.',
  ])('rejects unsupported or malformed text: %s', (summary) => {
    expect(check(summary).status).toBe('rejected');
  });
  it('rejects a background-only account of a missing staff inquiry', () => {
    const input = prepareAiSummary(
      'title',
      '이에 위탁 근거 조문에 세무사에 대한 조회만 포함하고 사무직원에 대한 조회는 빠져 있어, 위탁 사무에 사무직원에 대한 조회 업무도 포함하려는 것임.',
    );
    if (input.status !== 'ready') throw new Error('Invalid fixture');
    expect(
      validateAiSummaryOutput(
        '{"passageId":1,"summary":"위탁 근거 조문에 세무사에 대한 조회만 포함한다."}',
        input.prepared,
      ).status,
    ).toBe('rejected');
  });
});

it('rejects a draft that substitutes the expected benefit for the penalty provision', () => {
  const input = prepareAiSummary(
    'title',
    '이에 공정조달 시장 구축과 불공정 조달행위 방지 및 대처를 위하여 벌칙 규정을 마련하려는 것임',
  );
  if (input.status !== 'ready') throw new Error('Invalid source');
  expect(
    validateAiSummaryOutput(
      JSON.stringify({
        passageId: input.prepared.candidates[0].id,
        summary: '공정조달 규정을 마련하여 불공정 조달행위를 방지한다.',
      }),
      input.prepared,
    ).status,
  ).toBe('rejected');
});

describe('Grounded revisions', () => {
  function verify(source: string, summary: string) {
    const input = prepareAiSummary('title', '이에 ' + source);
    if (input.status !== 'ready') throw new Error('Expected proposal evidence');
    return validateAiSummaryOutput(
      JSON.stringify({ passageId: input.prepared.candidates[0].id, summary }),
      input.prepared,
    ).status;
  }
  it.each([
    [
      '기금 지원금을 1천억원으로 상향하려는 것임',
      '기금 지원금을 1억원으로 상향한다.',
    ],
    [
      '중증 장애인을 지원 대상에 추가하려는 것임',
      '장애인을 지원 대상에 추가한다.',
    ],
    [
      '단체의 활동을 지원하여 공공성을 높이고자 함',
      '단체의 활동을 지원하여 공공성을 높이고자한다.',
    ],
    [
      '피해자 보호를 위하여 위원회를 설치함으로써 사회적 신뢰를 회복하려는 것임',
      '피해자 보호를 위하여 사회적 신뢰를 회복한다.',
    ],
    [
      '정부가 주민에게 보조금을 지급하려는 것임',
      '주민이 정부에게 보조금을 지급한다.',
    ],
  ])('blocks a distorted claim from %s', (source, draft) =>
    expect(verify(source, draft)).toBe('rejected'),
  );
  it.each([
    [
      '대통령령으로 정하는 위험작업에 해당하는 액화석유가스시설 관련 검사는 2명 이상을 1조로 편성하여 실시하도록 의무화하려는 것임',
      '액화석유가스시설 관련 검사는 2명 이상을 1조로 편성하여 실시하도록 의무화한다.',
    ],
    [
      '법원이 손해액 산정에 필요한 감정을 기술평가기관 또는 발명 등의 평가기관에 촉탁할 수 있도록 하려는 것임',
      '법원이 필요한 감정을 기술평가기관 또는 평가기관에 촉탁할 수 있도록 한다.',
    ],
    [
      '상담소 설치 근거를 마련함으로써 상담소를 효율적으로 관리하고 지원하려는 것임',
      '상담소 설치 근거를 마련하여 상담소를 효율적으로 관리하고 지원하도록 한다.',
    ],
  ])('rejects broadened duties or authority: %s', (source, draft) => {
    expect(verify(source, draft)).toBe('rejected');
  });
  it('requires both risk triggers and their restricted subjects', () => {
    const source =
      '기후에너지환경부장관이 생활화학물질 및 살생물제로 인한 위해가 발생하였거나 발생할 우려가 있는 사안에 대한 감시ㆍ조사와 위해 우려가 있는 생활화학물질 및 살생물제에 대한 정보 수집, 관련 협력 등을 할 수 있도록 현행법상 법적 근거를 마련하여 화학제품 안전관리 체계를 강화하고자 함.';
    expect(
      verify(
        source,
        '기후에너지환경부장관이 생활화학물질 및 살생물제 관련 감시·조사와 정보 수집을 할 수 있도록 법적 근거를 마련한다.',
      ),
    ).toBe('rejected');
    const valid =
      '기후에너지환경부장관이 생활화학물질 및 살생물제로 인한 위해가 발생하였거나 발생할 우려가 있는 사안에 대한 감시·조사와 위해 우려가 있는 생활화학물질 및 살생물제에 대한 정보 수집을 할 수 있도록 법적 근거를 마련한다.';
    expect(verify(source, valid)).toBe('accepted');
    expect(verify(source, valid.replace('위해가 발생하였거나 ', ''))).toBe(
      'rejected',
    );
    expect(verify(source, valid.replace('위해 우려가 있는 ', ''))).toBe(
      'rejected',
    );
  });
  it('keeps staff inquiries rather than the background rule', () => {
    expect(
      verify(
        '현행 법률은 조회를 위탁할 수 있도록 하고 있으나, 위탁 조문에 사무직원 조회가 빠져 있어, 위탁 사무에 사무직원에 대한 조회 업무도 포함하려는 것임.',
        '위탁 사무에 사무직원에 대한 조회 업무도 포함한다.',
      ),
    ).toBe('accepted');
  });
});

it('preserves a two-syllable noun ending in a particle and both money scales', () => {
  const input = prepareAiSummary(
    'title',
    '이에 예비타당성조사 대상사업의 규모를 총사업비 1천억원 이상, 국가의 재정지원 규모 500억원 이상으로 상향 조정하고자 함',
  );
  if (input.status !== 'ready') throw new Error('Expected eligible statement');
  const summary =
    '예비타당성조사 대상사업 규모를 총사업비 1천억원 이상, 국가 재정지원 규모 500억원 이상으로 상향 조정한다.';
  expect(
    validateAiSummaryOutput(
      JSON.stringify({ passageId: 1, summary }),
      input.prepared,
    ).status,
  ).toBe('accepted');
});

describe('Evidence preparation and bounded retry', () => {
  it('retains an operative condition that mentions current regulation', () => {
    const input = prepareAiSummary(
      'title',
      '이에 새로운 기술에 대해 현행 규제로 인하여 사업 시행이 어려운 경우 제한적인 범위에서 임시허가 제도를 도입하려는 것임.',
    );
    if (input.status !== 'ready') throw new Error('Missing evidence');
    const summary =
      '새로운 기술에 대해 현행 규제로 인하여 사업 시행이 어려운 경우 제한적인 범위에서 임시허가 제도를 도입한다.';
    expect(
      validateAiSummaryOutput(
        JSON.stringify({ passageId: 1, summary }),
        input.prepared,
      ).status,
    ).toBe('accepted');
    expect(
      validateAiSummaryOutput(
        JSON.stringify({
          passageId: 1,
          summary: '새로운 기술에 대해 임시허가 제도를 도입한다.',
        }),
        input.prepared,
      ).status,
    ).toBe('rejected');
  });
  it('locks the retry to the cited passage rather than a different policy', () => {
    const input = prepareAiSummary(
      'title',
      '이에 근로자에게 수당을 지급하려는 것임.\n이에 위원회의 심사 기간을 연장하려는 것임.',
    );
    if (input.status !== 'ready') throw new Error('Missing passages');
    const retry = prepareAiSummaryRetry(input.prepared, 2);
    expect(retry.candidates.map((c) => c.id)).toEqual([2]);
    expect(
      validateAiSummaryOutput(
        '{"passageId":1,"summary":"근로자에게 수당을 지급한다."}',
        retry,
      ).status,
    ).toBe('rejected');
  });
});

describe('Qualified groups in proposal evidence', () => {
  const group = '온라인 동영상 서비스를 제공하는 부가통신사업자';
  const subset = '광고의 게시로 경제적 이익을 얻는 사업자에게도';
  const duty = '일정 비율 이상의 비상업적 공익광고 게시 의무를 부과';
  const source = `이에 ${group} 중 ${subset} ${duty}함으로써 매체 간 규제 형평성을 제고하고 이용자의 알 권리와 공익 증진에 기여하려는 것임`;

  function check(reason: string, summary: string) {
    const input = prepareAiSummary('title', reason);
    if (input.status !== 'ready') throw new Error('Expected eligible evidence');
    const passageId = input.prepared.candidates[0].id;
    const raw = JSON.stringify({ passageId, summary });
    return [
      input.prepared,
      prepareAiSummaryRetry(input.prepared, passageId),
    ].map((prepared) => validateAiSummaryOutput(raw, prepared).status);
  }

  it.each([
    '사업자에게도',
    '온라인 동영상 서비스를 제공하는 사업자에게도',
    `${group} 중 사업자에게도`,
    `${group} 중 경제적 이익을 얻는 사업자에게도`,
    `부가통신사업자 중 ${subset}`,
    `${group} 중 ${subset.replace('에게도', '에게')}`,
  ])(
    'rejects an incomplete obligation scope on both attempts: %s',
    (target) => {
      expect(check(source, `${target} ${duty}한다.`)).toEqual([
        'rejected',
        'rejected',
      ]);
    },
  );

  it.each(['중', '중에서', '가운데'])(
    'preserves the whole group and restriction with %s',
    (marker) => {
      const reason = source.replace(' 중 ', ` ${marker} `);
      expect(
        check(reason, `${group} ${marker} ${subset} ${duty}한다.`),
      ).toEqual(['accepted', 'accepted']);
      expect(check(reason, `사업자에게도 ${duty}한다.`)).toEqual([
        'rejected',
        'rejected',
      ]);
    },
  );

  it('preserves a restricted object without a recipient particle', () => {
    const reason =
      '이에 사업자 중 광고 수익을 얻는 사업자를 지원 대상에 추가하려는 것임';
    expect(check(reason, '사업자를 지원 대상에 추가한다.')).toEqual([
      'rejected',
      'rejected',
    ]);
    expect(
      check(
        reason,
        '사업자 중 광고 수익을 얻는 사업자를 지원 대상에 추가한다.',
      ),
    ).toEqual(['accepted', 'accepted']);
  });
});

describe('Full operative conditions and effective dates', () => {
  it.each([
    {
      id: 2216899,
      source:
        '성범죄 관련 죄를 범하여 100만원 이상의 벌금형을 선고받은지 3년이 지나지 않은 사람은 의료인 자격을 제한하여 의료인의 윤리의식을 제고하고자 함',
      summary:
        '성범죄 관련 죄를 범하여 100만원 이상의 벌금형을 선고받은지 3년이 지나지 않은 사람은 의료인 자격을 제한한다.',
      cuts: ['100만원 이상의 '],
    },
    {
      id: 2208135,
      source:
        '교원이 중대한 신체적ㆍ정신적 질환으로 학생 보호 및 교육에 지장을 초래하는 경우 교장은 이를 지체 없이 교육감에게 보고해야 한다고 규정하여 학생과 교사 모두를 보호하고 공교육의 신뢰성을 높이고자 함',
      summary:
        '교원이 중대한 신체적ㆍ정신적 질환으로 학생 보호 및 교육에 지장을 초래하는 경우 교장은 이를 지체 없이 교육감에게 보고해야 한다고 규정한다.',
      cuts: ['중대한 ', '신체적ㆍ정신적 '],
    },
    {
      id: 2219449,
      source:
        '사립학교 교원이 시험문제 유출 및 성적 조작 등 학생성적 관련 비위 행위와 학생 선발과정의 공정성을 해치는 행위를 한 경우에는 국립학교ㆍ공립학교 교원의 징계기준 등을 준용하도록 함으로써, 교육 전반에 대한 공정성과 신뢰성을 제고하려는 것임',
      summary:
        '사립학교 교원이 시험문제 유출 및 성적 조작 등 학생성적 관련 비위 행위와 학생 선발과정의 공정성을 해치는 행위를 한 경우에는 국립학교ㆍ공립학교 교원의 징계기준 등을 준용하도록 한다.',
      cuts: ['학생 선발과정의 '],
    },
    {
      id: 2219731,
      source:
        '피고인 또는 변호인이 고의 또는 과실로 법령이나 법원의 판결ㆍ결정, 헌법재판소의 결정 등과 관련하여 존재하지 아니하는 것을 인용하거나 그 주요 내용을 허위로 인용한 경우에는 법원이 결정으로 500만 원 이하의 과태료를 부과할 수 있도록 하고자 함.',
      summary:
        '피고인 또는 변호인이 고의 또는 과실로 법령이나 법원의 판결ㆍ결정, 헌법재판소의 결정 등과 관련하여 존재하지 아니하는 것을 인용하거나 그 주요 내용을 허위로 인용한 경우에는 법원이 결정으로 500만 원 이하의 과태료를 부과할 수 있도록 한다.',
      cuts: ['법령이나 법원의 판결ㆍ결정, 헌법재판소의 결정 등과 관련하여 '],
    },
    {
      id: 2205815,
      source:
        '대중문화예술사업자 등 대중문화예술산업 종사자가 지위 또는 관계 등의 우위를 이용하여 업무 또는 계약상 적정범위를 넘어 다른 대중문화예술산업 종사자에게 신체적ㆍ정신적 고통을 주거나 업무 환경 등을 악화시키는 행위를 금지하여 대중문화예술산업 종사자의 권익 보호 및 건전한 대중문화예술산업 환경 조성에 기여하려는 것임',
      summary:
        '대중문화예술사업자 등 대중문화예술산업 종사자가 지위 또는 관계 등의 우위를 이용하여 업무 또는 계약상 적정범위를 넘어 다른 대중문화예술산업 종사자에게 신체적ㆍ정신적 고통을 주거나 업무 환경 등을 악화시키는 행위를 금지한다.',
      cuts: ['적정범위를 넘어 '],
    },
    {
      id: 2206388,
      source:
        '탄핵소추 의결을 받은 시점부터 헌법재판소의 탄핵심판이 있을 때까지 보수 지급을 정지하고자 함',
      summary:
        '탄핵소추 의결을 받은 시점부터 헌법재판소의 탄핵심판이 있을 때까지 보수 지급을 정지한다.',
      cuts: ['탄핵소추 의결을 받은 '],
    },
  ])(
    'retains every limiting clause for bill $id',
    ({ source, summary, cuts }) => {
      const result = prepareAiSummary('title', '이에 ' + source);
      if (result.status !== 'ready') throw new Error('Missing source');
      const passageId = result.prepared.candidates[0].id;
      for (const prepared of [
        result.prepared,
        prepareAiSummaryRetry(result.prepared, passageId),
      ]) {
        const check = (text: string) =>
          validateAiSummaryOutput(
            JSON.stringify({ passageId, summary: text }),
            prepared,
          ).status;
        expect(check(summary)).toBe('accepted');
        for (const cut of cuts) {
          expect(summary).toContain(cut);
          expect(check(summary.replace(cut, ''))).toBe('rejected');
        }
      }
    },
  );
});
