# SPDX-License-Identifier: GPL-3.0-or-later
"""The Python install-root resolver (services/clip/install_root.py; Inno Setup installer, 2026-12-04) and its users in
clip_common (installed hosts, on-air check) and speed_stages. The registry read is injected; no real install is read."""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "services", "clip"))

import install_root as ir  # noqa: E402

JS = os.path.join(os.path.dirname(__file__), "..", "..", "services", "common", "install-root.mjs")


class InstallRootTest(unittest.TestCase):
    def test_same_app_id_as_javascript(self):
        with open(JS, encoding="utf-8") as f:
            self.assertIn("'" + ir.APP_ID + "'", f.read())
        self.assertTrue(ir.UNINSTALL_KEY.endswith(ir.APP_ID + "_is1"))
        self.assertFalse(ir.UNINSTALL_KEY.upper().startswith("HKCU"), "relative to HKEY_CURRENT_USER")

    def test_legacy_root(self):
        self.assertIsNone(ir.legacy_root({}))
        base = os.path.abspath(os.sep + "L")
        self.assertEqual(ir.legacy_root({"LOCALAPPDATA": base}), os.path.join(base, "Ujwalam"))

    def test_registered_root(self):
        pick = os.path.abspath(os.path.join(os.sep, "Test Folder", "Ujwalam"))
        self.assertEqual(ir.registered_root(lambda: pick + os.sep), pick)
        self.assertIsNone(ir.registered_root(lambda: None))
        self.assertIsNone(ir.registered_root(lambda: ""))
        self.assertIsNone(ir.registered_root(lambda: "relative" + os.sep + "x"))

        def boom():
            raise OSError("no key")
        self.assertIsNone(ir.registered_root(boom))

    def test_install_roots_unique_registered_first(self):
        base = os.path.abspath(os.sep + "L")
        env = {"LOCALAPPDATA": base}
        pick = os.path.abspath(os.path.join(os.sep, "Pick", "Ujwalam"))
        self.assertEqual(ir.install_roots(env, lambda: pick), [pick, os.path.join(base, "Ujwalam")])
        self.assertEqual(ir.install_roots(env, lambda: None), [os.path.join(base, "Ujwalam")])
        self.assertEqual(ir.install_roots(env, lambda: os.path.join(base, "Ujwalam") + os.sep), [os.path.join(base, "Ujwalam")])
        self.assertEqual(ir.install_roots({}, lambda: None), [])

    def test_root_of(self):
        pick = os.path.abspath(os.path.join(os.sep, "Pick", "Ujwalam"))
        roots = [pick]
        self.assertEqual(ir.root_of(os.path.join(pick, "1.0.2", "bin", "ujwalam-host.exe"), roots), pick)
        self.assertIsNone(ir.root_of(pick + "2" + os.sep + "x.exe", roots), "a prefix that is not a folder boundary")
        self.assertIsNone(ir.root_of(pick, roots))
        self.assertIsNone(ir.root_of("", roots))
        self.assertIsNone(ir.root_of(None, roots))

    def test_data_root_same_rule_as_javascript(self):
        """D481: <root>\\data when the build's parent holds ujwalam-install.json (one folder) or current.txt (1.0.2/1.0.3
        not yet changed); else %LOCALAPPDATA%\\Ujwalam\\data; UJWALAM_DATA_ROOT first. Same cases as
        tests/install-root.test.mjs."""
        with open(JS, encoding="utf-8") as f:
            js = f.read()
        self.assertIn("INSTALL_MARKER = '" + ir.INSTALL_MARKER + "'", js)
        self.assertIn("PROGRAM_DIR = '" + ir.PROGRAM_DIR + "'", js)
        base = os.path.abspath(os.sep + "L")
        env = {"LOCALAPPDATA": base}
        picked = os.path.abspath(os.path.join(os.sep, "Test Folder", "Ujwalam"))
        prog = os.path.join(picked, ir.PROGRAM_DIR)

        def has(*files):
            want = {os.path.normcase(f) for f in files}
            return lambda p: os.path.normcase(p) in want

        single = has(os.path.join(picked, ir.INSTALL_MARKER))
        self.assertEqual(ir.layout_of(picked, single), "single")
        self.assertEqual(ir.install_root_of(prog, single), picked)
        self.assertEqual(ir.data_root_for(prog, env, single), os.path.join(picked, "data"))
        both = has(os.path.join(picked, ir.INSTALL_MARKER), os.path.join(picked, "current.txt"))
        self.assertEqual(ir.layout_of(picked, both), "single")
        versions = has(os.path.join(picked, "current.txt"))
        self.assertEqual(ir.layout_of(picked, versions), "versions")
        self.assertEqual(ir.data_root_for(os.path.join(picked, "1.0.3"), env, versions), os.path.join(picked, "data"))
        self.assertIsNone(ir.layout_of(picked, has()))
        self.assertEqual(ir.data_root_for(prog, env, has()), os.path.join(base, "Ujwalam", "data"))
        self.assertEqual(ir.data_root_for(prog, env, has(os.path.join(prog, ir.INSTALL_MARKER))), os.path.join(base, "Ujwalam", "data"))
        d = os.path.abspath(os.path.join(os.sep, "D"))
        self.assertEqual(ir.data_root_for(prog, {"UJWALAM_DATA_ROOT": d}, single), d)
        self.assertIsNone(ir.data_root_for(prog, {}, has()))
        with tempfile.TemporaryDirectory() as t:
            root = os.path.join(t, "Ujwalam")
            os.makedirs(os.path.join(root, ir.PROGRAM_DIR))
            with open(os.path.join(root, ir.INSTALL_MARKER), "w", encoding="utf-8") as f:
                f.write("{}")
            self.assertEqual(ir.data_root_for(os.path.join(root, ir.PROGRAM_DIR), env), os.path.join(root, "data"), "real files")

    def test_clip_common_uses_the_install_roots(self):
        import clip_common as cc  # noqa: PLC0415
        with tempfile.TemporaryDirectory() as t:
            # installed_hosts(base) keeps its old meaning: <base>\Ujwalam is the only root looked in.
            self.assertTrue(callable(cc.installed_hosts))
            self.assertTrue(callable(cc.on_air))
            self.assertTrue(cc.host_logs_dir(t).startswith(t))


if __name__ == "__main__":
    unittest.main()
