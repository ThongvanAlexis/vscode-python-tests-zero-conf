"""pytest plugin of the Python Tests (zero config) VS Code extension.

Loaded with ``-p ptzc_pytest`` (this folder is put on PYTHONPATH). It changes nothing in how pytest
reads the project: it only writes, one JSON object per line, what was collected and how each test
ended, into the file named by the PTZC_REPORT environment variable. The terminal output stays the
project's own, so lines a project adds to it never get in the way.

Optional PTZC_SELECTION: a JSON file ``{"include": [...], "exclude": [...]}`` of node id prefixes.
Collected tests outside ``include`` (when it is given) or inside ``exclude`` are deselected, the
same way ``-k`` or ``-m`` deselect.

Under pytest-xdist, only the main process writes: xdist hands every report of its worker processes
back to it through the same hooks. Works with Python 3.8+ and pytest 6+.
"""

from __future__ import annotations

import json
import os

import pytest

REPORT_VARIABLE = "PTZC_REPORT"
SELECTION_VARIABLE = "PTZC_SELECTION"


def _is_xdist_worker(config) -> bool:
    return hasattr(config, "workerinput")


def _node_path(node):
    """Absolute path of a node's file as a string, or None."""
    path = getattr(node, "path", None)  # pytest 7+
    if path is None:
        path = getattr(node, "fspath", None)
    return None if path is None else str(path)


def _matches(nodeid: str, prefix: str) -> bool:
    if nodeid == prefix:
        return True
    if not nodeid.startswith(prefix):
        return False
    rest = nodeid[len(prefix):]
    # A folder or file prefix ("tests", "tests/test_a.py"), a class or function ("::"), or the
    # function of a parametrized test ("test_x" for "test_x[1]").
    return rest.startswith("/") or rest.startswith("::") or rest.startswith("[")


def _file_index(chain) -> int:
    """Index in ``chain`` of the collector of the file, or -1."""
    file_class = getattr(pytest, "File", None)
    for index in range(len(chain) - 1, -1, -1):
        node = chain[index]
        if file_class is not None and isinstance(node, file_class):
            return index
        if isinstance(node, pytest.Module):
            return index
    return -1


def _line_of(node):
    """0-based line where the node is defined, or None."""
    try:
        location = node.reportinfo()
    except Exception:
        return None
    line = location[1] if len(location) > 1 else None
    return line if isinstance(line, int) else None


def _failure_line(report, test_file):
    """1-based line of the deepest traceback entry in the test's own file, or None."""
    longrepr = getattr(report, "longrepr", None)
    traceback = getattr(longrepr, "reprtraceback", None)
    entries = getattr(traceback, "reprentries", None) or []
    line = None
    for entry in entries:
        location = getattr(entry, "reprfileloc", None)
        if location is None or test_file is None:
            continue
        try:
            same = os.path.normcase(os.path.abspath(str(location.path))) == os.path.normcase(test_file)
        except Exception:
            same = False
        if same:
            line = location.lineno
    if line is None:
        crash = getattr(longrepr, "reprcrash", None)
        if crash is not None and test_file is not None:
            try:
                if os.path.normcase(os.path.abspath(str(crash.path))) == os.path.normcase(test_file):
                    line = crash.lineno
            except Exception:
                pass
    return line


def _short_message(report):
    longrepr = getattr(report, "longrepr", None)
    crash = getattr(longrepr, "reprcrash", None)
    message = getattr(crash, "message", None)
    if message:
        return str(message)
    if isinstance(longrepr, tuple) and len(longrepr) == 3:  # skip: (path, line, reason)
        return str(longrepr[2])
    return None


class _Writer:
    def __init__(self, filename: str) -> None:
        self._file = open(filename, "a", encoding="utf-8")

    def write(self, event: dict) -> None:
        self._file.write(json.dumps(event, ensure_ascii=False) + "\n")
        self._file.flush()

    def close(self) -> None:
        self._file.close()


class _Selection:
    """Deselects what the extension did not ask for. Runs in every process, xdist workers included."""

    def __init__(self, include, exclude) -> None:
        self._include = include
        self._exclude = exclude

    @pytest.hookimpl(trylast=True)
    def pytest_collection_modifyitems(self, config, items) -> None:
        kept = []
        dropped = []
        for item in items:
            wanted = self._include is None or any(_matches(item.nodeid, p) for p in self._include)
            if wanted and any(_matches(item.nodeid, p) for p in self._exclude):
                wanted = False
            (kept if wanted else dropped).append(item)
        if dropped:
            config.hook.pytest_deselected(items=dropped)
            items[:] = kept


class _Reporter:
    """Writes the collected tests and the outcome of each test. Main process only."""

    def __init__(self, writer: _Writer) -> None:
        self._writer = writer
        self._outcomes = {}
        self._files = {}

    # Collection -------------------------------------------------------------------------------

    def pytest_collectreport(self, report) -> None:
        if not report.failed:
            return
        path = None
        fspath = getattr(report, "fspath", None)
        if fspath:
            path = os.path.abspath(str(fspath))
        self._writer.write({
            "t": "error",
            "id": report.nodeid,
            "file": path,
            "message": getattr(report, "longreprtext", None) or str(report.longrepr),
        })

    @pytest.hookimpl(trylast=True)
    def pytest_collection_finish(self, session) -> None:
        for item in session.items:
            chain = item.listchain()
            index = _file_index(chain)
            file_node = chain[index] if index >= 0 else None
            parents = []
            for node in chain[index + 1:-1] if index >= 0 else []:
                parents.append({"id": node.nodeid, "name": node.name, "kind": "class", "line": _line_of(node)})
            name = item.name
            original = getattr(item, "originalname", None)
            if original and original != name and item.nodeid.endswith(name):
                # A parametrized test: its cases share the function as parent.
                function_id = item.nodeid[: len(item.nodeid) - len(name)] + original
                parents.append({"id": function_id, "name": original, "kind": "function", "line": _line_of(item)})
            self._files[item.nodeid] = _node_path(file_node or item)
            self._writer.write({
                "t": "test",
                "id": item.nodeid,
                "name": name,
                "file": self._files[item.nodeid],
                "line": _line_of(item),
                "parents": parents,
            })
        rootdir = getattr(session.config, "rootpath", None) or getattr(session.config, "rootdir", None)
        self._writer.write({"t": "collected", "count": len(session.items), "rootdir": None if rootdir is None else str(rootdir)})

    # Run --------------------------------------------------------------------------------------

    def pytest_runtest_logstart(self, nodeid, location) -> None:
        self._writer.write({"t": "start", "id": nodeid})

    def pytest_runtest_logreport(self, report) -> None:
        state = self._outcomes.setdefault(report.nodeid, {"outcome": None, "duration": 0.0, "reports": []})
        state["duration"] += getattr(report, "duration", 0.0) or 0.0
        wasxfail = hasattr(report, "wasxfail")
        if report.when == "call":
            if report.passed:
                outcome = "passed"
            elif report.skipped:
                outcome = "xfailed" if wasxfail else "skipped"
            else:
                outcome = "failed"
            if state["outcome"] in (None, "passed"):
                state["outcome"] = outcome
            if not report.passed:
                state["reports"].append(report)
        elif report.failed:
            # setup or teardown: an error, whatever the call did.
            state["outcome"] = "error"
            state["reports"].append(report)
        elif report.skipped and state["outcome"] is None:
            state["outcome"] = "xfailed" if wasxfail else "skipped"
            state["reports"].append(report)

    def pytest_runtest_logfinish(self, nodeid, location) -> None:
        state = self._outcomes.pop(nodeid, None)
        if state is None:
            return
        reports = state["reports"]
        message = None
        short = None
        line = None
        if reports:
            texts = []
            for report in reports:
                text = getattr(report, "longreprtext", None) or ""
                if text:
                    texts.append(text if report.when == "call" else "[%s]\n%s" % (report.when, text))
            message = "\n\n".join(texts) or None
            short = _short_message(reports[0])
            test_file = self._files.get(nodeid)
            if test_file is None and location:
                test_file = os.path.abspath(str(location[0]))
            line = _failure_line(reports[0], test_file)
        self._writer.write({
            "t": "result",
            "id": nodeid,
            "outcome": state["outcome"] or "passed",
            "duration": state["duration"],
            "message": message,
            "short": short,
            "line": line,
        })

    def pytest_sessionfinish(self, session, exitstatus) -> None:
        self._writer.write({"t": "finished", "exitstatus": int(exitstatus)})


def pytest_configure(config) -> None:
    selection_file = os.environ.get(SELECTION_VARIABLE)
    if selection_file:
        with open(selection_file, encoding="utf-8") as handle:
            selection = json.load(handle)
        config.pluginmanager.register(
            _Selection(selection.get("include"), selection.get("exclude") or []), "ptzc_selection"
        )
    report_file = os.environ.get(REPORT_VARIABLE)
    if report_file and not _is_xdist_worker(config):
        writer = _Writer(report_file)
        config.pluginmanager.register(_Reporter(writer), "ptzc_reporter")
        config.add_cleanup(writer.close)
