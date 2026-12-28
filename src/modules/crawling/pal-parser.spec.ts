import { PalParser } from 'pal-crawl';

describe('PAL HTML parser compatibility', () => {
  it('resolves nested selectors, text and positional cells through Cheerio', () => {
    const rows = new PalParser().parseTable(`
      <table><tr>
        <td>2221234</td>
        <td class="td_block">
          <a class="board_subject" href="/bill?lgsltPaId=test">법률안 &amp; <b>개정안</b></a>
        </td>
        <td>의원</td><td>법제사법위원회</td>
        <td></td><td></td><td></td><td>1,234</td>
      </tr></table>
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      num: 2221234,
      contentId: 'test',
      subject: '법률안 & 개정안',
      numComments: 1234,
    });
  });
});
