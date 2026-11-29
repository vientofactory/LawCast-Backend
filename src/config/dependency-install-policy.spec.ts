import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('Dependency install policy', () => {
  it('keeps install approvals aligned with locked dependency versions', () => {
    const root = resolve(__dirname, '../..');
    const manifest = JSON.parse(
      readFileSync(resolve(root, 'package.json'), 'utf8'),
    );
    const lock = JSON.parse(
      readFileSync(resolve(root, 'package-lock.json'), 'utf8'),
    );

    for (const name of [
      '@parcel/watcher',
      'sqlite3',
      'better-sqlite3',
      'puppeteer',
      'protobufjs',
    ]) {
      const dependency = lock.packages[`node_modules/${name}`];
      expect(manifest.allowScripts[`${name}@${dependency.version}`]).toBe(true);
    }
    expect(manifest.allowScripts['@scarf/scarf']).toBe(false);
  });
});
