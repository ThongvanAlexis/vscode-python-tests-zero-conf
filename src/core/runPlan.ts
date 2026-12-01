import type { TestNode } from './testTree';

/** Above this many characters of arguments, the selection goes through a file instead (Windows caps a command line at 32 767). */
export const MAX_ARGS_LENGTH = 20_000;

export interface PytestPlan {
  /** Positional arguments: empty to run what the project's configuration collects (`testpaths`). */
  readonly args: readonly string[];
  /** Node id prefixes to keep, when the arguments would be too long (undefined: keep all). */
  readonly include?: readonly string[];
  /** Node id prefixes to deselect. */
  readonly exclude: readonly string[];
}

/** True when pytest node id `inner` is `outer` or below it (folder, file, class, function). */
export function nodeidWithin(inner: string, outer: string): boolean {
  if (outer === '') return true;
  if (inner === outer) return true;
  if (!inner.startsWith(outer)) return false;
  const next = inner.charAt(outer.length);
  return next === '/' || next === '[' || inner.startsWith('::', outer.length);
}

/** Keeps only the outermost of the given pytest nodes, once each, in order. */
function outermost(nodes: readonly TestNode[]): TestNode[] {
  const ids = [...new Set(nodes.map((n) => n.pytest!.nodeid))];
  const seen = new Set<string>();
  return nodes.filter((node) => {
    const id = node.pytest!.nodeid;
    if (seen.has(id) || ids.some((other) => other !== id && nodeidWithin(id, other))) return false;
    seen.add(id);
    return true;
  });
}

const length = (args: readonly string[]): number => args.reduce((sum, a) => sum + a.length + 3, 0);

/** What to pass to pytest to run `included` minus `excluded`. */
export function planPytestRun(included: readonly TestNode[], excluded: readonly TestNode[]): PytestPlan {
  const exclude = excluded.filter((n) => n.pytest && n.kind !== 'root').map((n) => n.pytest!.nodeid);
  const nodes = included.filter((n) => n.pytest);
  if (nodes.some((n) => n.kind === 'root')) return { args: [], exclude };
  const kept = outermost(nodes);
  const args = kept.map((n) => n.pytest!.arg);
  if (length(args) <= MAX_ARGS_LENGTH) return { args, exclude };
  // Too long: name the files only (a collection error elsewhere would stop pytest before any
  // test), and let the plugin keep the selected tests in them.
  const files = [...new Set(args.map((a) => a.split('::')[0]!))];
  return { args: length(files) <= MAX_ARGS_LENGTH ? files : [], include: kept.map((n) => n.pytest!.nodeid), exclude };
}

export interface UnittestPlan {
  readonly importRoot: string;
  /** Dotted names for `TestLoader.loadTestsFromName`: modules, classes or test methods. */
  readonly names: readonly string[];
  /** Dotted names to leave out. */
  readonly exclude: readonly string[];
}

const dottedWithin = (inner: string, outer: string): boolean => inner === outer || inner.startsWith(`${outer}.`);

/** One plan per import root (one Python process each), in the order the nodes come. */
export function planUnittestRun(included: readonly TestNode[], excluded: readonly TestNode[]): UnittestPlan[] {
  const names = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, node: TestNode): void => {
    const { importRoot, name } = node.unittest!;
    const list = map.get(importRoot);
    if (list) list.push(name);
    else map.set(importRoot, [name]);
  };
  const collect = (node: TestNode, map: Map<string, string[]>): void => {
    if (node.unittest) add(map, node);
    else node.children.forEach((child) => collect(child, map));
  };
  included.forEach((node) => collect(node, names));
  const excludedNames = new Map<string, string[]>();
  excluded.forEach((node) => collect(node, excludedNames));
  return [...names].map(([importRoot, list]) => ({
    importRoot,
    names: [...new Set(list)].filter((name, _, all) => !all.some((other) => other !== name && dottedWithin(name, other))),
    exclude: excludedNames.get(importRoot) ?? [],
  }));
}

/** `setUpClass (module.Class)` → `module.Class`; `setUpModule (module)` → `module`. */
export function fixtureErrorTarget(description: string): string | undefined {
  const match = /^\s*\w+\s+\(([^()]+)\)\s*$/.exec(description);
  return match?.[1];
}
