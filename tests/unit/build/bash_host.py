"""The bash that the build tests run scripts with."""

import os
import shutil
from pathlib import Path


def find_bash():
    found = shutil.which("bash")
    if os.name != "nt":
        return found
    # On Windows, PATH may name WSL's launcher (System32, WindowsApps) first;
    # use the bash that ships with Git instead.
    if found and "system32" not in found.lower() and "windowsapps" not in found.lower():
        return found
    git = shutil.which("git")
    if git:
        candidate = Path(git).resolve().parents[1] / "bin" / "bash.exe"
        if candidate.is_file():
            return str(candidate)
    return None


BASH = find_bash()
