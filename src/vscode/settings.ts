import * as vscode from 'vscode';
import type { FrameworkSetting } from '../core/framework';

export const SECTION = 'pythonTestsZeroConfig';

const FRAMEWORKS: readonly FrameworkSetting[] = ['auto', 'pytest', 'unittest', 'off'];

export function frameworkSetting(folder: vscode.WorkspaceFolder): FrameworkSetting {
  const value = vscode.workspace.getConfiguration(SECTION, folder.uri).get<string>('framework', 'auto');
  return (FRAMEWORKS as readonly string[]).includes(value) ? (value as FrameworkSetting) : 'auto';
}

/**
 * True when the user turned on the Python extension's own testing for this folder: then that
 * extension shows the tests, and showing them here too would list every test twice. Both settings
 * default to false, so true can only come from a value the user wrote (user, workspace or folder).
 */
export function pythonExtensionTestingEnabled(folder: vscode.WorkspaceFolder): boolean {
  const config = vscode.workspace.getConfiguration('python.testing', folder.uri);
  return config.get<boolean>('pytestEnabled') === true || config.get<boolean>('unittestEnabled') === true;
}
