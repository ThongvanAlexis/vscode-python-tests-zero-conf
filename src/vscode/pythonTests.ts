import * as path from 'node:path';
import * as vscode from 'vscode';
import type { TestNode } from '../core/testTree';
import type { HelperContext } from '../python/helpers';
import { DebugLauncher, DEBUGPY_EXTENSION_ID } from './debugLauncher';
import { Project } from './project';
import type { PythonExtension } from './pythonExtension';
import { SECTION } from './settings';

const CHANGE_DELAY_MS = 1500;

interface Binding {
  readonly project: Project;
  readonly node: TestNode;
}

/**
 * The extension's test controller: one Project per workspace folder, the Run profile, and what
 * keeps the trees up to date (file changes, interpreter changes, settings, folders added or removed).
 */
export class PythonTests implements vscode.Disposable {
  // Not just "Python Tests": the Python extension's own controller has that name.
  readonly controller = vscode.tests.createTestController('pythonTestsZeroConfig', 'Python Tests (zero config)');
  readonly runProfile: vscode.TestRunProfile;
  /** Present while the Python Debugger extension (ms-python.debugpy) is installed. */
  debugProfile: vscode.TestRunProfile | undefined;
  private readonly debug = new DebugLauncher();
  readonly projects = new Map<string, Project>();
  private readonly bindings = new WeakMap<vscode.TestItem, Binding>();
  private readonly watchers = new Map<string, vscode.Disposable>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly warned = new Set<string>();
  /** Every warning shown, in order (read by the integration tests). */
  readonly warnings: string[] = [];
  private readonly disposables: vscode.Disposable[] = [];
  private discoveryQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly helpers: HelperContext,
    private readonly python: PythonExtension,
    private readonly log: vscode.LogOutputChannel,
  ) {
    this.controller.refreshHandler = () => this.discoverAll();
    this.controller.resolveHandler = async (item) => {
      if (!item) await this.idle();
    };
    this.runProfile = this.controller.createRunProfile('Run', vscode.TestRunProfileKind.Run, (request, token) => this.runHandler(request, token), true);
    this.updateDebugProfile();
    this.disposables.push(
      this.controller,
      this.debug,
      vscode.extensions.onDidChange(() => this.updateDebugProfile()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.syncFolders()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        for (const project of this.projects.values()) {
          if (event.affectsConfiguration('python.testing', project.folder.uri) || event.affectsConfiguration(SECTION, project.folder.uri)) {
            this.schedule(project, 0);
          }
        }
      }),
      python.onDidChangeInterpreter((uri) => {
        for (const project of this.projects.values()) {
          if (uri === undefined || path.relative(project.root, uri.fsPath) === '' || vscode.workspace.getWorkspaceFolder(uri) === project.folder) {
            this.log.info(`${project.folder.name}: the interpreter changed.`);
            this.schedule(project, 0);
          }
        }
      }),
    );
  }

  /** The Debug profile exists only while debugpy is installed, so VS Code never offers a Debug that cannot work. */
  private updateDebugProfile(): void {
    const available = vscode.extensions.getExtension(DEBUGPY_EXTENSION_ID) !== undefined;
    if (available && !this.debugProfile) {
      this.debugProfile = this.controller.createRunProfile('Debug', vscode.TestRunProfileKind.Debug, (request, token) => this.runHandler(request, token, true), true);
    } else if (!available && this.debugProfile) {
      this.debugProfile.dispose();
      this.debugProfile = undefined;
    }
  }

  /** Creates the projects of the workspace folders and discovers them one after the other. */
  start(): void {
    this.syncFolders();
  }

  private syncFolders(): void {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const keys = new Set(folders.map((f) => f.uri.toString()));
    for (const [key, project] of this.projects) {
      if (keys.has(key)) continue;
      project.dispose();
      this.projects.delete(key);
      this.watchers.get(key)?.dispose();
      this.watchers.delete(key);
      clearTimeout(this.timers.get(key));
      this.timers.delete(key);
    }
    for (const folder of folders) {
      const key = folder.uri.toString();
      if (this.projects.has(key) || folder.uri.scheme !== 'file') continue;
      const project = new Project(folder, {
        controller: this.controller,
        helpers: this.helpers,
        python: this.python,
        log: this.log,
        bind: (item, owner, node) => this.bindings.set(item, { project: owner, node }),
        warnOnce: (warnKey, message) => this.warnOnce(warnKey, message),
      });
      this.projects.set(key, project);
      this.watchers.set(key, this.watch(project));
      this.enqueueDiscovery(project);
    }
  }

  /** Discoveries at startup run one at a time, not to start every pytest at once. */
  private enqueueDiscovery(project: Project): void {
    this.discoveryQueue = this.discoveryQueue.then(() => (this.projects.has(project.folder.uri.toString()) ? project.discover() : undefined));
  }

  private watch(project: Project): vscode.Disposable {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(project.folder, '**/*.{py,toml,ini,cfg}'));
    const onChange = (uri: vscode.Uri): void => {
      if (project.isRelevantChange(uri)) this.schedule(project, CHANGE_DELAY_MS);
    };
    return vscode.Disposable.from(watcher, watcher.onDidChange(onChange), watcher.onDidCreate(onChange), watcher.onDidDelete(onChange));
  }

  /** Discovers a project again after `delayMs` without another change. */
  private schedule(project: Project, delayMs: number): void {
    const key = project.folder.uri.toString();
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void project.discover();
      }, delayMs),
    );
  }

  /** Discovers every project again (Refresh in the Testing view). */
  async discoverAll(): Promise<void> {
    await Promise.all([...this.projects.values()].map((p) => p.discover()));
  }

  /** Resolves when startup discovery and every running discovery are over. */
  async idle(): Promise<void> {
    await this.discoveryQueue;
    await Promise.all([...this.projects.values()].map((p) => p.idle()));
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.warnings.push(message);
    const showLog = 'Show Log';
    const select = 'Select Interpreter';
    const actions = key.startsWith('dead:') && vscode.extensions.getExtension('ms-python.python') ? [select, showLog] : [showLog];
    void vscode.window.showWarningMessage(`Python Tests: ${message}`, ...actions).then((choice) => {
      if (choice === showLog) this.log.show(true);
      else if (choice === select) void vscode.commands.executeCommand('python.setInterpreter');
    });
  }

  /** Runs a request: one project after the other, every result in the same VS Code test run. */
  async runHandler(request: vscode.TestRunRequest, token: vscode.CancellationToken, debug = false): Promise<void> {
    await this.idle();
    const run = this.controller.createTestRun(request);
    const abort = new AbortController();
    const subscriptions = [token.onCancellationRequested(() => abort.abort()), run.token.onCancellationRequested(() => abort.abort())];
    try {
      const included = new Map<Project, TestNode[]>();
      const excluded = new Map<Project, TestNode[]>();
      const add = (map: Map<Project, TestNode[]>, item: vscode.TestItem): void => {
        const binding = this.bindings.get(item);
        if (!binding) return;
        const list = map.get(binding.project);
        if (list) list.push(binding.node);
        else map.set(binding.project, [binding.node]);
      };
      if (request.include) request.include.forEach((item) => add(included, item));
      else this.controller.items.forEach((item) => add(included, item));
      request.exclude?.forEach((item) => add(excluded, item));
      let unknown = 0;
      for (const [project, nodes] of included) {
        if (abort.signal.aborted) break;
        const launch = debug ? this.debug.launcher(project.folder, run) : undefined;
        const result = await project.run(nodes, excluded.get(project) ?? [], run, abort.signal, launch);
        if (result.unknown > 0) {
          unknown += result.unknown;
          this.schedule(project, 0);
        }
      }
      if (unknown > 0) this.log.info(`${unknown} result(s) for tests not in the tree: discovering again.`);
    } finally {
      subscriptions.forEach((s) => s.dispose());
      run.end();
    }
  }

  dispose(): void {
    this.timers.forEach((t) => clearTimeout(t));
    this.watchers.forEach((w) => w.dispose());
    this.projects.forEach((p) => p.dispose());
    this.disposables.forEach((d) => d.dispose());
  }
}
