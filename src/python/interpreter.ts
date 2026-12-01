import * as fs from 'node:fs';
import * as path from 'node:path';

export type InterpreterSource = 'python-extension' | 'venv' | 'path';

export interface InterpreterChoice {
  /** Absolute path of python(.exe), or `python` to take the one on the PATH. */
  readonly executable: string;
  readonly source: InterpreterSource;
  /** The interpreter the Python extension has for the folder, when it does not exist on disk. */
  readonly deadSelection?: string;
  /** The Python extension's interpreter, existing but outside the folder, set aside for the folder's own venv. */
  readonly setAside?: string;
}

/** `Scripts\python.exe` on Windows, `bin/python` elsewhere. */
export function venvExecutable(venv: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python');
}

/**
 * The virtual environments at the root of a folder, whatever their name: the folders holding a
 * `pyvenv.cfg`, sorted by name.
 */
export function findRootVenvs(folder: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(folder, e.name, 'pyvenv.cfg')))
    .map((e) => path.join(folder, e.name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The executable inside an environment folder (some APIs give the folder, not the executable). */
function executableIn(selected: string, isFile: (p: string) => boolean, platform: NodeJS.Platform): string | undefined {
  if (isFile(selected)) return selected;
  const inside =
    platform === 'win32'
      ? [path.join(selected, 'Scripts', 'python.exe'), path.join(selected, 'python.exe')]
      : [path.join(selected, 'bin', 'python')];
  return inside.find(isFile);
}

const same = (a: string, b: string): boolean => path.relative(a, b) === '';

/** Among several root venvs: the selected one, else `.venv`, else `venv`, else the first by name. */
function pickVenv(venvs: readonly string[], selectedVenv: string | undefined): string {
  const byName = (name: string): string | undefined => venvs.find((v) => path.basename(v) === name);
  return (selectedVenv && venvs.find((v) => same(v, selectedVenv))) || byName('.venv') || byName('venv') || venvs[0]!;
}

/**
 * The interpreter for a folder, like PyCharm's project interpreter:
 * 1. the virtual environment at the folder's root, whatever its name (when there are several: the
 *    one the Python extension selected, else `.venv`, else `venv`, else the first by name). For a
 *    folder nobody configured, the Python extension answers with a global interpreter that lacks
 *    the project's packages;
 * 2. else the interpreter the Python extension selected (global, conda, a venv kept elsewhere);
 * 3. else `python` from the PATH.
 * `deadSelection`: the selected interpreter does not exist, the caller warns.
 */
export function chooseInterpreter(
  selected: string | undefined,
  rootVenvs: readonly string[],
  isFile: (p: string) => boolean,
  platform: NodeJS.Platform = process.platform,
): InterpreterChoice {
  const usable = selected ? executableIn(selected, isFile, platform) : undefined;
  const dead = selected && !usable ? { deadSelection: selected } : {};
  const venvs = rootVenvs.filter((v) => isFile(venvExecutable(v, platform)));
  if (venvs.length > 0) {
    const selectedVenv = usable ? path.dirname(path.dirname(usable)) : undefined;
    const executable = venvExecutable(pickVenv(venvs, selectedVenv), platform);
    const setAside = usable && !same(usable, executable) ? { setAside: usable } : {};
    return { executable, source: 'venv', ...dead, ...setAside };
  }
  if (usable) return { executable: usable, source: 'python-extension' };
  return { executable: 'python', source: 'path', ...dead };
}
