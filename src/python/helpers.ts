import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PytestDiscoveryEvent, RunEvent, UnittestDiscoveryEvent } from '../core/protocol';
import type { PytestPlan, UnittestPlan } from '../core/runPlan';
import type { UnittestGroup } from '../core/testTree';
import { type ProcessOptions, type ProcessResult, runProcess } from './processRunner';
import { ReportFile, writeJsonFile } from './reportFile';

/** Where the helpers are and where their files go. */
export interface HelperContext {
  /** The extension's `python` folder (ptzc_pytest.py, ptzc_unittest.py). */
  readonly helpersDir: string;
  /** Report and selection files: the extension's storage, never the project. */
  readonly workDir: string;
  /** Environment the Python processes start from. */
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly log: (line: string) => void;
}

/** Starts a helper and resolves once it has exited: a plain process, or a debug session. */
export type Launcher = (python: string, args: readonly string[], options: ProcessOptions) => Promise<ProcessResult>;

export interface RunHandlers {
  readonly onEvent: (event: RunEvent) => void;
  readonly onOutput: (text: string) => void;
  /** Default: a plain process. */
  readonly launch?: Launcher;
}

const POLL_MS = 200;

/** Sets an environment variable, dropping its other spellings (`Path` and `PATH` on Windows). */
function setVariable(env: NodeJS.ProcessEnv, name: string, value: string): void {
  for (const key of Object.keys(env)) {
    if (key !== name && key.toUpperCase() === name.toUpperCase()) delete env[key];
  }
  env[name] = value;
}

function getVariable(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * The environment of a helper process: as if the folder's virtual environment were activated
 * (its scripts folder first on PATH, VIRTUAL_ENV set), the helpers importable, UTF-8 pipes.
 */
export function helperEnv(base: NodeJS.ProcessEnv, python: string, helpersDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const pythonPath = getVariable(env, 'PYTHONPATH');
  setVariable(env, 'PYTHONPATH', pythonPath ? `${helpersDir}${path.delimiter}${pythonPath}` : helpersDir);
  // Without this, Python on Windows writes to a pipe in the ANSI code page and a test that prints
  // a character outside it fails here but not in a console.
  setVariable(env, 'PYTHONIOENCODING', 'utf-8');
  if (path.isAbsolute(python)) {
    const scripts = path.dirname(python);
    const venv = path.dirname(scripts);
    if (fs.existsSync(path.join(venv, 'pyvenv.cfg'))) {
      setVariable(env, 'VIRTUAL_ENV', venv);
      const current = getVariable(env, 'PATH');
      setVariable(env, 'PATH', current ? `${scripts}${path.delimiter}${current}` : scripts);
    }
  }
  for (const [name, value] of Object.entries(extra)) setVariable(env, name, value);
  return env;
}

/** Runs a helper while reading its report file, handing over events as they are written. */
async function runWithReport<T>(
  python: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  report: ReportFile<T>,
  onEvents: (events: T[]) => void,
  onOutput: ((text: string) => void) | undefined,
  signal: AbortSignal | undefined,
  launch: Launcher = runProcess,
): Promise<ProcessResult> {
  let polling = true;
  const poll = async (): Promise<void> => {
    while (polling) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (!polling) break;
      const events = await report.readNew();
      if (events.length > 0) onEvents(events);
    }
  };
  const poller = poll();
  try {
    return await launch(python, args, { cwd, env, ...(onOutput ? { onOutput } : {}), ...(signal ? { signal } : {}) });
  } finally {
    polling = false;
    await poller;
    const rest = await report.readEnd();
    if (rest.length > 0) onEvents(rest);
  }
}

/** True when pytest can be imported by `python` (not imported: just looked up). */
export async function pytestInstalled(ctx: HelperContext, python: string, cwd: string, signal?: AbortSignal): Promise<boolean> {
  const code = 'import importlib.util, sys; sys.exit(0 if importlib.util.find_spec("pytest") else 3)';
  const result = await runProcess(python, ['-c', code], { cwd, env: helperEnv(ctx.baseEnv, python, ctx.helpersDir), ...(signal ? { signal } : {}) });
  return result.code === 0;
}

export interface PytestCollection {
  readonly events: PytestDiscoveryEvent[];
  readonly result: ProcessResult;
}

/** `python -m pytest -p ptzc_pytest --collect-only -q` from the project root: pytest reads the project's own configuration. */
export async function collectPytest(ctx: HelperContext, python: string, root: string, signal?: AbortSignal): Promise<PytestCollection> {
  const report = await ReportFile.create<PytestDiscoveryEvent>(ctx.workDir, 'collect');
  const args = ['-m', 'pytest', '-p', 'ptzc_pytest', '--collect-only', '-q'];
  ctx.log(`${python} ${args.join(' ')}   (in ${root})`);
  const events: PytestDiscoveryEvent[] = [];
  try {
    const env = helperEnv(ctx.baseEnv, python, ctx.helpersDir, { PTZC_REPORT: report.path });
    const result = await runWithReport(python, args, root, env, report, (e) => events.push(...e), undefined, signal);
    return { events, result };
  } finally {
    await report.dispose();
  }
}

/** Runs pytest on a selection. Results go to `handlers.onEvent` as tests finish. */
export async function runPytest(
  ctx: HelperContext,
  python: string,
  root: string,
  plan: PytestPlan,
  handlers: RunHandlers,
  signal?: AbortSignal,
): Promise<ProcessResult> {
  const report = await ReportFile.create<RunEvent>(ctx.workDir, 'run');
  const needsSelection = plan.include !== undefined || plan.exclude.length > 0;
  const selection = needsSelection
    ? await writeJsonFile(ctx.workDir, 'selection', { include: plan.include ?? null, exclude: plan.exclude })
    : undefined;
  // A file that does not import must not stop every other test: it shows as an error of its own.
  const args = ['-m', 'pytest', '-p', 'ptzc_pytest', '--continue-on-collection-errors', ...plan.args];
  ctx.log(`${python} ${args.join(' ')}   (in ${root})`);
  try {
    const env = helperEnv(ctx.baseEnv, python, ctx.helpersDir, {
      PTZC_REPORT: report.path,
      PY_COLORS: '1',
      ...(selection ? { PTZC_SELECTION: selection } : {}),
    });
    return await runWithReport(python, args, root, env, report, (e) => e.forEach(handlers.onEvent), handlers.onOutput, signal, handlers.launch);
  } finally {
    await report.dispose();
    if (selection) await fs.promises.rm(selection, { force: true }).catch(() => undefined);
  }
}

const unittestScript = (ctx: HelperContext): string => path.join(ctx.helpersDir, 'ptzc_unittest.py');

/** Discovers the modules of one import root in one process. */
async function discoverImportRoot(
  ctx: HelperContext,
  python: string,
  root: string,
  importRoot: string,
  modules: ReadonlyMap<string, string>,
  signal?: AbortSignal,
): Promise<UnittestGroup> {
  const report = await ReportFile.create<UnittestDiscoveryEvent>(ctx.workDir, 'discover');
  const selection = await writeJsonFile(ctx.workDir, 'selection', { modules: [...modules.keys()] });
  const args = [unittestScript(ctx), 'discover', '--project', root, '--import-root', importRoot, '--selection', selection];
  ctx.log(`${python} ptzc_unittest.py discover --import-root ${importRoot}  (${modules.size} module(s))`);
  const events: UnittestDiscoveryEvent[] = [];
  try {
    const env = helperEnv(ctx.baseEnv, python, ctx.helpersDir, { PTZC_REPORT: report.path });
    const result = await runWithReport(python, args, root, env, report, (e) => events.push(...e), undefined, signal);
    const finished = events.some((e) => e.t === 'collected');
    const failure = finished || result.cancelled ? undefined : `Discovery stopped (exit code ${result.code}):\n${result.outputTail.slice(-4000)}`;
    return { importRoot, modules, events, ...(failure ? { failure } : {}) };
  } finally {
    await report.dispose();
    await fs.promises.rm(selection, { force: true }).catch(() => undefined);
  }
}

/** Discovers every import root, a few processes at a time. */
export async function discoverUnittest(
  ctx: HelperContext,
  python: string,
  root: string,
  groups: ReadonlyMap<string, ReadonlyMap<string, string>>,
  signal?: AbortSignal,
): Promise<UnittestGroup[]> {
  const entries = [...groups];
  const out: UnittestGroup[] = new Array(entries.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < entries.length) {
      const index = next++;
      const [importRoot, modules] = entries[index]!;
      out[index] = await discoverImportRoot(ctx, python, root, importRoot, modules, signal);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker));
  return out;
}

/** Runs one import root's selection in one process. */
export async function runUnittest(
  ctx: HelperContext,
  python: string,
  root: string,
  plan: UnittestPlan,
  handlers: RunHandlers,
  signal?: AbortSignal,
): Promise<ProcessResult> {
  const report = await ReportFile.create<RunEvent>(ctx.workDir, 'run');
  const selection = await writeJsonFile(ctx.workDir, 'selection', { names: plan.names, exclude: plan.exclude });
  const args = [unittestScript(ctx), 'run', '--project', root, '--import-root', plan.importRoot, '--selection', selection];
  ctx.log(`${python} ptzc_unittest.py run --import-root ${plan.importRoot}  ${plan.names.join(' ')}`);
  try {
    const env = helperEnv(ctx.baseEnv, python, ctx.helpersDir, { PTZC_REPORT: report.path });
    return await runWithReport(python, args, root, env, report, (e) => e.forEach(handlers.onEvent), handlers.onOutput, signal, handlers.launch);
  } finally {
    await report.dispose();
    await fs.promises.rm(selection, { force: true }).catch(() => undefined);
  }
}
