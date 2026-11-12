"""Feature fingerprints of OOXML and ODF packages for round-trip checks.

A fingerprint is a flat ``dict`` of feature counts (charts, images, merged
cells, formulas, tracked changes, ...) extracted by parsing the XML parts of
a document package.  Comparing the fingerprint of a file before and after an
open-edit-save cycle shows which content classes an engine dropped.

The package is treated as untrusted input: archive size and expansion ratio
are bounded and XML is parsed with entity resolution and network access
disabled.

CLI::

    uv run python tools/fingerprint.py FILE            # print fingerprint
    uv run python tools/fingerprint.py BEFORE AFTER    # print losses
"""

from __future__ import annotations

import json
import re
import sys
import zipfile
from collections import Counter
from collections.abc import Iterator
from dataclasses import asdict, dataclass
from pathlib import Path

from lxml import etree

MAX_PART_BYTES = 400 * 1024 * 1024
MAX_TOTAL_BYTES = 1024 * 1024 * 1024
MAX_MEMBERS = 20_000

OOXML_EXTENSIONS = {".docx", ".docm", ".xlsx", ".xlsm", ".pptx", ".pptm"}
ODF_EXTENSIONS = {".odt", ".ods", ".odp"}

# Clark-notation namespaces used below.
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
P = "{http://schemas.openxmlformats.org/presentationml/2006/main}"
A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
X14 = "{http://schemas.microsoft.com/office/spreadsheetml/2009/9/main}"
ODF_TEXT = "{urn:oasis:names:tc:opendocument:xmlns:text:1.0}"
ODF_TABLE = "{urn:oasis:names:tc:opendocument:xmlns:table:1.0}"
ODF_DRAW = "{urn:oasis:names:tc:opendocument:xmlns:drawing:1.0}"
ODF_OFFICE = "{urn:oasis:names:tc:opendocument:xmlns:office:1.0}"
ODF_STYLE = "{urn:oasis:names:tc:opendocument:xmlns:style:1.0}"
ODF_PRES = "{urn:oasis:names:tc:opendocument:xmlns:presentation:1.0}"
ODF_CALCEXT = (
    "{urn:org:documentfoundation:names:experimental:calc:xmlns:calcext:1.0}"
)

# Text length may legitimately change by a few characters (field results,
# normalised whitespace); only larger drops are reported.
TEXT_TOLERANCE = 0.02


class PackageError(Exception):
    """Raised when a package is unreadable, malformed or unsafe."""


@dataclass(frozen=True)
class Loss:
    """One feature class whose count dropped across a round trip."""

    feature: str
    before: int
    after: int


def _safe_parser() -> etree.XMLParser:
    """Return an XML parser hardened against XXE and entity expansion."""
    return etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        load_dtd=False,
        huge_tree=False,
        recover=False,
    )


def open_package(path: Path) -> zipfile.ZipFile:
    """Open a ZIP-based document after checking it against size limits.

    Raises:
        PackageError: If the file is not a ZIP archive or exceeds the member
            count, per-part size or total uncompressed size limits.

    """
    try:
        archive = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError) as exc:
        raise PackageError(f"not a readable ZIP package: {exc}") from exc
    infos = archive.infolist()
    if len(infos) > MAX_MEMBERS:
        archive.close()
        raise PackageError(f"too many members: {len(infos)}")
    total = 0
    for info in infos:
        if info.file_size > MAX_PART_BYTES:
            archive.close()
            raise PackageError(f"part too large: {info.filename}")
        total += info.file_size
    if total > MAX_TOTAL_BYTES:
        archive.close()
        raise PackageError(f"package expands to {total} bytes")
    return archive


def _iter_elements(
    archive: zipfile.ZipFile, name: str
) -> Iterator[etree._Element]:
    """Yield every element of one XML part, or nothing if it is unparsable."""
    try:
        root = etree.fromstring(archive.read(name), _safe_parser())
    except (etree.XMLSyntaxError, KeyError, zipfile.BadZipFile):
        return
    yield from root.iter()


def _count_parts(names: list[str], pattern: str) -> int:
    """Count archive members whose name matches a regular expression."""
    regex = re.compile(pattern)
    return sum(1 for name in names if regex.search(name))


def _fingerprint_docx(
    archive: zipfile.ZipFile, names: list[str]
) -> Counter[str]:
    """Extract WordprocessingML feature counts."""
    counts: Counter[str] = Counter()
    tag_map = {
        f"{W}p": "paragraphs",
        f"{W}tbl": "tables",
        f"{W}drawing": "drawings",
        f"{W}gridSpan": "merged_cells",
        f"{W}vMerge": "merged_cells",
        f"{W}ins": "tracked_insertions",
        f"{W}del": "tracked_deletions",
        f"{W}fldSimple": "fields",
        f"{W}instrText": "fields",
        f"{W}hyperlink": "hyperlinks",
        f"{W}bidi": "rtl_paragraphs",
        f"{W}sectPr": "sections",
        f"{W}commentReference": "comment_anchors",
        f"{W}footnoteReference": "footnote_refs",
    }
    for element in _iter_elements(archive, "word/document.xml"):
        key = tag_map.get(element.tag)
        if key:
            counts[key] += 1
        elif element.tag == f"{W}t" and element.text:
            counts["text_chars"] += len(element.text)
    for name in names:
        kind = re.match(r"word/(header|footer)\d*\.xml$", name)
        if kind:
            text = sum(
                len(e.text)
                for e in _iter_elements(archive, name)
                if e.tag == f"{W}t" and e.text
            )
            if text:
                counts[f"{kind.group(1)}s_with_text"] += 1
    if "word/comments.xml" in names:
        counts["comments"] = sum(
            1
            for e in _iter_elements(archive, "word/comments.xml")
            if e.tag == f"{W}comment"
        )
    if "word/styles.xml" in names:
        counts["styles"] = sum(
            1
            for e in _iter_elements(archive, "word/styles.xml")
            if e.tag == f"{W}style"
        )
    counts["images"] = _count_parts(names, r"^word/media/")
    counts["charts"] = _count_parts(names, r"^word/charts/chart[^/]*\.xml$")
    counts["smartart"] = _count_parts(names, r"^word/diagrams/data[^/]*\.xml$")
    counts["macros"] = _count_parts(names, r"vbaProject\.bin$")
    counts["embedded_objects"] = _count_parts(names, r"^word/embeddings/")
    return counts


def _fingerprint_xlsx(
    archive: zipfile.ZipFile, names: list[str]
) -> Counter[str]:
    """Extract SpreadsheetML feature counts."""
    counts: Counter[str] = Counter()
    tag_map = {
        f"{S}f": "formulas",
        f"{S}mergeCell": "merged_cells",
        f"{S}cfRule": "conditional_format_rules",
        f"{X14}cfRule": "conditional_format_rules",
        f"{S}dataValidation": "data_validations",
        f"{X14}dataValidation": "data_validations",
        f"{S}hyperlink": "hyperlinks",
        f"{S}autoFilter": "autofilters",
        f"{S}pane": "frozen_panes",
        f"{X14}sparkline": "sparklines",
        f"{S}oddHeader": "headers",
        f"{S}oddFooter": "footers",
    }
    for name in names:
        if not re.match(r"xl/worksheets/sheet[^/]*\.xml$", name):
            continue
        for element in _iter_elements(archive, name):
            key = tag_map.get(element.tag)
            if key:
                if key in ("headers", "footers") and not element.text:
                    continue
                counts[key] += 1
            elif element.tag == f"{S}c" and len(element):
                counts["cells_with_content"] += 1
            elif element.tag == f"{S}sheetView" and element.get(
                "rightToLeft"
            ) in ("1", "true"):
                counts["rtl_sheets"] += 1
    for element in _iter_elements(archive, "xl/workbook.xml"):
        if element.tag == f"{S}sheet":
            counts["sheets"] += 1
            if element.get("state") in ("hidden", "veryHidden"):
                counts["hidden_sheets"] += 1
        elif element.tag == f"{S}definedName" and not (
            element.get("name") or ""
        ).startswith("_xlnm."):
            counts["defined_names"] += 1
    for name in names:
        if re.match(r"xl/comments.*\.xml$", name):
            counts["comments"] += sum(
                1
                for e in _iter_elements(archive, name)
                if e.tag == f"{S}comment"
            )
    counts["charts"] = _count_parts(names, r"^xl/charts/chart[^/]*\.xml$")
    counts["chartsheets"] = _count_parts(names, r"^xl/chartsheets/sheet")
    counts["images"] = _count_parts(names, r"^xl/media/")
    counts["pivot_tables"] = _count_parts(names, r"^xl/pivotTables/pivotTable")
    counts["pivot_caches"] = _count_parts(
        names, r"^xl/pivotCache/pivotCacheDefinition"
    )
    counts["tables"] = _count_parts(names, r"^xl/tables/table[^/]*\.xml$")
    counts["macros"] = _count_parts(names, r"vbaProject\.bin$")
    return counts


def _fingerprint_pptx(
    archive: zipfile.ZipFile, names: list[str]
) -> Counter[str]:
    """Extract PresentationML feature counts."""
    counts: Counter[str] = Counter()
    tag_map = {
        f"{P}sp": "shapes",
        f"{P}pic": "pictures",
        f"{A}tbl": "tables",
        f"{P}graphicFrame": "graphic_frames",
        f"{P}transition": "transitions",
        f"{P}cxnSp": "connectors",
        f"{P}grpSp": "groups",
    }
    for name in names:
        if not re.match(r"ppt/slides/slide[^/]*\.xml$", name):
            continue
        counts["slides"] += 1
        for element in _iter_elements(archive, name):
            key = tag_map.get(element.tag)
            if key:
                counts[key] += 1
            elif element.tag == f"{A}t" and element.text:
                counts["text_chars"] += len(element.text)
            elif element.tag == f"{A}pPr" and element.get("rtl") == "1":
                counts["rtl_paragraphs"] += 1
            elif element.tag == f"{P}timing" and len(element):
                counts["animated_slides"] += 1
    for name in names:
        if re.match(r"ppt/notesSlides/notesSlide[^/]*\.xml$", name):
            text = sum(
                len(e.text)
                for e in _iter_elements(archive, name)
                if e.tag == f"{A}t" and e.text
            )
            if text:
                counts["notes_with_text"] += 1
    counts["layouts"] = _count_parts(names, r"^ppt/slideLayouts/slideLayout")
    counts["masters"] = _count_parts(names, r"^ppt/slideMasters/slideMaster")
    counts["images"] = _count_parts(names, r"^ppt/media/")
    counts["charts"] = _count_parts(names, r"^ppt/charts/chart[^/]*\.xml$")
    counts["smartart"] = _count_parts(names, r"^ppt/diagrams/data[^/]*\.xml$")
    counts["comments"] = _count_parts(names, r"^ppt/comments/")
    return counts


def _fingerprint_odf(
    archive: zipfile.ZipFile, names: list[str]
) -> Counter[str]:
    """Extract OpenDocument feature counts."""
    counts: Counter[str] = Counter()
    tag_map = {
        f"{ODF_TEXT}p": "paragraphs",
        f"{ODF_TEXT}h": "paragraphs",
        f"{ODF_TABLE}table": "tables",
        f"{ODF_DRAW}image": "images",
        f"{ODF_DRAW}object": "embedded_objects",
        f"{ODF_OFFICE}annotation": "comments",
        f"{ODF_TEXT}changed-region": "tracked_changes",
        f"{ODF_TABLE}content-validation": "data_validations",
        f"{ODF_CALCEXT}conditional-format": "conditional_format_rules",
        f"{ODF_TABLE}data-pilot-table": "pivot_tables",
        f"{ODF_DRAW}page": "slides",
        f"{ODF_PRES}notes": "notes",
        f"{ODF_TABLE}covered-table-cell": "merged_cells",
    }
    for element in _iter_elements(archive, "content.xml"):
        key = tag_map.get(element.tag)
        if key:
            counts[key] += 1
        if element.get(f"{ODF_TABLE}formula"):
            counts["formulas"] += 1
        if element.tag in (f"{ODF_TEXT}p", f"{ODF_TEXT}h", f"{ODF_TEXT}span"):
            counts["text_chars"] += len(element.text or "") + len(
                element.tail or ""
            )
    for element in _iter_elements(archive, "styles.xml"):
        if element.tag == f"{ODF_STYLE}header" and len(element):
            counts["headers"] += 1
        elif element.tag == f"{ODF_STYLE}footer" and len(element):
            counts["footers"] += 1
    counts["media_files"] = _count_parts(names, r"^(Pictures|media)/")
    return counts


def fingerprint(path: Path) -> dict[str, int]:
    """Return the feature fingerprint of an OOXML or ODF document.

    Raises:
        PackageError: If the file cannot be opened safely or its type is not
            a supported ZIP-based office format.

    """
    suffix = path.suffix.lower()
    with open_package(path) as archive:
        names = archive.namelist()
        if suffix in ODF_EXTENSIONS:
            counts = _fingerprint_odf(archive, names)
        elif "word/document.xml" in names:
            counts = _fingerprint_docx(archive, names)
        elif "xl/workbook.xml" in names:
            counts = _fingerprint_xlsx(archive, names)
        elif "ppt/presentation.xml" in names:
            counts = _fingerprint_pptx(archive, names)
        else:
            raise PackageError(f"unrecognised package type: {path.name}")
    return {key: value for key, value in sorted(counts.items()) if value}


def compare(before: dict[str, int], after: dict[str, int]) -> list[Loss]:
    """Return the features whose count dropped between two fingerprints."""
    losses: list[Loss] = []
    for feature, old in before.items():
        new = after.get(feature, 0)
        if feature == "text_chars":
            if new < old * (1 - TEXT_TOLERANCE):
                losses.append(Loss(feature, old, new))
        elif feature == "styles":
            continue
        elif new < old:
            losses.append(Loss(feature, old, new))
    return losses


def main(argv: list[str]) -> int:
    """Run the command-line interface."""
    if len(argv) not in (2, 3):
        print(__doc__, file=sys.stderr)
        return 2
    try:
        first = fingerprint(Path(argv[1]))
        if len(argv) == 2:
            print(json.dumps(first, indent=2))
            return 0
        second = fingerprint(Path(argv[2]))
    except PackageError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    losses = compare(first, second)
    print(json.dumps([asdict(loss) for loss in losses], indent=2))
    return 1 if losses else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
