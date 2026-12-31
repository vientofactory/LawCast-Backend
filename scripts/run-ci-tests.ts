import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import * as ts from 'typescript';

export const integrationSuites = [
  'src/e2e/diffchain.e2e-spec.ts',
  'src/e2e/summary-retry.e2e-spec.ts',
  'src/e2e/source-deletion-detection.e2e-spec.ts',
  'src/e2e/crawling-core-waitingroom-fallback.e2e-spec.ts',
  'src/e2e/web-push-provider-response-replay.e2e-spec.ts',
  'src/modules/notification/notification-batch.service.e2e-spec.ts',
  'src/e2e/inline-screenshot-capture.e2e-spec.ts',
];
export const operationalSuites = [
  'src/modules/crawling/crawling-package.e2e-spec.ts',
  'src/e2e/ollama-client.e2e-spec.ts',
  'src/e2e/web-push-live.e2e-spec.ts',
  'src/e2e/sqlite-query-performance.e2e-spec.ts',
];

export function discover(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? discover(path) : [path];
  });
}

export function assertClassification(files: string[]): void {
  const actual = files.filter((file) => file.endsWith('.e2e-spec.ts')).sort();
  const expected = [...integrationSuites, ...operationalSuites].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('Every E2E file must be classified exactly once');
  }
}

export function assertUnfocused(file: string, source: string): void {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && ['fit', 'fdescribe'].includes(node.text)) {
      throw new Error(`Focused test in ${file}`);
    }
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      const name = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : node.argumentExpression &&
            ts.isStringLiteralLike(node.argumentExpression)
          ? node.argumentExpression.text
          : '';
      let receiver: ts.Expression = node.expression;
      while (
        ts.isPropertyAccessExpression(receiver) ||
        ts.isElementAccessExpression(receiver) ||
        ts.isCallExpression(receiver)
      ) {
        receiver = receiver.expression;
      }
      if (
        ts.isIdentifier(receiver) &&
        ['it', 'test', 'describe', 'jest'].includes(receiver.text) &&
        ['only', 'failing', 'retryTimes'].includes(name)
      ) {
        throw new Error(
          `Focused, expected-failure or retry directive in ${file}`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
}

type Assertion = {
  status: string;
  failing?: boolean;
  wouldRun?: boolean;
  invocations?: number;
  retryReasons?: unknown[];
};
type SuiteResult = {
  name: string;
  status: string;
  assertionResults: Assertion[];
};
export type Report = {
  success: boolean;
  wasInterrupted: boolean;
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  numTodoTests: number;
  numRuntimeErrorTestSuites: number;
  testResults: SuiteResult[];
};

export function assertReport(report: Report, expected: string[]): void {
  const actual = report.testResults.map((suite) => resolve(suite.name)).sort();
  if (
    !report.success ||
    report.wasInterrupted ||
    !report.numTotalTests ||
    report.numTotalTests !== report.numPassedTests ||
    report.numFailedTests !== 0 ||
    report.numPendingTests !== 0 ||
    report.numTodoTests !== 0 ||
    report.numRuntimeErrorTestSuites !== 0 ||
    JSON.stringify(actual) !==
      JSON.stringify(expected.map((file) => resolve(file)).sort())
  ) {
    throw new Error('Incomplete or unsuccessful Jest report');
  }
  let assertions = 0;
  for (const suite of report.testResults) {
    if (suite.status !== 'passed' || !suite.assertionResults.length) {
      throw new Error(`Empty or unsuccessful suite: ${suite.name}`);
    }
    for (const assertion of suite.assertionResults) {
      if (
        assertion.status !== 'passed' ||
        assertion.failing === true ||
        assertion.wouldRun === true ||
        (assertion.invocations ?? 1) !== 1 ||
        assertion.retryReasons?.length
      ) {
        throw new Error(`Skipped, failed or retried case: ${suite.name}`);
      }
      assertions++;
    }
  }
  if (assertions !== report.numTotalTests)
    throw new Error('Inconsistent test count');
}

export function run(args: string[]): void {
  if (
    args.length !== 2 ||
    args[0] !== '--suite' ||
    !['unit', 'integration'].includes(args[1])
  ) {
    throw new Error('Usage: run-ci-tests.ts --suite unit|integration');
  }
  const suite = args[1];
  const files = discover('src');
  assertClassification(files);
  const expected =
    suite === 'unit'
      ? files.filter((file) => file.endsWith('.spec.ts'))
      : integrationSuites;
  if (!expected.length) throw new Error('No tests discovered');
  for (const file of expected)
    assertUnfocused(file, readFileSync(file, 'utf8'));
  mkdirSync('artifacts', { recursive: true });
  const reportPath = resolve(`artifacts/${suite}.json`);
  rmSync(reportPath, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-vm-modules',
      'node_modules/jest/bin/jest.js',
      '--ci',
      '--runInBand',
      '--json',
      `--outputFile=${reportPath}`,
      ...(suite === 'unit'
        ? ['--coverage']
        : ['--testRegex', '.*\\.e2e-spec\\.ts$']),
      '--runTestsByPath',
      ...expected,
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, RUN_SNAPSHOT_BROWSER_E2E: 'true' },
    },
  );
  if (result.error || result.status !== 0)
    throw new Error(`Jest failed: ${result.error?.message ?? result.status}`);
  assertReport(
    JSON.parse(readFileSync(reportPath, 'utf8')) as Report,
    expected,
  );
  console.log(
    `Verified ${suite}: ${expected.length} suites (${relative(process.cwd(), reportPath)})`,
  );
}

if (require.main === module) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
