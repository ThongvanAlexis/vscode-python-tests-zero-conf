import * as path from 'node:path';
import type {
  CollectedEvent,
  PytestDiscoveryEvent,
  PytestErrorEvent,
  PytestTestEvent,
  UnittestDiscoveryEvent,
} from './protocol';

export type NodeKind = 'root' | 'folder' | 'file' | 'class' | 'function' | 'test' | 'error';

/** One node of a project's test tree, before it becomes a VS Code TestItem. */
export interface TestNode {
  /** Unique in the project, stable from one discovery to the next. */
  readonly id: string;
  label: string;
  readonly kind: NodeKind;
  /** Absolute path of the folder or file; '' for an error without a file. */
  path: string;
  /** 0-based line of the definition. */
  line?: number;
  /** Shown in red on the node: an import error, a collection error. */
  error?: string;
  children: TestNode[];
  /** pytest: node id (prefix) relative to pytest's rootdir, and the command-line argument that runs the node. */
  pytest?: { readonly nodeid: string; readonly arg: string };
  /** unittest: where to import from and the dotted name `TestLoader.loadTestsFromName` takes. */
  unittest?: { readonly importRoot: string; readonly name: string };
  /** Leaves only: the id results come back with. */
  resultKey?: string;
}

const posix = (p: string): string => p.split(path.sep).join('/');

/** Builds folders and files of a tree, folders created on demand from the project root. */
class Skeleton {
  readonly root: TestNode;
  private readonly nodes = new Map<string, TestNode>();

  constructor(
    readonly projectRoot: string,
    private readonly fileExtras: (file: string, rel: string) => Pick<TestNode, 'pytest' | 'unittest'>,
    private readonly folderExtras: (dir: string, rel: string) => Pick<TestNode, 'pytest'>,
    rootExtras: Pick<TestNode, 'pytest'>,
  ) {
    this.root = { id: 'root', label: path.basename(projectRoot), kind: 'root', path: projectRoot, children: [], ...rootExtras };
  }

  folder(dir: string): TestNode {
    const rel = path.relative(this.projectRoot, dir);
    if (rel === '') return this.root;
    const id = `folder:${posix(rel)}`;
    let node = this.nodes.get(id);
    if (!node) {
      const parent = this.folder(path.dirname(dir));
      node = { id, label: path.basename(dir), kind: 'folder', path: dir, children: [], ...this.folderExtras(dir, rel) };
      this.nodes.set(id, node);
      parent.children.push(node);
    }
    return node;
  }

  file(file: string): TestNode {
    const rel = path.relative(this.projectRoot, file);
    const id = `file:${posix(rel)}`;
    let node = this.nodes.get(id);
    if (!node) {
      const parent = this.folder(path.dirname(file));
      node = { id, label: path.basename(file), kind: 'file', path: file, children: [], ...this.fileExtras(file, rel) };
      this.nodes.set(id, node);
      parent.children.push(node);
    }
    return node;
  }

  child(parent: TestNode, make: () => TestNode, id: string): TestNode {
    let node = this.nodes.get(id);
    if (!node) {
      node = make();
      this.nodes.set(id, node);
      parent.children.push(node);
    }
    return node;
  }

  addError(node: TestNode, message: string): void {
    node.error = node.error ? `${node.error}\n\n${message}` : message;
  }
}

/**
 * The tree of a pytest project, from the events of `--collect-only` with the ptzc_pytest plugin:
 * folders → files → classes → functions → tests (parametrized cases under their function).
 */
export function buildPytestTree(projectRoot: string, events: readonly PytestDiscoveryEvent[]): TestNode {
  const collected = events.find((e): e is CollectedEvent => e.t === 'collected');
  const rootdir = collected?.rootdir ?? projectRoot;
  const nodeidOf = (p: string): string => posix(path.relative(rootdir, p));
  const skeleton = new Skeleton(
    projectRoot,
    (file, rel) => ({ pytest: { nodeid: nodeidOf(file), arg: rel } }),
    (dir, rel) => ({ pytest: { nodeid: nodeidOf(dir), arg: rel } }),
    { pytest: { nodeid: '', arg: '' } },
  );
  const fileOf = (id: string, file: string | null): string =>
    file ?? path.resolve(rootdir, id.split('::')[0] ?? '');

  for (const event of events) {
    if (event.t === 'test') addPytestTest(skeleton, event, fileOf(event.id, event.file));
    else if (event.t === 'error') addPytestError(skeleton, event);
  }
  return compressFolders(skeleton.root);
}

/** The command-line argument for a node below a file: the file's argument, then the rest of the node id. */
function argBelow(file: TestNode, nodeid: string): string {
  const cut = nodeid.indexOf('::');
  return cut < 0 ? nodeid : `${file.pytest!.arg}${nodeid.slice(cut)}`;
}

function addPytestTest(skeleton: Skeleton, event: PytestTestEvent, file: string): void {
  const fileNode = skeleton.file(file);
  let parent = fileNode;
  for (const p of event.parents) {
    const id = `pytest:${p.id}`;
    const before = parent;
    parent = skeleton.child(
      before,
      () => ({
        id,
        label: p.name,
        kind: p.kind === 'function' ? 'function' : 'class',
        path: file,
        ...(p.line !== null ? { line: p.line } : {}),
        children: [],
        pytest: { nodeid: p.id, arg: argBelow(fileNode, p.id) },
      }),
      id,
    );
  }
  const label =
    parent.kind === 'function' && event.name.startsWith(parent.label) && event.name.length > parent.label.length
      ? event.name.slice(parent.label.length)
      : event.name;
  skeleton.child(
    parent,
    () => ({
      id: `pytest:${event.id}`,
      label,
      kind: 'test',
      path: file,
      ...(event.line !== null ? { line: event.line } : {}),
      children: [],
      pytest: { nodeid: event.id, arg: argBelow(fileNode, event.id) },
      resultKey: event.id,
    }),
    `pytest:${event.id}`,
  );
}

function addPytestError(skeleton: Skeleton, event: PytestErrorEvent): void {
  if (event.file) {
    const node = event.file.endsWith('.py') ? skeleton.file(event.file) : skeleton.folder(event.file);
    skeleton.addError(node, event.message);
    return;
  }
  const id = `error:${event.id}`;
  const node = skeleton.child(
    skeleton.root,
    () => ({ id, label: event.id || 'pytest', kind: 'error', path: '', children: [] }),
    id,
  );
  skeleton.addError(node, event.message);
}

/** The discovery of one import root (one Python process). */
export interface UnittestGroup {
  readonly importRoot: string;
  /** Module name → absolute file path. */
  readonly modules: ReadonlyMap<string, string>;
  readonly events: readonly UnittestDiscoveryEvent[];
  /** Set when the process failed before writing a result for every module. */
  readonly failure?: string;
}

/** Key of a unittest leaf: `<import root>|<TestCase.id()>`. */
export const unittestResultKey = (importRoot: string, testId: string): string => `${importRoot}|${testId}`;

/**
 * The tree of a unittest project: folders → files → classes → test methods. Every test file the
 * scan kept gets a node, so a file that does not import shows its error instead of disappearing.
 */
export function buildUnittestTree(projectRoot: string, groups: readonly UnittestGroup[]): TestNode {
  const moduleOf = new Map<string, { readonly importRoot: string; readonly name: string }>();
  for (const group of groups) {
    for (const [module, file] of group.modules) moduleOf.set(file, { importRoot: group.importRoot, name: module });
  }
  const skeleton = new Skeleton(
    projectRoot,
    (file) => {
      const unittest = moduleOf.get(file);
      return unittest ? { unittest } : {};
    },
    () => ({}),
    {},
  );
  for (const group of groups) {
    const reported = new Set<string>();
    for (const file of group.modules.values()) skeleton.file(file);
    for (const event of group.events) {
      if (event.t === 'error') {
        const file = group.modules.get(event.module);
        reported.add(event.module);
        if (file) skeleton.addError(skeleton.file(file), event.message);
        continue;
      }
      if (event.t !== 'test') continue;
      reported.add(event.module);
      const file = group.modules.get(event.module);
      if (!file) continue;
      const fileNode = skeleton.file(file);
      const rel = posix(path.relative(projectRoot, file));
      const classId = `class:${rel}::${event.class}`;
      const classNode = skeleton.child(
        fileNode,
        () => ({
          id: classId,
          label: event.class,
          kind: 'class',
          path: file,
          ...(event.classLine !== null ? { line: event.classLine - 1 } : {}),
          children: [],
          unittest: { importRoot: group.importRoot, name: `${event.module}.${event.class}` },
        }),
        classId,
      );
      const testId = `test:${rel}::${event.class}.${event.method}`;
      skeleton.child(
        classNode,
        () => ({
          id: testId,
          label: event.method,
          kind: 'test',
          path: file,
          ...(event.line !== null ? { line: event.line - 1 } : {}),
          children: [],
          unittest: { importRoot: group.importRoot, name: `${event.module}.${event.class}.${event.method}` },
          resultKey: unittestResultKey(group.importRoot, event.id),
        }),
        testId,
      );
    }
    if (group.failure) {
      for (const [module, file] of group.modules) {
        if (!reported.has(module)) skeleton.addError(skeleton.file(file), group.failure);
      }
    }
  }
  return compressFolders(skeleton.root);
}

/** Merges chains of folders that only hold one folder: `tools` → `design-export` becomes `tools/design-export`. */
export function compressFolders(node: TestNode): TestNode {
  node.children = node.children.map((child) => {
    let current = child;
    while (
      current.kind === 'folder' &&
      current.error === undefined &&
      current.children.length === 1 &&
      current.children[0]!.kind === 'folder'
    ) {
      const only = current.children[0]!;
      only.label = `${current.label}/${only.label}`;
      current = only;
    }
    return compressFolders(current);
  });
  return node;
}

/** Fast lookups over a built tree. */
export class TestTree {
  readonly byId = new Map<string, TestNode>();
  readonly parentOf = new Map<TestNode, TestNode>();
  /** Result id (pytest node id, or unittestResultKey) → leaves. */
  readonly leavesByResult = new Map<string, TestNode[]>();
  /** unittest: `<import root>|<dotted name>` → node (file, class or test). */
  readonly byUnittestName = new Map<string, TestNode>();
  readonly testCount: number;

  constructor(readonly root: TestNode) {
    let count = 0;
    const visit = (node: TestNode): void => {
      this.byId.set(node.id, node);
      if (node.resultKey !== undefined) {
        count++;
        const list = this.leavesByResult.get(node.resultKey);
        if (list) list.push(node);
        else this.leavesByResult.set(node.resultKey, [node]);
      }
      if (node.unittest) this.byUnittestName.set(`${node.unittest.importRoot}|${node.unittest.name}`, node);
      for (const child of node.children) {
        this.parentOf.set(child, node);
        visit(child);
      }
    };
    visit(root);
    this.testCount = count;
  }

  /** Nodes with an error and no tests under them (a file that does not import), at or below the given nodes. */
  errorsUnder(nodes: readonly TestNode[]): TestNode[] {
    const out = new Set<TestNode>();
    const visit = (node: TestNode): void => {
      if (node.error !== undefined && node.children.length === 0) out.add(node);
      node.children.forEach(visit);
    };
    nodes.forEach(visit);
    return [...out];
  }

  /** Leaves under the given nodes, minus those under an excluded node. */
  leavesUnder(nodes: readonly TestNode[], excluded: ReadonlySet<TestNode> = new Set()): TestNode[] {
    const out = new Set<TestNode>();
    const visit = (node: TestNode): void => {
      if (excluded.has(node)) return;
      if (node.resultKey !== undefined) out.add(node);
      node.children.forEach(visit);
    };
    nodes.forEach(visit);
    return [...out];
  }

  /** True when `node` is `ancestor` or below it. */
  isWithin(node: TestNode, ancestor: TestNode): boolean {
    for (let current: TestNode | undefined = node; current; current = this.parentOf.get(current)) {
      if (current === ancestor) return true;
    }
    return false;
  }
}
