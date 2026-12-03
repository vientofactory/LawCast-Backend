import { DataSource } from 'typeorm';
import { buildFtsMatchQuery } from './fts-query.utils';

const builders = [buildFtsMatchQuery];

describe('FTS5 keyword grammar shared by archive and change searches', () => {
  it.each([
    ['', null],
    ['  \t\n', null],
    ['!!! OR ()', '"OR"*'],
    ['!!!', null],
    ['PAL 제안이유', '"PAL"* AND "제안이유"*'],
    ['  개인정보\n보호  ', '"개인정보"* AND "보호"*'],
    ['"OR" NEAR(foo) a-b_c', '"OR"* AND "NEAR foo"* AND "a-b_c"*'],
    ["bill's `title`", '"bill s"* AND "title"*'],
    ['법률 2026', '"법률"* AND "2026"*'],
  ])('preserves literal prefix terms for %j', (input, expected) => {
    for (const build of builders) {
      expect(build(input)).toBe(expected);
    }
  });

  it('executes quoted operators as literals and combines multilingual prefixes on real SQLite', async () => {
    const db = new DataSource({ type: 'better-sqlite3', database: ':memory:' });
    await db.initialize();
    try {
      await db.query('CREATE VIRTUAL TABLE samples USING fts5(body)');
      for (const value of [
        'PAL 제안이유서',
        'PAL 제목',
        '다른 제안이유서',
        'OR operator',
        'ordinary operator',
      ]) {
        await db.query('INSERT INTO samples(body) VALUES (?)', [value]);
      }
      for (const build of builders) {
        expect(
          await db.query(
            'SELECT rowid FROM samples WHERE samples MATCH ? ORDER BY rowid',
            [build('PAL 제안이유')],
          ),
        ).toEqual([{ rowid: 1 }]);
        expect(
          await db.query(
            'SELECT rowid FROM samples WHERE samples MATCH ? ORDER BY rowid',
            [build('"OR"')],
          ),
        ).toEqual([{ rowid: 4 }, { rowid: 5 }]);
      }
    } finally {
      await db.destroy();
    }
  });
});
