/** What the extension does with one workspace folder. */
export type Framework = 'pytest' | 'unittest' | 'none';

/** `pythonTestsZeroConfig.framework`. */
export type FrameworkSetting = 'auto' | 'pytest' | 'unittest' | 'off';

export interface FolderFacts {
  /** `python.testing.pytestEnabled` or `unittestEnabled` explicitly set to true, at any level. */
  readonly pythonExtensionEnabled: boolean;
  readonly setting: FrameworkSetting;
  /** Root file holding a pytest section (`pyproject.toml`…). */
  readonly pytestConfig: string | undefined;
  /** A `conftest.py`, relative to the folder. */
  readonly conftest: string | undefined;
  /** undefined: not asked (not needed). */
  readonly pytestInstalled: boolean | undefined;
  /** Test files whose text looks like unittest. */
  readonly unittestFileCount: number;
  /** Shown in messages. */
  readonly interpreter: string;
}

export interface Decision {
  readonly framework: Framework;
  /** Why, in one sentence, for the log. */
  readonly reason: string;
  /** Something the user must know (shown on the folder's node in the Testing view). */
  readonly problem?: string;
}

/** True when the decision needs to know whether pytest is installed. */
export function needsPytestProbe(facts: Omit<FolderFacts, 'pytestInstalled'>): boolean {
  if (facts.pythonExtensionEnabled || facts.setting === 'off' || facts.setting === 'unittest') return false;
  return facts.setting === 'pytest' || facts.pytestConfig !== undefined || facts.conftest !== undefined;
}

/**
 * The PyCharm "autodetect" rule, made safe for discovery at startup: pytest when the project says it
 * uses pytest (a pytest section or a conftest.py), unittest when test files hold TestCase classes.
 * pytest is not chosen just because it is installed: without a configuration it would import every
 * `test_*.py` and `*_test.py`, scripts included.
 */
export function decideFramework(facts: FolderFacts): Decision {
  if (facts.pythonExtensionEnabled) {
    return { framework: 'none', reason: 'python.testing is enabled for this folder: the Python extension handles it' };
  }
  switch (facts.setting) {
    case 'off':
      return { framework: 'none', reason: 'pythonTestsZeroConfig.framework is "off"' };
    case 'unittest':
      return { framework: 'unittest', reason: 'pythonTestsZeroConfig.framework is "unittest"' };
    case 'pytest':
      return facts.pytestInstalled
        ? { framework: 'pytest', reason: 'pythonTestsZeroConfig.framework is "pytest"' }
        : {
            framework: 'none',
            reason: 'pythonTestsZeroConfig.framework is "pytest" but pytest is missing',
            problem: `pytest is not installed in ${facts.interpreter}.`,
          };
    case 'auto':
      break;
  }
  const pytestSign = facts.pytestConfig ?? facts.conftest;
  if (pytestSign !== undefined) {
    if (facts.pytestInstalled) return { framework: 'pytest', reason: `pytest configuration found (${pytestSign})` };
    const problem = `This folder is set up for pytest (${pytestSign}), but pytest is not installed in ${facts.interpreter}.`;
    if (facts.unittestFileCount > 0) {
      return { framework: 'unittest', reason: 'pytest is missing; unittest tests found', problem: `${problem} Showing its unittest tests only.` };
    }
    return { framework: 'none', reason: 'pytest is missing', problem };
  }
  if (facts.unittestFileCount > 0) {
    return { framework: 'unittest', reason: `${facts.unittestFileCount} test file(s) with unittest.TestCase classes` };
  }
  return { framework: 'none', reason: 'no pytest configuration and no unittest test file' };
}
