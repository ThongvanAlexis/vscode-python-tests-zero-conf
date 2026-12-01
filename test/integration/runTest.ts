/**
 * Starts a separate VS Code (temporary profile, DevTools port open) and runs suite.ts inside it.
 * Uses the VS Code installed on this machine when it can find it, otherwise @vscode/test-electron
 * downloads one into .vscode-test/. The Python extension (ms-python.python, with the Python
 * Environments and Python Debugger extensions) is copied from the local VS Code into the temporary
 * profile when it is installed, so the interpreter and debugger checks talk to the real thing;
 * without it, the extension falls back to the folders' virtual environments.
 *
 *   npm run test:integration
 *     a multi-root workspace of small fixture projects, built in .vscode-test/
 *   PTZC_ACCEPTANCE_FOLDERS="C:\a;C:\b" npm run test:integration
 *     the acceptance checks on real projects, opened as they are
 *   VSCODE_EXECUTABLE=<path to Code.exe>   PTZC_TEST_PYTHON=<python with pytest>
 *   PTZC_ONLY=<part of a check name>        runs the matching checks only
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';
import { PYTEST_PROJECT, UNITTEST_PROJECT, writeProject } from '../fixture/projects';

const PYTHON_EXTENSIONS = ['ms-python.python', 'ms-python.vscode-python-envs', 'ms-python.debugpy'];

function installedVSCode(): string | undefined {
  if (process.env['VSCODE_EXECUTABLE']) return process.env['VSCODE_EXECUTABLE'];
  const candidates =
    process.platform === 'win32'
      ? [path.join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe')]
      : process.platform === 'darwin'
        ? ['/Applications/Visual Studio Code.app/Contents/MacOS/Electron']
        : ['/usr/share/code/code'];
  return candidates.find((p) => fs.existsSync(p));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

/**
 * Copies the newest local copy of each Python extension into `target`, and lists them in its
 * extensions.json (VS Code reads that list, and removes an extension folder it does not expect).
 * Returns the ids copied.
 */
function copyPythonExtensions(target: string): string[] {
  const source = path.join(os.homedir(), '.vscode', 'extensions');
  if (!fs.existsSync(source)) return [];
  const entries: object[] = [];
  for (const id of PYTHON_EXTENSIONS) {
    const folder = fs
      .readdirSync(source)
      .filter((name) => name.toLowerCase().startsWith(`${id}-`))
      .sort()
      .at(-1);
    if (!folder) continue;
    const destination = path.join(target, folder);
    if (!fs.existsSync(destination)) fs.cpSync(path.join(source, folder), destination, { recursive: true });
    const manifest = JSON.parse(fs.readFileSync(path.join(destination, 'package.json'), 'utf8')) as { version: string };
    entries.push({
      identifier: { id },
      version: manifest.version,
      location: { $mid: 1, path: `/${destination.split(path.sep).join('/')}`, scheme: 'file' },
      relativeLocation: folder,
      metadata: { installedTimestamp: Date.now(), ...(folder.endsWith('-win32-x64') ? { targetPlatform: 'win32-x64' } : {}) },
    });
  }
  fs.writeFileSync(path.join(target, 'extensions.json'), JSON.stringify(entries));
  fs.rmSync(path.join(target, '.obsolete'), { force: true });
  return entries.map((e) => (e as { identifier: { id: string } }).identifier.id);
}

/** A virtual environment that sees the base interpreter's packages (pytest), made in seconds without pip. */
function makeVenv(python: string, folder: string): void {
  execFileSync(python, ['-m', 'venv', '--without-pip', '--system-site-packages', path.join(folder, '.venv')], { stdio: 'inherit' });
}

/** The fixture workspace: one folder per situation to check. */
function buildFixtureWorkspace(dir: string, python: string): string {
  fs.rmSync(dir, { recursive: true, force: true });
  const pytestProject = writeProject(path.join(dir, 'pytest project'), PYTEST_PROJECT);
  makeVenv(python, pytestProject);
  writeProject(path.join(dir, 'unittest project'), UNITTEST_PROJECT);
  const moved = writeProject(path.join(dir, 'moved project'), {
    'tests/test_moved.py': 'import unittest\n\n\nclass Moved(unittest.TestCase):\n    def test_ok(self):\n        pass\n',
  });
  makeVenv(python, moved);
  writeProject(path.join(dir, 'python extension project'), {
    ...PYTEST_PROJECT,
    '.vscode/settings.json': JSON.stringify({ 'python.testing.pytestEnabled': true }, null, 2),
  });
  writeProject(path.join(dir, 'no tests'), { 'main.py': 'print("hello")\n' });
  const workspace = path.join(dir, 'fixture.code-workspace');
  const folders = ['pytest project', 'unittest project', 'moved project', 'python extension project', 'no tests'];
  fs.writeFileSync(workspace, JSON.stringify({ folders: folders.map((f) => ({ path: f })) }, null, 2));
  return workspace;
}

function gitStatus(folder: string): string {
  try {
    return execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: folder, encoding: 'utf8' });
  } catch {
    return '(no git)';
  }
}

/** A workspace of real folders, and their `git status` before VS Code touches them. */
function buildAcceptanceWorkspace(dir: string, folders: readonly string[]): { workspace: string; status: string } {
  fs.mkdirSync(dir, { recursive: true });
  const workspace = path.join(dir, 'acceptance.code-workspace');
  fs.writeFileSync(workspace, JSON.stringify({ folders: folders.map((f) => ({ path: f })) }, null, 2));
  const status = path.join(dir, 'git-status-before.json');
  fs.writeFileSync(status, JSON.stringify(Object.fromEntries(folders.map((f) => [f, gitStatus(f)])), null, 2));
  return { workspace, status };
}

/** Settings of the throwaway profile. */
const TEST_SETTINGS = {
  'window.dialogStyle': 'custom',
  'window.menuStyle': 'custom',
  'window.titleBarStyle': 'custom',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'extensions.autoUpdate': false,
  'extensions.autoCheckUpdates': false,
  'extensions.ignoreRecommendations': true,
  'telemetry.telemetryLevel': 'off',
  'security.workspace.trust.enabled': false,
  'testing.openTesting': 'neverOpen',
};

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '..');
  const profile = path.join(root, '.vscode-test');
  const python = process.env['PTZC_TEST_PYTHON'] ?? 'python';
  const acceptance = (process.env['PTZC_ACCEPTANCE_FOLDERS'] ?? '').split(';').map((f) => f.trim()).filter(Boolean);
  const accepted = acceptance.length > 0 ? buildAcceptanceWorkspace(path.join(profile, 'acceptance'), acceptance) : undefined;
  const workspace = accepted?.workspace ?? buildFixtureWorkspace(path.join(profile, 'fixture workspace'), python);
  const userData = path.join(profile, 'user-data');
  fs.rmSync(userData, { recursive: true, force: true });
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify(TEST_SETTINGS, null, 2));
  const extensionsDir = path.join(profile, 'extensions');
  fs.mkdirSync(extensionsDir, { recursive: true });
  const copied = copyPythonExtensions(extensionsDir);
  console.log(copied.length > 0 ? `Python extensions: ${copied.join(', ')}` : 'Python extension not found: running without it.');
  const port = await freePort();
  const executable = installedVSCode();
  const code = await runTests({
    ...(executable ? { vscodeExecutablePath: executable } : {}),
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(root, 'dist-test', 'suite.js'),
    extensionTestsEnv: {
      PTZC_CDP_PORT: String(port),
      PTZC_SCREENSHOTS: path.join(profile, 'screenshots'),
      PTZC_MODE: acceptance.length > 0 ? 'acceptance' : 'fixture',
      PTZC_TEST_PYTHON: python,
      ...(accepted ? { PTZC_GIT_STATUS: accepted.status } : {}),
      ...(process.env['PTZC_ONLY'] ? { PTZC_ONLY: process.env['PTZC_ONLY'] } : {}),
    },
    launchArgs: [
      workspace,
      ...(copied.length > 0 ? [] : ['--disable-extensions']),
      `--user-data-dir=${userData}`,
      `--extensions-dir=${extensionsDir}`,
      `--remote-debugging-port=${port}`,
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-workspace-trust',
      '--new-window',
    ],
  });
  process.exit(code);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
