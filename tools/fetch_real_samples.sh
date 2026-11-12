#!/usr/bin/env bash
# Download genuine MS Office-authored sample files from the Apache POI
# test-data set (Apache-2.0) into test-files/real/. These complement the
# generated corpus with files written by real Microsoft Office builds.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/test-files/real"
BASE="https://raw.githubusercontent.com/apache/poi/trunk/test-data"
mkdir -p "$DEST"

fetch() { # fetch <poi-subdir> <file>...
  local sub="$1"; shift
  for f in "$@"; do
    if [[ ! -s "$DEST/$f" ]]; then
      curl -fsSL --max-time 60 -o "$DEST/$f" "$BASE/$sub/$f" \
        || { echo "WARN: could not fetch $sub/$f" >&2; rm -f "$DEST/$f"; }
    fi
  done
}

fetch document \
  SampleDoc.docx SampleDoc.doc chartex.docx testComment.docx \
  bug56075-changeTracking_on.docx headerFooter.docx headerPic.docx \
  footnotes.docx rtl.docx FieldCodes.docx table-alignment.docx \
  HeaderFooterUnicode.doc table-merges.doc header_image.doc footnote.doc \
  SimpleMacro.docm

fetch spreadsheet \
  SampleSS.xlsx SampleSS.xls SampleSS.ods ExcelPivotTableSample.xlsx \
  ConditionalFormattingSamples.xlsx NewStyleConditionalFormattings.xlsx \
  DataValidationEvaluations.xlsx Tables.xlsx WithThreeCharts.xlsx \
  WithThreeCharts.xls WithChartSheet.xlsx SimpleScatterChart.xlsx \
  FormulaEvalTestData_Copy.xlsx shared_formulas.xlsx comments.xlsx \
  57893-many-merges.xlsx WithConditionalFormatting.xls SimpleMacro.xlsm \
  FormulaEvalTestData.xls DrawingAndComments.xls comments.xlsb

fetch slideshow \
  SampleShow.pptx SampleShow.ppt SmartArt.pptx smartart-simple.pptx \
  bar-chart.pptx pie-chart.pptx table_test.pptx table_test.ppt \
  themes.pptx layouts.pptx shapes.pptx pictures.ppt backgrounds.pptx

echo "real samples: $(find "$DEST" -type f | wc -l) files in $DEST"
