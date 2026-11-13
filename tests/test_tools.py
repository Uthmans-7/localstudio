"""Tests for the corpus fingerprinting tool."""

from __future__ import annotations

from pathlib import Path

import pytest
from fingerprint import Loss, PackageError, compare, fingerprint

ROOT = Path(__file__).resolve().parent.parent
GENERATED = ROOT / "test-files" / "generated"
REAL = ROOT / "test-files" / "real"
MALFORMED = ROOT / "test-files" / "malformed"


def test_docx_fingerprint_counts_hard_features() -> None:
    result = fingerprint(GENERATED / "complex.docx")
    assert result["tracked_insertions"] == 1
    assert result["tracked_deletions"] == 1
    assert result["comments"] == 1
    assert result["images"] == 1
    assert result["headers_with_text"] == 1
    assert result["footers_with_text"] == 1
    assert result["rtl_paragraphs"] == 3


def test_xlsx_fingerprint_counts_hard_features() -> None:
    result = fingerprint(GENERATED / "complex.xlsx")
    assert result["formulas"] == 19
    assert result["charts"] == 3
    assert result["conditional_format_rules"] == 4
    assert result["data_validations"] == 2
    assert result["merged_cells"] == 2
    assert result["hidden_sheets"] == 1
    assert result["rtl_sheets"] == 1
    assert result["comments"] == 1


def test_real_samples_expose_pivot_and_smartart() -> None:
    assert (
        fingerprint(REAL / "ExcelPivotTableSample.xlsx")["pivot_tables"] == 2
    )
    assert fingerprint(REAL / "SmartArt.pptx")["smartart"] == 1


def test_compare_reports_only_drops() -> None:
    before = {"charts": 3, "images": 1, "text_chars": 1000, "styles": 50}
    after = {"charts": 2, "images": 4, "text_chars": 990, "styles": 10}
    assert compare(before, after) == [Loss("charts", 3, 2)]


def test_compare_reports_large_text_loss() -> None:
    assert compare({"text_chars": 1000}, {"text_chars": 500}) == [
        Loss("text_chars", 1000, 500)
    ]


@pytest.mark.parametrize(
    "name", ["truncated.docx", "not_a_zip.docx", "empty.xlsx", "zip_bomb.xlsx"]
)
def test_unsafe_packages_are_rejected(name: str) -> None:
    path = MALFORMED / name
    if not path.exists():
        pytest.skip("generated file missing; run tools/make_corpus.py")
    with pytest.raises(PackageError):
        fingerprint(path)


def test_xxe_entity_is_not_expanded() -> None:
    result = fingerprint(MALFORMED / "xxe.docx")
    # Only the literal "XXE-PROBE:" text is counted; /etc/passwd is not read.
    assert result["text_chars"] == len("XXE-PROBE:")
