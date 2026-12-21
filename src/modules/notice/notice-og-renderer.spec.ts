import { performance } from 'node:perf_hooks';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  normalizeOgContent,
  OG_INPUT_LIMIT,
  renderNoticeOgImage,
  type NoticeOgContent,
} from './notice-og-renderer';
import sharp from 'sharp';

const content: NoticeOgContent = {
  title: '개인정보 보호법 일부개정법률안',
  aiSummary: '개인정보 처리의 투명성을 높이고 정보주체의 권리를 보장합니다.',
  committee: '정무위원회',
  noticePeriod: '2026-12-01 ~ 2026-12-15',
  proposer: '홍길동의원 등 10인',
};

describe('backend Korean OG rendering', () => {
  it('reports backend first-render and warm-render cost separately from edge CPU', async () => {
    const rows = [];
    for (let i = 0; i < 6; i++) {
      const start = performance.now();
      const cpu = process.cpuUsage();
      const png = await renderNoticeOgImage(content);
      const usage = process.cpuUsage(cpu);
      rows.push({
        i,
        wallMs: performance.now() - start,
        cpuMs: (usage.user + usage.system) / 1000,
        bytes: png.length,
      });
      expect(png.readUInt32BE(16)).toBe(1200);
      if (process.env.OG_BENCHMARK_DIR) {
        await mkdir(process.env.OG_BENCHMARK_DIR, { recursive: true });
        if (i === 0)
          await writeFile(
            join(process.env.OG_BENCHMARK_DIR, 'native.png'),
            png,
          );
      }
    }
    if (process.env.OG_BENCHMARK_DIR) {
      await writeFile(
        join(process.env.OG_BENCHMARK_DIR, 'native-summary.json'),
        JSON.stringify(rows, null, 2) + '\n',
      );
      console.info('NATIVE OG BENCHMARK', rows);
    }
  });

  it.each([
    ['summary', content],
    ['no summary', { ...content, aiSummary: '' }],
    [
      'empty',
      {
        title: '',
        aiSummary: '',
        committee: '',
        noticePeriod: '',
        proposer: '',
      },
    ],
    [
      'long',
      {
        title: '긴법률안'.repeat(20000),
        aiSummary: '요약'.repeat(20000),
        committee: '가'.repeat(20000),
        noticePeriod: '나'.repeat(20000),
        proposer: '다'.repeat(20000),
      },
    ],
    [
      'markup',
      {
        ...content,
        title: '<script>&"\' <b>법률안</b>',
        aiSummary: '<img src="https://invalid.invalid/">한글',
      },
    ],
    [
      'unicode',
      {
        ...content,
        title: '한글 漢字 A\u0301 👩‍⚖️ 법률안',
        proposer: '\u0000\ud800\uffff',
      },
    ],
  ])('renders a bounded 1200x630 PNG for %s input', async (_name, input) => {
    const png = await renderNoticeOgImage(input as NoticeOgContent);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    const metadata = await sharp(png).metadata();
    expect(metadata.width).toBe(1200);
    expect(metadata.height).toBe(630);
    expect(png.length).toBeGreaterThan(10000);
    expect(png.length).toBeLessThan(1024 * 1024);
  });
  it('normalizes before allocating or shaping unbounded text', () => {
    const result = normalizeOgContent({
      ...content,
      title: '👩'.repeat(100000),
      aiSummary: '한'.repeat(100000),
    });
    expect(Array.from(result.title)).toHaveLength(OG_INPUT_LIMIT);
    expect(result.aiSummary).toHaveLength(OG_INPUT_LIMIT);
  });
  it('keeps repeated and concurrent results deterministic', async () => {
    const a = await renderNoticeOgImage(content);
    const [b, c] = await Promise.all([
      renderNoticeOgImage(content),
      renderNoticeOgImage(content),
    ]);
    expect(a.equals(b)).toBe(true);
    expect(a.equals(c)).toBe(true);
  });
});
