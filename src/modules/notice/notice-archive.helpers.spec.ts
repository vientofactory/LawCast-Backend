import { mapArchiveEntityToCachedNotice } from './notice-archive.helpers';

describe('Archive cache mapper completion ownership', () => {
  const row = {
    noticeNum: 1,
    subject: 'Fixture',
    proposerCategory: 'Fixture',
    committee: 'Fixture',
    assemblyLink: 'https://example.test',
    contentId: null,
    proposalReason: '',
    attachmentPdfFile: '',
    attachmentHwpFile: '',
    aiSummary: null,
    aiSummaryStatus: 'not_requested',
  };

  it('does not invent an unfinished marker for summary backfill projections', () => {
    const mapped = mapArchiveEntityToCachedNotice(row, 'not_requested');
    expect(mapped).not.toHaveProperty('isDone');
    expect(mapped.isDone).toBeUndefined();
  });

  it.each([true, false])(
    'preserves an explicitly loaded completion marker %s',
    (isDone) => {
      expect(
        mapArchiveEntityToCachedNotice({ ...row, isDone }, 'not_requested')
          .isDone,
      ).toBe(isDone);
    },
  );
});
