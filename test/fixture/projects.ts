/**
 * Small Python projects written into a temporary folder, for the unit tests (real Python) and the
 * integration tests (a real VS Code). Each one copies a situation of a real project.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export type Files = Record<string, string>;

export function writeProject(root: string, files: Files): string {
  fs.rmSync(root, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text.replace(/^\n/, ''));
  }
  return root;
}

/** Marker a script writes when it is imported: discovery must never import it. */
export const IMPORTED_MARKER = 'IMPORTED_BY_DISCOVERY.txt';

/**
 * unittest, like the `tests/` of a project without `__init__.py` (no pytest needed):
 * - tests/test_math_ops.py: passing, failing, erroring, skipped, subtests, expected failure;
 * - tests/test_class_setup.py: setUpClass that raises;
 * - tests/unit/test_same.py and tests/integration/test_same.py: same module name, no __init__.py;
 * - tests/pkg/__init__.py + tests/pkg/test_relative.py: a package with a relative import;
 * - tests/test_broken_import.py: an import that fails;
 * - tools/monitor_test.py: a script named like a test that does its work at import time;
 * - app/calc.py: code under test, imported from the project root.
 */
export const UNITTEST_PROJECT: Files = {
  'app/__init__.py': '',
  'app/calc.py': `
def add(a, b):
    return a + b
`,
  'tests/test_math_ops.py': `
import unittest

from app.calc import add


class MathTests(unittest.TestCase):
    def test_add(self):
        self.assertEqual(add(2, 3), 5)

    def test_add_wrong(self):
        self.assertEqual(add(2, 2), 5)

    def test_raises(self):
        raise RuntimeError("boom")

    @unittest.skip("not today")
    def test_skipped(self):
        pass

    def test_subtests(self):
        for value in (1, 2, 3):
            with self.subTest(value=value):
                self.assertNotEqual(value, 2)

    @unittest.expectedFailure
    def test_expected_failure(self):
        self.assertEqual(1, 2)

    def test_prints(self):
        print("caf\\u00e9 \\u2713 output of a test")


if __name__ == "__main__":
    unittest.main()
`,
  'tests/test_class_setup.py': `
import unittest


class BrokenSetup(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raise ValueError("setUpClass failed")

    def test_never_runs(self):
        pass
`,
  'tests/unit/test_same.py': `
import unittest


class SameUnit(unittest.TestCase):
    def test_unit(self):
        pass
`,
  'tests/integration/test_same.py': `
import unittest


class SameIntegration(unittest.TestCase):
    def test_integration(self):
        pass
`,
  'tests/pkg/__init__.py': '',
  'tests/pkg/helper.py': `
VALUE = 42
`,
  'tests/pkg/test_relative.py': `
import unittest

from .helper import VALUE


class Relative(unittest.TestCase):
    def test_value(self):
        self.assertEqual(VALUE, 42)
`,
  'tests/test_broken_import.py': `
import unittest

import module_that_does_not_exist


class Never(unittest.TestCase):
    def test_x(self):
        pass
`,
  'tools/monitor_test.py': `
import os

with open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "${IMPORTED_MARKER}"), "w") as f:
    f.write("imported")
`,
};

/**
 * pytest, like a project with its own pytest configuration:
 * - pyproject.toml: testpaths = ["tests"], a marker the conftest deselects by default;
 * - tests/conftest.py: deselects `slow` tests unless --slow, prints its own line in the summary;
 * - tests/test_basic.py: functions, a class, parametrized cases, a failure, a skip, an xfail;
 * - tests/sub/test_nested.py: a folder below;
 * - tests/test_collect_error.py: an import that fails at collection;
 * - .hidden/test_outside.py: outside testpaths, must not be collected.
 */
export const PYTEST_PROJECT: Files = {
  'pyproject.toml': `
[project]
name = "fixture"
version = "0"

[tool.pytest.ini_options]
testpaths = ["tests"]
markers = ["slow: deselected unless --slow"]
`,
  'tests/conftest.py': `
import pytest


def pytest_addoption(parser):
    parser.addoption("--slow", action="store_true", default=False)


def pytest_collection_modifyitems(config, items):
    if config.getoption("--slow"):
        return
    kept = [item for item in items if "slow" not in item.keywords]
    dropped = [item for item in items if "slow" in item.keywords]
    if dropped:
        config.hook.pytest_deselected(items=dropped)
        items[:] = kept


def pytest_terminal_summary(terminalreporter):
    terminalreporter.write_line("Fixture batch: free text line written by the project")
`,
  'tests/test_basic.py': `
import pytest


def test_passes():
    assert 1 + 1 == 2


def test_fails():
    value = 3
    assert value == 4


@pytest.mark.parametrize("n", [1, 2, pytest.param(3, id="three [x]")])
def test_param(n):
    assert n != 2


@pytest.mark.skip(reason="skipped on purpose")
def test_skipped():
    pass


@pytest.mark.xfail(reason="known bug")
def test_xfail():
    assert False


@pytest.mark.slow
def test_slow():
    pass


class TestGroup:
    def test_in_class(self):
        pass

    def test_error_in_fixture(self, missing_fixture):
        pass
`,
  'tests/sub/test_nested.py': `
def test_nested():
    print("caf\\u00e9 \\u2713")
`,
  'tests/test_collect_error.py': `
import module_that_does_not_exist


def test_never():
    pass
`,
  '.hidden/test_outside.py': `
def test_outside():
    pass
`,
};
