"""Independent checks of text files saved by the built-in editor.

The end-to-end run keeps every saved text file under ``test-out/text``.
These tests decode them with Python's own codecs and parsers (nothing
shared with the app) to confirm that encoding, byte-order mark and line
endings are what the original file had, and that structured formats are
still valid.
"""

from __future__ import annotations

import json
import re
import tomllib
from pathlib import Path

import pytest
from defusedxml import ElementTree

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test-out" / "text"
CORPUS = ROOT / "test-files" / "text"
EDIT = "یہ ترمیم ہے"

# name -> (codec, byte-order mark, line ending)
EXPECTED: dict[str, tuple[str, bytes, str]] = {
    "sample.json": ("utf-8", b"", "\n"),
    "config.yaml": ("utf-8", b"", "\n"),
    "data.xml": ("utf-8", b"", "\n"),
    "settings.toml": ("utf-8", b"", "\n"),
    "app.ini": ("utf-8", b"", "\n"),
    "notes.txt": ("utf-8", b"", "\n"),
    "service.log": ("utf-8", b"", "\n"),
    "readme.md": ("utf-8", b"", "\n"),
    "crlf.json": ("utf-8", b"", "\r\n"),
    "crlf_rtl.txt": ("utf-8", b"", "\r\n"),
    "bom.yaml": ("utf-8", b"\xef\xbb\xbf", "\n"),
    "utf16le_bom.txt": ("utf-16-le", b"\xff\xfe", "\r\n"),
    "utf16be_bom.xml": ("utf-16-be", b"\xfe\xff", "\n"),
    "latin1.txt": ("cp1252", b"", "\n"),
    "classic_mac.txt": ("utf-8", b"", "\r"),
    "empty.log": ("utf-8", b"", "\n"),
}

pytestmark = pytest.mark.skipif(
    not OUT.is_dir(), reason="no saved outputs; run `npm test` in app/ first"
)


def _decode(name: str) -> str:
    codec, bom, _ = EXPECTED[name]
    raw = (OUT / name).read_bytes()
    assert raw.startswith(bom), "byte-order mark changed"
    if not bom:
        assert not raw.startswith((b"\xef\xbb\xbf", b"\xff\xfe", b"\xfe\xff"))
    return raw[len(bom) :].decode(codec)


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_encoding_bom_and_line_endings_are_preserved(name: str) -> None:
    text = _decode(name)
    _, _, eol = EXPECTED[name]
    endings = set(re.findall(r"\r\n|\r|\n", text))
    assert endings <= {eol}, f"unexpected line endings: {endings}"


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_original_content_is_still_there(name: str) -> None:
    codec, bom, _ = EXPECTED[name]
    original = (CORPUS / name).read_bytes()[len(bom) :].decode(codec)
    saved = _decode(name)
    if name.endswith(".json"):
        assert json.loads(saved)["urdu"] == json.loads(original)["urdu"]
    else:
        assert saved.startswith(original)
        assert len(saved) > len(original)


@pytest.mark.parametrize(
    "name", [n for n in sorted(EXPECTED) if n not in ("latin1.txt",)]
)
def test_right_to_left_edit_is_stored_intact(name: str) -> None:
    saved = _decode(name)
    if name in ("classic_mac.txt", "empty.log"):
        pytest.skip("edited with left-to-right text")
    assert EDIT in saved


def test_json_outputs_parse() -> None:
    for name in ("sample.json", "crlf.json"):
        data = json.loads(_decode(name))
        assert data["note"] == EDIT
        assert data["values"] == [1, 2.5, True, None]


def test_toml_output_parses() -> None:
    data = tomllib.loads(_decode("settings.toml"))
    # The edit was appended after the last table header, so it belongs to it.
    assert data["i18n"]["note"] == EDIT
    assert data["window"]["width"] == 1400


def test_xml_outputs_are_well_formed() -> None:
    for name in ("data.xml", "utf16be_bom.xml"):
        # Parse the decoded text: the UTF-16 sample's prolog says "UTF-8",
        # which a byte-level parser would (rightly) refuse to reconcile.
        text = re.sub(r"^<\?xml[^>]*\?>", "", _decode(name))
        root = ElementTree.fromstring(text)
        assert root.tag == "catalog"
        assert len(root.findall("item")) == 2
        assert EDIT in text


def test_windows_1252_text_round_trips() -> None:
    saved = _decode("latin1.txt")
    assert saved.startswith("Café déjà vu — façade\nSecond line: £5\n")
    assert saved.endswith("Übergröße naïve")


def test_markdown_is_saved_as_source() -> None:
    saved = (OUT / "live.md").read_text(encoding="utf-8")
    assert "## Added heading" in saved
    assert "<h2" not in saved and "<p>" not in saved
