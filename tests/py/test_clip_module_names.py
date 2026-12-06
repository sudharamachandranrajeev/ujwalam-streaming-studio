# SPDX-License-Identifier: GPL-3.0-or-later
"""No function in services/clip reuses the name of a module the file imports.

A loop such as `for fl in files:` inside a function makes `fl` local to the whole function, so the module imported
as `fl` (footage_ledger) is gone there: on 2026-12-06 every live review of a stream with footage tracking on failed
with "'dict' object has no attribute 'row_spans'" (clipper.cmd_live_review)."""
import ast
import os
import unittest

CLIP = os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip")


def _module_names(tree):
    names = set()
    for node in tree.body:
        if isinstance(node, ast.Import):
            names.update((a.asname or a.name).split(".")[0] for a in node.names)
        elif isinstance(node, ast.ImportFrom):
            names.update(a.asname or a.name for a in node.names)
    return names


def _bound_in(fn):
    """Names the function itself binds (not inside nested functions, lambdas or comprehensions)."""
    out = []

    def targets(t):
        if isinstance(t, ast.Name):
            out.append((t.id, t.lineno))
        elif isinstance(t, (ast.Tuple, ast.List)):
            for e in t.elts:
                targets(e)
        elif isinstance(t, ast.Starred):
            targets(t.value)

    def walk(node):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef,
                                  ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                continue
            if isinstance(child, (ast.For, ast.AsyncFor)):
                targets(child.target)
            elif isinstance(child, ast.Assign):
                for t in child.targets:
                    targets(t)
            elif isinstance(child, (ast.AugAssign, ast.AnnAssign)):
                targets(child.target)
            elif isinstance(child, (ast.With, ast.AsyncWith)):
                for item in child.items:
                    if item.optional_vars is not None:
                        targets(item.optional_vars)
            elif isinstance(child, ast.ExceptHandler) and child.name:
                out.append((child.name, child.lineno))
            walk(child)

    walk(fn)
    declared = {n for node in ast.walk(fn) if isinstance(node, (ast.Global, ast.Nonlocal)) for n in node.names}
    return [(n, line) for n, line in out if n not in declared]


class ClipModuleNames(unittest.TestCase):
    def test_no_function_shadows_an_imported_module(self):
        problems = []
        for name in sorted(os.listdir(CLIP)):
            if not name.endswith(".py"):
                continue
            path = os.path.join(CLIP, name)
            with open(path, encoding="utf-8") as f:
                tree = ast.parse(f.read(), path)
            mods = _module_names(tree)
            for fn in ast.walk(tree):
                if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    for n, line in _bound_in(fn):
                        if n in mods:
                            problems.append(f"{name}:{line} {fn.name}() binds '{n}', the name of an imported module")
        self.assertEqual(problems, [])


if __name__ == "__main__":
    unittest.main()
