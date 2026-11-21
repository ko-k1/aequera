"""Regression test for the NixOS FHS wrappers' IME environment.

    python -m unittest discover -s tests/unit/build

steam-run's /etc/profile exports GTK_IM_MODULE=xim. On Wayland GTK cannot
create an XIM context, and Firefox (XMODIFIERS=@im=fcitx) then treats keys as
IME-owned while no client context exists: fcitx5/mozc never composes.
tools/build/linux/nixos/env.sh must restore the host's GTK_IM_MODULE after
that profile has run. A stub steam-run emulates the profile export; the
target script prints what it received.

Runs where bash is available; the wrapper is NixOS-only, so Windows skips it.
"""

import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
BASH = shutil.which("bash")


@unittest.skipUnless(BASH and os.name != "nt", "needs bash on a POSIX host")
class NixosFhsGtkImModule(unittest.TestCase):
    def run_wrapper(self, host_value):
        """Sources env.sh, runs a probe through nixos_fhs_exec, returns stdout."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            repo = tmp / "repo"
            (repo / "worktree" / "firefox").mkdir(parents=True)
            probe = tmp / "probe.sh"
            probe.write_text(
                'printf "%s|%s|%s\\n" "${GTK_IM_MODULE-<unset>}" "$#" "$2"\n',
                encoding="utf-8",
            )
            probe.chmod(0o755)

            # Emulates steam-run's /etc/profile, which forces xim over the
            # host environment before running the requested script.
            steam_run = tmp / "bin" / "steam-run"
            steam_run.parent.mkdir()
            steam_run.write_text(
                "#!/bin/sh\nexport GTK_IM_MODULE=xim\nexec \"$@\"\n",
                encoding="utf-8",
            )
            steam_run.chmod(0o755)

            env = os.environ.copy()
            env["PATH"] = f"{steam_run.parent}{os.pathsep}{env['PATH']}"
            if host_value is None:
                env.pop("GTK_IM_MODULE", None)
            else:
                env["GTK_IM_MODULE"] = host_value

            script = (
                "set -euo pipefail\n"
                f"ROOT='{repo.as_posix()}'\n"
                'AEQUERA_WORKTREE=firefox\n'
                f'. "{ROOT.as_posix()}/tools/build/linux/nixos/env.sh"\n'
                f"nixos_fhs_exec '{probe.as_posix()}'"
                f" {shlex.quote('--persistent')} {shlex.quote('hello world')}\n"
            )
            result = subprocess.run(
                [BASH, "-c", script], env=env, capture_output=True, text=True, check=False
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout.strip()

    def test_host_gtk_im_module_replaces_steam_runs_xim(self):
        self.assertEqual(self.run_wrapper("fcitx"), "fcitx|2|hello world")

    def test_unset_host_gtk_im_module_stays_unset(self):
        self.assertEqual(self.run_wrapper(None), "<unset>|2|hello world")
