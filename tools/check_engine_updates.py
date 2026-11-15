"""Report whether a newer office engine build than the pinned one exists.

Compares ``app/engine.lock.json`` with the package index of Collabora's
CODE repository.  Exit status is 0 when the pin is current, 1 when a newer
build is available, 2 when the index could not be read.

Run with ``uv run python tools/check_engine_updates.py``.
"""

from __future__ import annotations

import json
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

LOCK = Path(__file__).resolve().parent.parent / "app" / "engine.lock.json"
TIMEOUT_SECONDS = 60


def _version_key(version: str) -> list[int]:
    """Return a sortable key for a Debian-style version string."""
    return [int(part) for part in re.findall(r"\d+", version)]


def latest_versions(index: str) -> dict[str, str]:
    """Return the newest amd64/all version of every package in an index."""
    newest: dict[str, str] = {}
    for block in index.split("\n\n"):
        fields = dict(
            re.findall(r"^(Package|Version|Architecture): (.*)$", block, re.M)
        )
        if fields.get("Architecture") not in ("amd64", "all"):
            continue
        name, version = fields["Package"], fields["Version"]
        if name not in newest or _version_key(version) > _version_key(
            newest[name]
        ):
            newest[name] = version
    return newest


def main() -> int:
    """Compare pinned and available versions and print the differences."""
    lock = json.loads(LOCK.read_text(encoding="utf-8"))["engine"]
    try:
        with urllib.request.urlopen(
            lock["baseUrl"] + "Packages", timeout=TIMEOUT_SECONDS
        ) as response:
            index = response.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        print(f"could not read the package index: {exc}", file=sys.stderr)
        return 2
    newest = latest_versions(index)
    outdated = []
    for package in lock["packages"]:
        name, pinned = package["file"].split("_")[:2]
        if _version_key(newest.get(name, pinned)) > _version_key(pinned):
            outdated.append(
                f"  {name}: pinned {pinned}, available {newest[name]}"
            )
    print(f"pinned engine: {lock['name']} {lock['version']}")
    if not outdated:
        print("the pin is the newest published build")
        return 0
    print("newer packages are available:\n" + "\n".join(outdated))
    return 1


if __name__ == "__main__":
    sys.exit(main())
