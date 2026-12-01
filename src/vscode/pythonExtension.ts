import * as vscode from 'vscode';

/**
 * The part of the Python extension's public API (`ms-python.python`, the one the npm package
 * `@vscode/python-extension` describes) used here: the interpreter of a folder and its changes.
 * Typed here instead of adding the package, as the Git extension's API is in GitLocator.
 */
interface PythonApi {
  readonly ready?: Promise<void>;
  readonly environments: {
    getActiveEnvironmentPath(resource?: vscode.Uri | vscode.WorkspaceFolder): { readonly id: string; readonly path: string };
    resolveEnvironment(environment: { readonly id: string; readonly path: string } | string): Promise<
      { readonly executable: { readonly uri?: vscode.Uri } } | undefined
    >;
    readonly onDidChangeActiveEnvironmentPath: vscode.Event<{
      readonly id: string;
      readonly path: string;
      readonly resource?: vscode.WorkspaceFolder | vscode.Uri;
    }>;
  };
}

const PYTHON_EXTENSION_ID = 'ms-python.python';
const RESOLVE_TIMEOUT_MS = 10_000;

/** Reads the interpreter the Python extension selected for each folder. Works without that extension (returns undefined). */
export class PythonExtension implements vscode.Disposable {
  private api: Promise<PythonApi | undefined> | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly changed = new vscode.EventEmitter<vscode.Uri | undefined>();
  /** The interpreter of a folder changed (undefined: of every folder). */
  readonly onDidChangeInterpreter = this.changed.event;

  constructor(private readonly log: (line: string) => void) {}

  private getApi(): Promise<PythonApi | undefined> {
    this.api ??= (async () => {
      const extension = vscode.extensions.getExtension<PythonApi>(PYTHON_EXTENSION_ID);
      if (!extension) {
        this.log('The Python extension (ms-python.python) is not installed: using the folders\' .venv or venv, else python from the PATH.');
        return undefined;
      }
      try {
        const api = extension.isActive ? extension.exports : await extension.activate();
        await api.ready;
        this.disposables.push(
          api.environments.onDidChangeActiveEnvironmentPath((event) => {
            const resource = event.resource;
            this.changed.fire(resource === undefined ? undefined : resource instanceof vscode.Uri ? resource : resource.uri);
          }),
        );
        return api;
      } catch (error) {
        this.log(`The Python extension could not be used: ${String(error)}`);
        return undefined;
      }
    })();
    return this.api;
  }

  /** Path of the interpreter selected for `folder` (may not exist on disk), or undefined. */
  async selectedInterpreter(folder: vscode.WorkspaceFolder): Promise<string | undefined> {
    const api = await this.getApi();
    if (!api) return undefined;
    try {
      const active = api.environments.getActiveEnvironmentPath(folder.uri);
      if (!active?.path) return undefined;
      const resolved = await Promise.race([
        api.environments.resolveEnvironment(active).catch(() => undefined),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), RESOLVE_TIMEOUT_MS)),
      ]);
      return resolved?.executable.uri?.fsPath ?? active.path;
    } catch (error) {
      this.log(`Could not read the interpreter of ${folder.name} from the Python extension: ${String(error)}`);
      return undefined;
    }
  }

  dispose(): void {
    this.changed.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}
