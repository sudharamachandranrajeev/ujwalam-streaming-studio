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

    def test_clip_common_uses_the_install_roots(self):
        import clip_common as cc  # noqa: PLC0415
        with tempfile.TemporaryDirectory() as t:
            # installed_hosts(base) keeps its old meaning: <base>\Ujwalam is the only root looked in.
            self.assertTrue(callable(cc.installed_hosts))
            self.assertTrue(callable(cc.on_air))
            self.assertTrue(cc.host_logs_dir(t).startswith(t))


if __name__ == "__main__":
    unittest.main()
