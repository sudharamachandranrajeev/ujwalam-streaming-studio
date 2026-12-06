# SPDX-License-Identifier: GPL-3.0-or-later
"""Module alias shadow check (2026-12-06, D502 safety measures; stdlib only).

A function that binds a name which is also a module-level import alias of the same file makes that name local to the
whole function: every use of the module in that function then fails ("UnboundLocalError") or reads the wrong object.
2026-12-06: `for fl in ...` inside clipper.cmd_live_review made the module alias `fl` (footage_ledger) local there, and
the job ended with "AttributeError: 'dict' object has no attribute 'row_spans'".

A finding: a function binds a module import alias by assignment (=, +=, annotated), a for or async-for target, with-as,
except-as, a walrus (:=, also inside a comprehension, which binds in the function), del, a match capture, a nested
def/class name, or an import that binds the alias to a different module. Not findings: parameters (the whole function
sees them, so there is no half-local use), comprehension targets (their own scope), names declared global or nonlocal,
and an import of the same module under the same name inside the function (a lazy import of what is already there).

Usage: python -I tools/py-shadow-check.py FILE...   or   JSON list of files on stdin (no arguments).
Output: one line per finding, `path:line: py-shadow: message`; with --json, a JSON list [[path, line, message, kind]]
(kind "shadow", or "unreadable" for a file that cannot be read or parsed: the lint rule syntax-py reports those).
Exit 1 when there is a finding, 2 when a file cannot be read or parsed."""

import ast
import json
import sys


def module_aliases(tree):
    """{alias: (module, line)} for every import at module level (also inside top-level if/try/with blocks)."""
    out = {}

    def visit(stmts):
        for s in stmts:
            if isinstance(s, ast.Import):
                for a in s.names:
                    name = a.asname or a.name.split(".")[0]
                    out.setdefault(name, (a.name if a.asname else a.name.split(".")[0], s.lineno))
            elif isinstance(s, ast.ImportFrom):
                for a in s.names:
                    if a.name != "*":
                        out.setdefault(a.asname or a.name, (f"{'.' * s.level}{s.module or ''}.{a.name}", s.lineno))
            elif isinstance(s, (ast.If, ast.Try, ast.With)) or type(s).__name__ == "TryStar":
                for field in ("body", "orelse", "finalbody"):
                    visit(getattr(s, field, []) or [])
                for h in getattr(s, "handlers", []) or []:
                    visit(h.body)
    visit(tree.body)
    return out


def _target_names(t):
    """Names bound by an assignment target (Name, Tuple/List unpacking, Starred)."""
    if isinstance(t, ast.Name):
        yield t.id, t.lineno
    elif isinstance(t, (ast.Tuple, ast.List)):
        for e in t.elts:
            yield from _target_names(e)
    elif isinstance(t, ast.Starred):
        yield from _target_names(t.value)


_SCOPES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)
_COMPS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)


def _walrus_only(node):
    """Walrus targets inside a comprehension (they bind in the enclosing function); nothing else of it."""
    for n in ast.walk(node):
        if isinstance(n, ast.NamedExpr) and isinstance(n.target, ast.Name):
            yield n.target.id, n.lineno, "walrus (:=)", None


def function_bindings(fn):
    """(name, line, how, imported_module_or_None) for every name the function's own scope binds."""
    out = []
    declared = set()

    def visit(node):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                out.append((child.name, child.lineno, "a nested def/class", None))
                for d in child.decorator_list:  # decorators and defaults run in this scope
                    visit(d)
                if not isinstance(child, ast.ClassDef):
                    for d in child.args.defaults + [x for x in child.args.kw_defaults if x is not None]:
                        visit(d)
                continue
            if isinstance(child, ast.Lambda):
                for d in child.args.defaults + [x for x in child.args.kw_defaults if x is not None]:
                    visit(d)
                continue
            if isinstance(child, _COMPS):
                out.extend(_walrus_only(child))
                continue
            if isinstance(child, (ast.Global, ast.Nonlocal)):
                declared.update(child.names)
            elif isinstance(child, ast.Assign):
                for t in child.targets:
                    out.extend((n, ln, "an assignment", None) for n, ln in _target_names(t))
            elif isinstance(child, (ast.AugAssign, ast.AnnAssign)):
                out.extend((n, ln, "an assignment", None) for n, ln in _target_names(child.target))
            elif isinstance(child, (ast.For, ast.AsyncFor)):
                out.extend((n, ln, "a for loop", None) for n, ln in _target_names(child.target))
            elif isinstance(child, (ast.With, ast.AsyncWith)):
                for it in child.items:
                    if it.optional_vars is not None:
                        out.extend((n, ln, "with ... as", None) for n, ln in _target_names(it.optional_vars))
            elif isinstance(child, ast.ExceptHandler) and child.name:
                out.append((child.name, child.lineno, "except ... as", None))
            elif isinstance(child, ast.NamedExpr) and isinstance(child.target, ast.Name):
                out.append((child.target.id, child.lineno, "walrus (:=)", None))
            elif isinstance(child, ast.Delete):
                for t in child.targets:
                    out.extend((n, ln, "del", None) for n, ln in _target_names(t))
            elif isinstance(child, ast.Import):
                for a in child.names:
                    out.append((a.asname or a.name.split(".")[0], child.lineno, "an import",
                                a.name if a.asname else a.name.split(".")[0]))
            elif isinstance(child, ast.ImportFrom):
                for a in child.names:
                    if a.name != "*":
                        out.append((a.asname or a.name, child.lineno, "an import",
                                    f"{'.' * child.level}{child.module or ''}.{a.name}"))
            elif type(child).__name__ in ("MatchAs", "MatchStar") and getattr(child, "name", None):
                out.append((child.name, child.lineno, "a match capture", None))
            elif type(child).__name__ == "MatchMapping" and getattr(child, "rest", None):
                out.append((child.rest, child.lineno, "a match capture", None))
            visit(child)

    for d in fn.body:
        visit(ast.Module(body=[d], type_ignores=[]))
    return [b for b in out if b[0] not in declared]


def check_source(src, filename="<src>"):
    """[(line, message)] for one file's source."""
    tree = ast.parse(src, filename=filename)
    aliases = module_aliases(tree)
    if not aliases:
        return []
    found = []
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for name, line, how, mod in function_bindings(node):
            if name not in aliases:
                continue
            if how == "an import" and mod == aliases[name][0]:
                continue  # the same module again (a lazy import): no shadow
            found.append((line, f"function {node.name}() binds '{name}' ({how}), which is the module import alias of "
                                 f"line {aliases[name][1]}: '{name}' becomes local in the whole function; rename it"))
    return sorted(set(found))


def main(argv):
    as_json = "--json" in argv
    files = [a for a in argv if a != "--json"]
    if not files:
        files = json.loads(sys.stdin.read() or "[]")
    findings, broken = [], False
    for f in files:
        try:
            with open(f, "rb") as fh:
                src = fh.read()
            findings += [[f, ln, msg, "shadow"] for ln, msg in check_source(src, f)]
        except (OSError, SyntaxError, ValueError) as e:
            broken = True
            findings.append([f, getattr(e, "lineno", 1) or 1, f"cannot check: {type(e).__name__}: {e}", "unreadable"])
    if as_json:
        sys.stdout.write(json.dumps(findings))
    else:
        for f, ln, msg, _kind in findings:
            print(f"{f}:{ln}: py-shadow: {msg}")
    return 2 if broken else (1 if findings else 0)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
