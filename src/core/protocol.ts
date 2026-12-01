/**
 * Events written by the Python helpers (python/ptzc_pytest.py and python/ptzc_unittest.py), one
 * JSON object per line in the report file.
 */

/** How a test ended. `xfailed`: an expected failure (pytest xfail, unittest expectedFailure). */
export type Outcome = 'passed' | 'failed' | 'error' | 'skipped' | 'xfailed';

export interface PytestParent {
  readonly id: string;
  readonly name: string;
  /** `class` for a collector (class, nested class), `function` for the function of a parametrized test. */
  readonly kind: 'class' | 'function';
  /** 0-based. */
  readonly line: number | null;
}

/** A collected pytest test. `parents`: the collectors between the file and the test (classes, and the function of a parametrized test). */
export interface PytestTestEvent {
  readonly t: 'test';
  readonly id: string;
  readonly name: string;
  readonly file: string | null;
  /** 0-based. */
  readonly line: number | null;
  readonly parents: readonly PytestParent[];
}

/** A pytest collector that failed (a file that does not import, a bad parametrization). */
export interface PytestErrorEvent {
  readonly t: 'error';
  readonly id: string;
  readonly file: string | null;
  readonly message: string;
}

/** A unittest test found in a module. `id` is `TestCase.id()`. Lines are 1-based. */
export interface UnittestTestEvent {
  readonly t: 'test';
  readonly id: string;
  readonly module: string;
  readonly class: string;
  readonly method: string;
  readonly line: number | null;
  readonly classLine: number | null;
}

/** A module that could not be imported or loaded. */
export interface UnittestErrorEvent {
  readonly t: 'error';
  readonly module: string;
  readonly message: string;
}

export interface CollectedEvent {
  readonly t: 'collected';
  readonly count: number;
  /** pytest only: the folder node ids are relative to. */
  readonly rootdir?: string | null;
}

export interface StartEvent {
  readonly t: 'start';
  readonly id: string;
}

export interface ResultEvent {
  readonly t: 'result';
  readonly id: string;
  readonly outcome: Outcome;
  /** Seconds. */
  readonly duration: number | null;
  /** Full failure text (traceback). */
  readonly message: string | null;
  /** One line: the exception, or the skip reason. */
  readonly short: string | null;
  /** 1-based line of the failure in the test's file. */
  readonly line: number | null;
}

/** unittest: setUpClass, setUpModule… failed. `description` is like `setUpClass (module.Class)`. */
export interface FixtureErrorEvent {
  readonly t: 'fixture-error';
  readonly description: string;
  readonly message: string;
  readonly short: string | null;
}

/** unittest: a selected name could not be loaded. */
export interface LoadErrorEvent {
  readonly t: 'load-error';
  readonly id: string;
  readonly message: string;
}

export interface FinishedEvent {
  readonly t: 'finished';
  readonly exitstatus: number;
}

export type RunEvent = StartEvent | ResultEvent | FixtureErrorEvent | LoadErrorEvent | FinishedEvent;
export type PytestDiscoveryEvent = PytestTestEvent | PytestErrorEvent | CollectedEvent | FinishedEvent;
export type UnittestDiscoveryEvent = UnittestTestEvent | UnittestErrorEvent | CollectedEvent;
