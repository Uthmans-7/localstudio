"""Generate the synthetic part of the LocalStudio test corpus.

The script writes deterministic hard-case documents into
``test-files/generated`` and deliberately broken or hostile files into
``test-files/malformed``.  Real Microsoft Office-authored samples are
fetched separately by ``tools/fetch_real_samples.sh``.

Run with ``uv run python tools/make_corpus.py``.
"""

from __future__ import annotations

import csv
import io
import struct
import zipfile
import zlib
from pathlib import Path

from docx import Document
from docx.enum.section import WD_ORIENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls
from docx.shared import Inches, Pt, RGBColor
from odf import table as odf_table
from odf import text as odf_text
from odf.opendocument import (
    OpenDocumentPresentation,
    OpenDocumentSpreadsheet,
    OpenDocumentText,
)
from openpyxl import Workbook
from openpyxl.chart import BarChart, LineChart, PieChart, Reference
from openpyxl.comments import Comment
from openpyxl.drawing.image import Image as XlImage
from openpyxl.formatting.rule import (
    CellIsRule,
    ColorScaleRule,
    DataBarRule,
    FormulaRule,
)
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.workbook.defined_name import DefinedName
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.worksheet.table import Table, TableStyleInfo
from PIL import Image, ImageDraw
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches as PInches
from pptx.util import Pt as PPt

ROOT = Path(__file__).resolve().parent.parent
GENERATED = ROOT / "test-files" / "generated"
MALFORMED = ROOT / "test-files" / "malformed"
TEXT = ROOT / "test-files" / "text"
IMAGES = ROOT / "test-files" / "images"
HOSTILE = Path(__file__).resolve().parent / "hostile"

URDU = "یہ اردو زبان میں ایک آزمائشی جملہ ہے۔ دستاویز دائیں سے بائیں ہے۔"
ARABIC = "هذا نص تجريبي باللغة العربية للتحقق من الاتجاه من اليمين إلى اليسار."
MIXED = "Invoice رقم 2026-114 — کل رقم: 45,300 PKR (approved)"

# (formula, expected value) pairs used by the recalculation tests.  The
# formulas are written without cached values, so a correct result can only
# come from the engine actually calculating.
FORMULA_CASES: list[tuple[str, float | str | bool]] = [
    ("=SUM(Data!B2:B11)", 550.0),
    ("=AVERAGE(Data!B2:B11)", 55.0),
    ("=MAX(Data!C2:C11)-MIN(Data!C2:C11)", 13.5),
    ('=SUMIF(Data!A2:A11,"North",Data!B2:B11)', 250.0),
    ('=COUNTIFS(Data!A2:A11,"South",Data!B2:B11,">50")', 3.0),
    ("=VLOOKUP(70,Data!B2:C11,2,FALSE)", 10.5),
    ("=INDEX(Data!C2:C11,MATCH(100,Data!B2:B11,0))", 15.0),
    ("=SUMPRODUCT(Data!B2:B11,Data!C2:C11)", 5775.0),
    ('=IF(SUM(Data!B2:B11)>500,"over","under")', "over"),
    ("=ROUND(PMT(0.05/12,60,-10000),2)", 188.71),
    ('=TEXT(DATE(2026,11,13),"yyyy-mm-dd")', "2026-11-13"),
    ('=LEN(CONCATENATE("Local","Studio"))', 11.0),
    ('=IFERROR(1/0,"div0")', "div0"),
    ("=AND(Data!B2>5,OR(Data!B3<5,Data!B4=30))", True),
    ("=TotalUnits*2", 1100.0),
    ("=ROUND(STDEV(Data!B2:B11),4)", 30.2765),
    ('=DATEDIF(DATE(2020,1,1),DATE(2026,11,13),"y")', 6.0),
    ('=UPPER(LEFT("localstudio",5))&"-"&MID("abcdef",2,3)', "LOCAL-bcd"),
]


def make_png(
    path: Path, label: str, size: tuple[int, int] = (480, 240)
) -> None:
    """Write a small labelled PNG used as embedded picture content."""
    img = Image.new("RGB", size, (30, 90, 160))
    draw = ImageDraw.Draw(img)
    draw.rectangle(
        (10, 10, size[0] - 10, size[1] - 10), outline="white", width=4
    )
    draw.ellipse((40, 40, 200, 200), fill=(240, 180, 40))
    draw.text((220, 100), label, fill="white")
    img.save(path, "PNG")


def _set_rtl(paragraph: object) -> None:
    """Mark a python-docx paragraph and its runs as right-to-left."""
    p_pr = paragraph._p.get_or_add_pPr()  # type: ignore[attr-defined]
    p_pr.append(parse_xml(f"<w:bidi {nsdecls('w')}/>"))
    for run in paragraph.runs:  # type: ignore[attr-defined]
        run._r.get_or_add_rPr().append(parse_xml(f"<w:rtl {nsdecls('w')}/>"))


def _tracked_paragraph() -> object:
    """Build a paragraph element containing one insertion and one deletion."""
    return parse_xml(
        f"<w:p {nsdecls('w')}>"
        '<w:r><w:t xml:space="preserve">The contract term is </w:t></w:r>'
        '<w:del w:id="901" w:author="Reviewer One" '
        'w:date="2026-10-01T09:00:00Z">'
        "<w:r><w:delText>twelve</w:delText></w:r></w:del>"
        '<w:ins w:id="902" w:author="Reviewer Two" '
        'w:date="2026-10-02T10:30:00Z">'
        "<w:r><w:t>twenty-four</w:t></w:r></w:ins>"
        '<w:r><w:t xml:space="preserve"> months from signing.</w:t></w:r>'
        "</w:p>"
    )


def make_docx_complex(path: Path, image: Path) -> None:
    """Write a DOCX with styles, tables, images, header/footer and comments."""
    doc = Document()
    section = doc.sections[0]
    section.header.paragraphs[0].text = "LocalStudio corpus — HEADER-MARKER"
    footer_par = section.footer.paragraphs[0]
    footer_par.text = "Confidential — FOOTER-MARKER — page "
    footer_par.alignment = WD_ALIGN_PARAGRAPH.CENTER
    fld = parse_xml(
        f'<w:fldSimple {nsdecls("w")} w:instr=" PAGE "><w:r><w:t>1</w:t></w:r>'
        "</w:fldSimple>"
    )
    footer_par._p.append(fld)

    doc.add_heading("Quarterly Report", level=0)
    doc.add_heading("1. Summary", level=1)
    par = doc.add_paragraph("This paragraph has ")
    par.add_run("bold").bold = True
    par.add_run(", ")
    par.add_run("italic").italic = True
    par.add_run(" and ")
    red = par.add_run("coloured 14pt")
    red.font.color.rgb = RGBColor(0xC0, 0x20, 0x20)
    red.font.size = Pt(14)
    par.add_run(" text in Calibri/Cambria (metric fonts required).")
    for run in par.runs:
        run.font.name = "Calibri"

    doc.add_heading("2. Table with merged cells", level=1)
    table = doc.add_table(rows=4, cols=4)
    table.style = "Light Grid Accent 1"
    for col, title in enumerate(["Region", "Q1", "Q2", "Total"]):
        table.cell(0, col).text = title
    rows = [("North", "120", "140", "260"), ("South", "90", "75", "165")]
    for r_idx, row in enumerate(rows, start=1):
        for c_idx, value in enumerate(row):
            table.cell(r_idx, c_idx).text = value
    merged = table.cell(3, 0).merge(table.cell(3, 2))
    merged.text = "Grand total (merged cell)"
    table.cell(3, 3).text = "425"

    doc.add_heading("3. Picture", level=1)
    doc.add_picture(str(image), width=Inches(3.5))

    doc.add_heading("4. Lists", level=1)
    for item in ("First bullet", "Second bullet", "Third bullet"):
        doc.add_paragraph(item, style="List Bullet")
    for item in ("Step one", "Step two"):
        doc.add_paragraph(item, style="List Number")

    doc.add_heading("5. Tracked changes", level=1)
    doc.element.body.insert(len(doc.element.body) - 1, _tracked_paragraph())

    doc.add_heading("6. Comment", level=1)
    commented = doc.add_paragraph("This sentence carries a review comment.")
    if hasattr(doc, "add_comment"):
        doc.add_comment(
            commented.runs, text="COMMENT-MARKER: please verify", author="QA"
        )

    doc.add_heading("7. Right-to-left", level=1)
    for sample in (URDU, ARABIC, MIXED):
        rtl_par = doc.add_paragraph(sample)
        rtl_par.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        _set_rtl(rtl_par)

    landscape = doc.add_section()
    landscape.orientation = WD_ORIENT.LANDSCAPE
    landscape.page_width, landscape.page_height = (
        landscape.page_height,
        landscape.page_width,
    )
    doc.add_heading("8. Landscape section", level=1)
    doc.add_paragraph("Second section in landscape orientation.")
    doc.save(str(path))


def make_docx_rtl(path: Path) -> None:
    """Write a DOCX that is right-to-left throughout (Urdu and Arabic)."""
    doc = Document()
    for _ in range(12):
        for sample in (URDU, ARABIC, MIXED):
            par = doc.add_paragraph(sample)
            par.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            _set_rtl(par)
    table = doc.add_table(rows=2, cols=3)
    table.style = "Table Grid"
    tbl_pr = table._tbl.tblPr
    tbl_pr.append(parse_xml(f"<w:bidiVisual {nsdecls('w')}/>"))
    for idx, word in enumerate(["نام", "شہر", "رقم", "احمد", "لاہور", "۱۲۳"]):
        table.cell(idx // 3, idx % 3).text = word
    doc.save(str(path))


def make_docx_large(path: Path, paragraphs: int = 6000) -> None:
    """Write a long DOCX (hundreds of pages) for load-time measurement."""
    doc = Document()
    filler = (
        "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do "
        "eiusmod tempor incididunt ut labore et dolore magna aliqua. "
    )
    for idx in range(paragraphs):
        if idx % 40 == 0:
            doc.add_heading(f"Section {idx // 40 + 1}", level=1)
        doc.add_paragraph(f"[{idx}] " + filler * 3)
        if idx % 400 == 0:
            table = doc.add_table(rows=6, cols=5)
            table.style = "Table Grid"
            for cell_idx in range(30):
                table.cell(cell_idx // 5, cell_idx % 5).text = str(cell_idx)
    doc.save(str(path))


def _fill_data_sheet(ws: object) -> None:
    """Populate the shared ``Data`` sheet used by formulas and charts."""
    ws.append(["Region", "Units", "Price"])  # type: ignore[attr-defined]
    regions = ["North", "South"] * 5
    for idx in range(10):
        ws.append(  # type: ignore[attr-defined]
            [regions[idx], (idx + 1) * 10, 1.5 + idx * 1.5]
        )


def make_xlsx_complex(path: Path, image: Path) -> None:
    """Write an XLSX exercising most spreadsheet features we must preserve."""
    wb = Workbook()
    data = wb.active
    assert data is not None
    data.title = "Data"
    _fill_data_sheet(data)
    header_fill = PatternFill("solid", fgColor="1F4E78")
    thin = Side(style="thin", color="999999")
    for cell in data[1]:
        cell.font = Font(bold=True, color="FFFFFF", name="Calibri")
        cell.fill = header_fill
        cell.border = Border(left=thin, right=thin, top=thin, bottom=thin)
    data.column_dimensions["A"].width = 18
    data.freeze_panes = "A2"
    data.auto_filter.ref = "A1:C11"
    table = Table(displayName="SalesTable", ref="E1:F4")
    table.tableStyleInfo = TableStyleInfo(
        name="TableStyleMedium9", showRowStripes=True
    )
    for row in (["Key", "Value"], ["a", 1], ["b", 2], ["c", 3]):
        data.append([None, None, None, None, *row])
    data.move_range("E12:F15", rows=-11)
    data.add_table(table)
    wb.defined_names["TotalUnits"] = DefinedName(
        "TotalUnits", attr_text="SUM(Data!$B$2:$B$11)"
    )
    data["B1"].comment = Comment("COMMENT-MARKER: units sold", "QA")

    formulas = wb.create_sheet("Formulas")
    formulas.append(["Formula (calculated)", "Expected", "Formula text"])
    for formula, expected in FORMULA_CASES:
        formulas.append([formula, expected, formula[1:]])
    formulas.column_dimensions["A"].width = 28
    formulas.column_dimensions["C"].width = 60

    layout = wb.create_sheet("Layout")
    layout.merge_cells("A1:D2")
    layout["A1"] = "Merged title A1:D2"
    layout["A1"].alignment = Alignment(horizontal="center", vertical="center")
    layout["A1"].font = Font(size=16, bold=True, name="Cambria")
    layout.merge_cells("A4:A8")
    layout["A4"] = "Vertical merge"
    layout["A4"].alignment = Alignment(text_rotation=90, vertical="center")
    for row in range(4, 24):
        layout.cell(row=row, column=2, value=(row * 37) % 100)
        layout.cell(row=row, column=3, value=(row * 53) % 100)
        layout.cell(row=row, column=4, value=row % 3 == 0)
    layout.conditional_formatting.add(
        "B4:B23",
        ColorScaleRule(
            start_type="min",
            start_color="F8696B",
            mid_type="percentile",
            mid_value=50,
            mid_color="FFEB84",
            end_type="max",
            end_color="63BE7B",
        ),
    )
    layout.conditional_formatting.add(
        "C4:C23",
        DataBarRule(start_type="min", end_type="max", color="638EC6"),
    )
    layout.conditional_formatting.add(
        "C4:C23",
        CellIsRule(
            operator="greaterThan",
            formula=["80"],
            font=Font(bold=True, color="9C0006"),
            fill=PatternFill("solid", bgColor="FFC7CE"),
        ),
    )
    layout.conditional_formatting.add(
        "D4:D23",
        FormulaRule(
            formula=["$D4=TRUE"], fill=PatternFill("solid", bgColor="C6EFCE")
        ),
    )
    list_dv = DataValidation(
        type="list", formula1='"Open,In progress,Closed"', allow_blank=True
    )
    list_dv.error = "Pick a status from the list"
    list_dv.errorTitle = "Invalid status"
    whole_dv = DataValidation(
        type="whole", operator="between", formula1="1", formula2="10"
    )
    layout.add_data_validation(list_dv)
    layout.add_data_validation(whole_dv)
    list_dv.add("F4:F23")
    whole_dv.add("G4:G23")
    layout["F3"], layout["G3"] = "Status (list)", "Score 1-10"
    layout["F4"], layout["G4"] = "Open", 7
    layout.oddHeader.center.text = "HEADER-MARKER &P of &N"
    layout.oddFooter.left.text = "FOOTER-MARKER"
    layout.print_title_rows = "1:3"
    layout.page_setup.orientation = "landscape"

    charts = wb.create_sheet("Charts")
    cats = Reference(data, min_col=1, min_row=2, max_row=11)
    units = Reference(data, min_col=2, min_row=1, max_row=11)
    price = Reference(data, min_col=3, min_row=1, max_row=11)
    bar = BarChart()
    bar.title, bar.y_axis.title = "Units by row", "Units"
    bar.add_data(units, titles_from_data=True)
    bar.set_categories(cats)
    charts.add_chart(bar, "A1")
    line = LineChart()
    line.title = "Price trend"
    line.add_data(price, titles_from_data=True)
    charts.add_chart(line, "J1")
    pie = PieChart()
    pie.title = "Share"
    pie.add_data(
        Reference(data, min_col=2, min_row=1, max_row=5), titles_from_data=True
    )
    pie.set_categories(Reference(data, min_col=1, min_row=2, max_row=5))
    charts.add_chart(pie, "A18")
    charts.add_image(XlImage(str(image)), "J18")

    rtl = wb.create_sheet("اردو")
    rtl.sheet_view.rightToLeft = True
    rtl.append(["نام", "شہر", "رقم"])
    rtl.append(["احمد", "لاہور", 1200])
    rtl.append(["فاطمہ", "کراچی", 3400])
    rtl["C4"] = "=SUM(C2:C3)"

    hidden = wb.create_sheet("Hidden")
    hidden["A1"] = "HIDDEN-SHEET-MARKER"
    hidden.sheet_state = "hidden"
    wb.save(str(path))


def make_xlsx_large(path: Path, rows: int = 150_000) -> None:
    """Write a large XLSX with formulas using streaming mode."""
    wb = Workbook(write_only=True)
    ws = wb.create_sheet("Big")
    ws.append(["id", "a", "b", "c", "label", "sum", "ratio", "flag"])
    for idx in range(2, rows + 2):
        ws.append(
            [
                idx - 1,
                idx * 3 % 1000,
                idx * 7 % 1000,
                idx * 11 % 1000,
                f"row-{idx}",
                f"=B{idx}+C{idx}+D{idx}",
                f"=IF(C{idx}=0,0,B{idx}/C{idx})",
                f'=IF(F{idx}>1500,"hi","lo")',
            ]
        )
    summary = wb.create_sheet("Summary")
    summary.append(["Total", f"=SUM(Big!F2:F{rows + 1})"])
    summary.append(["Count hi", f'=COUNTIF(Big!H2:H{rows + 1},"hi")'])
    wb.save(str(path))


def make_pptx_complex(path: Path, image: Path) -> None:
    """Write a PPTX with chart, picture, table, notes and RTL text."""
    prs = Presentation()
    title = prs.slides.add_slide(prs.slide_layouts[0])
    title.shapes.title.text = "LocalStudio Deck"
    title.placeholders[1].text = "Corpus presentation — SUBTITLE-MARKER"
    title.notes_slide.notes_text_frame.text = "NOTES-MARKER: speaker notes"

    bullets = prs.slides.add_slide(prs.slide_layouts[1])
    bullets.shapes.title.text = "Agenda"
    frame = bullets.placeholders[1].text_frame
    frame.text = "First point"
    for level, text in ((1, "Sub point"), (0, "Second point"), (0, URDU)):
        par = frame.add_paragraph()
        par.text, par.level = text, level

    chart_slide = prs.slides.add_slide(prs.slide_layouts[5])
    chart_slide.shapes.title.text = "Chart"
    chart_data = CategoryChartData()
    chart_data.categories = ["Q1", "Q2", "Q3", "Q4"]
    chart_data.add_series("North", (120, 140, 135, 160))
    chart_data.add_series("South", (90, 75, 110, 95))
    chart_slide.shapes.add_chart(
        XL_CHART_TYPE.COLUMN_CLUSTERED,
        PInches(1),
        PInches(1.5),
        PInches(8),
        PInches(5),
        chart_data,
    )

    media = prs.slides.add_slide(prs.slide_layouts[5])
    media.shapes.title.text = "Picture and table"
    media.shapes.add_picture(
        str(image), PInches(0.5), PInches(1.5), width=PInches(4)
    )
    shape = media.shapes.add_table(
        3, 3, PInches(5), PInches(1.5), PInches(4.5), PInches(2)
    )
    for idx, text in enumerate(
        ["Item", "Qty", "Cost", "Pens", "10", "5.50", "Paper", "4", "12.00"]
    ):
        cell = shape.table.cell(idx // 3, idx % 3)
        cell.text = text
        cell.text_frame.paragraphs[0].font.size = PPt(14)
    box = media.shapes.add_textbox(
        PInches(0.5), PInches(5.5), PInches(9), PInches(1)
    )
    box.text_frame.text = ARABIC
    prs.save(str(path))


def make_csv_files(directory: Path) -> None:
    """Write plain, Unicode/RTL, awkwardly-quoted and large CSV files."""
    with (directory / "simple.csv").open(
        "w", newline="", encoding="utf-8"
    ) as fh:
        writer = csv.writer(fh)
        writer.writerow(["name", "qty", "price"])
        writer.writerows([["pens", 10, 5.5], ["paper", 4, 12.0]])
    with (directory / "unicode_rtl.csv").open(
        "w", newline="", encoding="utf-8-sig"
    ) as fh:
        writer = csv.writer(fh)
        writer.writerow(["نام", "شہر", "notes"])
        writer.writerow(["احمد", "لاہور", 'quoted "text", with comma'])
        writer.writerow(["فاطمہ", "کراچی", "multi\nline"])
        writer.writerow(["=1+1", "+4420000", "0012"])
    with (directory / "large.csv").open(
        "w", newline="", encoding="utf-8"
    ) as fh:
        writer = csv.writer(fh)
        writer.writerow(["id", "a", "b", "label"])
        for idx in range(300_000):
            writer.writerow([idx, idx * 3 % 997, idx * 7 % 991, f"row-{idx}"])


def make_odf_files(directory: Path) -> None:
    """Write small native OpenDocument files with odfpy."""
    odt = OpenDocumentText()
    odt.text.addElement(odf_text.H(outlinelevel=1, text="ODT heading"))
    odt.text.addElement(odf_text.P(text="Native OpenDocument paragraph."))
    odt.text.addElement(odf_text.P(text=URDU))
    tbl = odf_table.Table(name="T1")
    tbl.addElement(odf_table.TableColumn(numbercolumnsrepeated=2))
    for left, right in (("a", "1"), ("b", "2")):
        row = odf_table.TableRow()
        for value in (left, right):
            cell = odf_table.TableCell(valuetype="string")
            cell.addElement(odf_text.P(text=value))
            row.addElement(cell)
        tbl.addElement(row)
    odt.text.addElement(tbl)
    odt.save(str(directory / "native.odt"))

    ods = OpenDocumentSpreadsheet()
    sheet = odf_table.Table(name="Sheet1")
    for value in (10, 20, 30):
        row = odf_table.TableRow()
        cell = odf_table.TableCell(valuetype="float", value=value)
        cell.addElement(odf_text.P(text=str(value)))
        row.addElement(cell)
        sheet.addElement(row)
    total_row = odf_table.TableRow()
    total_row.addElement(
        odf_table.TableCell(valuetype="float", formula="of:=SUM([.A1:.A3])")
    )
    sheet.addElement(total_row)
    ods.spreadsheet.addElement(sheet)
    ods.save(str(directory / "native.ods"))

    odp = OpenDocumentPresentation()
    odp.save(str(directory / "native_empty.odp"))


def _write_zip(path: Path, members: dict[str, bytes]) -> None:
    """Write a deflate-compressed ZIP archive from a name -> bytes mapping."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, payload in members.items():
            zf.writestr(name, payload)


def _repack(source: Path, dest: Path, overrides: dict[str, bytes]) -> None:
    """Copy an OOXML package, replacing or adding the given parts."""
    members: dict[str, bytes] = {}
    with zipfile.ZipFile(source) as zf:
        for info in zf.infolist():
            members[info.filename] = zf.read(info.filename)
    members.update(overrides)
    _write_zip(dest, members)


def make_malformed(directory: Path, good_docx: Path, good_xlsx: Path) -> None:
    """Write corrupt and hostile inputs the app must reject or survive."""
    raw = good_docx.read_bytes()
    (directory / "truncated.docx").write_bytes(raw[: len(raw) // 2])
    (directory / "empty.xlsx").write_bytes(b"")
    (directory / "not_a_zip.docx").write_bytes(
        b"This is plain text, not OOXML.\n"
    )
    (directory / "random_bytes.pptx").write_bytes(
        zlib.compress(bytes(range(256)) * 64)[:4096]
    )
    (directory / "wrong_extension.xlsx").write_bytes(raw)

    xxe = (
        '<?xml version="1.0" encoding="UTF-8" standalone="no"?>'
        '<!DOCTYPE w:document [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>'
        f"<w:document {nsdecls('w')}><w:body><w:p><w:r><w:t>XXE-PROBE:&xxe;"
        "</w:t></w:r></w:p></w:body></w:document>"
    ).encode()
    _repack(good_docx, directory / "xxe.docx", {"word/document.xml": xxe})

    laughs = ['<!ENTITY a0 "lol">']
    laughs += [
        f'<!ENTITY a{i} "{("&a" + str(i - 1) + ";") * 10}">'
        for i in range(1, 10)
    ]
    bomb_xml = (
        '<?xml version="1.0"?><!DOCTYPE w:document [' + "".join(laughs) + "]>"
        f"<w:document {nsdecls('w')}><w:body><w:p><w:r><w:t>&a9;</w:t></w:r>"
        "</w:p></w:body></w:document>"
    ).encode()
    _repack(
        good_docx,
        directory / "billion_laughs.docx",
        {"word/document.xml": bomb_xml},
    )

    _repack(
        good_xlsx,
        directory / "zip_bomb.xlsx",
        {"xl/media/padding.bin": b"\0" * (600 * 1024 * 1024)},
    )

    _repack(
        good_docx,
        directory / "path_traversal.docx",
        {"../../../../tmp/localstudio_traversal_probe.txt": b"escaped"},
    )

    _repack(
        good_xlsx,
        directory / "broken_xml.xlsx",
        {"xl/workbook.xml": b"<workbook><sheets><sheet name='x'"},
    )

    with zipfile.ZipFile(good_xlsx) as zf:
        members = {i.filename: zf.read(i.filename) for i in zf.infolist()}
    del members["[Content_Types].xml"]
    _write_zip(directory / "missing_content_types.xlsx", members)

    ole_magic = bytes.fromhex("D0CF11E0A1B11AE1")
    (directory / "corrupt_ole.doc").write_bytes(
        ole_magic + struct.pack("<16xHHH", 0x3E, 0x03, 0xFFFE) + b"\xff" * 2048
    )
    (directory / "corrupt.pdf").write_bytes(
        b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 99 0 R >>\nendobj\n"
        b"trailer\n<< /Root 1 0 R >>\n%%EOF\n"
    )


def make_minimal_pdf(path: Path) -> None:
    """Write a tiny valid single-page PDF without external tooling."""
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
        b"/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        None,
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    stream = b"BT /F1 24 Tf 72 760 Td (LocalStudio PDF-MARKER) Tj ET"
    objects[3] = (
        b"<< /Length "
        + str(len(stream)).encode()
        + b" >>\nstream\n"
        + stream
        + b"\nendstream"
    )
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets: list[int] = []
    for number, body in enumerate(objects, start=1):
        assert body is not None
        offsets.append(out.tell())
        out.write(f"{number} 0 obj\n".encode() + body + b"\nendobj\n")
    xref = out.tell()
    out.write(f"xref\n0 {len(objects) + 1}\n".encode())
    out.write(b"0000000000 65535 f \n")
    for offset in offsets:
        out.write(f"{offset:010d} 00000 n \n".encode())
    out.write(
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
        f"startxref\n{xref}\n%%EOF\n".encode()
    )
    path.write_bytes(out.getvalue())


PNG_1X1 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGA"
    "hKmMIQAAAABJRU5ErkJggg=="
)
HTML_PAGE = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Sample page</title>
<style>
  h1 {{ color: rgb(31, 95, 191); }}
  .note {{ border: 1px solid #999; padding: 8px; }}
</style>
</head>
<body>
<h1 id="top">Sample page</h1>
<p class="note">A paragraph with <b>bold</b>, <i>italic</i> and a
<a href="https://example.com/page">link</a>.</p>
<p dir="rtl" style="color: rgb(0, 120, 60)">{URDU}</p>
<table border="1"><tr><th>Name</th><th>Qty</th></tr>
<tr><td>Pens</td><td>10</td></tr></table>
<ul><li>first</li><li>second</li></ul>
<img alt="dot" src="data:image/png;base64,{PNG_1X1}">
</body>
</html>
"""


def make_text_files(directory: Path, malformed: Path) -> None:
    """Write text, code and Markdown files in assorted encodings.

    Every file is written as explicit bytes so that encoding, byte-order
    mark and line endings are exactly what the tests expect to be preserved.
    """
    rtl = f"{URDU}\n{ARABIC}\n{MIXED}"
    samples: dict[str, str] = {
        "sample.json": (
            '{\n  "name": "LocalStudio",\n  "urdu": "' + URDU + '",\n'
            '  "arabic": "'
            + ARABIC
            + '",\n  "values": [1, 2.5, true, null]\n}\n'
        ),
        "config.yaml": (
            "# Deployment settings\nservice:\n  name: localstudio\n"
            '  replicas: 3\n  greeting: "' + ARABIC + '"\nfeatures:\n'
            "  - offline\n  - sandboxed\n"
        ),
        "data.xml": (
            '<?xml version="1.0" encoding="UTF-8"?>\n<catalog>\n'
            '  <item id="1" lang="ur">' + URDU + "</item>\n"
            '  <item id="2"><![CDATA[a < b && c]]></item>\n</catalog>\n'
        ),
        "settings.toml": (
            '# Application settings\ntitle = "LocalStudio"\n\n[window]\n'
            'width = 1400\nheight = 900\n\n[i18n]\ngreeting = "' + URDU + '"\n'
        ),
        "app.ini": (
            "; Sample INI file\n[general]\nname=LocalStudio\noffline=true\n\n"
            "[paths]\nbackups=~/.config/LocalStudio/backups\n"
        ),
        "notes.txt": "Plain text notes.\n\n"
        + rtl
        + "\n\nLast line without newline",
        "service.log": "".join(
            f"2026-11-13T10:00:{i:02d}Z INFO request id={i} status=200\n"
            for i in range(40)
        ),
        "readme.md": (
            "# Project notes\n\nSome **bold** and *italic* text, `code`, "
            "and a [link](https://example.com/page).\n\n## اردو\n\n"
            + URDU
            + "\n\n- first\n- second\n\n"
            "| Name | Qty |\n|------|-----|\n| Pens | 10 |\n\n"
            '```json\n{"ok": true}\n```\n'
        ),
    }
    for name, content in samples.items():
        (directory / name).write_bytes(content.encode("utf-8"))
    (directory / "page.html").write_bytes(HTML_PAGE.encode("utf-8"))
    (directory / "legacy.htm").write_bytes(
        b"<html><body>\r\n<h2>Old page</h2>\r\n"
        b"<p>Caf\xe9</p>\r\n</body></html>\r\n"
    )

    crlf = samples["sample.json"].replace("\n", "\r\n")
    (directory / "crlf.json").write_bytes(crlf.encode("utf-8"))
    (directory / "crlf_rtl.txt").write_bytes(
        (rtl + "\nend\n").replace("\n", "\r\n").encode("utf-8")
    )
    (directory / "bom.yaml").write_bytes(
        b"\xef\xbb\xbf" + samples["config.yaml"].encode("utf-8")
    )
    (directory / "utf16le_bom.txt").write_bytes(
        b"\xff\xfe"
        + (rtl + "\nUTF-16 LE\n").replace("\n", "\r\n").encode("utf-16-le")
    )
    (directory / "utf16be_bom.xml").write_bytes(
        b"\xfe\xff" + samples["data.xml"].encode("utf-16-be")
    )
    (directory / "latin1.txt").write_bytes(
        "Café déjà vu — façade\nSecond line: £5\n".encode("cp1252")
    )
    (directory / "mixed_eol.txt").write_bytes(b"one\r\ntwo\r\nthree\nfour\r\n")
    (directory / "classic_mac.txt").write_bytes(b"alpha\rbeta\rgamma\r")
    (directory / "empty.log").write_bytes(b"")

    (malformed / "binary.txt").write_bytes(bytes(range(256)) * 8)
    (malformed / "png_renamed.md").write_bytes(
        (GENERATED / "picture.png").read_bytes()
    )
    (malformed / "odd_utf16.txt").write_bytes(b"\xff\xfeh\x00i\x00!")
    (malformed / "utf32.txt").write_bytes(
        b"\xff\xfe\x00\x00" + "hello".encode("utf-32-le")
    )
    (malformed / "bad_bom.json").write_bytes(b'\xef\xbb\xbf{"a": "\xff\xfe"}')
    # Hand-written attack files live beside this script; "__PORT__" in them
    # is replaced by the tests with a local listener's port.
    for hostile in sorted(HOSTILE.iterdir()):
        (malformed / hostile.name).write_bytes(hostile.read_bytes())


def _scene(size: tuple[int, int], colour: tuple[int, int, int]) -> Image.Image:
    """Return a simple picture whose corners identify its orientation."""
    img = Image.new("RGB", size, colour)
    draw = ImageDraw.Draw(img)
    width, height = size
    draw.rectangle((0, 0, width // 8, height // 8), fill=(255, 0, 0))
    draw.rectangle(
        (width - width // 8, height - height // 8, width, height),
        fill=(0, 0, 255),
    )
    draw.ellipse(
        (width // 3, height // 3, 2 * width // 3, 2 * height // 3),
        fill=(240, 180, 40),
    )
    return img


def make_image_files(directory: Path, malformed: Path) -> None:
    """Write sample images in every supported format, and broken ones."""
    base = _scene((640, 400), (30, 90, 160))
    base.save(directory / "photo.png")
    base.save(directory / "photo.jpg", quality=90)
    base.save(directory / "photo.webp", quality=90)
    _scene((6000, 4000), (20, 110, 70)).save(directory / "wide.png")
    Image.new("RGBA", (200, 200), (255, 0, 0, 96)).save(
        directory / "transparent.png"
    )
    frames = [_scene((160, 120), c) for c in ((200, 0, 0), (0, 160, 0))]
    frames[0].save(
        directory / "animated.gif",
        save_all=True,
        append_images=frames[1:],
        duration=300,
        loop=0,
    )
    (directory / "vector.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200" '
        'viewBox="0 0 300 200">\n'
        '  <rect width="300" height="200" fill="#1f5fbf"/>\n'
        '  <circle cx="150" cy="100" r="60" fill="#f0b428"/>\n'
        '  <text x="150" y="190" text-anchor="middle" fill="#fff">'
        "SVG-MARKER</text>\n</svg>\n",
        encoding="utf-8",
    )
    (directory / "no_size.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">'
        '<rect width="10" height="10" fill="green"/></svg>',
        encoding="utf-8",
    )

    # Three pages with different sizes, colours and compressions; the last
    # is a 1-bit CCITT Group 4 page, as produced by scanners and fax tools.
    pages = [
        Image.new("RGB", (300, 200), (255, 0, 0)),
        Image.new("RGB", (200, 300), (0, 255, 0)),
        Image.new("L", (240, 240), 255),
    ]
    ImageDraw.Draw(pages[2]).rectangle((0, 0, 119, 239), fill=0)
    pages[0].save(directory / "page1.tif", compression="tiff_lzw")
    pages[1].save(directory / "page2.tif", compression="tiff_adobe_deflate")
    pages[2].convert("1").save(directory / "page3.tif", compression="group4")
    pages[0].save(
        directory / "multipage.tif",
        save_all=True,
        append_images=[pages[1], pages[2].convert("1")],
        compression="tiff_lzw",
    )
    _scene((320, 240), (90, 40, 120)).save(
        directory / "single.tiff", compression="raw"
    )
    # Extension says PNG, content is JPEG.
    (directory / "jpeg_named.png").write_bytes(
        (directory / "photo.jpg").read_bytes()
    )

    png = (directory / "photo.png").read_bytes()
    jpg = (directory / "photo.jpg").read_bytes()
    tif = (directory / "single.tiff").read_bytes()
    (malformed / "truncated.png").write_bytes(png[: len(png) // 3])
    (malformed / "corrupt.jpg").write_bytes(jpg[:600] + bytes(range(256)) * 8)
    (malformed / "headerless.jpg").write_bytes(
        b"\xff\xd8\xff\xe0" + b"\0" * 64
    )
    (malformed / "zero_size.gif").write_bytes(
        b"GIF89a\x00\x00\x00\x00\x00\x00\x00;"
    )
    huge = bytearray(png[:33])
    huge[16:24] = struct.pack(">II", 60000, 60000)
    (malformed / "huge_dimensions.png").write_bytes(bytes(huge) + png[33:])
    (malformed / "text_named.png").write_bytes(b"this is not an image\n")
    (malformed / "zip_named.webp").write_bytes(
        (GENERATED / "complex.docx").read_bytes()[:4096]
    )
    (malformed / "not_svg.svg").write_bytes(
        b"<html><body><svg></svg><script>1</script></body></html>"
    )
    (malformed / "bigtiff.tif").write_bytes(
        b"II\x2b\x00\x08\x00\x00\x00" + b"\0" * 32
    )
    (malformed / "bad_directory.tif").write_bytes(
        b"II\x2a\x00\xff\xff\xff\x7f" + b"\0" * 32
    )
    # Valid header and directory, but the pixel data is cut off.
    (malformed / "truncated.tif").write_bytes(tif[:8] + tif[-400:])
    (malformed / "garbage.tif").write_bytes(
        b"II\x2a\x00\x08\x00\x00\x00" + bytes(range(256)) * 4
    )
    laughs = "".join(
        f'<!ENTITY a{i} "{("&a" + str(i - 1) + ";") * 10}">'
        for i in range(1, 10)
    )
    (malformed / "entity_bomb.svg").write_text(
        '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a0 "lol">'
        + laughs
        + ']><svg xmlns="http://www.w3.org/2000/svg" width="100" '
        'height="100"><text y="20">&a9;</text></svg>',
        encoding="utf-8",
    )


def main() -> None:
    """Generate every synthetic corpus file."""
    GENERATED.mkdir(parents=True, exist_ok=True)
    MALFORMED.mkdir(parents=True, exist_ok=True)
    image = GENERATED / "picture.png"
    make_png(image, "IMAGE-MARKER")
    make_docx_complex(GENERATED / "complex.docx", image)
    make_docx_rtl(GENERATED / "rtl_urdu_arabic.docx")
    make_docx_large(GENERATED / "large.docx")
    make_xlsx_complex(GENERATED / "complex.xlsx", image)
    make_xlsx_large(GENERATED / "large.xlsx")
    make_pptx_complex(GENERATED / "complex.pptx", image)
    make_csv_files(GENERATED)
    make_odf_files(GENERATED)
    make_minimal_pdf(GENERATED / "minimal.pdf")
    make_malformed(
        MALFORMED, GENERATED / "complex.docx", GENERATED / "complex.xlsx"
    )
    TEXT.mkdir(parents=True, exist_ok=True)
    make_text_files(TEXT, MALFORMED)
    IMAGES.mkdir(parents=True, exist_ok=True)
    make_image_files(IMAGES, MALFORMED)
    for folder in (GENERATED, MALFORMED, TEXT, IMAGES):
        for item in sorted(folder.iterdir()):
            print(
                f"{item.relative_to(ROOT)}  {item.stat().st_size:>12,d} bytes"
            )


if __name__ == "__main__":
    main()
