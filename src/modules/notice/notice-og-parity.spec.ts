import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { buildNoticeOgTree } from './notice-og-layout';
import {
  normalizeOgContent,
  renderNoticeOgImage,
  renderNoticeOgSvg,
  type NoticeOgContent,
} from './notice-og-renderer';

const fixtures = join(__dirname, 'og-fixtures');
const cases = JSON.parse(
  readFileSync(join(fixtures, 'cases.json'), 'utf8'),
) as { name: string; content: NoticeOgContent }[];
const provenance = JSON.parse(
  readFileSync(join(fixtures, 'provenance.json'), 'utf8'),
) as { sha256: Record<string, string> };

// Goldens come from the original frontend, never from the backend under test.
describe('original frontend OG parity', () => {
  it('preserves the independently captured golden files', () => {
    for (const [file, hash] of Object.entries(provenance.sha256)) {
      expect(
        createHash('sha256')
          .update(readFileSync(join(fixtures, file)))
          .digest('hex'),
      ).toBe(hash);
    }
  });

  it.each(cases)(
    'matches the original tree, SVG and PNG for $name',
    async ({ name, content }) => {
      const directory = join(fixtures, name);
      expect(buildNoticeOgTree(normalizeOgContent(content))).toEqual(
        JSON.parse(
          readFileSync(join(directory, 'reference-tree.json'), 'utf8'),
        ),
      );
      expect(await renderNoticeOgSvg(content)).toBe(
        readFileSync(join(directory, 'reference.svg'), 'utf8'),
      );
      const actual = await renderNoticeOgImage(content);
      const expected = readFileSync(join(directory, 'reference.png'));
      expect(actual.equals(expected)).toBe(true);
      const decoded = await sharp(actual)
        .raw()
        .toBuffer({ resolveWithObject: true });
      const reference = await sharp(expected)
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(decoded.info).toEqual(reference.info);
      expect(decoded.data.equals(reference.data)).toBe(true);
    },
  );
});
