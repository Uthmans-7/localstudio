"""Independent checks of files produced by the Convert screen.

The end-to-end run keeps converted files under ``test-out/convert``, named
``<from>-to-<to>.<ext>``.  These tests open them with libraries that share
nothing with the app or its engine and check real content: text, sheet
values, slide and page counts, page order, image sizes and pixels.
"""

from __future__ import annotations

import csv
import io
from pathlib import Path

import pypdfium2 as pdfium
import pytest
from docx import Document
from odf.opendocument import load as load_odf
from openpyxl import load_workbook
from PIL import Image
from pptx import Presentation

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test-out" / "convert"

pytestmark = pytest.mark.skipif(
    not OUT.is_dir(), reason="no converted files; run `npm test` in app/ first"
)

DOCUMENT_MARKERS = {
    "docx": "Quarterly Report",
    "rtf": "Quarterly Report",
    "doc": "test document",
    "odt": "ODT heading",
    "txt": "Plain text notes",
    "html": "Sample page",
}


def _pdf_pages(path: Path) -> list[str]:
    """Return the text of every page of a PDF."""
    pdf = pdfium.PdfDocument(str(path))
    try:
        return [
            pdf[i].get_textpage().get_text_range() for i in range(len(pdf))
        ]
    finally:
        pdf.close()


def _docx_text(path: Path) -> str:
    document = Document(str(path))
    parts = [p.text for p in document.paragraphs]
    for table in document.tables:
        parts += [c.text for row in table.rows for c in row.cells]
    return "\n".join(parts)


@pytest.mark.parametrize(
    "source", [s for s in DOCUMENT_MARKERS if s != "docx"]
)
def test_documents_to_docx_keep_their_text(source: str) -> None:
    text = _docx_text(OUT / f"{source}-to-docx.docx")
    assert DOCUMENT_MARKERS[source].lower() in text.lower()


@pytest.mark.parametrize("source", sorted(DOCUMENT_MARKERS))
def test_documents_to_pdf_keep_their_text(source: str) -> None:
    pages = _pdf_pages(OUT / f"{source}-to-pdf.pdf")
    assert pages
    assert DOCUMENT_MARKERS[source].lower() in "\n".join(pages).lower()


@pytest.mark.parametrize("source", [s for s in DOCUMENT_MARKERS if s != "odt"])
def test_documents_to_odt_are_real_opendocument_text(source: str) -> None:
    document = load_odf(str(OUT / f"{source}-to-odt.odt"))
    assert document.getMediaType() == "application/vnd.oasis.opendocument.text"


def test_docx_to_txt_is_plain_text_with_the_content() -> None:
    text = (OUT / "docx-to-txt.txt").read_text(encoding="utf-8-sig")
    assert "Quarterly Report" in text
    assert "Grand total (merged cell)" in text
    assert "یہ اردو زبان" in text
    assert "<" not in text.split("\n")[0]


def test_spreadsheet_values_survive_every_route() -> None:
    for name, cell in (
        ("csv-to-xlsx.xlsx", "pens"),
        ("ods-to-xlsx.xlsx", None),
    ):
        workbook = load_workbook(OUT / name)
        values = [
            c.value for row in workbook.worksheets[0].iter_rows() for c in row
        ]
        assert any(v is not None for v in values)
        if cell:
            assert cell in values
    rows = list(
        csv.reader(io.StringIO((OUT / "xlsx-to-csv.csv").read_text("utf-8")))
    )
    assert rows[0][:3] == ["Region", "Units", "Price"]
    assert rows[1][:3] == ["North", "10", "1.5"]


def test_xlsx_to_ods_keeps_all_sheets_and_formulas() -> None:
    from odf import table

    document = load_odf(str(OUT / "xlsx-to-ods.ods"))
    sheets = document.spreadsheet.getElementsByType(table.Table)
    assert len(sheets) == 6
    formulas = [
        c
        for c in document.spreadsheet.getElementsByType(table.TableCell)
        if c.getAttribute("formula")
    ]
    assert len(formulas) >= 19


def test_presentations_keep_their_slides() -> None:
    assert len(Presentation(str(OUT / "odp-to-pptx.pptx")).slides) == 4
    assert len(Presentation(str(OUT / "ppt-to-pptx.pptx")).slides) >= 1
    assert len(_pdf_pages(OUT / "pptx-to-pdf.pdf")) == 4


def test_slides_to_png_are_full_pictures_of_each_slide() -> None:
    sizes = set()
    for number in range(1, 5):
        with Image.open(OUT / f"pptx-slide-{number}.png") as image:
            sizes.add(image.size)
            assert image.format == "PNG"
            # A rendered slide is not a blank page.
            assert len(image.convert("RGB").getcolors(1 << 20) or []) > 8
    assert sizes == {(1920, 1440)}


def test_markdown_conversions() -> None:
    html = (OUT / "md-to-html.html").read_text(encoding="utf-8")
    assert html.startswith("<!DOCTYPE html>")
    assert "<h1>Project notes</h1>" in html
    assert "Project notes" in _docx_text(OUT / "md-to-docx.docx")
    assert "Pens" in _docx_text(OUT / "md-to-docx.docx")
    assert "Project notes" in "\n".join(_pdf_pages(OUT / "md-to-pdf.pdf"))


@pytest.mark.parametrize(
    ("name", "fmt"),
    [
        ("jpg-to-png.png", "PNG"),
        ("webp-to-png.png", "PNG"),
        ("png-to-jpg.jpg", "JPEG"),
        ("webp-to-jpg.jpg", "JPEG"),
        ("png-to-webp.webp", "WEBP"),
        ("jpg-to-webp.webp", "WEBP"),
    ],
)
def test_image_conversions_keep_size_and_picture(name: str, fmt: str) -> None:
    with Image.open(OUT / name) as image:
        assert image.format == fmt
        assert image.size == (640, 400)
        rgb = image.convert("RGB")
        # Corner markers and background of the source picture.
        for point, expected in (
            ((10, 10), (255, 0, 0)),
            ((630, 390), (0, 0, 255)),
            ((600, 20), (30, 90, 160)),
        ):
            actual = rgb.getpixel(point)
            assert all(
                abs(a - e) <= 12 for a, e in zip(actual, expected, strict=True)
            )


def test_transparency_becomes_white_in_jpeg() -> None:
    with Image.open(OUT / "alpha-to-jpg.jpg") as image:
        red, green, blue = image.convert("RGB").getpixel((100, 100))
    # Red at 38% opacity over white.
    assert red > 245 and 140 < green < 180 and 140 < blue < 180


def test_images_to_pdf_pages_match_the_images() -> None:
    for name in ("png-to-pdf.pdf", "jpg-to-pdf.pdf", "webp-to-pdf.pdf"):
        pdf = pdfium.PdfDocument(str(OUT / name))
        assert len(pdf) == 1
        assert pdf[0].get_size() == pytest.approx((480, 300))  # 640x400 px
        pdf.close()
    combined = pdfium.PdfDocument(str(OUT / "images-combined.pdf"))
    assert [combined[i].get_size() for i in range(len(combined))] == [
        pytest.approx((480, 300)),
        pytest.approx((480, 300)),
        pytest.approx((480, 300)),
        pytest.approx((150, 150)),
    ]
    combined.close()


def test_pdf_split_merge_and_reorder() -> None:
    original = _pdf_pages(OUT / "docx-to-pdf.pdf")
    assert len(original) == 3
    for number in (1, 2, 3):
        pages = _pdf_pages(OUT / f"split-page-{number}.pdf")
        assert pages == [original[number - 1]]
    merged = _pdf_pages(OUT / "merged.pdf")
    assert "PDF-MARKER" in merged[0]
    assert merged[1:4] == original
    assert len(merged) > 4
    reordered = _pdf_pages(OUT / "reordered-3-1.pdf")
    assert reordered == [original[2], original[0]]
    assert "Landscape section" in reordered[0]
    assert "Quarterly Report" in reordered[1]
