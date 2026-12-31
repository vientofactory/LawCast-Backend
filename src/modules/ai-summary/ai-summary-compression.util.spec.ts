import { compactAiSummarySource } from './ai-summary-compression.util';

describe('Source-preserving summary compression', () => {
  it.each([
    ['지원 대상을 확대하려는 것임.', '지원 대상을 확대한다.'],
    ['지원 대상을 확대하려는 것입니다', '지원 대상을 확대한다.'],
    ['자료를 공개하고자 함', '자료를 공개한다.'],
    ['자료를 공개하고자 하는 것임.', '자료를 공개한다.'],
    ['자료를 공개하도록 함.', '자료를 공개하도록 한다.'],
    [
      '법원이 피해자에게 지원할 수 있도록 하려는 것임.',
      '법원이 피해자에게 지원할 수 있도록 한다.',
    ],
    [
      '지원 대상에서 특정 업종이 제외됨.',
      '지원 대상에서 특정 업종이 제외된다.',
    ],
    ['지역마다 전문 상담센터를 둠.', '지역마다 전문 상담센터를 둔다.'],
  ])('normalizes only the proposal ending: %s', (source, expected) => {
    expect(compactAiSummarySource(source)).toBe(expected);
    expect(compactAiSummarySource(expected)).toBe(expected);
  });

  it.each(['함으로써', '하여'])(
    'retains the entire policy prefix before %s',
    (connective) => {
      const policy =
        '내국인이 국내에서 생산하는 경우 비용의 10%를 소득세 또는 법인세에서 공제';
      expect(
        compactAiSummarySource(
          `${policy}${connective} 산업 경쟁력 강화에 기여하려는 것임`,
        ),
      ).toBe(`${policy}한다.`);
    },
  );

  it('omits a complete trailing screenshot policy axis while retaining the earlier scoped actions', () => {
    const policy =
      '인천바이오과학기술원을 설립하고, 국가 차원의 정책 추진과 국가의 책무, 특정연구기관 간주, 안정적인 재정 지원, 국ㆍ공유재산의 무상 대부 기간 특례, 수도권 규제 적용 배제, 지역인재 전형 및 전문연구요원 우선 배정 등에 관한 근거를 마련하는 한편, 비수도권에 대한 연구시설 개방ㆍ지원 및 초광역 협력을 제도화';
    expect(
      compactAiSummarySource(
        `${policy}함으로써 국가 바이오산업의 경쟁력 강화와 국가균형발전에 기여하려는 것임.`,
      ),
    ).toBe(`${policy.split('하는 한편,')[0]}한다.`);
  });

  it.each([
    '국가가 지원 체계의 근거를 마련함으로써 3년간 생활 안정을 도모하려는 것임.',
    '국가가 관련 제도의 기반을 정비함으로써 예외에 해당하는 경우 권익 보호를 도모하려는 것임.',
    '국가가 관련 제도의 기반을 구축함으로써 특정 기관의 비용을 면제하여 경쟁력 강화에 기여하려는 것임.',
    '국가가 관련 제도의 재원을 확충함으로써 정부가 지원할 수 있도록 하고 생활 안정을 도모하려는 것임.',
    '국가가 지원 체계의 근거를 마련함으로써 동의 없는 처리를 금지하여 권익 보호를 도모하려는 것임.',
    '국가가 관련 제도의 기반을 구축함으로써 중개행위를 금지하여 경쟁력 강화에 기여하려는 것임.',
    '가상자산사업자를 금융회사에 포함함으로써 지속 성장할 수 있는 제도적 기반을 마련하려는 것임.',
    '산업통상자원부령으로 정하는 기준에 따르도록 하여 합리적인 이격거리를 설정하도록 하려는 것임.',
    '우선 제공 대상에 자녀를 포함시킴으로써 가정이 정착할 수 있도록 지원하고자 함.',
    '국가 경쟁력을 강화하려는 것임.',
    '생활 안정을 도모하고자 함.',
  ])(
    'preserves ambiguous tails, anchors, and expected outcomes: %s',
    (source) => {
      expect(compactAiSummarySource(source)).toBe(source);
    },
  );

  it.each([
    '지원 대상에 새로운 업종을 포함',
    '제조물 자체의 중대한 결함',
    '기관 구성원의 공식 직함',
  ])('does not conjugate a noun ending: %s', (source) => {
    expect(compactAiSummarySource(source)).toBe(source);
  });

  it('keeps unrecognized inflections instead of guessing Korean conjugations', () => {
    expect(compactAiSummarySource('지원금을 늘리려는 것임.')).toBe(
      '지원금을 늘리려는 것임.',
    );
  });
});

describe('Loss-tolerant source subsets', () => {
  it.each([
    [
      '국가가 관련 제도의 정보시스템을 구축함으로써 피해자의 권익 보호를 도모하려는 것임.',
      '국가가 관련 제도의 정보시스템을 구축한다.',
    ],
    [
      '국가가 관련 제도의 재원을 확충함으로써 공공기관 지원을 확대하고 생활 안정을 도모하려는 것임.',
      '국가가 관련 제도의 재원을 확충한다.',
    ],
    [
      '국가가 관련 제도의 재원을 확충함으로써 운영위원회의 독립성 강화에 기여하려는 것임.',
      '국가가 관련 제도의 재원을 확충한다.',
    ],
    [
      '축산발전기금에 악취저감 지원을 추가함으로써, 악취문제를 개선하여 인근 주민의 주거 환경을 도모하려는 것임.',
      '축산발전기금에 악취저감 지원을 추가한다.',
    ],
    [
      '지원 대상에 북한이탈주민 자녀를 포함시킴으로써 가정의 정착에 기여하려는 것임.',
      '지원 대상에 북한이탈주민 자녀를 포함시킨다.',
    ],
    [
      '기관의 지원 대상에 새로운 사업이 포함됨으로써 산업 발전에 기여하려는 것임.',
      '기관의 지원 대상에 새로운 사업이 포함된다.',
    ],
    [
      '각 지방자치단체에 상담센터를 둠으로써 시민의 권익 보호를 도모하려는 것임.',
      '각 지방자치단체에 상담센터를 둔다.',
    ],
  ])(
    'drops complete trailing information without substituting facts: %s',
    (source, expected) => {
      expect(compactAiSummarySource(source)).toBe(expected);
      expect(compactAiSummarySource(expected)).toBe(expected);
    },
  );
  it.each([
    [
      '사업주가 건강장해의 우려가 현저한 경우 고용노동부장관에게 의무적으로 통보하도록 하여, 행정적 지원과 감독을 강화하고 근로자의 정신적 피해를 예방하고 체계를 견고히 함으로써 근로환경 향상에 기여하려는 것임.',
      '사업주가 건강장해의 우려가 현저한 경우 고용노동부장관에게 의무적으로 통보하도록 한다.',
    ],
    [
      '「한부모가족지원법」 제5조의2에 따른 학생을 교육비 지원 대상에 포함하여, 학생이 학업에서 소외되는 것을 방지함으로써 생활 안정을 도모하려는 것임.',
      '「한부모가족지원법」 제5조의2에 따른 학생을 교육비 지원 대상에 포함하여, 학생이 학업에서 소외되는 것을 방지함으로써 생활 안정을 도모하려는 것임.',
    ],
  ])(
    'cuts before expected effects or retains an ambiguous causal chain: %s',
    (source, expected) => {
      expect(compactAiSummarySource(source)).toBe(expected);
    },
  );
  it('keeps an unrecognized earlier causal boundary instead of asserting a later expected effect', () => {
    const source =
      '국가의 운영 기준을 새 체계로 전환하여 행정의 실효성을 높이고 복지를 증진함으로써 생활 안정을 도모하려는 것임.';
    expect(compactAiSummarySource(source)).toBe(source);
  });
  const prefix =
    '법원이 피해자의 신청을 받은 경우에만 비용의 10%를 지원하는 기관의 운영 내역을 공개';
  const extra =
    '각 지방자치단체는 지역의 문화시설 운영 내역과 공공도서관의 행사 현황, 체육시설의 운영 내역, 지역의 관광 정보, 지역별 공공서비스 제공 현황 및 시민회관의 이용 내역과 마을회관의 행사 자료와 지역별 공연장의 이용 현황과 공공미술관의 소장품 현황 및 각 기관의 공공 문화서비스 운영 내역을 공개';
  it('drops only whole later axes and preserves the complete retained prefix verbatim', () => {
    const source = `${prefix}하고, ${extra}하려는 것임.`;
    expect(source.length).toBeGreaterThan(160);
    expect(compactAiSummarySource(source)).toBe(`${prefix}한다.`);
  });
  it.each([
    '신청이 있는 경우에만 지원하려는 것임.',
    '다만 이 조치는 신청인에 한하여 적용하려는 것임.',
    '지원 기간을 3년으로 한정하려는 것임.',
    '위 행위는 피해자의 동의가 없으면 금지하려는 것임.',
    '승인을 받을 수 있도록 하려는 것임.',
    '비용을 납부하여야 함.',
    '위와 같은 방식으로 공개하는 사람에게만 지원하려는 것임.',
    '실제로는 공개하지 못하게 하려는 것임.',
    '정보를 공개하는 방안을 검토하려는 것임.',
    '다른 방식을 사용하거나 비공개 방식으로 대체하려는 것임.',
    '이 조치의 시행은 별도 승인 이후로 제한하려는 것임.',
    '상담을 받은 사람에게 지원하려는 것임.',
    '교육을 이수한 기관에 지원하려는 것임.',
    '인가를 받을 기업에 지원하려는 것임.',
  ])('does not broaden a claim by deleting the shared tail: %s', (tail) => {
    const source = `${prefix}하고, ${extra}하며, ${tail}`;
    expect(compactAiSummarySource(source)).toBe(
      /지원하려는|못하게 하려는|검토하려는|대체하려는|시행은 별도/.test(tail)
        ? source
        : source.replace(/하려는 것임\.$/, '한다.'),
    );
  });
  it.each(['인하여', '대하여', '관하여', '위하여', '한하여'])(
    'does not treat the particle %s as an action boundary',
    (particle) => {
      const source = `기관의 운영 실태에 ${particle} 주민의 권익 보호를 도모하려는 것임.`;
      expect(compactAiSummarySource(source)).toBe(source);
    },
  );
  it('does not cut inside a quoted policy term', () => {
    const source = `국가는 「지원 대상을 확대하고, ${extra}하는 기준」을 적용하려는 것임.`;
    expect(compactAiSummarySource(source)).toBe(
      source.replace('적용하려는 것임.', '적용한다.'),
    );
  });
});

describe('Operative action versus intended benefit', () => {
  it('retains the actual legislative action instead of asserting the introductory aim', () => {
    const source =
      '모범운전자의 자발적인 교통안전 봉사활동을 안정적으로 보장함으로써 보다 활성화하며, 모범운전자의 권익을 향상시키기 위해 연합회의 설치ㆍ운영 및 지원에 관한 사항을 별도의 법률로 제정하려는 것임.';
    expect(compactAiSummarySource(source)).toBe(source);
  });
  it('does not reintroduce a purpose because of an unrelated relative modifier', () => {
    const policy =
      '온라인 플랫폼 운영자에게 정보 유통의 시스템적 관리에 관한 노력의무를 부여하고, 이를 위반한 경우에 대한 형사벌 및 과태료 규정을 연동';
    expect(
      compactAiSummarySource(
        `${policy}함으로써 디지털 시대에 부합하는 선거의 공정성을 실효적으로 확보하려는 것임.`,
      ),
    ).toBe(`${policy}한다.`);
  });
  it('normalizes statutory elevation only with explicit statutory-body evidence', () => {
    const source =
      '감사위원회를 법률에 상향함으로써 법률상 기구로서의 독립적 지위를 강화하고, 직무 수행의 안정성을 확보함으로써 선거관리의 투명성과 공정성을 확실히 하려는 것임';
    expect(compactAiSummarySource(source)).toBe(
      '감사위원회를 법률상 기구로 규정한다.',
    );
  });
  it('preserves the successful conditional retrial case', () => {
    const policy =
      '「진실ㆍ화해를 위한 과거사정리 기본법」에 따른 국가폭력 사건 또는 그와 관련한 사건의 경우에는 ‘4촌 이내의 방계혈족’도 재심을 청구할 수 있도록 ';
    expect(
      compactAiSummarySource(
        `${policy}함으로써, 국가폭력 피해자의 권리구제와 명예회복을 도모하려는 것임`,
      ),
    ).toBe(`${policy}한다.`);
  });
  it('does not use an earlier legal object to approve a later benefit claim', () => {
    const source =
      '소득세율을 조정해 국가 경쟁력을 강화함으로써 별도의 관련 법률을 제정하려는 것임.';
    expect(compactAiSummarySource(source)).toBe(source);
  });
  it.each(['보장', '제고', '증진', '향상', '도모', '기여', '활성화'])(
    'does not promote the benefit predicate %s into an operative statement',
    (predicate) => {
      const source = `지역 주민의 복지와 생활 안정을 ${predicate}함으로써 관련 기관의 운영 사항을 별도의 법률로 제정하려는 것임.`;
      expect(compactAiSummarySource(source)).toBe(source);
    },
  );
  it.each([
    '국가 경쟁력을 강화하고자 합니다.',
    '주민의 권익을 보호하려는 것입니다.',
    '경제 활성화에 기여하고자 함.',
    '산업 생태계의 기반을 구축함으로써 관련 제도를 신설하려는 것임.',
  ])(
    'does not turn a bare or vague outcome into a factual promise: %s',
    (source) => {
      expect(compactAiSummarySource(source)).toBe(source);
    },
  );
});

describe('Concrete administrative predicates without benefit promises', () => {
  it.each([
    '냉매의 회수 및 처리 등에 관한 사항을 체계적으로 정비',
    '공소장일본주의 원칙을 규칙에서 상향 입법',
    '남북교류협력재단의 설립 근거 조항을 마련',
    '지원센터의 대표는 이사회의 추천을 받아 장관이 임명하도록 ',
    '지명된 공단 임직원에게 사법경찰권을 부여',
    '증명된 손해액의 최대 5배까지 배상 책임을 부담하도록 ',
    '정년을 연장한 사업주에게 자문과 장려금 등 필요한 지원을 할 수 있도록 ',
    '재교육을 실시하는 단체에 명단 통보 업무를 위탁할 수 있도록 ',
    '정당한 사유 없이 선서를 거부한 경우 500만원 이하의 벌금에 처하도록 ',
    '정부가 보험료 지원 비율에 관한 재해보험가입자의 의견을 청취하도록 ',
    '의료비 총급여액 3% 제한요건을 난임시술비 공제에 한하여 배제',
    '각 기술의 연구개발비 세액공제 적용 기한을 2029년 말까지 2년 연장',
  ])('retains the complete concrete policy clause: %s', (policy) => {
    expect(
      compactAiSummarySource(
        `${policy}함으로써 제도의 실효성을 제고하려는 것임.`,
      ),
    ).toBe(`${policy}한다.`);
  });
  it('does not borrow financial evidence for an unrelated social benefit', () => {
    const source =
      '재원을 마련해 주민의 행복을 확충함으로써 별도 기금을 신설하려는 것임.';
    expect(compactAiSummarySource(source)).toBe(source);
  });
});

describe('Typed normative endings with embedded objects', () => {
  it.each([
    '산업통상자원부장관이 외교통일위원회에도 의무 보고하도록 ',
    '퇴직한 공무원도 재직 중 비위행위에 관하여는 계속 감찰 대상자로 보도록 ',
    '법원이 신청 없이도 개인정보 기재부분의 보호조치를 할 수 있도록 ',
    '국가통계위원회의 위원장을 국무총리가 맡도록 ',
    '국회의원이 입후보하는 경우 선거일 직전 4월 30일까지 그 직을 그만두도록 ',
    '국가가 보훈보상대상자에게 교통복지카드를 발급하도록 ',
    '지역에 따라 주택 가액기준을 달리 정하도록 ',
    '보호구역에서 오전 0시부터 오전 5시까지 50킬로미터 이내로 운행할 수 있도록 ',
    '기본공제 금액을 소비자물가지수 상승분을 반영한 금액으로 조정',
    '회원의 지위를 유족에게 확대',
    '최저생계비 초과분을 예비계좌로 송금하도록 ',
    '위법한 거래를 철저히 관리할 수 있도록 ',
    '공공기관 갈등관리의 원칙과 추진체계 및 절차 등을 법률로 정',
    '부설주차장에서 관리자가 주차 장소 이동을 권고할 수 있도록 ',
    '정당한 사유 없이 점유자의 선택권을 제한하는 이용조건을 설정하지 못하도록 ',
    '국내 출생 외국인아동의 출생에 관한 증명을 하도록 ',
    '관련 행정제재규정을 신설하는 등 제도 운영의 미비점을 보완',
    '종합소득 과세표준의 하위 구간을 상향 조정',
    '위험 작업 중 긴급 구조가 필요한 상황에 대비할 수 있도록 ',
    '범죄수익과 유래 재산도 필요적으로 몰수ㆍ추징하도록 ',
  ])(
    'preserves the complete source-bound normative instruction: %s',
    (policy) => {
      expect(
        compactAiSummarySource(
          `${policy}함으로써 정책의 실효성을 제고하려는 것임.`,
        ),
      ).toBe(`${policy}한다.`);
    },
  );
});

describe('Evidence-bounded statutory-body wording', () => {
  it.each([
    '감사위원회를 법률에 상향함으로써 독립적 운영을 도모하려는 것임.',
    '감사위원회를 법률에 상향함으로써 법률상 기구로서 임무를 수행할 수 있도록 하려는 것임.',
    '감사위원회를 법률에 상향함으로써 법률상 기구로서의 독립성을 보장하되 다만 예외를 두려는 것임.',
    '감사위원회를 법률에 상향함으로써 법률상 기구로서 3년간 운영하려는 것임.',
  ])(
    'does not infer status when evidence is missing or qualified: %s',
    (source) => {
      expect(compactAiSummarySource(source)).toBe(source);
    },
  );
  it('retains the named body and original object particle', () => {
    const source =
      '독립감찰기관을 법률에 상향함으로써 법률상 기구로서의 공정성을 강화하려는 것임.';
    expect(compactAiSummarySource(source)).toBe(
      '독립감찰기관을 법률상 기구로 규정한다.',
    );
  });
});
