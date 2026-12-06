# SPDX-License-Identifier: GPL-3.0-or-later
"""tools/py-shadow-check.py (2026-12-06, D502 safety): each way a function can bind a module import alias is found;
parameters, comprehension targets, global names and a lazy import of the same module are not."""

import importlib.util
import os
import subprocess
import sys
import textwrap
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
TOOL = os.path.join(ROOT, "tools", "py-shadow-check.py")
_spec = importlib.util.spec_from_file_location("py_shadow_check", TOOL)
psc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(psc)

HEAD = "import footage_ledger as fl\nimport os\nfrom datetime import datetime\n"


def hits(body):
    return psc.check_source(HEAD + textwrap.dedent(body))


class Finds(unittest.TestCase):
    def test_each_binding_kind_is_found(self):
        cases = {
            "assignment": "def f():\n    fl = 1\n",
            "aug assignment": "def f():\n    fl += 1\n",
            "annotated": "def f():\n    fl: int = 1\n",
            "for": "def f(rows):\n    for fl in rows:\n        pass\n",
            "for unpack": "def f(rows):\n    for a, (b, fl) in rows:\n        pass\n",
            "async for": "async def f(rows):\n    async for fl in rows:\n        pass\n",
            "with": "def f():\n    with open('x') as fl:\n        pass\n",
            "except": "def f():\n    try:\n        pass\n    except OSError as fl:\n        pass\n",
            "walrus": "def f(x):\n    if (fl := x):\n        pass\n",
            "walrus in comprehension": "def f(xs):\n    return [fl := x for x in xs]\n",
            "del": "def f():\n    del fl\n",
            "nested def": "def f():\n    def fl():\n        pass\n",
            "nested class": "def f():\n    class fl:\n        pass\n",
            "import of another module": "def f():\n    import json as fl\n",
            "from import of another thing": "def f():\n    from json import loads as datetime\n",
            "match capture": "def f(x):\n    match x:\n        case [fl]:\n            pass\n",
            "nested function scope": "def f():\n    def g():\n        os = 1\n        return os\n",
        }
        for what, src in cases.items():
            with self.subTest(what):
                self.assertEqual(len(hits(src)), 1, f"{what}: {hits(src)}")

    def test_the_real_case_is_named(self):
        """The 2026-12-06 crash: `for fl in ...` in cmd_live_review."""
        (line, msg), = hits("def cmd_live_review(a):\n    fl.backfill_once(a)\n    for fl in a.rows:\n        pass\n")
        self.assertEqual(line, 6)
        self.assertIn("cmd_live_review() binds 'fl' (a for loop)", msg)


class DoesNotFind(unittest.TestCase):
    def test_safe_patterns_pass(self):
        cases = {
            "parameter": "def f(fl):\n    return fl\n",
            "comprehension target": "def f(xs):\n    return [fl for fl in xs]\n",
            "global": "def f():\n    global fl\n    fl = 1\n",
            "lazy import of the same module": "def f():\n    import os\n    return os.sep\n",
            "lazy from import of the same name": "def f():\n    from datetime import datetime\n    return datetime\n",
            "attribute and subscript": "def f(o):\n    o.fl = 1\n    o['fl'] = 2\n",
            "module level rebinding": "try:\n    import json\nexcept ImportError:\n    json = None\n",
            "other names": "def f(rows):\n    for row in rows:\n        fl.add(row)\n",
            "lambda parameter": "def f():\n    return lambda fl: fl\n",
        }
        for what, src in cases.items():
            with self.subTest(what):
                self.assertEqual(hits(src), [], what)

    def test_no_imports_no_findings(self):
        self.assertEqual(psc.check_source("def f():\n    x = 1\n"), [])


class Cli(unittest.TestCase):
    def run_tool(self, *files):
        return subprocess.run([sys.executable, "-I", TOOL, *files], capture_output=True, text=True,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))

    def test_the_services_tree_is_clean(self):
        """Every Python file under services/ (the rule runs in npm run lint too)."""
        files = [os.path.join(d, f) for d, _s, fs in os.walk(os.path.join(ROOT, "services")) for f in fs if f.endswith(".py")]
        self.assertGreater(len(files), 50)
        r = self.run_tool(*files)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main()
