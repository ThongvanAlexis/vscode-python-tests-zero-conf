import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { removeStaleFiles } from './python/reportFile';
import { PythonExtension } from './vscode/pythonExtension';
import { PythonTests } from './vscode/pythonTests';

/** Returned by `activate`; used by the integration tests. */
export interface PythonTestsApi {
  readonly tests: PythonTests;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function activate(context: vscode.ExtensionContext): PythonTestsApi {
  const log = vscode.window.createOutputChannel('Python Tests (zero config)', { log: true });
  // Report and selection files: the extension's own storage, never the projects.
  const workDir = context.globalStorageUri.scheme === 'file'
    ? path.join(context.globalStorageUri.fsPath, 'reports')
    : path.join(os.tmpdir(), 'python-tests-zero-config');
  void removeStaleFiles(workDir, DAY_MS);
  const python = new PythonExtension((line) => log.info(line));
  const tests = new PythonTests(
    {
      helpersDir: path.join(context.extensionPath, 'python'),
      workDir,
      baseEnv: process.env,
      log: (line) => log.info(line),
    },
    python,
    log,
  );

  context.subscriptions.push(
    log,
    python,
    tests,
    vscode.commands.registerCommand('pythonTestsZeroConfig.refresh', () => tests.discoverAll()),
    vscode.commands.registerCommand('pythonTestsZeroConfig.showLog', () => log.show(true)),
  );
  tests.start();
  return { tests };
}

export function deactivate(): void {}
