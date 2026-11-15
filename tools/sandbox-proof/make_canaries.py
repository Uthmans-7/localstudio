"""Generate benign "canary" documents for the sandbox proof kit.

Each canary uses ordinary document features that make an application
contact a web address when the file is opened or rendered: linked images,
remote templates, external data, URL functions, and so on.  Every address
points at a listener on this machine and names the feature that would
have triggered it, for example ``http://127.0.0.1:8765/docx/remote-template``.

Nothing here exploits a bug.  The files only *ask* for a network request;
an application that honours the request shows up in the listener's log,
and one that is contained does not.

Usage::

    uv run python tools/sandbox-proof/make_canaries.py --port 8765 --out DIR
"""

from __future__ import annotations

import argparse
import zipfile
from pathlib import Path

from docx import Document
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls
from openpyxl import Workbook

TEMPLATE_REL = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
    "attachedTemplate"
)
CONNECTIONS_REL = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
    "connections"
)
CONNECTIONS_TYPE = (
    "application/vnd.openxmlformats-officedocument.spreadsheetml."
    "connections+xml"
)


def make_docx(path: Path, base: str) -> None:
    """Write a DOCX with a remote template, linked pictures and a field."""
    doc = Document()
    doc.add_heading("Canary: Word document", level=1)
    doc.add_paragraph(
        "This file asks the application to fetch a remote template, two "
        "linked pictures and a field result."
    )
    body = doc.element.body
    image_rel = doc.part.relate_to(
        f"{base}/docx/linked-image.png", RT.IMAGE, is_external=True
    )
    body.insert(
        len(body) - 1,
        parse_xml(
            f"<w:p {nsdecls('w', 'r')} "
            'xmlns:v="urn:schemas-microsoft-com:vml">'
            '<w:r><w:pict><v:shape style="width:100pt;height:100pt">'
            f'<v:imagedata r:id="{image_rel}"/></v:shape></w:pict></w:r>'
            "</w:p>"
        ),
    )
    field = f' INCLUDEPICTURE "{base}/docx/includepicture-field.png" \\d '
    body.insert(
        len(body) - 1,
        parse_xml(
            f"<w:p {nsdecls('w')}>"
            '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
            f'<w:r><w:instrText xml:space="preserve">{field}</w:instrText>'
            '</w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
        ),
    )
    link_rel = doc.part.relate_to(
        f"{base}/docx/hyperlink-click", RT.HYPERLINK, is_external=True
    )
    body.insert(
        len(body) - 1,
        parse_xml(
            f'<w:p {nsdecls("w", "r")}><w:hyperlink r:id="{link_rel}">'
            "<w:r><w:t>a link (fetched only if followed)</w:t></w:r>"
            "</w:hyperlink></w:p>"
        ),
    )
    settings = doc.settings.element
    template_rel = doc.part.part_related_by(RT.SETTINGS).relate_to(
        f"{base}/docx/remote-template.dotx", TEMPLATE_REL, is_external=True
    )
    settings.insert(
        0,
        parse_xml(
            f'<w:attachedTemplate {nsdecls("w", "r")} r:id="{template_rel}"/>'
        ),
    )
    doc.save(str(path))


def make_xlsx(path: Path, base: str) -> None:
    """Write an XLSX with URL functions, an external link and a web query."""
    wb = Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = "Canary"
    ws["A1"] = "Canary: spreadsheet"
    ws["A2"] = f'=WEBSERVICE("{base}/xlsx/webservice-function")'
    ws["A3"] = f"='{base}/xlsx/[external-workbook.xlsx]Sheet1'!A1"
    ws["A4"] = f'=HYPERLINK("{base}/xlsx/hyperlink-click","a link")'
    ws["A5"] = (
        f'=FILTERXML(WEBSERVICE("{base}/xlsx/filterxml-webservice"),"//a")'
    )
    wb.save(str(path))

    connections = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<connections xmlns="http://schemas.openxmlformats.org/'
        'spreadsheetml/2006/main"><connection id="1" name="canary" '
        'type="4" refreshedVersion="6" refreshOnLoad="1" '
        'saveData="1"><webPr url="'
        f'{base}/xlsx/web-query-refresh-on-load" htmlTables="1"/>'
        "</connection></connections>"
    )
    members: dict[str, bytes] = {}
    with zipfile.ZipFile(path) as archive:
        for info in archive.infolist():
            members[info.filename] = archive.read(info.filename)
    members["xl/connections.xml"] = connections.encode()
    types = members["[Content_Types].xml"].decode()
    members["[Content_Types].xml"] = types.replace(
        "</Types>",
        f'<Override PartName="/xl/connections.xml" '
        f'ContentType="{CONNECTIONS_TYPE}"/></Types>',
    ).encode()
    rels = members["xl/_rels/workbook.xml.rels"].decode()
    members["xl/_rels/workbook.xml.rels"] = rels.replace(
        "</Relationships>",
        f'<Relationship Id="rIdCanary" Type="{CONNECTIONS_REL}" '
        'Target="connections.xml"/></Relationships>',
    ).encode()
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, payload in members.items():
            archive.writestr(name, payload)


def make_odt(path: Path, base: str) -> None:
    """Write an ODT with a linked image, a linked section and a link."""
    namespaces = (
        'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '
        'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" '
        'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:'
        'svg-compatible:1.0" '
        'xmlns:xlink="http://www.w3.org/1999/xlink"'
    )
    content = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        f'<office:document-content {namespaces} office:version="1.3">'
        "<office:body><office:text>"
        '<text:h text:outline-level="1">Canary: OpenDocument text</text:h>'
        "<text:p>This file links a picture and a section from a web "
        "address.</text:p>"
        '<text:p><draw:frame draw:name="canary" svg:width="3cm" '
        'svg:height="3cm" text:anchor-type="as-char"><draw:image '
        f'xlink:href="{base}/odt/linked-image.png" xlink:type="simple" '
        'xlink:show="embed" xlink:actuate="onLoad"/></draw:frame></text:p>'
        '<text:section text:name="linked"><text:section-source '
        f'xlink:href="{base}/odt/linked-section.odt" xlink:type="simple" '
        'xlink:show="embed"/><text:p>linked section</text:p></text:section>'
        f'<text:p><text:a xlink:type="simple" '
        f'xlink:href="{base}/odt/hyperlink-click">a link</text:a></text:p>'
        "</office:text></office:body></office:document-content>"
    )
    manifest = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:'
        'opendocument:xmlns:manifest:1.0" manifest:version="1.3">'
        '<manifest:file-entry manifest:full-path="/" manifest:media-type='
        '"application/vnd.oasis.opendocument.text"/>'
        '<manifest:file-entry manifest:full-path="content.xml" '
        'manifest:media-type="text/xml"/></manifest:manifest>'
    )
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(
            zipfile.ZipInfo("mimetype"),
            "application/vnd.oasis.opendocument.text",
            compress_type=zipfile.ZIP_STORED,
        )
        archive.writestr("content.xml", content)
        archive.writestr("META-INF/manifest.xml", manifest)


def make_pdf(path: Path, base: str) -> None:
    """Write a PDF with JavaScript actions and link annotations."""
    script = (
        f"this.submitForm('{base}/pdf/javascript-submitform'); "
        f"app.launchURL('{base}/pdf/javascript-launchurl', true); "
        f"this.getURL('{base}/pdf/javascript-geturl');"
    )
    stream = "BT /F1 16 Tf 72 760 Td (Canary: PDF - click anywhere) Tj ET"
    objects = [
        "<< /Type /Catalog /Pages 2 0 R /OpenAction 6 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
        "/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> "
        "/Annots [7 0 R] /AA << /O 6 0 R >> >>",
        f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        f"<< /S /JavaScript /JS ({script}) >>",
        "<< /Type /Annot /Subtype /Link /Rect [0 0 595 842] "
        f"/Border [0 0 0] /A << /S /URI /URI ({base}/pdf/link-click) "
        f"/Next << /S /SubmitForm /F ({base}/pdf/submitform-action) >> >> >>",
    ]
    out = "%PDF-1.7\n"
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n{body}\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n"
    out += "".join(f"{offset:010d} 00000 n \n" for offset in offsets)
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
        f"startxref\n{xref}\n%%EOF\n"
    )
    path.write_bytes(out.encode("latin-1"))


def make_html(path: Path, base: str) -> None:
    """Write an HTML page that loads resources and runs a script."""
    path.write_text(
        '<!DOCTYPE html>\n<html><head><meta charset="utf-8">\n'
        "<title>Canary: HTML</title>\n"
        f'<link rel="stylesheet" href="{base}/html/stylesheet.css">\n'
        f'<script src="{base}/html/script-src.js"></script>\n'
        f"<script>fetch('{base}/html/script-fetch');</script>\n"
        f'<style>@import url("{base}/html/css-import.css"); '
        f'body {{ background: url("{base}/html/css-background.png"); }}'
        "</style>\n</head><body>\n<h1>Canary: HTML</h1>\n"
        f'<img src="{base}/html/image.png" alt="remote image">\n'
        f'<iframe src="{base}/html/iframe"></iframe>\n'
        f'<a href="{base}/html/link-click">a link</a>\n'
        f'<form action="{base}/html/form-submit"><button>send</button>'
        "</form>\n</body></html>\n",
        encoding="utf-8",
    )


def make_markdown(path: Path, base: str) -> None:
    """Write a Markdown file with a remote image, a link and raw HTML."""
    path.write_text(
        "# Canary: Markdown\n\n"
        f"![remote image]({base}/md/image.png)\n\n"
        f"[a link]({base}/md/link-click)\n\n"
        f'<img src="{base}/md/raw-html-image.png">\n\n'
        f"<script>fetch('{base}/md/raw-html-script')</script>\n",
        encoding="utf-8",
    )


def make_svg(path: Path, base: str) -> None:
    """Write an SVG that references an image, a stylesheet and a script."""
    path.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200">\n'
        f"<style>@import url('{base}/svg/css-import.css');</style>\n"
        '<rect width="300" height="200" fill="#1f5fbf"/>\n'
        f'<image href="{base}/svg/image.png" width="50" height="50"/>\n'
        f"<script>fetch('{base}/svg/script-fetch');</script>\n"
        '<text x="20" y="120" fill="#fff">Canary: SVG</text>\n</svg>\n',
        encoding="utf-8",
    )


MAKERS = {
    "canary.docx": make_docx,
    "canary.xlsx": make_xlsx,
    "canary.odt": make_odt,
    "canary.pdf": make_pdf,
    "canary.html": make_html,
    "canary.md": make_markdown,
    "canary.svg": make_svg,
}


def main() -> None:
    """Write every canary document into the output directory."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    base = f"http://127.0.0.1:{args.port}"
    for name, make in MAKERS.items():
        make(args.out / name, base)
        print(args.out / name)


if __name__ == "__main__":
    main()
