/**
 * Runs inside a real VS Code (see runTest.ts). PTZC_MODE=fixture: the fixture workspace built by
 * runTest.ts. PTZC_MODE=acceptance: the acceptance checks on real projects.
 */
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { PythonTestsApi } from '../../src/extension';
import { venvExecutable } from '../../src/python/interpreter';
import type { Project } from '../../src/vscode/project';
import type { PythonTests } from '../../src/vscode/pythonTests';
import { IMPORTED_MARKER, PYTEST_PROJECT, UNITTEST_PROJECT } from '../fixture/projects';
import { Cdp } from './cdp';

type Check = [name: string, body: () => Promise<void>];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 30000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** What a test run reported, item by item. */
interface Recorded {
  readonly states: Map<vscode.TestItem, string>;
  readonly messages: Map<vscode.TestItem, vscode.TestMessage[]>;
  output: string;
  ended: boolean;
}

const RECORDED_CALLS = new Set(['enqueued', 'started', 'passed', 'failed', 'errored', 'skipped']);

/** Wraps createTestRun so every run's calls are recorded. */
function recordRuns(tests: PythonTests): Recorded[] {
  const runs: Recorded[] = [];
  const controller = tests.controller;
  const original = controller.createTestRun.bind(controller);
  controller.createTestRun = (request, name, persist) => {
    const run = original(request, name, persist);
    const rec: Recorded = { states: new Map(), messages: new Map(), output: '', ended: false };
    runs.push(rec);
    return new Proxy(run, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const name = String(prop);
          if (RECORDED_CALLS.has(name)) {
            const item = args[0] as vscode.TestItem;
            rec.states.set(item, name);
            if (name === 'failed' || name === 'errored') rec.messages.set(item, args[1] as vscode.TestMessage[]);
          } else if (name === 'appendOutput') {
            rec.output += String(args[0]);
          } else if (name === 'end') {
            rec.ended = true;
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  };
  return runs;
}

function children(item: vscode.TestItem): vscode.TestItem[] {
  const out: vscode.TestItem[] = [];
  item.children.forEach((child) => out.push(child));
  return out;
}

function leaves(item: vscode.TestItem): vscode.TestItem[] {
  const kids = children(item);
  return kids.length === 0 ? [item] : kids.flatMap(leaves);
}

function allItems(item: vscode.TestItem): vscode.TestItem[] {
  return [item, ...children(item).flatMap(allItems)];
}

/** The item reached by following labels from `item` (folder labels may be merged: `a/b`). */
function find(item: vscode.TestItem, ...labels: string[]): vscode.TestItem {
  let current = item;
  for (const label of labels) {
    const next = children(current).find((c) => c.label === label);
    assert.ok(next, `no "${label}" under "${current.label}" (has: ${children(current).map((c) => c.label).join(', ')})`);
    current = next;
  }
  return current;
}

function finalStates(rec: Recorded, items: readonly vscode.TestItem[]): string[] {
  return items.map((item) => `${item.label}=${rec.states.get(item) ?? 'none'}`);
}

/** Files of a folder, caches and virtual environments left out. */
function listFiles(dir: string, skip: readonly string[] = []): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (['__pycache__', '.pytest_cache', '.venv', ...skip].includes(entry.name)) continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

// The explorer draws context menus inside a shadow root.
const READ_MENU = `(() => {
  const roots = [document];
  const walk = (root) => { for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } };
  walk(document);
  return roots.flatMap((root) => [...root.querySelectorAll('.monaco-menu .action-item .action-label')])
    .map((a) => { const r = a.getBoundingClientRect(); return { label: a.textContent.trim(), x: r.left + r.width / 2, y: r.top + r.height / 2, visible: r.width > 0 }; })
    .filter((a) => a.visible);
})()`;

const SELECTED_ROW = `(() => {
  const row = document.querySelector('.explorer-folders-view .monaco-list-row.selected');
  if (!row) return null;
  const r = row.getBoundingClientRect();
  return { label: row.innerText.trim(), x: r.left + 60, y: r.top + r.height / 2 };
})()`;

interface Env {
  readonly api: PythonTestsApi;
  readonly tests: PythonTests;
  readonly runs: Recorded[];
  readonly cdp: Cdp;
  readonly shot: (name: string) => Promise<void>;
}

function project(env: Env, name: string): Project | undefined {
  return [...env.tests.projects.values()].find((p) => p.folder.name === name);
}

function rootOf(env: Env, name: string): vscode.TestItem | undefined {
  const p = project(env, name);
  return p ? env.tests.controller.items.get(p.folder.uri.toString()) : undefined;
}

async function runItems(env: Env, items: readonly vscode.TestItem[]): Promise<Recorded> {
  const before = env.runs.length;
  const cancel = new vscode.CancellationTokenSource();
  await env.tests.runHandler(new vscode.TestRunRequest(items, undefined, env.tests.runProfile), cancel.token);
  cancel.dispose();
  assert.equal(env.runs.length, before + 1, 'one run expected');
  return env.runs[before]!;
}

/** Right-clicks a file or folder in the explorer and returns the labels of the menu. */
async function explorerMenu(env: Env, uri: vscode.Uri): Promise<{ label: string; x: number; y: number }[]> {
  await vscode.commands.executeCommand('revealInExplorer', uri);
  await sleep(600);
  const row = await waitFor('selected explorer row', () => env.cdp.evaluate<{ label: string; x: number; y: number } | null>(SELECTED_ROW).then((r) => r ?? undefined), 10000);
  assert.equal(row.label, path.basename(uri.fsPath));
  await env.cdp.click(row, 1, 'right');
  return waitFor('context menu', async () => {
    const items = await env.cdp.evaluate<{ label: string; x: number; y: number }[]>(READ_MENU);
    return items.length > 0 ? items : undefined;
  }, 10000);
}

async function closeMenu(env: Env): Promise<void> {
  await env.cdp.key('Escape');
  await sleep(300);
}

/** The Python extension's API, when it is installed in the test profile. */
async function pythonApi(): Promise<
  | { environments: { updateActiveEnvironmentPath(p: string, resource?: vscode.Uri): Promise<void>; getActiveEnvironmentPath(r?: vscode.Uri): { path: string } } }
  | undefined
> {
  const extension = vscode.extensions.getExtension('ms-python.python');
  if (!extension) return undefined;
  return (extension.isActive ? extension.exports : await extension.activate()) as never;
}

/** Selects a missing interpreter for a folder through the Python extension, like a project moved after its venv was selected. */
async function selectDeadInterpreter(folder: vscode.WorkspaceFolder, dead: string): Promise<boolean> {
  const api = await pythonApi();
  if (!api) return false;
  await api.environments.updateActiveEnvironmentPath(dead, folder.uri);
  await sleep(500);
  const now = api.environments.getActiveEnvironmentPath(folder.uri).path;
  console.log(`       Python extension now has ${now} for ${folder.name}`);
  return path.relative(now, dead) === '';
}

function fixtureChecks(env: Env): Check[] {
  const folderPath = (name: string): string => project(env, name)!.root;
  return [
    [
      'each folder gets the framework its files call for, and folders handled elsewhere are left alone',
      async () => {
        await env.tests.idle();
        assert.equal(rootOf(env, 'pytest project')?.description, 'pytest');
        assert.equal(rootOf(env, 'unittest project')?.description, 'unittest');
        assert.equal(rootOf(env, 'moved project')?.description, 'unittest');
        assert.equal(rootOf(env, 'python extension project'), undefined, 'python.testing.pytestEnabled is set there');
        assert.equal(rootOf(env, 'no tests'), undefined);
        await vscode.commands.executeCommand('workbench.view.testing.focus');
        await sleep(1500);
        await env.shot('01-testing-view');
      },
    ],
    [
      "pytest: the project's own collection (testpaths, its deselection), collection errors shown",
      async () => {
        const root = rootOf(env, 'pytest project')!;
        const ids = leaves(root).filter((l) => !l.error).map((l) => l.id);
        assert.equal(ids.length, 10, ids.join('\n'));
        assert.ok(!allItems(root).some((i) => i.uri?.fsPath.includes('.hidden')), '.hidden/test_outside.py is outside testpaths');
        assert.ok(!ids.some((id) => id.includes('test_slow')), 'test_slow is deselected by the conftest');
        const broken = find(root, 'tests', 'test_collect_error.py');
        assert.ok(broken.error && String((broken.error as vscode.MarkdownString).value).includes('module_that_does_not_exist'));
        const fails = find(root, 'tests', 'test_basic.py', 'test_fails');
        assert.equal(fails.range?.start.line, 7);
      },
    ],
    [
      'unittest: tests/ without __init__.py, sub-folders, packages, broken imports shown, scripts never imported',
      async () => {
        const root = rootOf(env, 'unittest project')!;
        assert.equal(leaves(root).filter((l) => !l.error).length, 11);
        const broken = find(root, 'tests', 'test_broken_import.py');
        assert.ok(broken.error && String((broken.error as vscode.MarkdownString).value).includes('module_that_does_not_exist'));
        find(root, 'tests', 'unit', 'test_same.py', 'SameUnit', 'test_unit');
        find(root, 'tests', 'integration', 'test_same.py', 'SameIntegration', 'test_integration');
        find(root, 'tests', 'pkg', 'test_relative.py', 'Relative', 'test_value');
        assert.equal(fs.existsSync(path.join(folderPath('unittest project'), IMPORTED_MARKER)), false);
      },
    ],
    [
      'unittest: run a test, a class, a file, a folder, the whole project',
      async () => {
        const root = rootOf(env, 'unittest project')!;
        const math = find(root, 'tests', 'test_math_ops.py', 'MathTests');
        const one = await runItems(env, [find(math, 'test_add')]);
        assert.deepEqual(finalStates(one, leaves(math)).filter((s) => !s.endsWith('none')), ['test_add=passed']);

        const cls = await runItems(env, [math]);
        // unittest lists the methods of a class in alphabetical order.
        assert.deepEqual(finalStates(cls, leaves(math)), [
          'test_add=passed',
          'test_add_wrong=failed',
          'test_expected_failure=skipped',
          'test_prints=passed',
          'test_raises=errored',
          'test_skipped=skipped',
          'test_subtests=failed',
        ]);
        const message = cls.messages.get(find(math, 'test_add_wrong'))![0]!;
        assert.equal(message.location?.range.start.line, 10);
        assert.ok(String(message.message).includes('AssertionError: 4 != 5'));
        assert.ok(cls.output.includes('caf\u00e9 \u2713 output of a test'), 'test output in the run');
        assert.ok(!/[^\r]\n/.test(cls.output), 'line ends are \\r\\n');

        const file = await runItems(env, [find(root, 'tests', 'test_class_setup.py')]);
        const never = find(root, 'tests', 'test_class_setup.py', 'BrokenSetup', 'test_never_runs');
        assert.equal(file.states.get(never), 'errored');
        assert.ok(String(file.messages.get(never)![0]!.message).includes('setUpClass failed'));

        const folder = await runItems(env, [find(root, 'tests', 'unit')]);
        assert.deepEqual(finalStates(folder, leaves(find(root, 'tests', 'unit'))), ['test_unit=passed']);

        const all = await runItems(env, [root]);
        const states = leaves(root).filter((l) => !l.error).map((l) => all.states.get(l));
        assert.equal(states.filter((s) => s !== undefined && s !== 'enqueued' && s !== 'started').length, 11);
      },
    ],
    [
      'pytest: run a file, the cases of a parametrized test, a class, the whole project',
      async () => {
        const root = rootOf(env, 'pytest project')!;
        const basic = find(root, 'tests', 'test_basic.py');
        const file = await runItems(env, [basic]);
        assert.deepEqual(finalStates(file, leaves(basic)), [
          'test_passes=passed',
          'test_fails=failed',
          '[1]=passed',
          '[2]=failed',
          '[three [x]]=passed',
          'test_skipped=skipped',
          'test_xfail=skipped',
          'test_in_class=passed',
          'test_error_in_fixture=errored',
        ]);
        const fails = file.messages.get(find(basic, 'test_fails'))![0]!;
        assert.equal(fails.location?.range.start.line, 9);
        assert.ok(String(fails.message).includes('assert 3 == 4'));
        assert.ok(file.output.includes('Fixture batch: free text line written by the project'));

        const param = find(basic, 'test_param');
        const cases = await runItems(env, [param]);
        assert.deepEqual(finalStates(cases, leaves(param)), ['[1]=passed', '[2]=failed', '[three [x]]=passed']);

        const cls = await runItems(env, [find(basic, 'TestGroup')]);
        assert.deepEqual(finalStates(cls, leaves(find(basic, 'TestGroup'))), ['test_in_class=passed', 'test_error_in_fixture=errored']);

        // The file that does not import is an error of the run; every other test still runs.
        const all = await runItems(env, [root]);
        assert.equal(all.states.get(find(root, 'tests', 'sub', 'test_nested.py', 'test_nested')), 'passed');
        assert.equal(leaves(root).filter((l) => !l.error && ['passed', 'failed', 'errored', 'skipped'].includes(all.states.get(l) ?? '')).length, 10);
        assert.equal(all.states.get(find(root, 'tests', 'test_collect_error.py')), 'errored');
      },
    ],
    [
      "the explorer's Run Tests (VS Code's own entry) runs a folder or a file of tests",
      async () => {
        const root = folderPath('unittest project');
        const choose = async (target: string): Promise<Recorded | undefined> => {
          const menu = await explorerMenu(env, vscode.Uri.file(target));
          const entries = menu.filter((i) => i.label === 'Run Tests');
          assert.equal(entries.length, 1, `one Run Tests entry expected: ${menu.map((i) => i.label).join(', ')}`);
          const before = env.runs.length;
          await env.cdp.move(entries[0]!);
          await sleep(200);
          await env.cdp.key('Enter');
          try {
            return await waitFor('run from the explorer', () => env.runs[before]?.ended && env.runs[before], 8000);
          } catch {
            return undefined;
          }
        };
        const folderRun = await choose(path.join(root, 'tests', 'unit'));
        const unit = find(rootOf(env, 'unittest project')!, 'tests', 'unit');
        assert.deepEqual(folderRun && finalStates(folderRun, leaves(unit)), ['test_unit=passed']);
        await env.shot('02-after-explorer-run');
        const fileRun = await choose(path.join(root, 'tests', 'test_math_ops.py'));
        const math = find(rootOf(env, 'unittest project')!, 'tests', 'test_math_ops.py');
        assert.equal(leaves(math).filter((l) => ['passed', 'failed', 'errored', 'skipped'].includes(fileRun?.states.get(l) ?? '')).length, 7);
        assert.equal(await choose(path.join(root, 'app')), undefined, 'app/ has no tests: no run');
        await env.cdp.key('Escape');
      },
    ],
    [
      'Debug: a breakpoint in a test stops the debugger, then the result is reported',
      async () => {
        if (!env.tests.debugProfile) {
          console.log('       (the Python Debugger extension is missing: Debug not offered, not checked)');
          return;
        }
        const root = rootOf(env, 'pytest project')!;
        const test = find(root, 'tests', 'test_basic.py', 'test_passes');
        const breakpoint = new vscode.SourceBreakpoint(new vscode.Location(test.uri!, new vscode.Position(test.range!.start.line + 1, 0)));
        vscode.debug.addBreakpoints([breakpoint]);
        try {
          const before = env.runs.length;
          const cancel = new vscode.CancellationTokenSource();
          let finished = false;
          const running = env.tests.runHandler(new vscode.TestRunRequest([test], undefined, env.tests.debugProfile), cancel.token, true).finally(() => (finished = true));
          const frame = await waitFor('the debugger stopped on the breakpoint', () => {
            if (finished) throw new Error(`the run ended without stopping:
${env.runs[before]?.output ?? '(no run)'}`);
            return vscode.debug.activeStackItem;
          }, 60000);
          assert.ok(frame instanceof vscode.DebugStackFrame || frame instanceof vscode.DebugThread);
          await sleep(500);
          await env.shot('05-debugger-stopped');
          await vscode.commands.executeCommand('workbench.action.debug.continue');
          await running;
          cancel.dispose();
          const rec = env.runs[before]!;
          assert.equal(rec.states.get(test), 'passed');
          assert.ok(rec.output.includes('passed'), 'pytest output forwarded from the debug session');
        } finally {
          vscode.debug.removeBreakpoints([breakpoint]);
        }
      },
    ],
    [
      'a test file added or removed shows up by itself',
      async () => {
        const file = path.join(folderPath('unittest project'), 'tests', 'test_added.py');
        fs.writeFileSync(file, 'import unittest\n\n\nclass Added(unittest.TestCase):\n    def test_new(self):\n        pass\n');
        await waitFor('the new test', () => children(find(rootOf(env, 'unittest project')!, 'tests')).some((c) => c.label === 'test_added.py'));
        fs.rmSync(file);
        await waitFor('the test gone', () => !children(find(rootOf(env, 'unittest project')!, 'tests')).some((c) => c.label === 'test_added.py'));
      },
    ],
    [
      'turning on python.testing for a folder hands it to the Python extension, turning it off takes it back',
      async () => {
        const folder = project(env, 'pytest project')!.folder;
        const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('python.testing', folder.uri);
        await config().update('pytestEnabled', true, vscode.ConfigurationTarget.WorkspaceFolder);
        await waitFor('the folder handed over', () => rootOf(env, 'pytest project') === undefined);
        await config().update('pytestEnabled', undefined, vscode.ConfigurationTarget.WorkspaceFolder);
        await waitFor('the folder back', () => rootOf(env, 'pytest project')?.description === 'pytest');
      },
    ],
    [
      'an interpreter that no longer exists: warning naming it, then the folder .venv',
      async () => {
        const moved = project(env, 'moved project')!;
        const dead = path.join(os.tmpdir(), 'ptzc moved away', 'venv', process.platform === 'win32' ? 'Scripts\\python.exe' : 'bin/python');
        if (!(await selectDeadInterpreter(moved.folder, dead))) {
          console.log('       (the Python extension is missing or refused a missing interpreter: fallback checked by unit tests only)');
          return;
        }
        await waitFor('the warning', () => env.tests.warnings.find((w) => w.includes(dead)));
        await env.tests.idle();
        assert.equal(moved.interpreter?.executable, venvExecutable(path.join(moved.root, '.venv')));
        assert.equal(moved.interpreter?.deadSelection, dead);
        const rec = await runItems(env, [rootOf(env, 'moved project')!]);
        assert.deepEqual(finalStates(rec, leaves(rootOf(env, 'moved project')!)), ['test_ok=passed']);
        await env.shot('04-dead-interpreter-warning');
      },
    ],
    [
      'nothing is written in the projects',
      async () => {
        const unittestFiles = Object.keys(UNITTEST_PROJECT).sort();
        assert.deepEqual(listFiles(folderPath('unittest project')), unittestFiles);
        const pytestFiles = Object.keys(PYTEST_PROJECT).sort();
        // .vscode/settings.json is the setting this suite turned on and off.
        assert.deepEqual(listFiles(folderPath('pytest project'), ['.vscode']), pytestFiles);
        assert.deepEqual(listFiles(folderPath('moved project')), ['tests/test_moved.py']);
      },
    ],
  ];
}

function gitStatus(folder: string): string {
  try {
    return execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: folder, encoding: 'utf8' });
  } catch {
    return '(no git)';
  }
}

function cliPytestCount(folder: string, python: string): number {
  let out: string;
  try {
    out = execFileSync(python, ['-m', 'pytest', '--collect-only', '-q', '-p', 'no:cacheprovider'], { cwd: folder, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  } catch (error) {
    out = String((error as { stdout?: string }).stdout ?? '');
  }
  const deselected = /(\d+)\/\d+ tests? collected/.exec(out);
  if (deselected) return Number(deselected[1]);
  const plain = /(\d+) tests? collected/.exec(out);
  if (plain) return Number(plain[1]);
  return out.split('\n').filter((l) => l.includes('::')).length;
}

function acceptanceChecks(env: Env, statusBefore: Map<string, string>): Check[] {
  const checks: Check[] = [
    [
      'every folder discovered without a crash',
      async () => {
        await env.tests.idle();
        for (const p of env.tests.projects.values()) {
          console.log(`       ${p.folder.name}: ${p.framework}, ${p.tree?.testCount ?? 0} test(s), interpreter ${p.interpreter?.executable ?? '-'}`);
        }
        await vscode.commands.executeCommand('workbench.view.testing.focus');
        await sleep(1500);
        await env.shot('a1-testing-view');
      },
    ],
  ];
  const gitpane = project(env, 'GitPane');
  if (gitpane) {
    checks.push([
      'GitPane: the tests of tests/ only, as many as pytest --collect-only, and a file runs',
      async () => {
        const root = rootOf(env, 'GitPane')!;
        assert.equal(root.description, 'pytest');
        const expected = cliPytestCount(gitpane.root, gitpane.interpreter!.executable);
        assert.equal(gitpane.tree!.testCount, expected);
        console.log(`       ${expected} tests, like the command line`);
        assert.ok(!allItems(root).some((i) => i.uri?.fsPath.includes(`${path.sep}.gsd${path.sep}`)), '.gsd must not appear');
        const files = allItems(root).filter((i) => i.id.startsWith('file:') && leaves(i).length >= 3 && leaves(i).length <= 10);
        const file = files.find((f) => f.label === 'test_xdg_session.py') ?? files[0]!;
        const rec = await runItems(env, [file]);
        const done = leaves(file).map((l) => rec.states.get(l));
        console.log(`       ran ${file.label}: ${done.join(', ')}`);
        assert.ok(done.every((s) => ['passed', 'failed', 'skipped'].includes(s ?? '')), done.join(', '));
      },
    ]);
  }
  const linux = project(env, 'my_linux_setip');
  if (linux) {
    checks.push([
      'my_linux_setip: 54 tests in tests/, all pass; a test, a class, a file, the folder run',
      async () => {
        const root = rootOf(env, 'my_linux_setip')!;
        assert.equal(root.description, 'unittest');
        const tests = find(root, 'tests');
        assert.equal(leaves(tests).length, 54);
        assert.equal(children(tests).length, 3);
        const all = await runItems(env, [root]);
        const states = leaves(tests).map((l) => all.states.get(l));
        assert.equal(states.filter((s) => s === 'passed').length, 54, finalStates(all, leaves(tests)).filter((s) => !s.endsWith('passed')).join(', '));
        const file = children(tests)[0]!;
        const cls = children(file)[0]!;
        const one = children(cls)[0]!;
        assert.equal((await runItems(env, [one])).states.get(one), 'passed');
        const clsRun = await runItems(env, [cls]);
        assert.ok(leaves(cls).every((l) => clsRun.states.get(l) === 'passed'));
        const fileRun = await runItems(env, [file]);
        assert.ok(leaves(file).every((l) => fileRun.states.get(l) === 'passed'));
        const folderRun = await runItems(env, [tests]);
        assert.ok(leaves(tests).every((l) => folderRun.states.get(l) === 'passed'));
        const menu = await explorerMenu(env, vscode.Uri.file(path.join(linux.root, 'tests')));
        await env.shot('a2-explorer-menu');
        assert.equal(menu.filter((i) => i.label === 'Run Tests').length, 1);
        await closeMenu(env);
      },
    ]);
  }
  const gem = project(env, 'gem_website');
  if (gem) {
    checks.push([
      'gem_website: a missing interpreter gives a clear warning, then the folder .venv is used',
      async () => {
        const dead = 'C:\\checkout2\\gem_website\\venv\\Scripts\\python.exe';
        if (!fs.existsSync(dead) && (await selectDeadInterpreter(gem.folder, dead))) {
          const warning = await waitFor('the warning', () => env.tests.warnings.find((w) => w.includes(dead)));
          console.log(`       warning: ${warning}`);
          await env.tests.idle();
          assert.equal(gem.interpreter?.executable, venvExecutable(path.join(gem.root, '.venv')));
          await sleep(1000);
          await env.shot('a3-dead-interpreter');
        }
        console.log(`       ${gem.framework}, ${gem.tree?.testCount ?? 0} test(s)`);
        assert.ok((gem.tree?.testCount ?? 0) > 0);
      },
    ]);
  }
  checks.push([
    'git status is the same in every project after discovery and runs',
    async () => {
      for (const p of env.tests.projects.values()) {
        const before = [...statusBefore].find(([folder]) => path.relative(folder, p.root) === '')?.[1];
        assert.equal(gitStatus(p.root), before, `${p.folder.name} changed`);
      }
    },
  ]);
  return checks;
}

export async function run(): Promise<void> {
  const extension = vscode.extensions.all.find((e) => e.packageJSON.name === 'python-tests-zero-config') as
    | vscode.Extension<PythonTestsApi>
    | undefined;
  assert.ok(extension, 'extension not loaded');
  // Taken by runTest.ts before VS Code started.
  const statusFile = process.env['PTZC_GIT_STATUS'];
  const statusBefore = new Map<string, string>(statusFile ? Object.entries(JSON.parse(fs.readFileSync(statusFile, 'utf8')) as Record<string, string>) : []);
  const api = await extension.activate();
  const screenshots = process.env['PTZC_SCREENSHOTS'] ?? '';
  fs.mkdirSync(screenshots, { recursive: true });
  const cdp = await Cdp.connect(Number(process.env['PTZC_CDP_PORT']), '');
  const env: Env = {
    api,
    tests: api.tests,
    runs: recordRuns(api.tests),
    cdp,
    shot: (name) => cdp.screenshot(path.join(screenshots, `${name}.png`)),
  };
  const only = process.env['PTZC_ONLY'];
  const checks = (process.env['PTZC_MODE'] === 'acceptance' ? acceptanceChecks(env, statusBefore) : fixtureChecks(env)).filter(
    ([name]) => !only || name.toLowerCase().includes(only.toLowerCase()),
  );
  await api.tests.idle();
  const failures: string[] = [];
  for (const [name, body] of checks) {
    const started = Date.now();
    try {
      await body();
      console.log(`  ok   ${name}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    } catch (error) {
      failures.push(name);
      console.log(`  FAIL ${name}\n       ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      await env.shot(`fail-${failures.length}`).catch(() => undefined);
      await cdp.key('Escape').catch(() => undefined);
    }
  }
  cdp.close();
  if (failures.length > 0) throw new Error(`${failures.length} integration check(s) failed`);
}
