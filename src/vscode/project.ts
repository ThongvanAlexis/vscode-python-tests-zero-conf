import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { decideFramework, type Decision, type Framework, needsPytestProbe } from '../core/framework';
import { groupByImportRoot } from '../core/importRoots';
import type { Outcome, RunEvent } from '../core/protocol';
import { isSkippedFolderName, isTestFileName, looksLikeUnittest, PYTEST_CONFIG_FILES, scanProject } from '../core/projectScan';
import { fixtureErrorTarget, planPytestRun, planUnittestRun } from '../core/runPlan';
import { buildPytestTree, buildUnittestTree, type TestNode, TestTree, unittestResultKey } from '../core/testTree';
import { collectPytest, discoverUnittest, type HelperContext, type Launcher, pytestInstalled, runPytest, runUnittest } from '../python/helpers';
import { chooseInterpreter, findRootVenvs, type InterpreterChoice } from '../python/interpreter';
import { InterpreterNotFoundError, type ProcessResult } from '../python/processRunner';
import type { PythonExtension } from './pythonExtension';
import { frameworkSetting, pythonExtensionTestingEnabled } from './settings';

export interface ProjectHost {
  readonly controller: vscode.TestController;
  readonly helpers: HelperContext;
  readonly python: PythonExtension;
  readonly log: vscode.LogOutputChannel;
  /** Remembers which item stands for which node of which project. */
  readonly bind: (item: vscode.TestItem, project: Project, node: TestNode) => void;
  /** A warning shown once per session for a given key. */
  readonly warnOnce: (key: string, message: string) => void;
}

const MAX_FILE_BYTES = 2_000_000;
/** pytest exit codes after which a test that did not report was deselected, not broken. */
const PYTEST_NORMAL_EXITS = new Set([0, 1, 5]);

const toCrlf = (text: string): string => text.replace(/\r?\n/g, '\r\n');

/** The tests of one workspace folder: framework, interpreter, tree, discovery and runs. */
export class Project implements vscode.Disposable {
  framework: Framework = 'none';
  interpreter: InterpreterChoice | undefined;
  tree: TestTree | undefined;
  /** Virtual environments found by the last scan (file changes inside them are ignored). */
  venvs: readonly string[] = [];
  private rootItem: vscode.TestItem | undefined;
  private readonly items = new Map<string, vscode.TestItem>();
  private discovering: Promise<void> | undefined;
  private again = false;
  private abort: AbortController | undefined;
  private disposed = false;

  constructor(
    readonly folder: vscode.WorkspaceFolder,
    private readonly host: ProjectHost,
  ) {}

  /** The folder's path, drive letter in capitals (VS Code gives `c:\…`), as the user sees it elsewhere. */
  get root(): string {
    const fsPath = this.folder.uri.fsPath;
    return /^[a-z]:/.test(fsPath) ? fsPath.charAt(0).toUpperCase() + fsPath.slice(1) : fsPath;
  }

  /** Discovers again. A discovery already running is stopped and started over. Resolves when the tree is up to date. */
  discover(): Promise<void> {
    if (this.discovering) {
      this.again = true;
      this.abort?.abort();
      return this.discovering;
    }
    this.discovering = (async () => {
      try {
        do {
          this.again = false;
          this.abort = new AbortController();
          try {
            await this.discoverOnce(this.abort.signal);
          } catch (error) {
            this.host.log.error(`${this.folder.name}: discovery failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
            this.showProblem(`Test discovery failed: ${String(error)}`);
          }
        } while (this.again && !this.disposed);
      } finally {
        this.discovering = undefined;
        this.abort = undefined;
      }
    })();
    return this.discovering;
  }

  /** Resolves once no discovery is running. */
  async idle(): Promise<void> {
    while (this.discovering) await this.discovering;
  }

  private async discoverOnce(signal: AbortSignal): Promise<void> {
    const name = this.folder.name;
    const log = this.host.log;
    if (pythonExtensionTestingEnabled(this.folder)) {
      log.info(`${name}: python.testing is enabled here, the Python extension shows these tests.`);
      this.setNone();
      return;
    }
    const setting = frameworkSetting(this.folder);
    if (setting === 'off') {
      log.info(`${name}: pythonTestsZeroConfig.framework is "off".`);
      this.setNone();
      return;
    }
    if (this.rootItem) this.rootItem.busy = true;
    const started = Date.now();
    const scan = await scanProject(this.root);
    this.venvs = scan.venvs;
    if (signal.aborted) return;
    const conftest = scan.conftest ? path.relative(this.root, scan.conftest) : undefined;
    if (scan.testFiles.length === 0 && conftest === undefined && scan.pytestConfig === undefined && setting === 'auto') {
      log.info(`${name}: no test file, no pytest configuration.`);
      this.setNone();
      return;
    }

    const interpreter = await this.chooseInterpreter();
    if (signal.aborted) return;
    const partial = {
      pythonExtensionEnabled: false,
      setting,
      pytestConfig: scan.pytestConfig,
      conftest,
      unittestFileCount: 0,
      interpreter: interpreter.executable,
    };
    const pytest = needsPytestProbe(partial) ? await pytestInstalled(this.host.helpers, interpreter.executable, this.root, signal) : undefined;
    if (signal.aborted) return;
    const pytestChosen = pytest === true && (setting === 'pytest' || (setting === 'auto' && (scan.pytestConfig ?? conftest) !== undefined));
    const unittestFiles = pytestChosen ? [] : await this.unittestFiles(scan.testFiles);
    if (signal.aborted) return;
    const decision = decideFramework({ ...partial, pytestInstalled: pytest, unittestFileCount: unittestFiles.length });
    log.info(`${name}: ${decision.framework} (${decision.reason}), interpreter ${interpreter.executable}`);
    this.framework = decision.framework;
    if (decision.problem) this.host.warnOnce(`problem:${this.root}:${decision.problem}`, `${name}: ${decision.problem}`);

    let tree: TestTree | undefined;
    if (decision.framework === 'pytest') {
      tree = await this.collectPytest(interpreter.executable, signal);
    } else if (decision.framework === 'unittest') {
      const isPackage = (dir: string): boolean => fs.existsSync(path.join(dir, '__init__.py'));
      const groups = await discoverUnittest(this.host.helpers, interpreter.executable, this.root, groupByImportRoot(unittestFiles, isPackage), signal);
      if (signal.aborted) return;
      tree = new TestTree(buildUnittestTree(this.root, groups));
    }
    if (signal.aborted || tree === undefined) {
      if (!signal.aborted) this.setNone(decision);
      return;
    }
    log.info(`${name}: ${tree.testCount} test(s) found in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
    await this.show(tree, decision);
  }

  private async chooseInterpreter(): Promise<InterpreterChoice> {
    const selected = await this.host.python.selectedInterpreter(this.folder);
    const isFile = (p: string): boolean => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    };
    const venvs = findRootVenvs(this.root);
    const choice = chooseInterpreter(selected, venvs, isFile);
    if (venvs.length > 1) {
      const names = venvs.map((v) => path.basename(v)).join(', ');
      this.host.log.info(`${this.folder.name}: ${venvs.length} virtual environments at the root (${names}), using ${choice.executable}.`);
    }
    if (choice.deadSelection) {
      const instead = choice.source === 'path' ? '"python" from the PATH' : choice.executable;
      const message = `${this.folder.name}: the Python interpreter selected for this folder does not exist (${choice.deadSelection}). Tests use ${instead} instead.`;
      this.host.log.warn(message);
      this.host.warnOnce(`dead:${this.root}:${choice.deadSelection}`, message);
    }
    if (choice.setAside) {
      this.host.log.info(`${this.folder.name}: using the folder's own ${choice.executable}, not the Python extension's ${choice.setAside}.`);
    }
    this.interpreter = choice;
    return choice;
  }

  /** The test files whose text holds unittest test classes. */
  private async unittestFiles(files: readonly string[]): Promise<string[]> {
    const kept: string[] = [];
    for (const file of files) {
      try {
        const handle = await fs.promises.open(file, 'r');
        try {
          const buffer = Buffer.alloc(Math.min((await handle.stat()).size, MAX_FILE_BYTES));
          await handle.read(buffer, 0, buffer.length, 0);
          if (looksLikeUnittest(buffer.toString('utf8'))) kept.push(file);
        } finally {
          await handle.close();
        }
      } catch {
        // unreadable: not a test file for us
      }
    }
    return kept;
  }

  private async collectPytest(python: string, signal: AbortSignal): Promise<TestTree | undefined> {
    let collection;
    try {
      collection = await collectPytest(this.host.helpers, python, this.root, signal);
    } catch (error) {
      if (error instanceof InterpreterNotFoundError) {
        this.showProblem(error.message);
        return undefined;
      }
      throw error;
    }
    const { events, result } = collection;
    if (result.cancelled) return undefined;
    if (!events.some((e) => e.t === 'collected')) {
      this.host.log.warn(`${this.folder.name}: pytest stopped before collecting (exit code ${result.code}):\n${result.outputTail}`);
      const tree = new TestTree(buildPytestTree(this.root, events));
      tree.root.error = `pytest stopped before collecting (exit code ${result.code}):\n\n${result.outputTail.slice(-4000)}`;
      return tree;
    }
    return new TestTree(buildPytestTree(this.root, events));
  }

  private showProblem(problem: string): void {
    void this.show(new TestTree({ id: 'root', label: this.folder.name, kind: 'root', path: this.root, children: [], error: problem }), undefined);
  }

  private setNone(decision?: Decision): void {
    this.framework = 'none';
    if (decision?.problem) {
      this.showProblem(decision.problem);
      return;
    }
    this.tree = undefined;
    if (this.rootItem) {
      this.host.controller.items.delete(this.rootItem.id);
      this.rootItem = undefined;
      this.items.clear();
    }
  }

  /** Puts a tree in the Testing view, reusing the items of the previous tree. */
  private async show(tree: TestTree, decision: Decision | undefined): Promise<void> {
    if (this.disposed) return;
    this.tree = tree;
    const seen = new Set<string>();
    let created = 0;
    const toItem = async (node: TestNode): Promise<vscode.TestItem> => {
      const itemId = node.kind === 'root' ? this.folder.uri.toString() : node.id;
      seen.add(itemId);
      const uri = node.path ? vscode.Uri.file(node.path) : undefined;
      let item = this.items.get(itemId);
      if (!item || item.uri?.fsPath !== uri?.fsPath) {
        item = this.host.controller.createTestItem(itemId, node.label, uri);
        this.items.set(itemId, item);
      }
      item.label = node.label;
      item.range = node.line !== undefined ? new vscode.Range(node.line, 0, node.line, 0) : undefined;
      item.error = node.error ? errorMarkdown(node.error) : undefined;
      item.sortText = node.kind === 'folder' ? `0 ${node.label}` : node.kind === 'file' ? `1 ${node.label}` : undefined;
      this.host.bind(item, this, node);
      const children: vscode.TestItem[] = [];
      for (const child of node.children) children.push(await toItem(child));
      item.children.replace(children);
      if (++created % 500 === 0) await new Promise((resolve) => setImmediate(resolve));
      return item;
    };
    const root = await toItem(tree.root);
    root.description = decision && decision.framework !== 'none' ? decision.framework : undefined;
    root.busy = false;
    for (const id of [...this.items.keys()]) if (!seen.has(id)) this.items.delete(id);
    if (this.rootItem !== root) {
      if (this.rootItem) this.host.controller.items.delete(this.rootItem.id);
      this.host.controller.items.add(root);
      this.rootItem = root;
    }
  }

  /** True when a file changed on disk can change what discovery finds. */
  isRelevantChange(uri: vscode.Uri): boolean {
    const rel = path.relative(this.root, uri.fsPath);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const parts = rel.split(path.sep);
    const name = parts[parts.length - 1]!;
    // A virtual environment created or removed at the root changes the interpreter.
    if (parts.length === 2 && name === 'pyvenv.cfg') return true;
    if (parts.slice(0, -1).some(isSkippedFolderName)) return false;
    if (this.venvs.some((venv) => !path.relative(venv, uri.fsPath).startsWith('..'))) return false;
    if (parts.length === 1 && (PYTEST_CONFIG_FILES as readonly string[]).includes(name)) return true;
    return name === 'conftest.py' || name === '__init__.py' || isTestFileName(name);
  }

  /** Runs the given nodes of this project's tree, reporting into `run`. `launch`: under the debugger. */
  async run(
    nodes: readonly TestNode[],
    excluded: readonly TestNode[],
    run: vscode.TestRun,
    signal: AbortSignal,
    launch?: Launcher,
  ): Promise<{ unknown: number }> {
    const tree = this.tree;
    const python = this.interpreter?.executable;
    if (!tree || !python || this.framework === 'none') return { unknown: 0 };
    const excludedSet = new Set(excluded);
    const leaves = tree.leavesUnder(nodes, excludedSet);
    const itemOf = (node: TestNode): vscode.TestItem | undefined => this.items.get(node.id);
    const pending = new Map<TestNode, vscode.TestItem>();
    for (const leaf of leaves) {
      const item = itemOf(leaf);
      if (item) {
        pending.set(leaf, item);
        run.enqueued(item);
      }
    }
    // Files that do not import, collection errors: shown as errors of this run too.
    for (const node of tree.errorsUnder(nodes)) {
      const item = itemOf(node);
      if (item) run.errored(item, new vscode.TestMessage(node.error!));
    }
    let unknown = 0;
    const settle = (leaf: TestNode, event: Omit<Extract<RunEvent, { t: 'result' }>, 't' | 'id'>): void => {
      const item = pending.get(leaf);
      if (!item) return;
      pending.delete(leaf);
      report(run, item, leaf, event);
    };
    const onEvent = (resultKey: (id: string) => string, importRoot?: string) => (event: RunEvent): void => {
      switch (event.t) {
        case 'start':
          for (const leaf of tree.leavesByResult.get(resultKey(event.id)) ?? []) {
            const item = pending.get(leaf);
            if (item) run.started(item);
          }
          break;
        case 'result': {
          const found = tree.leavesByResult.get(resultKey(event.id));
          if (!found) unknown++;
          for (const leaf of found ?? []) settle(leaf, event);
          break;
        }
        case 'fixture-error':
        case 'load-error': {
          const target = event.t === 'fixture-error' ? fixtureErrorTarget(event.description) : event.id;
          const node = target && importRoot ? tree.byUnittestName.get(`${importRoot}|${target}`) : undefined;
          const under = node ? tree.leavesUnder([node]) : [];
          const label = event.t === 'fixture-error' ? event.description : `could not load ${event.id}`;
          if (under.length === 0) run.appendOutput(toCrlf(`\n${label}\n${event.message}\n`));
          for (const leaf of under) {
            settle(leaf, { outcome: 'error', duration: null, message: `${label}\n\n${event.message}`, short: label, line: null });
          }
          break;
        }
        case 'finished':
          break;
      }
    };
    const onOutput = (text: string): void => run.appendOutput(toCrlf(text));
    const launcher = launch ? { launch } : {};

    const results: { result: ProcessResult; normal: boolean }[] = [];
    try {
      if (this.framework === 'pytest') {
        const plan = planPytestRun(nodes, excluded);
        run.appendOutput(toCrlf(`\x1b[1m${this.folder.name}\x1b[0m: ${python} -m pytest ${plan.args.join(' ')}\n`));
        const result = await runPytest(this.host.helpers, python, this.root, plan, { onEvent: onEvent((id) => id), onOutput, ...launcher }, signal);
        results.push({ result, normal: result.code !== null && PYTEST_NORMAL_EXITS.has(result.code) });
      } else {
        for (const plan of planUnittestRun(nodes, excluded)) {
          if (signal.aborted) break;
          const where = path.relative(this.root, plan.importRoot) || '.';
          run.appendOutput(toCrlf(`\x1b[1m${this.folder.name}\x1b[0m: unittest in ${where}: ${plan.names.join(' ')}\n`));
          const handlers = { onEvent: onEvent((id) => unittestResultKey(plan.importRoot, id), plan.importRoot), onOutput, ...launcher };
          const result = await runUnittest(this.host.helpers, python, this.root, plan, handlers, signal);
          results.push({ result, normal: result.code === 0 || result.code === 1 });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      run.appendOutput(toCrlf(`\n${message}\n`));
      for (const [leaf, item] of pending) report(run, item, leaf, { outcome: 'error', duration: null, message, short: message, line: null });
      return { unknown };
    }
    if (signal.aborted || results.some((r) => r.result.cancelled)) return { unknown };
    // Tests that never reported: deselected by the project (exit normal) or lost in a crash.
    const crashed = results.find((r) => !r.normal);
    for (const [leaf, item] of pending) {
      if (crashed) {
        const text = `The test process stopped (exit code ${crashed.result.code}) before this test reported.\n\n${crashed.result.outputTail.slice(-4000)}`;
        report(run, item, leaf, { outcome: 'error', duration: null, message: text, short: 'test process stopped', line: null });
      } else {
        run.appendOutput(toCrlf(`Not run (left out by the project's own configuration): ${item.label}\n`), undefined, item);
        run.skipped(item);
      }
    }
    return { unknown };
  }

  dispose(): void {
    this.disposed = true;
    this.abort?.abort();
    if (this.rootItem) this.host.controller.items.delete(this.rootItem.id);
    this.rootItem = undefined;
    this.items.clear();
  }
}

function errorMarkdown(text: string): vscode.MarkdownString {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return new vscode.MarkdownString(`${fence}text\n${text}\n${fence}`);
}

/** Reports one finished test to VS Code. */
function report(
  run: vscode.TestRun,
  item: vscode.TestItem,
  leaf: TestNode,
  event: { outcome: Outcome; duration: number | null; message: string | null; short: string | null; line: number | null },
): void {
  const ms = event.duration === null ? undefined : event.duration * 1000;
  const messages = (): vscode.TestMessage[] => {
    const message = new vscode.TestMessage(event.message ?? event.short ?? event.outcome);
    if (item.uri) {
      const line = event.line !== null ? event.line - 1 : leaf.line;
      message.location = new vscode.Location(item.uri, new vscode.Position(Math.max(0, line ?? 0), 0));
    }
    return [message];
  };
  switch (event.outcome) {
    case 'passed':
      run.passed(item, ms);
      break;
    case 'failed':
      run.failed(item, messages(), ms);
      break;
    case 'error':
      run.errored(item, messages(), ms);
      break;
    case 'skipped':
    case 'xfailed': {
      const why = event.outcome === 'xfailed' ? `expected failure${event.short ? `: ${event.short}` : ''}` : event.short;
      if (why) run.appendOutput(toCrlf(`Skipped ${item.label}: ${why}\n`), undefined, item);
      run.skipped(item);
      break;
    }
  }
}
