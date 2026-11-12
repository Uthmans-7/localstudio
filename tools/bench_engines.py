"""Benchmark candidate office engines against the test corpus.

For every corpus file the harness asks an engine to load the file and save
it again in its own format (the same import/export filters an editor session
uses), then records:

* whether the engine opened and saved the file at all,
* wall-clock time and peak container memory during the operation,
* which feature classes were lost, by comparing package fingerprints
  (see :mod:`fingerprint`).  Legacy binary files are compared by converting
  both the original and the round-tripped copy to OOXML first.

Engines run in Docker containers attached to an ``--internal`` network, so
the measurements also prove offline operation.

Usage::

    uv run python tools/bench_engines.py collabora|onlyoffice [--pdf]
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from fingerprint import (  # noqa: E402
    ODF_EXTENSIONS,
    OOXML_EXTENSIONS,
    PackageError,
    compare,
    fingerprint,
)

ROOT = Path(__file__).resolve().parent.parent
CORPUS_DIRS = ("generated", "real", "malformed")
OUT_ROOT = ROOT / "bench-out"

# Binary/legacy formats and the OOXML format used to inspect them.
LEGACY_TO_OOXML = {
    ".doc": "docx",
    ".xls": "xlsx",
    ".ppt": "pptx",
    ".xlsb": "xlsx",
}
SKIP_EXTENSIONS = {".png", ".pdf"}
TIMEOUT_SECONDS = 300


class EngineError(Exception):
    """Raised when an engine fails to convert a file."""


@dataclass
class Result:
    """Outcome of one corpus file processed by one engine."""

    file: str
    size: int
    opened: bool = False
    seconds: float = 0.0
    peak_mb: float = 0.0
    losses: list[dict[str, int | str]] = field(default_factory=list)
    note: str = ""


def _docker(*args: str, timeout: int = TIMEOUT_SECONDS) -> str:
    """Run a docker CLI command and return its standard output."""
    proc = subprocess.run(
        ["docker", *args],
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if proc.returncode != 0:
        raise EngineError(proc.stderr.strip()[-400:] or "docker failed")
    return proc.stdout


class MemorySampler:
    """Sample a container's cgroup memory use on a background thread."""

    def __init__(self, container: str) -> None:
        """Locate the cgroup accounting file of ``container``."""
        cid = _docker("inspect", "-f", "{{.Id}}", container).strip()
        self._path = Path(
            f"/sys/fs/cgroup/system.slice/docker-{cid}.scope/memory.current"
        )
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.peak = 0

    def _read(self) -> int:
        try:
            return int(self._path.read_text())
        except (OSError, ValueError):
            return 0

    def _run(self) -> None:
        while not self._stop.is_set():
            self.peak = max(self.peak, self._read())
            self._stop.wait(0.05)

    def __enter__(self) -> MemorySampler:
        """Start sampling."""
        self.peak = self._read()
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        """Stop sampling."""
        self._stop.set()
        if self._thread:
            self._thread.join()


class Collabora:
    """LibreOffice core driven through coolwsd's ``convert-to`` endpoint."""

    name = "collabora"
    container = "ls-cool"

    def __init__(self) -> None:
        """Resolve the container address on the internal network."""
        ip = _docker(
            "inspect",
            "-f",
            "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
            self.container,
        ).strip()
        self._base = f"http://{ip}:9980"

    def convert(self, source: Path, target_ext: str, dest: Path) -> None:
        """Load ``source`` and save it as ``target_ext`` into ``dest``."""
        boundary = uuid.uuid4().hex
        body = (
            (
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="data"; '
                f'filename="{source.name}"\r\n'
                "Content-Type: application/octet-stream\r\n\r\n"
            ).encode()
            + source.read_bytes()
            + f"\r\n--{boundary}--\r\n".encode()
        )
        request = urllib.request.Request(
            f"{self._base}/cool/convert-to/{target_ext}",
            data=body,
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}"
            },
        )
        try:
            with urllib.request.urlopen(
                request, timeout=TIMEOUT_SECONDS
            ) as response:
                payload = response.read()
        except urllib.error.HTTPError as exc:
            raise EngineError(f"HTTP {exc.code}") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise EngineError(f"request failed: {exc}") from exc
        if not payload:
            raise EngineError("empty response")
        dest.write_bytes(payload)


class OnlyOffice:
    """ONLYOFFICE core: ``x2t`` to the editor binary format and back."""

    name = "onlyoffice"
    container = "ls-oo"
    _bin = "/var/www/onlyoffice/documentserver/server/FileConverter/bin"
    _intermediate = {
        "docx": "doct",
        "docm": "doct",
        "doc": "doct",
        "odt": "doct",
        "xlsx": "xlst",
        "xlsm": "xlst",
        "xls": "xlst",
        "ods": "xlst",
        "xlsb": "xlst",
        "csv": "xlst",
        "pptx": "pptt",
        "ppt": "pptt",
        "odp": "pptt",
    }

    def convert(self, source: Path, target_ext: str, dest: Path) -> None:
        """Convert via the editor's internal format, as an edit session does.

        ``source -> Editor.bin container -> target`` mirrors what happens
        when the editor opens a file and later saves it.
        """
        work = f"/tmp/bench/{uuid.uuid4().hex}"
        src_ext = source.suffix.lower().lstrip(".")
        middle = self._intermediate.get(src_ext)
        if middle is None:
            raise EngineError(f"unsupported input: {src_ext}")
        _docker("exec", self.container, "mkdir", "-p", work)
        try:
            _docker("cp", str(source), f"{self.container}:{work}/in.{src_ext}")
            steps = [(f"in.{src_ext}", f"mid.{middle}")]
            if target_ext == "pdf":
                raise EngineError("pdf export needs the JS editor runtime")
            steps.append((f"mid.{middle}", f"out.{target_ext}"))
            for step_in, step_out in steps:
                _docker(
                    "exec",
                    self.container,
                    f"{self._bin}/x2t",
                    f"{work}/{step_in}",
                    f"{work}/{step_out}",
                )
            _docker(
                "cp", f"{self.container}:{work}/out.{target_ext}", str(dest)
            )
        finally:
            _docker("exec", self.container, "rm", "-rf", work)


Engine = Collabora | OnlyOffice


def _target_ext(path: Path) -> str:
    """Return the extension a round trip should save to."""
    return path.suffix.lower().lstrip(".")


def _losses(
    engine: Engine, original: Path, saved: Path, scratch: Path
) -> list[dict[str, int | str]]:
    """Compare original and saved file, via OOXML for binary formats."""
    suffix = original.suffix.lower()
    if suffix in OOXML_EXTENSIONS | ODF_EXTENSIONS:
        before, after = fingerprint(original), fingerprint(saved)
    elif suffix in LEGACY_TO_OOXML:
        ooxml = LEGACY_TO_OOXML[suffix]
        ref, got = scratch / f"ref.{ooxml}", scratch / f"got.{ooxml}"
        engine.convert(original, ooxml, ref)
        engine.convert(saved, ooxml, got)
        before, after = fingerprint(ref), fingerprint(got)
    else:
        return []
    return [asdict(loss) for loss in compare(before, after)]


def run_file(engine: Engine, path: Path, out_dir: Path, pdf: bool) -> Result:
    """Round-trip one file through an engine and collect measurements."""
    result = Result(str(path.relative_to(ROOT)), path.stat().st_size)
    ext = _target_ext(path)
    saved = out_dir / f"{path.stem}.{ext}"
    scratch = out_dir / "_scratch"
    scratch.mkdir(exist_ok=True)
    started = time.perf_counter()
    try:
        with MemorySampler(engine.container) as sampler:
            engine.convert(path, ext, saved)
        result.seconds = round(time.perf_counter() - started, 2)
        result.peak_mb = round(sampler.peak / 2**20, 1)
        result.opened = True
        result.losses = _losses(engine, path, saved, scratch)
        if pdf and path.parent.name != "malformed":
            engine.convert(
                path, "pdf", out_dir / f"{path.stem}{path.suffix}.pdf"
            )
    except (EngineError, subprocess.TimeoutExpired) as exc:
        result.seconds = round(time.perf_counter() - started, 2)
        result.note = f"engine: {exc}"[:200]
    except PackageError as exc:
        result.note = f"output unreadable: {exc}"[:200]
    return result


def main() -> int:
    """Run the benchmark for the engine named on the command line."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("engine", choices=["collabora", "onlyoffice"])
    parser.add_argument("--pdf", action="store_true", help="also export PDF")
    parser.add_argument("--only", help="substring filter on file path")
    args = parser.parse_args()
    engine: Engine = (
        Collabora() if args.engine == "collabora" else OnlyOffice()
    )
    out_dir = OUT_ROOT / engine.name
    out_dir.mkdir(parents=True, exist_ok=True)
    results: list[Result] = []
    for folder in CORPUS_DIRS:
        for path in sorted((ROOT / "test-files" / folder).iterdir()):
            if path.suffix.lower() in SKIP_EXTENSIONS or not path.is_file():
                continue
            if args.only and args.only not in str(path):
                continue
            result = run_file(engine, path, out_dir, args.pdf)
            results.append(result)
            lost = ", ".join(
                f"{loss['feature']} {loss['before']}->{loss['after']}"
                for loss in result.losses
            )
            status = "ok " if result.opened else "FAIL"
            print(
                f"{status} {result.seconds:7.2f}s {result.peak_mb:8.1f}MB "
                f"{result.file}  {lost or result.note}",
                flush=True,
            )
    report = out_dir / "results.json"
    report.write_text(json.dumps([asdict(r) for r in results], indent=2))
    print(f"wrote {report.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
