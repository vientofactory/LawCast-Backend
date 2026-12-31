import { describe, expect, it } from '@jest/globals';
import createConfig from './app.config';

/**
 * Env parsing for the aggregate semantic-search budget. Same bracketing
 * pattern: each case restores the shell's value so the suite stays hermetic.
 */
describe('app.config semanticSearch.totalTimeoutMs', () => {
  const TOTAL_KEY = 'SEMANTIC_SEARCH_TOTAL_TIMEOUT';
  const TIMEOUT_KEY = 'SEMANTIC_SEARCH_TIMEOUT';

  const totalWithEnv = (
    total: string | undefined,
    timeout: string | undefined,
  ): number => {
    const savedTotal = process.env[TOTAL_KEY];
    const savedTimeout = process.env[TIMEOUT_KEY];
    try {
      if (total === undefined) {
        delete process.env[TOTAL_KEY];
      } else {
        process.env[TOTAL_KEY] = total;
      }
      if (timeout === undefined) {
        delete process.env[TIMEOUT_KEY];
      } else {
        process.env[TIMEOUT_KEY] = timeout;
      }
      return createConfig().semanticSearch.totalTimeoutMs;
    } finally {
      if (savedTotal === undefined) {
        delete process.env[TOTAL_KEY];
      } else {
        process.env[TOTAL_KEY] = savedTotal;
      }
      if (savedTimeout === undefined) {
        delete process.env[TIMEOUT_KEY];
      } else {
        process.env[TIMEOUT_KEY] = savedTimeout;
      }
    }
  };

  it('parses an explicit budget, tolerating surrounding whitespace', () => {
    expect(totalWithEnv('15000', undefined)).toBe(15000);
    expect(totalWithEnv('  8000  ', undefined)).toBe(8000);
  });

  it('falls back to the per-window timeout when unset, blank, or invalid', () => {
    expect(totalWithEnv(undefined, undefined)).toBe(10000);
    expect(totalWithEnv(undefined, '7000')).toBe(7000);
    expect(totalWithEnv('', '7000')).toBe(7000);
    expect(totalWithEnv('   ', undefined)).toBe(10000);
    expect(totalWithEnv('abc', undefined)).toBe(10000);
  });

  it('falls back to the per-window timeout on non-positive values', () => {
    expect(totalWithEnv('0', undefined)).toBe(10000);
    expect(totalWithEnv('-5', undefined)).toBe(10000);
  });
});

describe('app.config recaptcha.minScore', () => {
  const scoreWithEnv = (value: string | undefined): number => {
    const saved = process.env.RECAPTCHA_MIN_SCORE;
    try {
      if (value === undefined) delete process.env.RECAPTCHA_MIN_SCORE;
      else process.env.RECAPTCHA_MIN_SCORE = value;
      return createConfig().recaptcha.minScore;
    } finally {
      if (saved === undefined) delete process.env.RECAPTCHA_MIN_SCORE;
      else process.env.RECAPTCHA_MIN_SCORE = saved;
    }
  };

  it.each([undefined, '', '   '])(
    'keeps the default threshold for an empty setting (%p)',
    (value) => {
      expect(scoreWithEnv(value)).toBe(0.5);
    },
  );
  it.each([
    ['0', 0],
    ['0.75', 0.75],
    [' 0.8 ', 0.8],
  ])('preserves an explicit threshold %s', (value, expected) => {
    expect(scoreWithEnv(value as string)).toBe(expected);
  });
  it('retains invalid numeric configuration for fail-closed verification', () => {
    expect(Number.isNaN(scoreWithEnv('invalid'))).toBe(true);
  });
});

describe('Ollama defaults', () => {
  it.each([
    [undefined, undefined, undefined, false, 'exaone3.5:7.8b'],
    ['http://localhost:11434', undefined, undefined, true, 'exaone3.5:7.8b'],
    ['http://localhost:11434', ' ', 'true', true, 'exaone3.5:7.8b'],
    ['http://localhost:11434', ' custom:7b ', 'false', false, 'custom:7b'],
  ] as const)(
    'resolves URL %s, model %s and flag %s',
    (url, model, flag, enabled, expected) => {
      const original = process.env;
      try {
        process.env = {
          ...original,
          OLLAMA_API_URL: url,
          OLLAMA_MODEL: model,
          OLLAMA_ENABLED: flag,
        };
        expect(createConfig().ollama).toMatchObject({
          enabled,
          model: expected,
        });
      } finally {
        process.env = original;
      }
    },
  );
});
