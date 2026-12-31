import {
  hasSummaryMetadiscourse,
  getAiSummarySourceCandidates,
} from './ai-summary-source.util';
import {
  prepareAiSummary,
  validateAiSummaryOutput,
} from './ai-summary.guardrail';

describe('AI summary expression guard', () => {
  it.each([
    '본 법률안의 주요내용은 지원 대상 확대입니다.',
    '이번 개정안에서는 지원을 확대합니다.',
    '제정 법률안으로 지원 체계를 마련합니다.',
    '이 법은 지원 대상 확대를 목적으로 합니다.',
    '지원 대상을 확대하는 개정안이 제시되었습니다.',
    '지원 대상을 확대하는 내용입니다.',
    '지원 대상 확대를 골자로 합니다.',
    '지원 대상 확대를 담은 법률안임.',
    '지원 대상을 확대하며 이에 맞춰 관련 법률을 개정하고자 함.',
    '이사를 15명 이내로 구성되도록 개정하며 공단 기능을 재배치하려는 것임.',
    '지원 대상을 확대하는 법률안을 제안하고자 함.',
    '지원 대상을 확대하는 법률안을 제안함.',
    '자동차관리법을 개정해 전기이륜차에 정기검사를 실시할 수 있도록 하려는 것임.',
    '관련 법률을 개정해서 지원 대상에 피해자를 추가하려는 것임.',
    '관련 법률을 개정했으며 지원 대상을 확대하려는 것임.',
  ])('rejects an introductory wrapper: %s', (summary) => {
    expect(hasSummaryMetadiscourse(summary)).toBe(true);
  });

  it.each([
    '법률구조 지원 대상을 확대합니다.',
    '사업 내용과 지원 대상을 공개하도록 합니다.',
    '개정된 조항의 적용 시점을 공포 후 6개월로 정합니다.',
    '정부가 법률안을 제출하는 경우 검토보고서를 공개합니다.',
    '지원 신청에 필요한 내용을 명확히 정합니다.',
    '개정해설서를 무료로 제공하도록 합니다.',
  ])('preserves substantive legal wording: %s', (summary) => {
    expect(hasSummaryMetadiscourse(summary)).toBe(false);
  });
});

describe('AI summary source selection guard', () => {
  const source =
    '제안이유 및 주요내용\n현행법은 신고를 규정하고 있음.\n이에 보호 이력이 확인된 당사자에 한하여 법원이 직권으로 보호조치를 하려는 것임(안 제3조).';
  const input = prepareAiSummary('title', source);
  if (input.status !== 'ready') throw new Error('Invalid test source');
  const { prepared } = input;
  const candidates = prepared.candidates;

  it('retains the full source condition and actor instead of generating a paraphrase', () => {
    expect(candidates).toEqual([
      {
        id: 3,
        text: '보호 이력이 확인된 당사자에 한하여 법원이 직권으로 보호조치를 하려는 것임',
      },
    ]);
    expect(
      validateAiSummaryOutput(
        '{"passageId":3,"summary":"보호 이력이 확인된 당사자에 한하여 법원이 직권으로 보호조치를 한다."}',
        prepared,
      ),
    ).toEqual({
      status: 'accepted',
      summary:
        '보호 이력이 확인된 당사자에 한하여 법원이 직권으로 보호조치를 한다.',
      sourceId: 3,
    });
    expect(prepared.schema).toMatchObject({
      properties: { passageId: { enum: [3] } },
    });
  });

  it.each([
    'not json',
    '{',
    'null',
    '[]',
    '{"passageId":"3"}',
    '{"passageId":2}',
    '{"passageId":-1}',
    '{"passageId":3.5}',
    '{"passageId":3,"summary":"새 사실"}',
  ])('fails closed for an invalid selection: %s', (raw) => {
    expect(validateAiSummaryOutput(raw, prepared).status).toBe('rejected');
  });

  it('ignores references, current law and a bill-introduction sentence', () => {
    expect(
      getAiSummarySourceCandidates(
        '현행법은 지원을 규정하고 있음.\n법률안은 지원을 확대하려는 것임.\n참고사항\n이에 다른 법률안을 조정하려는 것임.',
      ),
    ).toEqual([]);
  });

  it('allows a substantive clause in the main contents without a boilerplate introduction', () => {
    expect(
      getAiSummarySourceCandidates(
        '주요내용\n가. 법원은 송달 전에 보호대상 정보의 공개 여부를 확인하도록 함(안 제3조).',
      )[0]?.text,
    ).toBe('법원은 송달 전에 보호대상 정보의 공개 여부를 확인하도록 함');
  });

  it('does not strip a substantive leading number or decimal', () => {
    const examples = [
      '60세 이상인 사람에게 지원을 확대하려는 것임.',
      '1.5%의 세율을 적용하려는 것임.',
    ];
    for (const text of examples)
      expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(text);
  });

  it.each([
    '지원을 늘리려는 것임.',
    '부담을 줄이려는 것임.',
    '용어를 바로잡으려는 것임.',
  ])('recognizes proposal endings without rewriting the verb: %s', (text) => {
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(text);
  });

  it('keeps a condition on a wrapped source line attached to its action', () => {
    const text =
      '이에 보호 이력이 확인된 당사자에 한하여\n법원이 직권으로 보호조치를 하려는 것임.';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(
      text.replace(/^이에 /, '').replace('\n', ' '),
    );
  });

  it('does not mistake an embedded article reference and a later condition for trailing metadata', () => {
    const text =
      '이에 지원을 확대하려는 것임(안 제3조) 다만 소득 요건을 유지함(예외 조건).';
    expect(getAiSummarySourceCandidates(text)).toEqual([]);
  });

  it.each([
    '이에 1형 당뇨병 환자에게 보험급여를 제공하고자 하는 것임(안 제3조).',
    '이에 1형 당뇨병 환자에게 보험급여를 제공하고자 하는 것입니다(안 제3조).',
  ])(
    'recognizes an expanded proposal ending without losing the leading quantity: %s',
    (text) => {
      expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(
        text.replace(/^이에 /, '').replace(/\(안 제3조\)\.$/, ''),
      );
    },
  );

  it('cleans a punctuated connective instead of leaving a leading comma', () => {
    const text = '이에, 지원 대상에 중증 장애인을 추가하려는 것임.';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(
      '지원 대상에 중증 장애인을 추가하려는 것임.',
    );
  });

  it('does not strip a noun that merely starts with the connective characters', () => {
    const text = '이에스지 평가기관에 공시 기준을 적용하고자 함.';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(text);
  });

  it('removes a numeric list marker without deleting the substantive leading number', () => {
    const text =
      '주요내용\n1) 60세 이상인 사람에게 지원을 제공하도록 함(안 제2조).';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(
      '60세 이상인 사람에게 지원을 제공하도록 함',
    );
  });

  it('retains a dotted deadline rather than treating its date parts as list markers', () => {
    const text = '이에 2028. 12. 31. 이후에만 급여를 지급하려는 것임.';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(
      '2028. 12. 31. 이후에만 급여를 지급하려는 것임.',
    );
  });

  it('does not strip the year when a policy sentence starts with a dotted date', () => {
    const text = '2028. 12. 31. 이후에만 급여를 지급하려는 것임.';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(text);
  });

  it('accepts an explicit proposal about current law without treating it as background', () => {
    const text =
      '이에 현행법에 지역신문 지원 근거를 명시하려는 것임(안 제11조).';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(
      '현행법에 지역신문 지원 근거를 명시하려는 것임',
    );
  });

  it('recognizes subdivision closing parentheses in a trailing article reference', () => {
    const text =
      '이에 이전 기업의 세액 감면기간을 연장하려는 것임(안 제63조제1항제2호가목2)가)).';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(
      '이전 기업의 세액 감면기간을 연장하려는 것임',
    );
  });

  it.each(['이에 따라, ', '이에 따라 ', '이에따라, '])(
    'removes a whole connective without leaving a dangling fragment: %s',
    (prefix) => {
      const clause = '최대 2년 6개월까지 정비기간을 연장하려는 것임.';
      expect(getAiSummarySourceCandidates(prefix + clause)[0]?.text).toBe(
        clause,
      );
    },
  );

  it('keeps parentheses containing substantive conditions while trimming only trailing article references', () => {
    const text =
      '이에 피해자(보호 이력이 있는 사람만 해당함)에게 지원을 제공하려는 것임(안 제3조).';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(
      '피해자(보호 이력이 있는 사람만 해당함)에게 지원을 제공하려는 것임',
    );
  });

  it('preserves a mixed current-law and proposed-jurisdiction sentence as a whole', () => {
    const text =
      '현행법상 선박소유자 등의 책임제한사건은 제한채권이 발생한 선박의 선적 소재지, 신청인의 보통재판적 소재지 등을 관할하는 지방법원의 관할에 전속하고 있었으나, 해사국제상사법원 신설시 이를 해사국제상사법원의 전속관할로 수정하려는 것임';
    expect(getAiSummarySourceCandidates(`${text}(안 제2조 등).`)).toEqual([
      { id: 1, text },
    ]);
  });

  it.each([
    '현행법은 지원을 확대하려는 것임.',
    '현행법은 지원을 규정하고 있으나 집행 실적은 부족하다는 지적이 있음.',
    '현행법은 지원을 규정하고 있으나 향후 정책을 검토할 필요가 있음.',
  ])(
    'does not mistake current-law aims or criticism for a proposal: %s',
    (text) => {
      expect(getAiSummarySourceCandidates(text)).toEqual([]);
    },
  );

  it('recognizes a trailing enacted-law citation without removing policy conditions', () => {
    const text =
      '타인 소유의 산림에 불을 지른 사람은 5년 이상의 징역에서 7년 이상의 징역, 과실로 인하여 타인 또는 자신의 산림을 불에 태운 자는 3년 이하의 징역에서 5년 이하의 징역으로 벌칙을 강화하고, 관할 소방본부장 등에게 알리지 아니하고 불을 피운 사람 등은 30만원 이하에서 70만원 이하로 과태료를 상향 조정함으로써 산불예방을 통하여 산림보전에 기여하려는 것임';
    expect(
      getAiSummarySourceCandidates(
        `이에 ${text}(안 법률 제20751호 산림재난방지법 제76조제1항, 4항 및 제79조제3항 등).`,
      ),
    ).toEqual([{ id: 1, text }]);
  });

  it('retains substantive enacted-law parentheses and any following condition', () => {
    const text =
      '이에 피해자(법률 제20751호에 따라 보호받는 사람)에게 지원하려는 것임(안 제3조).';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(
      '피해자(법률 제20751호에 따라 보호받는 사람)에게 지원하려는 것임',
    );
    expect(
      getAiSummarySourceCandidates(
        '이에 지원하려는 것임(안 법률 제20751호 산림재난방지법 제3조) 다만 소득 요건을 유지함(예외 조건).',
      ),
    ).toEqual([]);
  });

  it.each(['아울러 ', '아울러, ', '또한 ', '또한, '])(
    'removes only a standalone additive connective: %s',
    (prefix) => {
      const text =
        '성폭력범죄 또는 성희롱을 징계 사유로 하는 경우에 전문성을 가진 위원이 과반수를 초과하여 포함되도록 하려는 것임.';
      expect(getAiSummarySourceCandidates(prefix + text)[0]?.text).toBe(text);
    },
  );

  it('does not remove additive connective characters from a noun', () => {
    const text = '아울러센터에 상담 인력을 추가하려는 것임.';
    expect(getAiSummarySourceCandidates(text)[0]?.text).toBe(text);
  });

  it('does not prepend a numbered subheading and its citation to the actual policy sentence', () => {
    const text =
      '과학기술정보통신부장관은 심의 기간을 15일 이내로 정하고 전문위원회의 심의를 거치도록 함.';
    expect(
      getAiSummarySourceCandidates(
        `주요내용\n가. 신청에 대한 신속 처리 절차 마련(안 제37조제4항 신설)\n${text}\n나. 적극행정에 대한 면책(안 제40조의2 신설)`,
      ).map((candidate) => candidate.text),
    ).toEqual([text]);
  });

  it('keeps complete numbered policy clauses and their conditions instead of treating them as headings', () => {
    expect(
      getAiSummarySourceCandidates(
        '주요내용\n1) 소득이 기준 이하인 경우에만 지원하도록 함(안 제2조).\n나. 소득이 기준을 초과하면 지원을 중단함(안 제3조).',
      ).map((candidate) => candidate.text),
    ).toEqual([
      '소득이 기준 이하인 경우에만 지원하도록 함',
      '소득이 기준을 초과하면 지원을 중단함',
    ]);
  });

  it('prefers the proposal overview to a single implementation detail when both exist', () => {
    const overview =
      '기본계획 수립 시 노동조합 및 사업주단체의 의견 청취와 반영 의무를 명시하고, 집행 단계에서도 노사 참여형 위원회 구성을 의무화하고자 함.';
    expect(
      getAiSummarySourceCandidates(
        `제안이유\n이에 ${overview}\n주요내용\n가. 기본계획 수립 시 의견을 청취하도록 함(안 제7조).\n나. 노사 참여형 위원회를 구성하도록 함(안 제13조).`,
      ).map((candidate) => candidate.text),
    ).toEqual([overview]);
  });

  it('falls back to main contents when the reason contains only background', () => {
    expect(
      getAiSummarySourceCandidates(
        '제안이유\n현행법은 현장의 의견을 청취하고 있음.\n주요내용\n가. 노동조합의 의견 청취와 반영 의무를 명시함(안 제7조).\n나. 노사 참여형 위원회를 구성하도록 함(안 제13조).',
      ).map((candidate) => candidate.text),
    ).toEqual([
      '노동조합의 의견 청취와 반영 의무를 명시함',
      '노사 참여형 위원회를 구성하도록 함',
    ]);
  });

  it('preserves candidate ids and the sticky reference-section boundary', () => {
    expect(
      getAiSummarySourceCandidates(
        '주요내용\n가. 소득이 기준 이하인 사람에게만 지원하도록 함(안 제2조).\n참고사항\n이에 다른 지원을 확대하려는 것임.\n주요내용\n나. 지원 금액을 두 배로 늘리도록 함(안 제3조).',
      ),
    ).toEqual([{ id: 2, text: '소득이 기준 이하인 사람에게만 지원하도록 함' }]);
  });

  it('keeps overview candidates in source order with their original id gaps', () => {
    expect(
      getAiSummarySourceCandidates(
        '제안이유\n현행법은 지원 근거를 규정하고 있음.\n이에 60세 이상인 사람에게 지원을 확대하려는 것임.\n배경 설명임.\n또한 피해자에게 상담을 지원하려는 것임.\n주요내용\n가. 지원 금액을 명시함(안 제3조).',
      ),
    ).toEqual([
      { id: 3, text: '60세 이상인 사람에게 지원을 확대하려는 것임.' },
      { id: 5, text: '피해자에게 상담을 지원하려는 것임.' },
    ]);
  });

  it('keeps expression filtering stateless across repeated accepted and rejected inputs', () => {
    for (let pass = 0; pass < 3; pass += 1) {
      expect(hasSummaryMetadiscourse('법률안은 지원을 확대하려는 것임.')).toBe(
        true,
      );
      expect(
        hasSummaryMetadiscourse('지원 대상에 피해자를 추가하려는 것임.'),
      ).toBe(false);
      expect(
        hasSummaryMetadiscourse('관련 법률을 개정해 지원하려는 것임.'),
      ).toBe(true);
    }
  });
});
