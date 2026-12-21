import { satori } from '@cf-wasm/satori';
import { Resvg } from '@cf-wasm/resvg';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildNoticeOgTree, OG_WIDTH, OG_HEIGHT } from './notice-og-layout';

export { OG_WIDTH, OG_HEIGHT } from './notice-og-layout';
export type NoticeOgContent = {
  title: string;
  aiSummary: string;
  committee: string;
  noticePeriod: string;
  proposer: string;
};

// This budget exceeds normal visible line-clamp capacity, including narrow Latin glyphs.
// Shape only a bounded prefix of malformed or adversarial archive content.
export const OG_INPUT_LIMIT = 1024;
function bounded(value: unknown): string {
  if (typeof value !== 'string') return '';
  const prefix = Buffer.from(
    value.slice(0, OG_INPUT_LIMIT * 2),
    'utf8',
  ).toString('utf8');
  return Array.from(prefix)
    .slice(0, OG_INPUT_LIMIT)
    .map((character) => {
      const code = character.codePointAt(0);
      return (code < 32 && code !== 9 && code !== 10 && code !== 13) ||
        code === 127 ||
        code === 65534 ||
        code === 65535
        ? ' '
        : character;
    })
    .join('');
}

export function normalizeOgContent(content: NoticeOgContent): NoticeOgContent {
  return {
    title: bounded(content.title) || '법률안 입법예고',
    aiSummary: bounded(content.aiSummary).trim(),
    committee: bounded(content.committee),
    noticePeriod: bounded(content.noticePeriod),
    proposer: bounded(content.proposer),
  };
}

let fontPromise: Promise<ArrayBuffer> | undefined;
function loadFont(): Promise<ArrayBuffer> {
  if (!fontPromise) {
    const pending = readFile(
      join(__dirname, 'og-assets/Pretendard-Regular.otf'),
    ).then((bytes) => new Uint8Array(bytes).buffer);
    fontPromise = pending;
    // Failed reads must not poison all future requests in the process.
    void pending.catch(() => {
      if (fontPromise === pending) fontPromise = undefined;
    });
  }
  return fontPromise;
}

/** Match the original layout and font shaping on the backend, never in the edge request. */
export async function renderNoticeOgSvg(
  content: NoticeOgContent,
): Promise<string> {
  const font = await loadFont();
  return satori(buildNoticeOgTree(normalizeOgContent(content)), {
    width: OG_WIDTH,
    height: OG_HEIGHT,
    fonts: [{ name: 'Pretendard', data: font, weight: 400, style: 'normal' }],
  });
}

/** Use the original rasterizer for exact pixels and explicitly release both WASM handles. */
export async function renderNoticeOgImage(
  content: NoticeOgContent,
): Promise<Buffer> {
  const svg = await renderNoticeOgSvg(content);
  const renderer = await Resvg.async(svg, {
    fitTo: { mode: 'width', value: OG_WIDTH },
  });
  try {
    const image = renderer.render();
    try {
      return Buffer.from(image.asPng());
    } finally {
      image.free();
    }
  } finally {
    renderer.free();
  }
}
