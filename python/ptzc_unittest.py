"""unittest discovery and runner of the Python Tests (zero config) VS Code extension.

    python ptzc_unittest.py discover --project <root> --import-root <dir> --selection <json file>
    python ptzc_unittest.py run      --project <root> --import-root <dir> --selection <json file>

``--selection`` names a JSON file: ``{"modules": [...]}`` for discover, ``{"names": [dotted names
to run], "exclude": [dotted names to leave out]}`` for run.

The extension finds the test files itself and groups them by import root: the first folder above
the file that has no ``__init__.py``. This script puts that folder first on ``sys.path``, then the
project root, then imports each module by name. So a ``tests/`` folder without ``__init__.py``
works, and so do ``tests/unit/`` and ``tests/integration/``, which ``unittest discover`` no longer
enters since Python 3.11. One process per import root keeps two ``test_x.py`` of different folders
apart, and an import that fails only fails its own file.

Events are written one JSON object per line into the file named by PTZC_REPORT. The ordinary
unittest output (verbosity 2) goes to standard output. Works with Python 3.8+.
"""

from __future__ import annotations

import argparse
import inspect
import json
import os
import sys
import time
import traceback
import unittest

REPORT_VARIABLE = "PTZC_REPORT"


class Writer:
    def __init__(self, filename: str) -> None:
        self._file = open(filename, "a", encoding="utf-8")

    def write(self, event: dict) -> None:
        self._file.write(json.dumps(event, ensure_ascii=False) + "\n")
        self._file.flush()


def set_up_path(project: str, import_root: str) -> None:
    """Import root first, then the project root. This script's own folder is taken out."""
    here = os.path.dirname(os.path.abspath(__file__))
    norm = os.path.normcase
    sys.path[:] = [p for p in sys.path if norm(os.path.abspath(p or ".")) != norm(here)]
    for folder in (project, import_root):
        if norm(folder) not in (norm(p) for p in sys.path):
            sys.path.insert(0, folder)
        else:
            sys.path.remove(next(p for p in sys.path if norm(p) == norm(folder)))
            sys.path.insert(0, folder)
    os.chdir(project)


def iter_tests(suite):
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            for inner in iter_tests(test):
                yield inner
        else:
            yield test


def first_line(obj):
    """1-based line where a function or class is defined, or None."""
    try:
        obj = inspect.unwrap(obj)
    except Exception:
        pass
    code = getattr(obj, "__code__", None)
    if code is not None:
        return code.co_firstlineno
    try:
        return inspect.getsourcelines(obj)[1]
    except Exception:
        return None


def source_file(obj):
    try:
        return os.path.abspath(inspect.getsourcefile(obj) or "")
    except Exception:
        return None


def failed_test_message(test) -> str:
    """The error a loader placeholder (_FailedTest) would raise, with its traceback."""
    method = getattr(test, test._testMethodName, None)
    try:
        if method is not None:
            method()
    except BaseException:
        return traceback.format_exc()
    return str(test)


def discover(project: str, import_root: str, modules, writer: Writer) -> int:
    set_up_path(project, import_root)
    loader = unittest.TestLoader()
    count = 0
    for name in modules:
        try:
            module = __import__(name, fromlist=["*"])
        except BaseException:
            writer.write({"t": "error", "module": name, "message": traceback.format_exc()})
            continue
        errors_before = len(getattr(loader, "errors", []))
        try:
            suite = loader.loadTestsFromModule(module)
        except BaseException:
            writer.write({"t": "error", "module": name, "message": traceback.format_exc()})
            continue
        for message in getattr(loader, "errors", [])[errors_before:]:
            writer.write({"t": "error", "module": name, "message": message})
        module_file = source_file(module)
        for test in iter_tests(suite):
            cls = type(test)
            if cls.__name__ == "_FailedTest":
                writer.write({"t": "error", "module": name, "message": failed_test_message(test)})
                continue
            method_name = getattr(test, "_testMethodName", None)
            if method_name is None:  # a plain TestSuite member that is not a TestCase
                continue
            test_id = test.id()
            method = getattr(cls, method_name, None)
            method_file = source_file(method) if method is not None else None
            writer.write({
                "t": "test",
                "id": test_id,
                "module": name,
                "class": cls.__qualname__,
                "method": method_name,
                "line": first_line(method) if method_file == module_file else None,
                "classLine": first_line(cls) if source_file(cls) == module_file else None,
            })
            count += 1
    writer.write({"t": "collected", "count": count})
    return 0


class EventResult(unittest.TextTestResult):
    """TextTestResult that also writes one event per test."""

    writer = None  # set before the run

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self._started = {}
        self._subtest_failures = {}

    def _emit(self, test, outcome, message=None, short=None, err=None) -> None:
        test_id = test.id()
        start = self._started.pop(test_id, None)
        event = {"t": "result", "id": test_id, "outcome": outcome,
                 "duration": None if start is None else time.perf_counter() - start,
                 "message": message, "short": short, "line": None}
        if err is not None:
            event["line"] = self._failure_line(test, err)
        self.writer.write(event)

    @staticmethod
    def _failure_line(test, err):
        """1-based line of the deepest traceback frame in the test's own module file."""
        module = sys.modules.get(type(test).__module__)
        target = source_file(module) if module is not None else None
        if not target:
            return None
        line = None
        tb = err[2]
        while tb is not None:
            if os.path.normcase(os.path.abspath(tb.tb_frame.f_code.co_filename)) == os.path.normcase(target):
                line = tb.tb_lineno
            tb = tb.tb_next
        return line

    @staticmethod
    def _short(err):
        try:
            return "".join(traceback.format_exception_only(err[0], err[1])).strip()
        except Exception:
            return None

    def startTest(self, test) -> None:
        super().startTest(test)
        self._started[test.id()] = time.perf_counter()
        self.writer.write({"t": "start", "id": test.id()})

    def stopTest(self, test) -> None:
        super().stopTest(test)
        failures = self._subtest_failures.pop(test.id(), None)
        if failures and test.id() in self._started:
            # Only subtests failed: the test itself reported nothing else.
            outcome = "error" if any(kind == "error" for kind, _, _ in failures) else "failed"
            message = "\n\n".join("%s\n%s" % (description, text) for _, description, text in failures)
            self._emit(test, outcome, message, failures[0][1])

    def addSuccess(self, test) -> None:
        super().addSuccess(test)
        if test.id() not in self._subtest_failures:
            self._emit(test, "passed")

    def addFailure(self, test, err) -> None:
        super().addFailure(test, err)
        self._emit(test, "failed", self._exc_info_to_string(err, test), self._short(err), err)

    def addError(self, test, err) -> None:
        super().addError(test, err)
        if not hasattr(test, "_testMethodName"):
            # setUpClass, setUpModule and the like: _ErrorHolder("setUpClass (module.Class)").
            description = getattr(test, "description", str(test))
            self.writer.write({"t": "fixture-error", "description": description,
                               "message": self._exc_info_to_string(err, test), "short": self._short(err)})
            return
        self._emit(test, "error", self._exc_info_to_string(err, test), self._short(err), err)

    def addSkip(self, test, reason) -> None:
        super().addSkip(test, reason)
        if not hasattr(test, "_testMethodName"):
            return
        self._emit(test, "skipped", reason, reason)

    def addExpectedFailure(self, test, err) -> None:
        super().addExpectedFailure(test, err)
        self._emit(test, "xfailed", self._exc_info_to_string(err, test), "expected failure")

    def addUnexpectedSuccess(self, test) -> None:
        super().addUnexpectedSuccess(test)
        self._emit(test, "failed", "Unexpected success: the test is marked expectedFailure but passed.",
                   "unexpected success")

    def addSubTest(self, test, subtest, err) -> None:
        super().addSubTest(test, subtest, err)
        if err is not None:
            kind = "failed" if issubclass(err[0], test.failureException) else "error"
            self._subtest_failures.setdefault(test.id(), []).append(
                (kind, subtest.id(), self._exc_info_to_string(err, test)))


def _within(test_id: str, name: str) -> bool:
    return test_id == name or test_id.startswith(name + ".")


def run(project: str, import_root: str, names, exclude, writer: Writer) -> int:
    set_up_path(project, import_root)
    loader = unittest.TestLoader()
    suite = unittest.TestSuite()
    for name in names:
        try:
            loaded = loader.loadTestsFromName(name)
        except BaseException:
            writer.write({"t": "load-error", "id": name, "message": traceback.format_exc()})
            continue
        for test in iter_tests(loaded):
            if type(test).__name__ == "_FailedTest":
                writer.write({"t": "load-error", "id": name, "message": failed_test_message(test)})
            elif not any(_within(test.id(), excluded) for excluded in exclude):
                suite.addTest(test)
    EventResult.writer = writer
    runner = unittest.TextTestRunner(stream=sys.stdout, verbosity=2, resultclass=EventResult)
    result = runner.run(suite)
    writer.write({"t": "finished", "exitstatus": 0 if result.wasSuccessful() else 1})
    return 0 if result.wasSuccessful() else 1


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="ptzc_unittest")
    parser.add_argument("command", choices=["discover", "run"])
    parser.add_argument("--project", required=True)
    parser.add_argument("--import-root", required=True)
    parser.add_argument("--selection", required=True)
    args = parser.parse_args(argv)
    writer = Writer(os.environ[REPORT_VARIABLE])
    with open(args.selection, encoding="utf-8") as handle:
        selection = json.load(handle)
    project = os.path.abspath(args.project)
    import_root = os.path.abspath(args.import_root)
    if args.command == "discover":
        return discover(project, import_root, selection["modules"], writer)
    return run(project, import_root, selection["names"], selection.get("exclude") or [], writer)


if __name__ == "__main__":
    sys.exit(main())
