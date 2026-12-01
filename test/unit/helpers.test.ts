/**
 * The Python helpers, run for real (python from PTZC_TEST_PYTHON, else `python` on the PATH) on
 * small projects in a temporary folder whose path holds a space.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { groupByImportRoot } from '../../src/core/importRoots';
import { looksLikeUnittest, scanProject } from '../../src/core/projectScan';
import type { ResultEvent, RunEvent } from '../../src/core/protocol';
import { planPytestRun, planUnittestRun } from '../../src/core/runPlan';
import { buildPytestTree, buildUnittestTree, TestTree, unittestResultKey } from '../../src/core/testTree';
import { collectPytest, discoverUnittest, type HelperContext, pytestInstalled, runPytest, runUnittest } from '../../src/python/helpers';
import { IMPORTED_MARKER, PYTEST_PROJECT, UNITTEST_PROJECT, writeProject } from '../fixture/projects';

const PYTHON = process.env['PTZC_TEST_PYTHON'] ?? 'python';
const base = path.join(os.tmpdir(), 'ptzc unit helpers');
const ctx: HelperContext = {
  helpersDir: path.resolve(__dirname, '..', '..', 'python'),
  workDir: path.join(base, 'work dir'),
  baseEnv: process.env,
  log: () => undefined,
};

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (entry.name === '__pycache__' || entry.name === '.pytest_cache') continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(dir, full));
    }
  };
  walk(dir);
  return out.sort();
}

function outcomes(events: RunEvent[]): Record<string, string> {
  return Object.fromEntries(events.filter((e): e is ResultEvent => e.t === 'result').map((e) => [e.id, e.outcome]));
}

describe('unittest helpers', () => {
  const root = path.join(base, 'unittest project');
  let before: string[];
  let tree: TestTree;

  beforeAll(async () => {
    writeProject(root, UNITTEST_PROJECT);
    before = listFiles(root);
    const scan = await scanProject(root);
    const files = scan.testFiles.filter((f) => looksLikeUnittest(fs.readFileSync(f, 'utf8')));
    const groups = groupByImportRoot(files, (dir) => fs.existsSync(path.join(dir, '__init__.py')));
    tree = new TestTree(buildUnittestTree(root, await discoverUnittest(ctx, PYTHON, root, groups)));
  });
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  it('discovers tests/ without __init__.py, its sub-folders, packages, and shows the broken import', () => {
    const files = tree.root.children.flatMap(function flat(n): string[] {
      return n.kind === 'file' ? [`${path.relative(root, n.path)}${n.error ? ' !error' : ''} ${n.children.length}`] : n.children.flatMap(flat);
    });
    expect(files.sort()).toEqual(
      [
        `${path.join('tests', 'integration', 'test_same.py')} 1`,
        `${path.join('tests', 'pkg', 'test_relative.py')} 1`,
        `${path.join('tests', 'test_broken_import.py')} !error 0`,
        `${path.join('tests', 'test_class_setup.py')} 1`,
        `${path.join('tests', 'test_math_ops.py')} 1`,
        `${path.join('tests', 'unit', 'test_same.py')} 1`,
      ].sort(),
    );
    expect(tree.testCount).toBe(11);
    const broken = tree.byId.get('file:tests/test_broken_import.py')!;
    expect(broken.error).toContain("No module named 'module_that_does_not_exist'");
    expect(tree.byId.get('test:tests/test_math_ops.py::MathTests.test_add')!.line).toBe(6);
  });

  it('never imports a script that only looks like a test by its name', () => {
    expect(fs.existsSync(path.join(root, IMPORTED_MARKER))).toBe(false);
  });

  it('runs a folder: one outcome per test, failure line, subtests, class setup error', async () => {
    const tests = path.join(root, 'tests');
    const events: RunEvent[] = [];
    let output = '';
    for (const plan of planUnittestRun([tree.byId.get('folder:tests')!], [])) {
      const result = await runUnittest(ctx, PYTHON, root, plan, { onEvent: (e) => events.push(e), onOutput: (t) => (output += t) });
      expect([0, 1]).toContain(result.code);
    }
    expect(outcomes(events)).toMatchObject({
      'test_math_ops.MathTests.test_add': 'passed',
      'test_math_ops.MathTests.test_add_wrong': 'failed',
      'test_math_ops.MathTests.test_raises': 'error',
      'test_math_ops.MathTests.test_skipped': 'skipped',
      'test_math_ops.MathTests.test_subtests': 'failed',
      'test_math_ops.MathTests.test_expected_failure': 'xfailed',
      'test_math_ops.MathTests.test_prints': 'passed',
      'pkg.test_relative.Relative.test_value': 'passed',
      'test_same.SameUnit.test_unit': 'passed',
      'test_same.SameIntegration.test_integration': 'passed',
    });
    const wrong = events.find((e): e is ResultEvent => e.t === 'result' && e.id.endsWith('test_add_wrong'))!;
    expect(wrong.line).toBe(11);
    expect(wrong.message).toContain('AssertionError: 4 != 5');
    const sub = events.find((e): e is ResultEvent => e.t === 'result' && e.id.endsWith('test_subtests'))!;
    expect(sub.message).toContain('value=2');
    expect(events.some((e) => e.t === 'fixture-error' && e.description === 'setUpClass (test_class_setup.BrokenSetup)')).toBe(true);
    expect(output).toContain('café ✓ output of a test');
    expect(tree.leavesByResult.has(unittestResultKey(tests, 'test_math_ops.MathTests.test_add'))).toBe(true);
  });

  it('runs one test only, and leaves out excluded ones', async () => {
    const one = planUnittestRun([tree.byId.get('test:tests/test_math_ops.py::MathTests.test_add')!], []);
    const events: RunEvent[] = [];
    await runUnittest(ctx, PYTHON, root, one[0]!, { onEvent: (e) => events.push(e), onOutput: () => undefined });
    expect(outcomes(events)).toEqual({ 'test_math_ops.MathTests.test_add': 'passed' });

    const excluded = planUnittestRun([tree.byId.get('file:tests/test_math_ops.py')!], [tree.byId.get('test:tests/test_math_ops.py::MathTests.test_raises')!]);
    const events2: RunEvent[] = [];
    await runUnittest(ctx, PYTHON, root, excluded[0]!, { onEvent: (e) => events2.push(e), onOutput: () => undefined });
    expect(Object.keys(outcomes(events2))).toHaveLength(6);
    expect(outcomes(events2)['test_math_ops.MathTests.test_raises']).toBeUndefined();
  });

  it('writes nothing in the project', () => {
    expect(listFiles(root)).toEqual(before);
  });
});

let hasPytest = false;
try {
  execFileSync(PYTHON, ['-c', 'import pytest'], { stdio: 'ignore' });
  hasPytest = true;
} catch {
  hasPytest = false;
}

describe.skipIf(!hasPytest)('pytest helpers', () => {
  const root = path.join(base, 'pytest project');
  let before: string[];
  let tree: TestTree;

  beforeAll(async () => {
    writeProject(root, PYTEST_PROJECT);
    before = listFiles(root);
    expect(await pytestInstalled(ctx, PYTHON, root)).toBe(true);
    const { events, result } = await collectPytest(ctx, PYTHON, root);
    expect(result.code).toBe(2); // collection error: "Interrupted", items still reported
    tree = new TestTree(buildPytestTree(root, events));
  });
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  it('collects what the project collects: testpaths, its own deselection, collection errors', () => {
    expect([...tree.leavesByResult.keys()].sort()).toEqual(
      [
        'tests/sub/test_nested.py::test_nested',
        'tests/test_basic.py::TestGroup::test_error_in_fixture',
        'tests/test_basic.py::TestGroup::test_in_class',
        'tests/test_basic.py::test_fails',
        'tests/test_basic.py::test_param[1]',
        'tests/test_basic.py::test_param[2]',
        'tests/test_basic.py::test_param[three [x]]',
        'tests/test_basic.py::test_passes',
        'tests/test_basic.py::test_skipped',
        'tests/test_basic.py::test_xfail',
      ].sort(),
    );
    expect(tree.byId.get('file:tests/test_collect_error.py')!.error).toContain('module_that_does_not_exist');
    expect(tree.byId.get('pytest:tests/test_basic.py::test_param')!.kind).toBe('function');
    expect(tree.byId.get('pytest:tests/test_basic.py::test_param[three [x]]')!.label).toBe('[three [x]]');
  });

  it('runs a file: outcomes, failure line, fixture error', async () => {
    const events: RunEvent[] = [];
    let output = '';
    const plan = planPytestRun([tree.byId.get('file:tests/test_basic.py')!], []);
    const result = await runPytest(ctx, PYTHON, root, plan, { onEvent: (e) => events.push(e), onOutput: (t) => (output += t) });
    expect(result.code).toBe(1);
    expect(outcomes(events)).toEqual({
      'tests/test_basic.py::test_passes': 'passed',
      'tests/test_basic.py::test_fails': 'failed',
      'tests/test_basic.py::test_param[1]': 'passed',
      'tests/test_basic.py::test_param[2]': 'failed',
      'tests/test_basic.py::test_param[three [x]]': 'passed',
      'tests/test_basic.py::test_skipped': 'skipped',
      'tests/test_basic.py::test_xfail': 'xfailed',
      'tests/test_basic.py::TestGroup::test_in_class': 'passed',
      'tests/test_basic.py::TestGroup::test_error_in_fixture': 'error',
    });
    const fails = events.find((e): e is ResultEvent => e.t === 'result' && e.id === 'tests/test_basic.py::test_fails')!;
    expect(fails.line).toBe(10);
    expect(fails.message).toContain('assert 3 == 4');
    expect(output).toContain('Fixture batch: free text line written by the project');
  });

  it('runs single parametrized cases and leaves out excluded ones', async () => {
    const events: RunEvent[] = [];
    const plan = planPytestRun([tree.byId.get('pytest:tests/test_basic.py::test_param')!], [tree.byId.get('pytest:tests/test_basic.py::test_param[2]')!]);
    await runPytest(ctx, PYTHON, root, plan, { onEvent: (e) => events.push(e), onOutput: () => undefined });
    expect(outcomes(events)).toEqual({ 'tests/test_basic.py::test_param[1]': 'passed', 'tests/test_basic.py::test_param[three [x]]': 'passed' });
  });

  it('runs a selection too long for a command line through the plugin', async () => {
    const events: RunEvent[] = [];
    const files = [path.join('tests', 'sub', 'test_nested.py'), path.join('tests', 'test_basic.py')];
    const plan = { args: files, include: ['tests/sub/test_nested.py::test_nested', 'tests/test_basic.py::test_passes'], exclude: [] };
    await runPytest(ctx, PYTHON, root, plan, { onEvent: (e) => events.push(e), onOutput: () => undefined });
    expect(outcomes(events)).toEqual({ 'tests/sub/test_nested.py::test_nested': 'passed', 'tests/test_basic.py::test_passes': 'passed' });
  });

  it('stops a run when asked', async () => {
    const abort = new AbortController();
    const started = Date.now();
    const slowRoot = writeProject(path.join(base, 'slow project'), {
      'pytest.ini': '[pytest]\n',
      'test_slow.py': 'import time\n\ndef test_sleep():\n    time.sleep(60)\n',
    });
    setTimeout(() => abort.abort(), 1500);
    const result = await runPytest(ctx, PYTHON, slowRoot, { args: [], exclude: [] }, { onEvent: () => undefined, onOutput: () => undefined }, abort.signal);
    expect(result.cancelled).toBe(true);
    expect(Date.now() - started).toBeLessThan(20000);
  });

  it('writes nothing in the project but its caches', () => {
    expect(listFiles(root)).toEqual(before);
  });
});
