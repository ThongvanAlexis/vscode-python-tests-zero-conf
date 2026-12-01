import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PytestDiscoveryEvent, UnittestDiscoveryEvent } from '../../src/core/protocol';
import { fixtureErrorTarget, MAX_ARGS_LENGTH, nodeidWithin, planPytestRun, planUnittestRun } from '../../src/core/runPlan';
import { buildPytestTree, buildUnittestTree, type TestNode, TestTree } from '../../src/core/testTree';

const root = path.resolve('/work/my project');
const p = (...parts: string[]): string => path.join(root, ...parts);

function shape(node: TestNode, depth = 0): string[] {
  const line = `${'  '.repeat(depth)}${node.kind} ${node.label}${node.line !== undefined ? ` :${node.line}` : ''}${node.error ? ' !error' : ''}`;
  return [line, ...node.children.flatMap((c) => shape(c, depth + 1))];
}

const pytestEvents: PytestDiscoveryEvent[] = [
  { t: 'test', id: 'tests/test_a.py::test_one', name: 'test_one', file: p('tests', 'test_a.py'), line: 3, parents: [] },
  {
    t: 'test',
    id: 'tests/test_a.py::TestK::test_two[1]',
    name: 'test_two[1]',
    file: p('tests', 'test_a.py'),
    line: 9,
    parents: [
      { id: 'tests/test_a.py::TestK', name: 'TestK', kind: 'class', line: 7 },
      { id: 'tests/test_a.py::TestK::test_two', name: 'test_two', kind: 'function', line: 9 },
    ],
  },
  {
    t: 'test',
    id: 'tests/test_a.py::TestK::test_two[a::b]',
    name: 'test_two[a::b]',
    file: p('tests', 'test_a.py'),
    line: 9,
    parents: [
      { id: 'tests/test_a.py::TestK', name: 'TestK', kind: 'class', line: 7 },
      { id: 'tests/test_a.py::TestK::test_two', name: 'test_two', kind: 'function', line: 9 },
    ],
  },
  { t: 'test', id: 'tools/design-export/test_kit.py::test_k', name: 'test_k', file: p('tools', 'design-export', 'test_kit.py'), line: 0, parents: [] },
  { t: 'error', id: 'tests/test_broken.py', file: p('tests', 'test_broken.py'), message: 'ImportError: nope' },
  { t: 'error', id: '', file: null, message: 'conftest exploded' },
  { t: 'collected', count: 4, rootdir: root },
];

describe('pytest tree', () => {
  const tree = new TestTree(buildPytestTree(root, pytestEvents));

  it('folders, files, classes, parametrized functions', () => {
    expect(shape(tree.root)).toEqual([
      'root my project',
      '  folder tests',
      '    file test_a.py',
      '      test test_one :3',
      '      class TestK :7',
      '        function test_two :9',
      '          test [1] :9',
      '          test [a::b] :9',
      '    file test_broken.py !error',
      '  folder tools/design-export',
      '    file test_kit.py',
      '      test test_k :0',
      '  error pytest !error',
    ]);
    expect(tree.testCount).toBe(4);
  });

  it('every node knows its pytest argument', () => {
    const arg = (id: string): string => tree.byId.get(id)!.pytest!.arg;
    expect(arg('folder:tests')).toBe('tests');
    expect(arg('file:tests/test_a.py')).toBe(path.join('tests', 'test_a.py'));
    expect(arg('pytest:tests/test_a.py::TestK::test_two[a::b]')).toBe(`${path.join('tests', 'test_a.py')}::TestK::test_two[a::b]`);
    expect(tree.leavesByResult.get('tests/test_a.py::TestK::test_two[1]')).toHaveLength(1);
  });

  it('broken files are found under a folder', () => {
    expect(tree.errorsUnder([tree.byId.get('folder:tests')!]).map((n) => n.id)).toEqual(['file:tests/test_broken.py']);
    expect(tree.errorsUnder([tree.root]).map((n) => n.id)).toEqual(['file:tests/test_broken.py', 'error:']);
  });

  it('a pytest that stopped before collecting still gives a root', () => {
    expect(shape(buildPytestTree(root, []))).toEqual(['root my project']);
  });
});

describe('pytest run plan', () => {
  const tree = new TestTree(buildPytestTree(root, pytestEvents));
  const node = (id: string): TestNode => tree.byId.get(id)!;

  it('the whole project: no argument, pytest reads testpaths', () => {
    expect(planPytestRun([tree.root], [])).toEqual({ args: [], exclude: [] });
  });
  it('keeps the outermost nodes only', () => {
    const plan = planPytestRun([node('pytest:tests/test_a.py::TestK::test_two[1]'), node('file:tests/test_a.py'), node('folder:tools/design-export')], []);
    expect(plan.args).toEqual([path.join('tests', 'test_a.py'), path.join('tools', 'design-export')]);
  });
  it('excluded nodes go to the plugin', () => {
    const plan = planPytestRun([node('folder:tests')], [node('pytest:tests/test_a.py::TestK')]);
    expect(plan).toEqual({ args: ['tests'], exclude: ['tests/test_a.py::TestK'] });
  });
  it('too many arguments: the selection goes through the plugin', () => {
    const many = Array.from({ length: 2000 }, (_, i): TestNode => ({
      id: `pytest:t/test_${i}.py::test_with_a_long_name_${i}`,
      label: '',
      kind: 'test',
      path: '',
      children: [],
      pytest: { nodeid: `t/test_${i}.py::test_with_a_long_name_${i}`, arg: `t/test_${i}.py::test_with_a_long_name_${i}` },
    }));
    const plan = planPytestRun(many, []);
    expect(many.reduce((s, n) => s + n.pytest!.arg.length, 0)).toBeGreaterThan(MAX_ARGS_LENGTH);
    expect(plan.args).toEqual([]);
    expect(plan.include).toHaveLength(2000);
  });
  it('too many arguments in a few files: the files, and the selection through the plugin', () => {
    const many = Array.from({ length: 2000 }, (_, i): TestNode => ({
      id: `pytest:t/test_${i % 3}.py::test_with_a_long_name_${i}`,
      label: '',
      kind: 'test',
      path: '',
      children: [],
      pytest: { nodeid: `t/test_${i % 3}.py::test_with_a_long_name_${i}`, arg: `t/test_${i % 3}.py::test_with_a_long_name_${i}` },
    }));
    const plan = planPytestRun(many, []);
    expect(plan.args).toEqual(['t/test_0.py', 't/test_1.py', 't/test_2.py']);
    expect(plan.include).toHaveLength(2000);
  });
  it('node id containment', () => {
    expect(nodeidWithin('tests/a.py::T::f[1]', 'tests/a.py::T::f')).toBe(true);
    expect(nodeidWithin('tests/a.py::T::f', 'tests')).toBe(true);
    expect(nodeidWithin('tests2/a.py', 'tests')).toBe(false);
    expect(nodeidWithin('tests/a.py::T::f2', 'tests/a.py::T::f')).toBe(false);
  });
});

describe('unittest tree and run plan', () => {
  const testsRoot = p('tests');
  const unitRoot = p('tests', 'unit');
  const events = (module: string, cls: string, methods: string[]): UnittestDiscoveryEvent[] =>
    methods.map((m, i) => ({ t: 'test', id: `${module}.${cls}.${m}`, module, class: cls, method: m, line: 10 + i, classLine: 5 }));
  const tree = new TestTree(
    buildUnittestTree(root, [
      {
        importRoot: testsRoot,
        modules: new Map([
          ['test_a', p('tests', 'test_a.py')],
          ['func.test_b', p('tests', 'func', 'test_b.py')],
          ['test_bad', p('tests', 'test_bad.py')],
        ]),
        events: [
          ...events('test_a', 'A', ['test_1', 'test_2']),
          ...events('func.test_b', 'B', ['test_3']),
          { t: 'error', module: 'test_bad', message: 'ModuleNotFoundError: x' },
          { t: 'collected', count: 3 },
        ],
      },
      { importRoot: unitRoot, modules: new Map([['test_a', p('tests', 'unit', 'test_a.py')]]), events: events('test_a', 'A', ['test_1']) },
      { importRoot: p('other'), modules: new Map([['test_c', p('other', 'test_c.py')]]), events: [], failure: 'Python crashed' },
    ]),
  );

  it('one node per file, errors kept, lines 0-based', () => {
    expect(shape(tree.root)).toEqual([
      'root my project',
      '  folder tests',
      '    file test_a.py',
      '      class A :4',
      '        test test_1 :9',
      '        test test_2 :10',
      '    folder func',
      '      file test_b.py',
      '        class B :4',
      '          test test_3 :9',
      '    file test_bad.py !error',
      '    folder unit',
      '      file test_a.py',
      '        class A :4',
      '          test test_1 :9',
      '  folder other',
      '    file test_c.py !error',
    ]);
  });

  it('the same module name in two import roots stays apart', () => {
    expect(tree.leavesByResult.get(`${testsRoot}|test_a.A.test_1`)).toHaveLength(1);
    expect(tree.leavesByResult.get(`${unitRoot}|test_a.A.test_1`)).toHaveLength(1);
  });

  it('one plan per import root, outermost names only', () => {
    const node = (id: string): TestNode => tree.byId.get(id)!;
    expect(planUnittestRun([node('folder:tests')], [node('class:tests/func/test_b.py::B')])).toEqual([
      { importRoot: testsRoot, names: ['test_a', 'func.test_b', 'test_bad'], exclude: ['func.test_b.B'] },
      { importRoot: unitRoot, names: ['test_a'], exclude: [] },
    ]);
    expect(planUnittestRun([node('test:tests/test_a.py::A.test_1'), node('file:tests/test_a.py')], [])).toEqual([
      { importRoot: testsRoot, names: ['test_a'], exclude: [] },
    ]);
  });

  it('reads the target of a class or module fixture error', () => {
    expect(fixtureErrorTarget('setUpClass (test_a.A)')).toBe('test_a.A');
    expect(fixtureErrorTarget('setUpModule (func.test_b)')).toBe('func.test_b');
    expect(fixtureErrorTarget('weird')).toBeUndefined();
  });
});
