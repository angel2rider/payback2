#!/usr/bin/env python3
"""Regression checks for scene-ABI diagnostic build modes.

Each case uses a fresh translator process because diagnostic environment flags are
read at import time. V8 compilation also proves every exported global index is in
range, which is the invariant broken by phantom indw_* exports in normal builds.
"""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


HERE = Path(__file__).resolve().parent
FIXTURE = HERE / "scheduler_loop.bin"
import make_test_fixtures
make_test_fixtures.ensure_fixtures(HERE, ["scheduler_loop.bin"])
NODE_INSPECT = r"""
const fs = require('fs');
const module = new WebAssembly.Module(fs.readFileSync(process.argv[1]));
const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
console.log(JSON.stringify({
  cov: names.filter((name) => name.startsWith('cov_')).length,
  indw: names.filter((name) => name.startsWith('indw_')).length,
  watch: names.filter((name) => name.startsWith('watch')).length,
  marker: names.filter((name) => name === 'pb_instrumented').length,
}));
"""
DIAGNOSTIC_ENV = (
    "PB_CFG_COVER", "PB_CFG_COVER_MIN", "PB_CFG_COVER_OUT",
    "PB_CFG_INDWATCH", "PB_CFG_WATCH", "PB_CFG_PCRING", "PB_CFG_FIX_FLIP",
    "PB_CFG_TRACE",
)


class SceneBuildModeTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="pb_scene_modes_")
        self.addCleanup(self._tmp.cleanup)
        self.scratch = Path(self._tmp.name)

    def build(self, name, overrides=None):
        env = os.environ.copy()
        for key in DIAGNOSTIC_ENV:
            env.pop(key, None)
        env.update(overrides or {})
        artifact = self.scratch / f"{name}.wasm"
        subprocess.run(
            [
                "python3", str(HERE / "translate_cfg.py"),
                "--file", str(FIXTURE), "--ranges", "0:5",
                "--out", str(artifact), "--scene-abi", "--preserve-state",
                "--internal-calls", "--dense-dispatch",
            ],
            cwd=HERE.parent, env=env, check=True, capture_output=True, text=True,
        )
        inspected = subprocess.run(
            ["node", "-e", NODE_INSPECT, str(artifact)],
            cwd=HERE.parent, env=env, check=True, capture_output=True, text=True,
        )
        return json.loads(inspected.stdout)

    def test_plain_scene_has_no_diagnostic_exports(self):
        self.assertEqual(self.build("plain"),
                         {"cov": 0, "indw": 0, "watch": 0, "marker": 0})

    def test_zero_flags_do_not_enable_instrumentation(self):
        plain = self.build("zero_plain")
        disabled = self.build("zero_flags", {
            "PB_CFG_COVER": "0", "PB_CFG_PCRING": "0", "PB_CFG_FIX_FLIP": "0",
            "PB_CFG_TRACE": "0",
        })
        expected = {"cov": 0, "indw": 0, "watch": 0, "marker": 0}
        self.assertEqual(plain, expected)
        self.assertEqual(disabled, expected)
        self.assertEqual((self.scratch / "zero_plain.wasm").read_bytes(),
                         (self.scratch / "zero_flags.wasm").read_bytes())

    def test_coverage_does_not_create_phantom_indwatch_exports(self):
        exports = self.build("coverage", {"PB_CFG_COVER": "1"})
        self.assertEqual(exports, {"cov": 1, "indw": 0, "watch": 0, "marker": 1})

    def test_diagnostic_modes_keep_only_their_requested_exports(self):
        cases = {
            "indwatch": (
                {"PB_CFG_INDWATCH": "0x1040"},
                {"cov": 0, "indw": 6, "watch": 0, "marker": 1},
            ),
            "watch": (
                {"PB_CFG_WATCH": "0x0"},
                {"cov": 0, "indw": 0, "watch": 6, "marker": 1},
            ),
            "combined": (
                {"PB_CFG_COVER": "1", "PB_CFG_INDWATCH": "0x1040"},
                {"cov": 1, "indw": 6, "watch": 0, "marker": 1},
            ),
            "pcring": (
                {"PB_CFG_PCRING": "1"},
                {"cov": 0, "indw": 0, "watch": 0, "marker": 1},
            ),
            "fix_flip": (
                {"PB_CFG_FIX_FLIP": "1"},
                {"cov": 0, "indw": 0, "watch": 0, "marker": 1},
            ),
        }
        for name, (env, expected) in cases.items():
            with self.subTest(name=name):
                self.assertEqual(self.build(name, env), expected)


if __name__ == "__main__":
    unittest.main()
