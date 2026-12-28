import {
  canonicalizeProposalReason,
  sameProposalReason,
  canonicalizeProposalReasonForComparison,
} from './proposal-reason.utils';

describe('canonicalizeProposalReason', () => {
  it('preserves paragraph breaks while normalizing line endings and spaces', () => {
    expect(
      canonicalizeProposalReason('  첫 줄  \r\n 둘째   줄 \r\n\r\n  넷째 줄  '),
    ).toBe('첫 줄\n둘째 줄\n\n넷째 줄');
  });

  it('returns null for absent or whitespace-only text', () => {
    expect(canonicalizeProposalReason(null)).toBeNull();
    expect(canonicalizeProposalReason(undefined)).toBeNull();
    expect(canonicalizeProposalReason(' \t\r\n ')).toBeNull();
  });

  it('normalizes unicode whitespace without discarding line breaks', () => {
    expect(canonicalizeProposalReason('첫\u00a0줄\u200b\n둘째\u2028줄')).toBe(
      '첫 줄\n둘째\n줄',
    );
  });

  it('uses a line-layout-insensitive comparison key', () => {
    expect(
      canonicalizeProposalReasonForComparison('첫 줄\n둘째 줄\n\n셋째 줄'),
    ).toBe('첫 줄 둘째 줄 셋째 줄');
    expect(
      canonicalizeProposalReasonForComparison('첫 줄 둘째 줄 셋째 줄'),
    ).toBe('첫 줄 둘째 줄 셋째 줄');
  });
});

describe('versioned proposal reason equality', () => {
  const title = '제안이유 및 주요내용';
  it.each([
    [title + '\nA B', 'A\nB'],
    ['A B', title + '\r\n\r\n A B'],
  ])('ignores only a standalone heading in v3, case %#', (a, b) => {
    expect(sameProposalReason(a, b, 2)).toBe(false);
    expect(sameProposalReason(a, b, 3)).toBe(true);
    expect(sameProposalReason(b, a, 3)).toBe(true);
  });
  it.each([
    [title + ' A', 'A'],
    [title, ''],
    [title + '\n' + title + '\nA', title + '\nA'],
    ['AB', 'A\nB'],
    ['A ' + title + ' B', 'A B'],
    ['5년', '10년'],
    ['제7조', '제8조'],
    ['허용한다', '허용하지 않는다'],
    ['A.', 'A. B.'],
    ['A\nB', 'A'],
    [title + '\n5년', '10년'],
    [title + '은 본문', '본문'],
    ['A B', 'A C'],
  ])('keeps uncertain or substantive changes, case %#', (a, b) => {
    expect(sameProposalReason(a, b, 3)).toBe(false);
    expect(sameProposalReason(b, a, 3)).toBe(false);
  });
});
