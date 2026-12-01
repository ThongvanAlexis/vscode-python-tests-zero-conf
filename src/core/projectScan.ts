import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Folders never entered, whatever their depth. Folders whose name starts with a dot are skipped too. */
export const SKIPPED_FOLDER_NAMES: ReadonlySet<string> = new Set([
  '__pycache__',
  'node_modules',
  'site-packages',
  'build',
  'dist',
]);

/** Files that hold a pytest configuration when they have the right section. */
export const PYTEST_CONFIG_FILES = ['pytest.ini', '.pytest.ini', 'pyproject.toml', 'tox.ini', 'setup.cfg'] as const;

const MAX_ENTRIES = 300_000;

export interface ProjectScan {
  /** Absolute paths of `test*.py` and `*_test.py`, in a stable order. */
  readonly testFiles: readonly string[];
  /** Absolute path of a `conftest.py`, if any was found. */
  readonly conftest: string | undefined;
  /** Root files that hold a pytest configuration (`pyproject.toml`…), by name. */
  readonly pytestConfig: string | undefined;
  /** Folders that are virtual environments (hold `pyvenv.cfg`): never entered. */
  readonly venvs: readonly string[];
  /** True when the walk stopped at MAX_ENTRIES. */
  readonly truncated: boolean;
}

/** `test*.py` (unittest's own pattern) or `*_test.py`. */
export function isTestFileName(name: string): boolean {
  if (!name.endsWith('.py')) return false;
  const stem = name.slice(0, -3);
  if (stem.includes('.')) return false;
  return stem.startsWith('test') || stem.endsWith('_test');
}

export function isSkippedFolderName(name: string): boolean {
  return name.startsWith('.') || SKIPPED_FOLDER_NAMES.has(name) || name.endsWith('.egg-info');
}

/** True when a file holds a pytest section: `[tool.pytest.ini_options]`, `[tool:pytest]`… */
export function hasPytestSection(fileName: string, text: string): boolean {
  switch (fileName) {
    case 'pytest.ini':
    case '.pytest.ini':
      return true;
    case 'pyproject.toml':
      return /^\s*\[\s*tool\s*\.\s*pytest(\s*\.\s*ini_options)?\s*\]/m.test(text);
    case 'tox.ini':
      return /^\s*\[\s*pytest\s*\]/m.test(text);
    case 'setup.cfg':
      return /^\s*\[\s*tool:pytest\s*\]/m.test(text);
    default:
      return false;
  }
}

/** The root file that configures pytest, if any. */
export async function findPytestConfig(root: string): Promise<string | undefined> {
  for (const name of PYTEST_CONFIG_FILES) {
    let text: string;
    try {
      text = await fs.readFile(path.join(root, name), 'utf8');
    } catch {
      continue;
    }
    if (hasPytestSection(name, text)) return name;
  }
  return undefined;
}

/**
 * Walks a project folder for test files and `conftest.py`. Skips hidden folders, virtual
 * environments, `build`, `dist`, `node_modules`, `__pycache__`, and does not follow links.
 */
export async function scanProject(root: string): Promise<ProjectScan> {
  const testFiles: string[] = [];
  const venvs: string[] = [];
  let conftest: string | undefined;
  let entries = 0;
  let truncated = false;
  const queue: string[] = [root];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    let listing: import('node:fs').Dirent[];
    try {
      listing = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries += listing.length;
    if (entries > MAX_ENTRIES) {
      truncated = true;
      break;
    }
    if (dir !== root && listing.some((e) => e.isFile() && e.name === 'pyvenv.cfg')) {
      venvs.push(dir);
      continue;
    }
    const sorted = listing.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of sorted) {
      if (entry.isDirectory()) {
        if (!isSkippedFolderName(entry.name)) queue.push(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        if (entry.name === 'conftest.py') conftest ??= path.join(dir, entry.name);
        else if (isTestFileName(entry.name)) testFiles.push(path.join(dir, entry.name));
      }
    }
  }
  return { testFiles, conftest, pytestConfig: await findPytestConfig(root), venvs, truncated };
}

/**
 * True when a file's text looks like unittest tests: a class deriving from something named
 * `…TestCase`, or a class in a file that imports unittest. Only such files are imported: a script
 * named `test_something.py` that does its work at import time is never run by discovery.
 */
export function looksLikeUnittest(text: string): boolean {
  if (/^\s*class\s+\w+\s*\([^)]*TestCase\b/m.test(text)) return true;
  const importsUnittest = /^\s*(?:import\s+unittest\b|from\s+unittest\b)/m.test(text);
  return importsUnittest && /^\s*class\s+\w+\s*\(/m.test(text);
}
