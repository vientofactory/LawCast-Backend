import childProcess from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertClassification,
  assertReport,
  assertUnfocused,
  discover,
  integrationSuites,
  operationalSuites,
  run,
  type Report,
} from '../../scripts/run-ci-tests';

const passed = (): Report => ({
  success: true,
  wasInterrupted: false,
  numTotalTests: 1,
  numPassedTests: 1,
  numFailedTests: 0,
  numPendingTests: 0,
  numTodoTests: 0,
  numRuntimeErrorTestSuites: 0,
  testResults: [
    {
      name: 'sample.spec.ts',
      status: 'passed',
      assertionResults: [{ status: 'passed', invocations: 1 }],
    },
  ],
});

describe('Backend CI policy', () => {
  it('revalidates publication metadata after edits and draft promotion', () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    const activities = workflow
      .match(/pull_request:\s*\n(?:[^\n]*\n)*? {4}types: \[([^\]]+)\]/)?.[1]
      .split(',')
      .map((activity) => activity.trim());
    expect(activities).toEqual(
      expect.arrayContaining([
        'opened',
        'edited',
        'synchronize',
        'reopened',
        'ready_for_review',
      ]),
    );
  });
  it('classifies every existing integration file exactly once', () => {
    expect(() => assertClassification(discover('src'))).not.toThrow();
    expect(() =>
      assertClassification([
        ...integrationSuites,
        ...operationalSuites,
        'new.e2e-spec.ts',
      ]),
    ).toThrow();
    expect(() => assertClassification(integrationSuites)).toThrow();
  });
  it('accepts a complete successful report', () => {
    expect(() => assertReport(passed(), ['sample.spec.ts'])).not.toThrow();
  });
  it.each([
    'numFailedTests',
    'numPendingTests',
    'numTodoTests',
    'numRuntimeErrorTestSuites',
  ] as const)('rejects nonzero %s', (field) => {
    const report = passed();
    report[field] = 1;
    expect(() => assertReport(report, ['sample.spec.ts'])).toThrow();
  });
  it('rejects missing, extra, empty and inconsistent results', () => {
    expect(() => assertReport(passed(), ['missing.spec.ts'])).toThrow();
    expect(() => assertReport(passed(), [])).toThrow();
    for (const change of [
      (r: Report) => {
        r.success = false;
      },
      (r: Report) => {
        r.wasInterrupted = true;
      },
      (r: Report) => {
        r.numTotalTests = 0;
      },
      (r: Report) => {
        r.testResults[0].assertionResults = [];
      },
      (r: Report) => {
        r.testResults[0].status = 'failed';
      },
      (r: Report) => {
        r.testResults[0].assertionResults[0].status = 'pending';
      },
      (r: Report) => {
        r.testResults[0].assertionResults[0].invocations = 2;
      },
      (r: Report) => {
        r.testResults[0].assertionResults[0].failing = true;
      },
      (r: Report) => {
        r.testResults[0].assertionResults[0].wouldRun = true;
      },
      (r: Report) => {
        r.testResults[0].assertionResults[0].retryReasons = ['retry'];
      },
      (r: Report) => {
        r.numTotalTests = r.numPassedTests = 2;
      },
    ]) {
      const report = passed();
      change(report);
      expect(() => assertReport(report, ['sample.spec.ts'])).toThrow();
    }
  });
  it.each([
    "it.only('focus', () => {})",
    "test['only']('focus', () => {})",
    "test[`only`]('focus', () => {})",
    "describe.only.each([])('focus', () => {})",
    "fit('focus', () => {})",
    'jest.retryTimes(1)',
    "test.failing('expected failure', () => {})",
  ])('rejects forbidden directives: %s', (source) => {
    expect(() => assertUnfocused('fixture.ts', source)).toThrow();
  });
  it('allows ordinary report data properties', () => {
    expect(() =>
      assertUnfocused('fixture.ts', 'data.failing = true; data.only = 1;'),
    ).not.toThrow();
  });
  it('allows conditional browser skips only when all actual results pass', () => {
    expect(() =>
      assertUnfocused('fixture.ts', 'const run = enabled ? it : it.skip'),
    ).not.toThrow();
  });
  it.each([
    [],
    ['--suite', 'unknown'],
    ['--suite', 'unit', '--testNamePattern', 'one'],
  ])('rejects unsupported CLI arguments: %j', (...args) => {
    expect(() => run(args as string[])).toThrow();
  });
  it.each([1, 0])(
    'rejects failed processes and missing fresh reports (status %i)',
    (status) => {
      const cwd = process.cwd();
      const fixture = mkdtempSync(join(tmpdir(), 'backend-ci-policy-'));
      try {
        process.chdir(fixture);
        for (const file of [
          ...integrationSuites,
          ...operationalSuites,
          'src/sample.spec.ts',
        ]) {
          mkdirSync(join(file, '..'), { recursive: true });
          writeFileSync(file, "it('sample', () => {});");
        }
        mkdirSync('artifacts');
        writeFileSync('artifacts/unit.json', JSON.stringify(passed()));
        jest.spyOn(childProcess, 'spawnSync').mockReturnValue({
          status,
          signal: null,
          output: [],
          pid: 1,
          stdout: '',
          stderr: '',
        });
        expect(() => run(['--suite', 'unit'])).toThrow();
      } finally {
        jest.restoreAllMocks();
        process.chdir(cwd);
        rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});
