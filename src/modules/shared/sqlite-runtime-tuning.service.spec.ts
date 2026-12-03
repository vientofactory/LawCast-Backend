import { SqliteRuntimeTuningService } from './sqlite-runtime-tuning.service';

describe('SQLite runtime tuning driver boundary', () => {
  it('applies the existing pragma set only to better-sqlite3', async () => {
    const query = jest.fn(async (_sql: string) => [
      { journal_mode: 'wal', synchronous: 1 },
    ]);
    const service = new SqliteRuntimeTuningService(
      { options: { type: 'better-sqlite3' }, query } as never,
      { get: () => undefined } as never,
    );
    await service.onModuleInit();
    expect(query).toHaveBeenCalledTimes(9);
    expect(query.mock.calls.map((args) => String(args[0]))).toEqual(
      expect.arrayContaining([
        'PRAGMA journal_mode = WAL;',
        'PRAGMA busy_timeout = 5000;',
      ]),
    );
  });
  it('retains non-SQLite and explicitly disabled no-op behavior', async () => {
    for (const [type, enabled] of [
      ['postgres', 'true'],
      ['better-sqlite3', 'false'],
    ]) {
      const query = jest.fn();
      const service = new SqliteRuntimeTuningService(
        { options: { type }, query } as never,
        {
          get: (key: string) =>
            key === 'SQLITE_RUNTIME_TUNING_ENABLED' ? enabled : undefined,
        } as never,
      );
      await service.onModuleInit();
      expect(query).not.toHaveBeenCalled();
    }
  });
});
