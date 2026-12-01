import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decideFramework, type FolderFacts, needsPytestProbe } from '../../src/core/framework';
import { groupByImportRoot, importTarget } from '../../src/core/importRoots';
import { JsonLinesDecoder } from '../../src/core/jsonLines';
import { hasPytestSection, isTestFileName, looksLikeUnittest, scanProject } from '../../src/core/projectScan';
import { chooseInterpreter, findRootVenvs, venvExecutable } from '../../src/python/interpreter';
import { writeProject } from '../fixture/projects';

describe('test file names', () => {
  it.each([
    ['test_x.py', true],
    ['tests.py', true],
    ['x_test.py', true],
    ['testing_utils.py', true],
    ['conftest.py', false],
    ['my_test_helpers.py', false],
    ['test_x.pyc', false],
    ['test.v2.py', false],
  ])('%s → %s', (name, expected) => expect(isTestFileName(name)).toBe(expected));
});

describe('pytest sections', () => {
  it('finds the sections pytest reads, and only those', () => {
    expect(hasPytestSection('pyproject.toml', '[project]\nname="x"\n\n[tool.pytest.ini_options]\ntestpaths=["t"]')).toBe(true);
    expect(hasPytestSection('pyproject.toml', '[tool.pytest]\nminversion = "9.0"')).toBe(true);
    expect(hasPytestSection('pyproject.toml', '[tool.ruff]\n# [tool.pytest.ini_options] in a comment\n')).toBe(false);
    expect(hasPytestSection('pyproject.toml', '[tool.pytest-cov]')).toBe(false);
    expect(hasPytestSection('setup.cfg', '[metadata]\n[tool:pytest]\naddopts=-q')).toBe(true);
    expect(hasPytestSection('setup.cfg', '[flake8]')).toBe(false);
    expect(hasPytestSection('tox.ini', '[tox]\n[pytest]\n')).toBe(true);
    expect(hasPytestSection('tox.ini', '[testenv]\ncommands = pytest')).toBe(false);
    expect(hasPytestSection('pytest.ini', '')).toBe(true);
  });
});

describe('unittest files', () => {
  it('keeps files with TestCase classes', () => {
    expect(looksLikeUnittest('import unittest\n\nclass A(unittest.TestCase):\n    pass')).toBe(true);
    expect(looksLikeUnittest('from django.test import TestCase\nclass A(TestCase): pass')).toBe(true);
    expect(looksLikeUnittest('class A(unittest.IsolatedAsyncioTestCase):\n  pass')).toBe(true);
    expect(looksLikeUnittest('import unittest\nfrom base import Base\nclass A(Base):\n  pass')).toBe(true);
  });
  it('leaves out scripts and pytest-style files', () => {
    expect(looksLikeUnittest('import requests\nrequests.get("https://example.com")\n')).toBe(false);
    expect(looksLikeUnittest('def test_x():\n    assert True\n')).toBe(false);
    expect(looksLikeUnittest('# uses unittest one day\nprint(1)\n')).toBe(false);
  });
});

describe('import roots', () => {
  const root = path.resolve('/project');
  const packages = new Set([path.join(root, 'tests', 'func'), path.join(root, 'src', 'pkg'), path.join(root, 'src', 'pkg', 'sub')]);
  const isPackage = (dir: string): boolean => packages.has(dir);

  it('a folder without __init__.py is its own import root', () => {
    expect(importTarget(path.join(root, 'tests', 'test_a.py'), isPackage)).toEqual({ importRoot: path.join(root, 'tests'), module: 'test_a' });
    expect(importTarget(path.join(root, 'tests', 'unit', 'test_a.py'), isPackage)).toEqual({ importRoot: path.join(root, 'tests', 'unit'), module: 'test_a' });
  });
  it('climbs out of packages', () => {
    expect(importTarget(path.join(root, 'tests', 'func', 'test_b.py'), isPackage)).toEqual({ importRoot: path.join(root, 'tests'), module: 'func.test_b' });
    expect(importTarget(path.join(root, 'src', 'pkg', 'sub', 'test_c.py'), isPackage)).toEqual({ importRoot: path.join(root, 'src'), module: 'pkg.sub.test_c' });
  });
  it('groups files by import root', () => {
    const groups = groupByImportRoot(
      [path.join(root, 'tests', 'test_a.py'), path.join(root, 'tests', 'func', 'test_b.py'), path.join(root, 'tests', 'unit', 'test_a.py')],
      isPackage,
    );
    expect([...groups.keys()]).toEqual([path.join(root, 'tests'), path.join(root, 'tests', 'unit')]);
    expect([...groups.get(path.join(root, 'tests'))!.keys()]).toEqual(['test_a', 'func.test_b']);
  });
});

describe('framework choice', () => {
  const base: FolderFacts = {
    pythonExtensionEnabled: false,
    setting: 'auto',
    pytestConfig: undefined,
    conftest: undefined,
    pytestInstalled: undefined,
    unittestFileCount: 0,
    interpreter: 'python',
  };
  it('steps aside when python.testing is enabled for the folder', () => {
    expect(decideFramework({ ...base, pythonExtensionEnabled: true, pytestConfig: 'pyproject.toml', pytestInstalled: true }).framework).toBe('none');
  });
  it('pytest when configured and installed', () => {
    expect(decideFramework({ ...base, pytestConfig: 'pyproject.toml', pytestInstalled: true }).framework).toBe('pytest');
    expect(decideFramework({ ...base, conftest: 'tests/conftest.py', pytestInstalled: true }).framework).toBe('pytest');
  });
  it('configured but missing: says so, falls back to unittest when there are unittest files', () => {
    const missing = decideFramework({ ...base, pytestConfig: 'pytest.ini', pytestInstalled: false });
    expect(missing.framework).toBe('none');
    expect(missing.problem).toContain('pytest is not installed in python');
    const fallback = decideFramework({ ...base, pytestConfig: 'pytest.ini', pytestInstalled: false, unittestFileCount: 2 });
    expect(fallback.framework).toBe('unittest');
    expect(fallback.problem).toContain('pytest.ini');
  });
  it('unittest without pytest configuration, even when pytest is installed', () => {
    expect(decideFramework({ ...base, unittestFileCount: 3 }).framework).toBe('unittest');
    expect(decideFramework({ ...base, unittestFileCount: 3, pytestInstalled: true }).framework).toBe('unittest');
  });
  it('nothing without tests', () => {
    expect(decideFramework(base).framework).toBe('none');
  });
  it('the setting forces a framework', () => {
    expect(decideFramework({ ...base, setting: 'pytest', pytestInstalled: true }).framework).toBe('pytest');
    expect(decideFramework({ ...base, setting: 'pytest', pytestInstalled: false }).problem).toBeDefined();
    expect(decideFramework({ ...base, setting: 'unittest', pytestConfig: 'pytest.ini', pytestInstalled: true }).framework).toBe('unittest');
    expect(decideFramework({ ...base, setting: 'off', unittestFileCount: 3 }).framework).toBe('none');
  });
  it('asks Python about pytest only when it matters', () => {
    expect(needsPytestProbe({ ...base, unittestFileCount: 5 })).toBe(false);
    expect(needsPytestProbe({ ...base, conftest: 'conftest.py' })).toBe(true);
    expect(needsPytestProbe({ ...base, setting: 'unittest', conftest: 'conftest.py' })).toBe(false);
  });
});

describe('interpreter', () => {
  const folder = path.resolve('/work/gem site');
  const at = (name: string): string => path.join(folder, name);
  const exe = (name: string): string => venvExecutable(at(name));
  const global = path.resolve('/py/python.exe');
  const files =
    (...paths: string[]) =>
    (p: string): boolean =>
      paths.includes(p);

  it("the folder's only venv, whatever its name, over a global selection", () => {
    expect(chooseInterpreter(global, [at('env-3.12')], files(global, exe('env-3.12')))).toEqual({
      executable: exe('env-3.12'),
      source: 'venv',
      setAside: global,
    });
    expect(chooseInterpreter(undefined, [at('.venv')], files(exe('.venv')))).toEqual({ executable: exe('.venv'), source: 'venv' });
  });
  it('several venvs: the selected one, else .venv, else venv, else the first', () => {
    const all = [at('.venv'), at('.venv-probe'), at('.venv_old')];
    const exist = files(...all.map((v) => venvExecutable(v)));
    expect(chooseInterpreter(exe('.venv-probe'), all, exist).executable).toBe(exe('.venv-probe'));
    expect(chooseInterpreter(global, all, (p) => p === global || exist(p)).executable).toBe(exe('.venv'));
    expect(chooseInterpreter(undefined, [at('a'), at('venv')], files(exe('a'), exe('venv'))).executable).toBe(exe('venv'));
    expect(chooseInterpreter(undefined, [at('b'), at('c')], files(exe('b'), exe('c'))).executable).toBe(exe('b'));
  });
  it('a dead selection is named, the root venv used', () => {
    const dead = path.resolve('/old/gem site/venv/Scripts/python.exe');
    expect(chooseInterpreter(dead, [at('.venv')], files(exe('.venv')))).toEqual({ executable: exe('.venv'), source: 'venv', deadSelection: dead });
  });
  it('without a root venv: the selection, else python on the PATH', () => {
    expect(chooseInterpreter(global, [], files(global))).toEqual({ executable: global, source: 'python-extension' });
    expect(chooseInterpreter(undefined, [], () => false)).toEqual({ executable: 'python', source: 'path' });
    expect(chooseInterpreter('/gone/python', [], () => false)).toEqual({ executable: 'python', source: 'path', deadSelection: '/gone/python' });
  });
  it('a venv folder without its executable is skipped', () => {
    expect(chooseInterpreter(global, [at('broken')], files(global)).executable).toBe(global);
  });
  it('finds the executable inside an environment folder', () => {
    const env = path.resolve('/envs/x');
    const inside = venvExecutable(env, 'win32');
    expect(chooseInterpreter(env, [], (p) => p === inside, 'win32').executable).toBe(inside);
    expect(venvExecutable(env, 'linux')).toBe(path.join(env, 'bin', 'python'));
  });
  it('finds the venvs at the root of a real folder', () => {
    const root = writeProject(path.join(os.tmpdir(), 'ptzc unit venvs'), {
      'my env/pyvenv.cfg': '',
      '.hidden env/pyvenv.cfg': '',
      'src/pyvenv.txt': '',
      'deep/inner/pyvenv.cfg': '',
    });
    expect(findRootVenvs(root)).toEqual([path.join(root, '.hidden env'), path.join(root, 'my env')]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('JSON lines', () => {
  it('waits for the end of a line, even inside a UTF-8 character', () => {
    const decoder = new JsonLinesDecoder<{ s: string }>();
    const bytes = Buffer.from('{"s": "café"}\n{"s": "✓"}\n{"s": "end"}', 'utf8');
    const cut = bytes.indexOf(0xa9); // second byte of é
    expect(decoder.push(bytes.subarray(0, cut))).toEqual([]);
    expect(decoder.push(bytes.subarray(cut, cut + 6))).toEqual([{ s: 'café' }]);
    expect(decoder.push(bytes.subarray(cut + 6))).toEqual([{ s: '✓' }]);
    expect(decoder.end()).toEqual([{ s: 'end' }]);
  });
  it('skips lines that are not JSON', () => {
    expect(new JsonLinesDecoder().push('noise\n{"a":1}\n')).toEqual([{ a: 1 }]);
  });
});

describe('project scan', () => {
  let root: string;
  beforeAll(() => {
    root = writeProject(path.join(os.tmpdir(), 'ptzc unit scan'), {
      'tests/test_a.py': '',
      'tests/deep/er/b_test.py': '',
      'tests/conftest.py': '',
      'pkg/helpers.py': '',
      '.venv/pyvenv.cfg': '',
      '.venv/Lib/site-packages/x/test_inside_venv.py': '',
      'env2/pyvenv.cfg': 'home = x',
      'env2/Lib/test_inside_env.py': '',
      'node_modules/a/test_node.py': '',
      'build/lib/test_built.py': '',
      'dist/test_dist.py': '',
      '.hidden/test_hidden.py': '',
      '__pycache__/test_cached.py': '',
      'setup.cfg': '[tool:pytest]\n',
    });
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('finds test files and conftest.py, never inside environments, hidden or build folders', async () => {
    const scan = await scanProject(root);
    expect(scan.testFiles.map((f) => path.relative(root, f))).toEqual([
      path.join('tests', 'test_a.py'),
      path.join('tests', 'deep', 'er', 'b_test.py'),
    ]);
    expect(scan.conftest).toBe(path.join(root, 'tests', 'conftest.py'));
    expect(scan.pytestConfig).toBe('setup.cfg');
    expect(scan.venvs).toEqual([path.join(root, 'env2')]);
  });
});
