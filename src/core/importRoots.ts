import * as path from 'node:path';

export interface ImportTarget {
  /** The folder put first on `sys.path`: the first folder above the file without `__init__.py`. */
  readonly importRoot: string;
  /** Dotted module name from there: `test_x`, or `pkg.test_x` when the file is in a package. */
  readonly module: string;
}

/**
 * Where to import a test file from, the way pytest's default `prepend` mode does it: climb from the
 * file's folder while the folder is a package (has `__init__.py`). `tests/test_x.py` without
 * `__init__.py` gives (`tests`, `test_x`); `tests/func/test_y.py` with only `tests/func/__init__.py`
 * gives (`tests`, `func.test_y`), so its relative imports work.
 */
export function importTarget(file: string, isPackage: (dir: string) => boolean): ImportTarget {
  const parts = [path.basename(file, '.py')];
  let dir = path.dirname(file);
  for (;;) {
    const parent = path.dirname(dir);
    if (parent === dir || !isPackage(dir)) break;
    parts.unshift(path.basename(dir));
    dir = parent;
  }
  return { importRoot: dir, module: parts.join('.') };
}

/** Groups test files by import root, in first-seen order. Values: module name → file. */
export function groupByImportRoot(
  files: readonly string[],
  isPackage: (dir: string) => boolean,
): Map<string, Map<string, string>> {
  const groups = new Map<string, Map<string, string>>();
  for (const file of files) {
    const target = importTarget(file, isPackage);
    let modules = groups.get(target.importRoot);
    if (!modules) groups.set(target.importRoot, (modules = new Map()));
    modules.set(target.module, file);
  }
  return groups;
}
