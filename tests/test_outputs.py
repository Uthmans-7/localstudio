"""Independent checks of the files the app saved during the end-to-end run.

``npm test`` (in ``app/``) drives the real application and keeps every file
it saved under ``test-out/``.  These tests re-open those files with
libraries unrelated to the app and to the engine and verify that:

* formulas were calculated, and recalculated after an input changed;
* the edit made through the app is present in the saved file;
* no feature class was dropped, other than the documented known losses.
"""

from __future__ import annotations

import zipfile
from pathlib import Path

import pytest
from docx import Document
from fingerprint import ODF_EXTENSIONS, OOXML_EXTENSIONS, compare, fingerprint
from make_corpus import FORMULA_CASES
from openpyxl import load_workbook
from pptx import Presentation

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test-out"
CORPUS = ROOT / "test-files"
MARKER = "LS-EDIT-MARKER"

# Feature classes the engine is known to drop, per file.  Anything else
# reported by the comparison fails the test.  See docs/known-limitations.md.
KNOWN_LOSSES: dict[str, set[str]] = {
    "complex.docx": {"paragraphs"},
    "testComment.docx": {"images"},
    "table_test.pptx": {"animated_slides"},
    "WithChartSheet.xlsx": {"chartsheets", "merged_cells", "pivot_caches"},
    "chartex.docx": {"charts", "drawings"},
}

pytestmark = pytest.mark.skipif(
    not (OUT / "roundtrip").is_dir(),
    reason="no saved outputs; run `npm test` in app/ first",
)


def _original(name: str) -> Path:
    for folder in ("generated", "real"):
        candidate = CORPUS / folder / name
        if candidate.exists():
            return candidate
    raise FileNotFoundError(name)


def _roundtrip_files() -> list[Path]:
    folder = OUT / "roundtrip"
    return sorted(folder.iterdir()) if folder.is_dir() else []


@pytest.mark.parametrize("saved", _roundtrip_files(), ids=lambda p: p.name)
def test_saved_file_keeps_features(saved: Path) -> None:
    if saved.suffix.lower() not in OOXML_EXTENSIONS | ODF_EXTENSIONS:
        pytest.skip("binary/text format: no package to fingerprint")
    before = fingerprint(_original(saved.name))
    after = fingerprint(saved)
    lost = {loss.feature for loss in compare(before, after)}
    unexpected = lost - KNOWN_LOSSES.get(saved.name, set())
    assert not unexpected, f"unexpected content loss: {sorted(unexpected)}"


def _document_xml(path: Path) -> str:
    """Return the raw main document part (tracked insertions included)."""
    with zipfile.ZipFile(path) as archive:
        return archive.read("word/document.xml").decode("utf-8")


@pytest.mark.parametrize(
    "name",
    [
        "complex.docx",
        "rtl_urdu_arabic.docx",
        "headerFooter.docx",
        "bug56075-changeTracking_on.docx",
        "SimpleMacro.docm",
    ],
)
def test_docx_contains_edit(name: str) -> None:
    assert MARKER in _document_xml(OUT / "roundtrip" / name)


def test_edit_in_tracked_document_is_recorded_as_a_tracked_insertion() -> None:
    xml = _document_xml(OUT / "roundtrip" / "bug56075-changeTracking_on.docx")
    insertion = xml[xml.index("<w:ins ") : xml.index("</w:ins>")]
    assert MARKER in insertion


@pytest.mark.parametrize(
    "name",
    [
        "complex.xlsx",
        "ExcelPivotTableSample.xlsx",
        "Tables.xlsx",
        "ConditionalFormattingSamples.xlsx",
        "SimpleMacro.xlsm",
    ],
)
def test_xlsx_contains_edit(name: str) -> None:
    workbook = load_workbook(OUT / "roundtrip" / name, keep_vba=True)
    assert any(sheet["Z1"].value == MARKER for sheet in workbook.worksheets)


@pytest.mark.parametrize(
    "name", ["complex.pptx", "SmartArt.pptx", "bar-chart.pptx"]
)
def test_pptx_gained_a_slide(name: str) -> None:
    before = len(Presentation(str(_original(name))).slides)
    after = len(Presentation(str(OUT / "roundtrip" / name)).slides)
    assert after == before + 1


@pytest.mark.parametrize("name", ["simple.csv", "unicode_rtl.csv"])
def test_csv_contains_edit_and_original_rows(name: str) -> None:
    saved = (OUT / "roundtrip" / name).read_text(encoding="utf-8-sig")
    assert MARKER in saved
    first_cell = (
        _original(name).read_text(encoding="utf-8-sig").splitlines()[0]
    ).split(",")[0]
    assert saved.startswith(first_cell)


def test_rtl_text_survives_unchanged() -> None:
    document = Document(str(OUT / "roundtrip" / "rtl_urdu_arabic.docx"))
    text = "\n".join(p.text for p in document.paragraphs)
    assert "یہ اردو زبان میں ایک آزمائشی جملہ ہے" in text
    assert "هذا نص تجريبي باللغة العربية" in text


def _macro_code(path: Path) -> dict[str, list[str]]:
    """Return non-blank VBA source lines, without ``Attribute`` metadata."""
    from oletools.olevba import VBA_Parser

    parser = VBA_Parser(str(path))
    try:
        return {
            name: [
                line.rstrip()
                for line in code.splitlines()
                if line.strip() and not line.startswith("Attribute ")
            ]
            for _, _, name, code in parser.extract_macros()
        }
    finally:
        parser.close()


@pytest.mark.parametrize("name", ["SimpleMacro.xlsm", "SimpleMacro.docm"])
def test_macro_source_code_is_preserved(name: str) -> None:
    # The engine rewrites the VBA project container, so bytes differ and
    # per-procedure attributes (description, shortcut key) are dropped; the
    # modules and their code must be identical.
    before = _macro_code(_original(name))
    after = _macro_code(OUT / "roundtrip" / name)
    assert after == before
    assert any("Sub TestMacro()" in line for line in after["Module1.bas"])


def _formula_values(path: Path) -> list[object]:
    sheet = load_workbook(path, data_only=True)["Formulas"]
    return [
        sheet.cell(row=row, column=1).value
        for row in range(2, 2 + len(FORMULA_CASES))
    ]


def test_formulas_were_calculated_by_the_engine() -> None:
    values = _formula_values(OUT / "formulas" / "calculated.xlsx")
    for (formula, expected), actual in zip(FORMULA_CASES, values, strict=True):
        if isinstance(expected, float):
            assert actual == pytest.approx(expected, abs=1e-4), formula
        else:
            assert actual == expected, formula


def test_formula_text_is_still_a_formula() -> None:
    sheet = load_workbook(OUT / "formulas" / "calculated.xlsx")["Formulas"]
    for row, (formula, _) in enumerate(FORMULA_CASES, start=2):
        value = sheet.cell(row=row, column=1).value
        assert isinstance(value, str) and value.startswith("="), formula


def test_formulas_recalculate_after_input_change() -> None:
    # Data!B2 was changed from 10 to 1010 inside the app.
    values = dict(
        zip(
            (f for f, _ in FORMULA_CASES),
            _formula_values(OUT / "formulas" / "recalculated.xlsx"),
            strict=True,
        )
    )
    assert values["=SUM(Data!B2:B11)"] == pytest.approx(1550)
    assert values["=AVERAGE(Data!B2:B11)"] == pytest.approx(155)
    assert values['=SUMIF(Data!A2:A11,"North",Data!B2:B11)'] == pytest.approx(
        1250
    )
    assert values["=SUMPRODUCT(Data!B2:B11,Data!C2:C11)"] == pytest.approx(
        7275
    )
    assert values["=TotalUnits*2"] == pytest.approx(3100)


def test_ods_formula_recalculated() -> None:
    from odf import table
    from odf.opendocument import load

    document = load(str(OUT / "formulas" / "recalculated.ods"))
    totals = [
        cell.getAttribute("value")
        for cell in document.spreadsheet.getElementsByType(table.TableCell)
        if cell.getAttribute("formula")
    ]
    # A1 was changed from 10 to 100: SUM(A1:A3) = 100 + 20 + 30.
    assert totals and float(totals[0]) == pytest.approx(150)


def test_pdf_exports_are_valid_and_contain_text() -> None:
    import pypdfium2 as pdfium

    for name, needle in (
        ("complex.docx.pdf", "Quarterly Report"),
        ("complex.xlsx.pdf", "Region"),
        ("complex.pptx.pdf", "LocalStudio Deck"),
    ):
        pdf = pdfium.PdfDocument(str(OUT / "export" / name))
        assert len(pdf) >= 1
        text = "".join(
            pdf[i].get_textpage().get_text_range() for i in range(len(pdf))
        )
        assert needle in text, name


def test_save_as_odt_is_a_real_opendocument_with_the_edit() -> None:
    from odf import text
    from odf.opendocument import load
    from odf.teletype import extractText

    document = load(str(OUT / "saveas" / "complex.odt"))
    body = "\n".join(
        extractText(p) for p in document.getElementsByType(text.P)
    )
    assert "SAVEAS-MARKER" in body
    assert document.getMediaType() == "application/vnd.oasis.opendocument.text"
