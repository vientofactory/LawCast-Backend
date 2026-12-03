import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

describe('Patched dependency policy', () => {
  it.each([
    ['glob', '14.0.6'],
    ['minimatch', '11.0.8'],
    ['terser', '5.51.3'],
  ])(
    'keeps %s above the reviewed vulnerable releases',
    async (name, minimum) => {
      const manifest = JSON.parse(
        await readFile(resolve('node_modules', name, 'package.json'), 'utf8'),
      ) as { version: string };
      const actual = manifest.version.split('.').map(Number);
      const required = minimum.split('.').map(Number);
      const index = actual.findIndex((part, i) => part !== required[i]);
      expect(index < 0 || actual[index] > required[index]).toBe(true);
    },
  );

  it('removes the redundant SQLite driver and its vulnerable archive extraction chain', async () => {
    const lock = JSON.parse(await readFile('package-lock.json', 'utf8')) as {
      packages: Record<string, unknown>;
    };
    for (const path of Object.keys(lock.packages)) {
      expect(path).not.toMatch(
        /(?:^|\/)node_modules\/(?:sqlite3|node-gyp|tar)$/,
      );
    }
  });
});
