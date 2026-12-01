import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Launcher } from '../python/helpers';

export const DEBUGPY_EXTENSION_ID = 'ms-python.debugpy';

/**
 * The variables of `env` that differ from `base`, named as `base` names them. debugpy adds them to
 * the inherited environment and refuses two spellings of one name. PATH is left to the debugpy
 * extension, which writes it itself (as `PATH`, next to Windows' `Path`).
 */
export function changedVariables(env: NodeJS.ProcessEnv, base: NodeJS.ProcessEnv): Record<string, string> {
  const baseKeys = new Map(Object.keys(base).map((k) => [k.toUpperCase(), k]));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || key.toUpperCase() === 'PATH') continue;
    const baseKey = baseKeys.get(key.toUpperCase());
    if (baseKey !== undefined && base[baseKey] === value) continue;
    out[baseKey ?? key] = value;
  }
  return out;
}
const SESSION_KEY = 'pythonTestsZeroConfigSession';

interface Sink {
  readonly onOutput: ((text: string) => void) | undefined;
  exitCode?: number;
}

/**
 * Runs the helpers under the Python debugger (the `debugpy` debug type of ms-python.debugpy)
 * instead of a plain process. Breakpoints in tests and in the code under test stop as usual; the
 * program's output and exit code are read from the debug adapter's messages.
 */
export class DebugLauncher implements vscode.Disposable {
  private readonly sinks = new Map<string, Sink>();
  private readonly tracker: vscode.Disposable;

  constructor() {
    this.tracker = vscode.debug.registerDebugAdapterTrackerFactory('debugpy', {
      createDebugAdapterTracker: (session) => {
        const sink = this.sinks.get(String(session.configuration[SESSION_KEY] ?? ''));
        if (!sink) return undefined;
        return {
          onDidSendMessage: (message: { type?: string; event?: string; body?: { category?: string; output?: string; exitCode?: number } }) => {
            if (message.type !== 'event') return;
            if (message.event === 'output' && message.body?.output && message.body.category !== 'telemetry' && message.body.category !== 'console') {
              sink.onOutput?.(message.body.output);
            } else if (message.event === 'exited' && typeof message.body?.exitCode === 'number') {
              sink.exitCode = message.body.exitCode;
            }
          },
        };
      },
    });
  }

  static available(): boolean {
    return vscode.extensions.getExtension(DEBUGPY_EXTENSION_ID) !== undefined;
  }

  /** A launcher that starts each helper as a debug session of `folder`, linked to `run`. */
  launcher(folder: vscode.WorkspaceFolder, run: vscode.TestRun): Launcher {
    return async (python, args, options) => {
      if (!DebugLauncher.available()) {
        throw new Error('Debugging tests needs the Python Debugger extension (ms-python.debugpy).');
      }
      const id = randomBytes(8).toString('hex');
      const sink: Sink = { onOutput: options.onOutput };
      this.sinks.set(id, sink);
      const env = changedVariables(options.env, process.env);
      const target = args[0] === '-m' ? { module: args[1], args: args.slice(2) } : { program: args[0], args: args.slice(1) };
      const config: vscode.DebugConfiguration = {
        type: 'debugpy',
        request: 'launch',
        name: `Debug tests: ${folder.name}`,
        python,
        cwd: options.cwd,
        env,
        console: 'internalConsole',
        justMyCode: true,
        ...target,
        [SESSION_KEY]: id,
      };
      let session: vscode.DebugSession | undefined;
      const subscriptions: vscode.Disposable[] = [];
      try {
        const ended = new Promise<void>((resolve) => {
          subscriptions.push(
            vscode.debug.onDidStartDebugSession((s) => {
              if (s.configuration[SESSION_KEY] === id) session = s;
            }),
            vscode.debug.onDidTerminateDebugSession((s) => {
              if (s.configuration[SESSION_KEY] === id) resolve();
            }),
          );
        });
        const onAbort = (): void => void (session ? vscode.debug.stopDebugging(session) : undefined);
        options.signal?.addEventListener('abort', onAbort, { once: true });
        subscriptions.push({ dispose: () => options.signal?.removeEventListener('abort', onAbort) });
        const started = await vscode.debug.startDebugging(folder, config, { testRun: run });
        if (!started) throw new Error('The Python debugger did not start (see the Debug Console).');
        await ended;
        // No exit code: the session was stopped from the debug toolbar.
        const code = sink.exitCode ?? null;
        return { code, cancelled: options.signal?.aborted === true || code === null, outputTail: '' };
      } finally {
        subscriptions.forEach((s) => s.dispose());
        this.sinks.delete(id);
      }
    };
  }

  dispose(): void {
    this.tracker.dispose();
  }
}
