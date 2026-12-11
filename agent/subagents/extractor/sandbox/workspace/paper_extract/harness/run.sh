#!/usr/bin/env bash
# End-to-end extraction for any paper (arXiv ID, arXiv URL, direct PDF URL, or local PDF).
# usage: harness/run.sh <arxiv_id | url | local.pdf> [papers_root]
# Papers with TeX source take the TeX route; PDF-only and non-arXiv papers take the PDF route (assemble_pdf.py).
# PAPER_ROUTE=pdf forces the PDF route (used to test it against a paper's TeX-route output).
# Every stage gets the route it runs as PAPER_ROUTE, and the PDF route's reason as PAPER_ROUTE_REASON (validate.py and
# assemble_pdf.py write one fixed sentence for it): route_forced_pdf, no_tex_source or tex_stage_failed.
# Automated stages run every time; agent-authored files in <paper>/agent/ are only read.
# Stage 4c writes a reading packet for each raster chart (see crop_read.py); it runs no reader itself.
# On a new paper, run once, write the agent/ files listed as missing, then run again.
set -euo pipefail
SPEC="$1"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${2:-$HERE/../papers}"
mkdir -p "$ROOT"
ROOT="$(cd "$ROOT" && pwd)"     # a relative root means relative to the caller, not to harness/
PY="$HERE/../.venv/bin/python"
# Resolve local relative PDF paths against the caller's cwd before cd'ing into harness/
if [ -f "$SPEC" ]; then
  SPEC="$(cd "$(dirname -- "$SPEC")" && pwd)/$(basename -- "$SPEC")"
fi
SLUG="$("$PY" "$HERE/fetch.py" --resolve-slug "$SPEC")"
P="$ROOT/$SLUG"
cd "$HERE"
REQUESTED="${PAPER_ROUTE:-}"

echo "== 1 fetch";        "$PY" fetch.py "$SPEC" "$P" >/dev/null
if [ ! -d "$P/raw/src" ] || [ "$REQUESTED" = "pdf" ]; then
  export PAPER_ROUTE=pdf PAPER_ROUTE_REASON=no_tex_source
  [ "$REQUESTED" = "pdf" ] && export PAPER_ROUTE_REASON=route_forced_pdf
  echo "== 1c OCR check";   "$PY" ocr_pdf.py "$P"
  echo "== 2 PDF route";    "$PY" assemble_pdf.py "$P"
  echo "== 4 chart points"; "$PY" chart_points.py --paper "$P"
  echo "== 4b raster charts"; "$PY" raster_chart.py --paper "$P"
  echo "== 4c chart readings"; "$PY" crop_read.py --paper "$P"
  echo "== 6 validate";     "$PY" validate.py "$P"
  echo "report: $P/out/validation_report.md"
  exit 0
fi
export PAPER_ROUTE=tex
unset PAPER_ROUTE_REASON
echo "== 1b build TeX"
if ! "$PY" build_tex.py "$P"; then
  if [ "$REQUESTED" = "tex" ]; then
    echo "TeX build failed and PAPER_ROUTE=tex was requested; aborting." >&2
    exit 1
  fi
  echo "WARNING: TeX build failed; falling back automatically to the PDF route (see $P/build/l1.log)" >&2
  export PAPER_ROUTE=pdf PAPER_ROUTE_REASON=tex_stage_failed
  echo "== 1c OCR check";   "$PY" ocr_pdf.py "$P"
  echo "== 2 PDF route";    "$PY" assemble_pdf.py "$P"
  echo "== 4 chart points"; "$PY" chart_points.py --paper "$P"
  echo "== 4b raster charts"; "$PY" raster_chart.py --paper "$P"
  echo "== 4c chart readings"; "$PY" crop_read.py --paper "$P"
  echo "== 6 validate";     "$PY" validate.py "$P"
  echo "report: $P/out/validation_report.md"
  exit 0
fi
echo "== 2 prepare TeX";  "$PY" prepare_tex.py "$P"
echo "== 3 tables";       "$PY" latex_tables.py "$P" >/dev/null
echo "== 4 chart points"
"$PY" chart_points.py --paper "$P"
echo "== 4b raster charts"; "$PY" raster_chart.py --paper "$P"
echo "== 4c chart readings"; "$PY" crop_read.py --paper "$P"
echo "== 5 assemble";     "$PY" assemble.py "$P"
echo "== 6 validate";     "$PY" validate.py "$P"
echo "report: $P/out/validation_report.md"
