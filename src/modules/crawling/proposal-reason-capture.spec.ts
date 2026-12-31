import { LikmsNsmAdapter, NsmLmSts } from 'pal-crawl';
import { APP_CONSTANTS } from '../../config/app.config';
import * as waitingroom from './utils/waitingroom-bypass';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { canonicalizeProposalReason } from '../../utils/proposal-reason.utils';
import { buildDiffEvent } from '../change-tracking/change-tracking-event-builder';
import { BrowserLeaseManagerService } from './browser-lease-manager.service';
import { CrawlingCoreService } from './crawling-core.service';
import {
  captureBrowserReason,
  captureHttpReason,
  withReasonObserver,
  withArchiveReason,
  resolveArchiveReason,
  rememberReasonOrigin,
  matchesCapturedReason,
  type ReasonObservation,
} from './proposal-reason-capture';

const heading = '제안이유 및 주요내용';
const body = heading + '<br> 현행법은  A.<br><br> 이에 B.';
const pal = (value: string) =>
  '<div class="card-wrap"><div class="item"><h4>' +
  heading +
  '</h4><div class="desc">' +
  value +
  '</div></div></div>';
const fragment = (value: string) => '<pre id="prntSummary">' + value + '</pre>';
const nsm = (value: string) =>
  '<table><tr><th>발의정보</th><td>제123호</td></tr><tr><th>제안이유</th><td><pre>' +
  value +
  '</pre></td></tr></table>';
const shell = '<form id="form"></form>';
const service = new CrawlingCoreService({} as BrowserLeaseManagerService);
const originalEnv = process.env;
const calls: string[] = [];
type Reply = {
  body: Buffer;
  headers?: Record<string, string>;
  status?: number;
};
let replies: Reply[];
let observed: ReasonObservation[];
function record(value: ReasonObservation) {
  observed.push(value);
}
function event(before: string | null, after: string | null, canonVersion = 2) {
  return buildDiffEvent({
    noticeNum: 123,
    detectedAt: new Date(0),
    canonVersion,
    beforeSnapshot: { proposalReason: before },
    afterSnapshot: { proposalReason: after },
  });
}

beforeEach(() => {
  process.env = {
    ...originalEnv,
    CRAWLING_NSM_SOURCE: 'nsm',
    PROPOSAL_REASON_CANON_VERSION: '3',
  };
  replies = [];
  observed = [];
  calls.length = 0;
  // Exercise both real crawlers, including decoding, at the same transport boundary.
  jest.spyOn(https, 'request').mockImplementation(((
    url: URL,
    options: https.RequestOptions,
    callback: (stream: Readable) => void,
  ) => {
    calls.push(options.method + ' ' + url.pathname);
    const reply = replies.shift();
    if (!reply) throw new Error('Unexpected request');
    return Object.assign(new EventEmitter(), {
      setTimeout: jest.fn(),
      write: jest.fn(),
      end() {
        callback(
          Object.assign(Readable.from([reply.body]), {
            statusCode: reply.status ?? 200,
            headers: reply.headers ?? {},
          }),
        );
      },
    });
  }) as unknown as typeof https.request);
});
afterEach(() => {
  process.env = originalEnv;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const routes = [
  {
    name: 'PAL',
    run: () => service.getContent('PRC_X'),
    pages: [pal(body)],
    expected: heading + ' 현행법은 A. 이에 B.',
  },
  {
    name: 'completed PAL',
    run: () => service.getDoneContent('PRC_X'),
    pages: [pal('A<br>B')],
    expected: 'AB',
  },
  {
    name: 'PAL hydration',
    run: () => service.getContent('PRC_X'),
    pages: [pal(''), shell, fragment(body)],
    expected: '현행법은 A.\n이에 B.',
  },
  {
    name: 'NSM',
    run: () => service.getNsmDetail('123'),
    pages: [nsm('A<br>B')],
    expected: 'A\nB',
  },
  {
    name: 'LIKMS adapter',
    run: () => service.getNsmDetail('PRC_X'),
    pages: [shell, fragment(body)],
    expected: '현행법은 A.\n이에 B.',
  },
  {
    name: 'LIKMS detail fallback',
    run: () => service.getNsmDetail('PRC_X'),
    pages: [fragment('A'), shell],
    expected: 'A',
  },
  {
    name: 'LIKMS retry',
    run: () => service.getProposalReasonViaLikms('PRC_X'),
    pages: [shell, fragment(body)],
    expected: '현행법은 A.\n이에 B.',
  },
];
it.each(routes)(
  'preserves $name results, requests and event hashes',
  async ({ name, run, pages, expected }) => {
    if (name.startsWith('LIKMS')) process.env.CRAWLING_NSM_SOURCE = 'likms';
    const buffers = pages.map((value) => Buffer.from(value));
    replies = [...buffers, ...buffers].map((value) => ({ body: value }));
    delete process.env.PROPOSAL_REASON_CANON_VERSION;
    const before = await withReasonObserver<unknown>(record, run);
    expect(observed).toHaveLength(0);
    const requests = calls.splice(0);
    expect(requests).toHaveLength(pages.length);
    process.env.PROPOSAL_REASON_CANON_VERSION = '3';
    const after = await withReasonObserver<unknown>(record, run);
    expect(after).toStrictEqual(before);
    const returned =
      typeof after === 'string'
        ? after
        : (after as { proposalReason: string }).proposalReason;
    expect(returned).toBe(expected);
    expect(calls).toStrictEqual(requests);
    expect(observed).toHaveLength(1);
    const observation = observed[0];
    expect(observation.reason).toBe(expected);
    expect(observation.status).toBe('complete');
    expect(observation.sources.map((s) => s.bodyBytes)).toEqual(buffers);
    expect(observation.sources.map((s) => s.parserInput)).toEqual(pages);
    expect(observation.sources.map((s) => s.html)).toEqual(pages);
    expect(observation.provider).toBe(
      observation.sources[
        name === 'LIKMS detail fallback' ? 0 : pages.length - 1
      ],
    );
    if (pages.includes(fragment(body)) || pages.includes(pal(body))) {
      expect(observation.section.rawHtml).toBe(body);
      expect(observation.section.text).toBe(
        heading + '\n 현행법은  A.\n\n 이에 B.',
      );
    }
    for (const version of [1, 2]) {
      for (const baseline of [null, expected, 'old']) {
        expect(
          event(
            baseline,
            canonicalizeProposalReason(observation.reason),
            version,
          ),
        ).toEqual(
          event(baseline, canonicalizeProposalReason(expected), version),
        );
      }
    }
  },
);

it.each([
  ' A\r\n\r\n  B\tC\rD\n\u00a0\u200b\u2028\u2029 &amp;',
  '<p>A</p><div>B<br/>C</div><pre> D</pre>',
  heading + ' ' + heading + ' A',
  'A ' + heading + ' B',
])('keeps the exact HTML slice: case %#', async (raw) => {
  const html = pal(raw);
  replies = [{ body: Buffer.from(html) }];
  await withReasonObserver(record, () => service.getContent('PRC_X'));
  expect(observed[0].section.rawHtml).toBe(raw);
  expect(observed[0].provider.parserInput).toBe(html);
});

it.each(['utf-8', 'cp949'])(
  'keeps original Korean bytes with declared %s',
  async (charset) => {
    const bytes = Buffer.concat([
      Buffer.from('<pre id="prntSummary">'),
      Buffer.from([0xb0, 0xa1]),
      Buffer.from('</pre>'),
    ]);
    replies = [
      { body: Buffer.from(shell) },
      {
        body: bytes,
        headers: { 'content-type': 'text/html; charset=' + charset },
      },
    ];
    await withReasonObserver(record, () =>
      service.getProposalReasonViaLikms('PRC_X'),
    );
    expect(observed[0].provider).toMatchObject({
      bodyBytes: bytes,
      declaredCharset: charset,
      decodedCharset: 'cp949',
      html: fragment('가'),
    });
  },
);

it('does not manufacture bytes from unsupported input', async () => {
  replies = [
    { body: Buffer.from(pal('A')), headers: { 'content-encoding': 'unknown' } },
  ];
  await withReasonObserver(record, () => service.getContent('PRC_X'));
  expect(observed[0].status).toBe('partial');
  expect(observed[0].provider.bodyBytes).toBeUndefined();
  expect(observed[0].provider.html).toBeUndefined();
  expect(observed[0].provider.parserInput).toBe(pal('A'));
});
it.each(['', '<div>', nsm('')])(
  'keeps unknown and explicit empty NSM results distinct: case %#',
  async (html) => {
    replies = [{ body: Buffer.from(html) }];
    await withReasonObserver(record, () => service.getNsmDetail('123'));
    expect(observed[0].status).toBe(
      html === nsm('') ? 'empty' : 'unrecognized',
    );
    expect(observed[0].provider).toBeUndefined();
  },
);
it('does not treat a missing hydration response as a verified empty body', async () => {
  replies = [{ body: Buffer.from(pal('')) }, { body: Buffer.from(shell) }];
  await withReasonObserver(record, () => service.getContent('PRC_X'));
  expect(observed[0].status).toBe('unconfirmed');
  expect(observed[0].sources).toHaveLength(2);
}, 20000);
it('preserves DOM without claiming HTTP bytes or an exact HTML slice', async () => {
  const dom = {
    kind: 'rendered-dom',
    source: 'nsm',
    parserInput: nsm(body),
  } as const;
  await withReasonObserver(record, async () =>
    captureBrowserReason('123', dom, 'reason'),
  );
  expect(observed[0]).toMatchObject({
    dom,
    status: 'dom-only',
    sources: [],
    section: { rawHtml: null },
  });
});
it('isolates concurrent duplicate identifiers', async () => {
  replies = ['A', 'B'].map((value) => ({ body: Buffer.from(pal(value)) }));
  const results = await Promise.all(
    ['A', 'B'].map(async (value) => {
      const seen: ReasonObservation[] = [];
      await withReasonObserver(
        (o) => {
          seen.push(o);
        },
        () => service.getContent('PRC_X'),
      );
      expect(seen).toHaveLength(1);
      expect(seen[0].section.rawHtml).toBe(value);
      return seen[0].id;
    }),
  );
  expect(new Set(results).size).toBe(2);
});
it.each([null, undefined, ''])(
  'returns the same object despite observer failure: case %#',
  async (proposalReason) => {
    const data = { proposalReason };
    await expect(
      withReasonObserver(
        () => {
          throw new Error('observer');
        },
        () =>
          captureHttpReason(
            'pal',
            'id',
            Promise.resolve({ data, sources: [] }),
          ),
      ),
    ).resolves.toBe(data);
  },
);
it.each(['307', '503', 'timeout'])(
  'propagates required request failure: %s',
  async (message) => {
    const error = new Error(message);
    await expect(
      withReasonObserver(record, () =>
        captureHttpReason('detail', 'id', Promise.reject(error)),
      ),
    ).rejects.toBe(error);
    expect(observed).toHaveLength(0);
  },
);
it.each([
  ['5년', '10년'],
  ['제7조', '제8조'],
  ['허용한다', '허용하지 않는다'],
  ['A', 'A. B.'],
  ['A. B.', 'A'],
  ['A\nB', 'A'],
  [heading + ' A', 'B'],
  ['AB', 'A\nB'],
])('retains substantive or previously tracked edits: case %#', (a, b) => {
  expect(event(a, b).shouldAppend).toBe(true);
  expect(event(a, b, 3).shouldAppend).toBe(true);
});

it('retains the same retry order after a transient 503', async () => {
  jest.useFakeTimers();
  const attempts: string[][] = [];
  for (const enabled of ['false', 'true']) {
    process.env.PROPOSAL_REASON_CANON_VERSION = enabled === 'true' ? '3' : '2';
    replies = [
      { body: Buffer.alloc(0), status: 503 },
      { body: Buffer.from(pal('ok')) },
    ];
    const result = withReasonObserver(record, () =>
      service.getContent('PRC_X'),
    );
    await jest.runAllTimersAsync();
    expect((await result).proposalReason).toBe('ok');
    attempts.push(calls.splice(0));
  }
  expect(attempts[0]).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(observed).toHaveLength(1);
  expect(observed[0].sources).toHaveLength(1);
});

it('reuses the NSM browser fallback input after the same 307 retry budget', async () => {
  jest.useFakeTimers();
  const failure = new Error('Invalid response: 307 Temporary Redirect');
  const legacy = jest
    .spyOn(NsmLmSts.prototype, 'getDetail')
    .mockRejectedValue(failure);
  const capture = jest
    .spyOn(NsmLmSts.prototype, 'getDetailWithSource')
    .mockRejectedValue(failure);
  const html = nsm('A<br>B');
  const fetch = jest
    .spyOn(waitingroom, 'fetchPageHtmlViaBrowser')
    .mockResolvedValue({ html, response: null });
  jest
    .spyOn(NsmLmSts.prototype, 'initBrowser')
    .mockImplementation(async function (this: NsmLmSts) {
      Object.defineProperty(this, 'browser', {
        value: { newPage: async () => ({ close: jest.fn() }) },
      });
    });
  const manager = {
    runWithLease: jest.fn((_label, session, task) => task(session)),
  };
  const core = new CrawlingCoreService(
    manager as unknown as BrowserLeaseManagerService,
  );
  for (const enabled of ['false', 'true']) {
    process.env.PROPOSAL_REASON_CANON_VERSION = enabled === 'true' ? '3' : '2';
    const result = withReasonObserver(record, () => core.getNsmDetail('123'));
    await jest.runAllTimersAsync();
    expect((await result).proposalReason).toBe('A\nB');
  }
  expect(legacy).toHaveBeenCalledTimes(
    APP_CONSTANTS.CRAWLING.MAX_WAITINGROOM_RETRIES + 1,
  );
  expect(capture.mock.calls).toEqual(legacy.mock.calls);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(observed).toHaveLength(1);
  expect(observed[0]).toMatchObject({
    dom: { parserInput: html },
    status: 'dom-only',
    sources: [],
    section: { rawHtml: null },
  });
});

it('parses the settled LIKMS panel rather than applying NSM selectors after a 307', async () => {
  process.env.CRAWLING_NSM_SOURCE = 'likms';
  jest.useFakeTimers();
  jest
    .spyOn(LikmsNsmAdapter.prototype, 'getDetailWithSource')
    .mockRejectedValue(new Error('307'));
  const html = shell + fragment(body);
  const page = {
    close: jest.fn(),
    url: () => 'https://likms.assembly.go.kr/bill/billDetail.do?billId=PRC_X',
    waitForNetworkIdle: jest.fn().mockResolvedValue(undefined),
    content: jest.fn().mockResolvedValue(html),
  };
  jest.spyOn(waitingroom, 'navigateWithWaitingroomBypass').mockResolvedValue({
    response: null,
    waitingroomHits: 0,
    waitingroomTotalWaitMs: 0,
  });
  jest
    .spyOn(NsmLmSts.prototype, 'initBrowser')
    .mockImplementation(async function (this: NsmLmSts) {
      Object.defineProperty(this, 'browser', {
        value: { newPage: async () => page },
      });
    });
  const manager = {
    runWithLease: jest.fn((_label, session, task) => task(session)),
  };
  const core = new CrawlingCoreService(
    manager as unknown as BrowserLeaseManagerService,
  );
  const result = withReasonObserver(record, () => core.getNsmDetail('PRC_X'));
  await jest.runAllTimersAsync();
  expect((await result).proposalReason).toBe('현행법은 A.\n이에 B.');
  expect(page.content).toHaveBeenCalledTimes(1);
  expect(page.waitForNetworkIdle).toHaveBeenCalledTimes(1);
  expect(observed[0]).toMatchObject({
    dom: { source: 'likms', parserInput: html },
    status: 'dom-only',
    sources: [],
  });
});

it.each(['ok', 'stale', 'unavailable', 'error-shell'])(
  'archives only the browser parser input without reading a response body: %s',
  async (mode) => {
    const url =
      'https://opinion.lawmaking.go.kr/gcom/nsmLmSts/out/123/detailRP';
    const bytes = Buffer.from([0xb0, 0xa1, 0xff]);
    const content = jest.fn(async () => {
      if (mode === 'unavailable') throw new Error('unavailable');
      return bytes;
    });
    const html =
      mode === 'error-shell' ? '<h1>404 Error: Not Found</h1>' : nsm('A<br>B');
    const page = {
      close: jest.fn(),
      url: () => url,
      setViewport: jest.fn(),
      title: async () => 'Detail',
      content: jest.fn().mockResolvedValue(html),
      screenshot: jest.fn().mockResolvedValue(Buffer.from('jpeg')),
      goto: async () => ({
        url: () => (mode === 'stale' ? url + '?stale' : url),
        status: () => 200,
        content,
      }),
    };
    jest
      .spyOn(NsmLmSts.prototype, 'initBrowser')
      .mockImplementation(async function (this: NsmLmSts) {
        Object.defineProperty(this, 'browser', {
          value: { newPage: async () => page },
        });
      });
    const manager = {
      runWithLease: jest.fn((_label, session, task) => task(session)),
    };
    const core = new CrawlingCoreService(
      manager as unknown as BrowserLeaseManagerService,
    );
    const result = withReasonObserver(record, () =>
      core.captureNsmDetailFull('123'),
    );
    if (mode === 'error-shell') {
      await expect(result).rejects.toThrow('error page');
      expect(observed[0].status).toBe('unrecognized');
      expect(page.screenshot).not.toHaveBeenCalled();
    } else {
      expect((await result).detail.proposalReason).toBe('A\nB');
      expect(observed[0].section.rawHtml).toBeNull();
    }
    expect(page.content).toHaveBeenCalledTimes(1);
    expect(content).not.toHaveBeenCalled();
    expect(observed[0].sources).toEqual([]);
    expect(observed[0].dom.parserInput).toBe(html);
  },
);

it('hashes exact v3 text and retains legacy hash normalization', () => {
  const hash = (proposalReason: string, canonVersion: number) =>
    buildDiffEvent({
      noticeNum: 1,
      beforeSnapshot: null,
      afterSnapshot: { proposalReason },
      detectedAt: new Date(0),
      canonVersion,
    }).eventHash;
  expect(hash('A  B', 3)).not.toBe(hash('A B', 3));
  expect(hash('A  B', 2)).toBe(hash('A B', 2));
});

it('isolates parallel jobs and uses the legacy bridge only for legacy origins', async () => {
  const read = (num: number, version: number) =>
    withArchiveReason(num, async () => {
      captureBrowserReason(
        String(num),
        { kind: 'rendered-dom', source: 'pal', parserInput: pal('A<br>B') },
        'AB',
      );
      await Promise.resolve();
      rememberReasonOrigin(num, version);
      expect(resolveArchiveReason(num + 100, 'AB', null)).toBe('AB');
      const value = resolveArchiveReason(num, 'AB', 'AB');
      expect(matchesCapturedReason(num, value, 'AB', 3)).toBe(true);
      return value;
    });
  expect(await Promise.all([read(1, 1), read(2, 2), read(3, 3)])).toEqual([
    'AB',
    'AB',
    'A\nB',
  ]);
});

it('drops a stale section on ambiguous hydration and preserves an empty retry baseline', async () => {
  await withArchiveReason(1, async () => {
    captureBrowserReason(
      '1',
      { kind: 'rendered-dom', source: 'pal', parserInput: pal('A<br>B') },
      'AB',
    );
    await captureHttpReason(
      'likms-retry',
      '1',
      Promise.resolve({ data: 'AB', sources: [] }),
    );
    expect(resolveArchiveReason(1, 'AB', null)).toBe('AB');
    expect(resolveArchiveReason(1, '', '  A\n B ')).toBe('  A\n B ');
  });
});
