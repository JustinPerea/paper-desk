# paper-extract harness

Turns an arXiv paper into an agent-ready bundle: one Markdown file with no LaTeX and no required images, plus
CSV/JSON sidecars for tables, figure data, equations and references. Papers with TeX source take the **TeX
route**; papers that arXiv only has as a PDF take the **PDF route** (below), including scans.

## Requirements

- `pandoc`, TeX Live (`pdflatex`, `xelatex`/`lualatex`, `bibtex`/`biber`), poppler (`pdftotext`, `pdftoppm`, `pdfinfo`)
- Python 3.11+ via `pyproject.toml`: `uv pip install -e . --python .venv/bin/python` (or `pip install -e .`),
  which installs the `paper-extract` console script and runtime dependencies (`pymupdf`, `numpy`, `bibtexparser`,
  `pylatexenc`, `tiktoken`, `fonttools`, `pyyaml`, `requests`, `tabulate`).
- PDF route only, optional: [Docling](https://github.com/docling-project/docling) (proposes LaTeX for display
  equations; used only with `PAPER_EXTRACT_DOCLING=1`, and found on `PATH` only). Without it, equations are printed
  as the PDF's glyphs plus a crop. `work/manifest.json` records which: `"equation_source": "docling"` or `"layout"`.
- Optional: `tesseract` (install it from your package manager) enables three features: (1) automatic OCR pre-pass on scanned
  image-only PDFs (`ocr_pdf.py` via PyMuPDF + Tesseract, writing `work/ocr.pdf` while leaving `raw/paper.pdf` untouched),
  (2) OCR verification of raster/outlined figure text in `meaning.py`, and (3) tick-label OCR in `raster_chart.py`
  and `chart_points.py`.
- Stage 4c (`crop_read.py`) writes a reading packet for each raster chart and compares the answers saved for it.
  It runs no reader itself: an agent gives each packet to a multimodal model and saves the answers.

## Run

```bash
# Install editable (exposes `paper-extract` inside .venv/bin/)
uv pip install -e . --python .venv/bin/python

# Turnkey CLI (accepts arXiv ID/URL, DOI, landing-page/PDF URL, or local .pdf path)
.venv/bin/paper-extract run <input> [--out papers_dir] [--route auto|pdf|tex] [--json]
.venv/bin/paper-extract worklist <paper_dir> [--json]
.venv/bin/paper-extract read <paper_dir> [--status | --index | --slim | --part ID | --section QUERY | --figure ID | --table ID | --equation ID | --search PATTERN]

# Legacy shell wrapper (also accepts arXiv ID, DOI, URL, or local PDF)
harness/run.sh <input> [papers_root]
PAPER_ROUTE=pdf harness/run.sh <input>   # force the PDF route on a paper that has TeX source
PAPER_ROUTE=tex harness/run.sh <input>   # strict TeX mode (fail instead of falling back to PDF route)

# Unified regression & unit test suite
.venv/bin/python harness/tests/run_all.py          # full suite incl. 20-paper validate.py sweep
.venv/bin/python harness/tests/run_all.py --fast   # unit, CLI, local-PDF, and mutation tests only
```

Under `--route auto` (default), if TeX compilation or preparation fails (missing exotic class/package), the pipeline
automatically falls back to the PDF route, writes `work/tex_fallback.json`, and records a warning in
`out/validation_report.md`.
When a publisher URL hits HTTP 403/429 or a browser challenge, `fetch.py` queries OpenAlex, Crossref, and the arXiv title API
for an open-access or arXiv mirror.

Every stage is idempotent: fetch and build skip work that is already done (`build_tex.py --force` rebuilds).
`fetch.py` records a paper without TeX source in `raw/no_tex_source`, and `run.sh` then takes the PDF route.
The run exits non-zero when the validator fails; the first lines it prints include the report's verdict and
the `failures: [...]` list.

## Workflow for a new paper

1. Run `run.sh` once. It fetches, compiles, parses, and assembles a first `out/paper.md`. Any missing
   agent files are listed (`missing agent files: [...]`, and as a warning under the report's verdict).
   Missing figure transcriptions show a placeholder note in the paper, and missing equation files fall back
   to the automatic Unicode rendering. **The first run usually passes**: the checks prove that nothing the
   PDF prints was lost, not that the agent files exist. The extraction is finished when the warning is gone.
2. An agent writes the files in `<papers_root>/<id>/agent/` (below; create the directories), using as evidence:
   - TeX route: `work/manifest.json`, `work/charts/<stem>.json` (one per vector figure file, named after the
     file in `raw/src`; the manifest's `source_file`/`sources` say which figure it belongs to),
     `out/figures/*.png` and `build/<main>.pdf` (named after the main `.tex`, e.g.
     `build/residual_v1_arxiv_release.pdf`). A figure drawn in LaTeX (TikZ, pgfplots) has no figure file:
     `chart_points.py --paper` finds it on its page of `raw/paper.pdf` from its "Figure N:" caption line (the
     drawings and figure-size text above it, in the caption's column, up to the first body-text line), copies
     that area to `work/figsrc/<id>.pdf` (vector) and writes `work/charts/<id>.json`, with `crop_of` giving the
     page and box. `out/figures/<id>.png` is a render of the crop. A figure stored as a PNG/JPEG is measured by
     `raster_chart.py` when its axes can be read: `work/charts/<id>_raster.json` and the overlay `<id>_raster.png`,
     and read by a model (stage 4c): `work/charts/<id>_reading.json`;
   - PDF route: `raw/paper.pdf`, `work/figures_hires/figN.png` (each figure at 300 dpi; `out/figures` is
     150 dpi), `work/figsrc/figN.pdf` and `work/charts/figN.json` (vector figures only),
     `work/charts/figN_raster.json` and `figN_raster.png` (raster charts whose axes could be read),
     `work/charts/figN_reading.json` (a model's reading of those charts, stage 4c), `out/equations/eqN.png`
     and the `glyphs` of each display in `out/equations.json`, and `work/glyphs/` when the paper has unknown
     glyphs. There is no `build/`.
   Put scratch files (page renders, measuring scripts) in `<papers_root>/<id>/scratch/`; the harness never reads it.
3. Run `run.sh` again and read `out/validation_report.md`. Fix anything that is not a known
   formatting difference, then repeat.

## Stages

| # | Script | Reads | Writes |
|---|---|---|---|
| 1 | `fetch.py <spec> <paper_dir>` | arXiv API/URL, DOI, PDF/landing URL (with OpenAlex/Crossref/arXiv mirror fallback), or local PDF | `raw/` |
| 1b | `build_tex.py <paper_dir>` | `raw/src` (auto-detects `pdflatex`/`xelatex`/`lualatex` and `bibtex`/`biber`) | `build/` (.aux, .bbl, .pdf) |
| 1c | `ocr_pdf.py <paper_dir>` | `raw/paper.pdf` (PDF route; no-op on born-digital PDFs; Tesseract OCR pre-pass on scans) | searchable `work/ocr.pdf`, `work/ocr_prepass.json` (`raw/paper.pdf` untouched) |
| 2 | `prepare_tex.py <paper_dir>` | `raw/src`, `build/` | `work/body.tex`, `work/manifest.json` |
| 3 | `latex_tables.py <paper_dir>` | manifest, `agent/table_overrides.json` | `out/tables/` (rebuilt from scratch) |
| 4 | `chart_points.py --paper <paper_dir>` (or `<fig.pdf> --out f.json`) | vector figure PDFs listed in the manifest | `work/charts/`: axis fit, markers, paths, text blocks (`text` as stored; `text_marked` with scripts marked, `10^{−8}` for a stored "108" and a drawn minus), `panels` (one axis pair each) |
| 4b | `raster_chart.py --paper <paper_dir>` (or `<paper_dir> <fig id> [--color '#rrggbb']`) | raster figures (PNG/JPEG sources, or the image on the PDF page) | `work/charts/<id>_raster.json` + overlay `<id>_raster.png`, only for figures whose axes it read |
| 4c | `crop_read.py --paper <paper_dir>` (or `<paper_dir> <name>`; `--compare` from saved answers) | each `work/charts/<name>_raster.json` and its image | `work/reading/<name>/` (figure and panel crops, prompts, answers), `work/charts/<name>_reading.json` |
| 5 | `assemble.py <paper_dir>` | `work/`, `agent/`, `out/tables` | `out/paper.md`, `paper.slim.md`, `parts/`, `index.json` + sidecars |
| 6 | `validate.py <paper_dir>` (calls `meaning.py`) | `raw/paper.pdf` (via PyMuPDF), `raw/src`, `work/`, `out/`, `agent/` | `out/validation_report.md`, `work/overlays/` |

PDF route: `fetch.py` → `assemble_pdf.py <paper_dir>` (replaces stages 1b–3 and 5; calls `glyphs.py` to repair
the text layer into `work/text.pdf`; writes `work/manifest.json`, `work/figsrc/` and the same `out/` files, plus
`out/equations/eqN.png` crops) → `chart_points.py --paper` → `raster_chart.py --paper` → `crop_read.py --paper` → `validate.py`. `pdftext.py` holds the footnote-mark
detection both routes share.

`texmath.py` is a shared module (`tex_to_text`, `cell_to_text`, `find_group`, `find_main`) for converting
LaTeX into Unicode. `meaning.py` holds the meaning checks (below). `qa/` holds the agent reading test.

`out/figures/` and `out/tables/` are cleared and rebuilt on every run.

## What the automated stages handle

Tested on five papers with different authoring styles, then on five
more TeX papers (revtex, A&A, econ and ML styles):

- **Finding the main file:** `00README` toplevel entry, else the `.tex` file with `\documentclass` and `\begin{document}`.
- **Bibliography:** runs bibtex when the `.bib` files ship; otherwise uses the shipped `.bbl` with the most
  `\bibitem`s. Numeric or author-year citations follow the natbib options; `\citep/t/author/year/alp` with notes.
  Also `\harvarditem` lists (econ.bst), alpha labels with braces (`RWC{$^{+}$}19` → RWC+19), backref page
  lists, and journal-abbreviation macros (`\apj`). A paper that cites but yields no reference entries fails.
- **Front matter:** the title as printed (arXiv's metadata title can differ; it is not used), `\date`, revtex
  `\author`/`\affiliation` pairs, A&A `\institute`, `\abstract{…}{…}` with run-in labels and `\keywords`.
  `\tableofcontents`, `\listoffigures` and `\listoftables` print their entries from the `.toc`/`.lof`/`.lot`.
- **Numbers as printed:** sections (revtex I, II, A from the `.aux`), equations (`\numberwithin`, per-appendix
  A1 or A.1, `\tag` names, otherwise the `.aux` number), list labels set by `\renewcommand{\labelenumi}` or
  `\item[x]`, and object ids/numbers such as S2, 2a, B.1, IV in `index.json`.
- **Source layout:** recursive `\input`/`\include`; macros from `\newcommand`/`\renewcommand`/
  `\providecommand` (with optional-argument defaults), `\def`, `\DeclareMathOperator`, new non-`@` macros
  in shipped `.sty` files; zero-argument `\newenvironment` wrappers, including amsthm's
  `\renewcommand{\proofname}{…}\proof … \endproof` form. CVPR/ICCV `\onedot` (the period of `\eg`, `\vs`,
  `\etal`) becomes a period unless one follows. Title-block `\thanks` and `\footnotemark[N]` print the
  symbols LaTeX uses (∗ † ‡ § ¶ ‖), `\textsuperscript{1}` prints ¹, and `\href` prints its text.
- **Floats:** numbered and unnumbered figures and tables, several images or tabulars per float, multirow
  and multicolumn cells, nested tabulars, footnotes in cells, pgfplots data typed in the TeX (copied
  exactly), and figures drawn in TeX (cropped from the PDF page, see above). Subfigure environments give one
  figure per subfigure with its own caption and number (2a); `\caption[short]{long}` prints the long form;
  notes and source lines printed in a float besides its caption are kept, as is a caption's `\footnotemark`
  whose `\footnotetext` follows the float. `\includegraphics[page=N, trim=…, clip]` uses that page of the PDF,
  trimmed (cut out to `work/pages/`), and a tabular typed inside a figure float counts as the figure's printed
  text. The pgfplots table and
  `out/figures/figN.json` stay when the figure has a transcription: the table is printed under it, so the
  transcription need not copy the values (an agent `data/figN.json` replaces only the JSON). When a table in
  the transcription already has the row `x | y1 | y2 …` with exactly the typed strings for every x, the
  automatic table is replaced by a one-line note saying so (the JSON is still written).
- **Tables:** cells sit where they are printed. A `\multicolumn` label is in the leftmost column of its span
  and the rest of the span is empty, in the header and in data rows; in a data row a "Merged cells" note under
  the table (and `spans` in the table JSON) also says which columns it covers. A `\multirow` label is in the
  first row of its span and the cells below it are empty. Each header row is a row of the grid: the first is
  the CSV's and the markdown's header line and the others lead the rows (`header_rows` in the table JSON
  counts them), so a grouped header (labels over a `\cmidrule`, column names under it) is two rows.
  `\specialrule` is a rule; `\boldmath` makes the rest of the cell bold. The first rule between rows ends the
  header, except a `\cmidrule` or `\cline` that only underlines the spanning labels of the row above it (none
  when rules sit only above and below the rows). When three or more rows sit above that rule and no rule
  follows a banded header row, the header ends at the first row set unlike the first (another `\rowcolor`, or bold
  where it is plain), if the colour changes there and a data row (a label in its first cell, a number in another)
  comes before the rule; a header the rule closes keeps all its rows. Group-label rows at the top (a cell spanning columns) stay header and the run
  starts under them. Colours (`\rowcolor` and its overhang arguments, `\rowcolors`, `\arrayrulecolor`,
  `\cellcolor`) never reach a cell. All-blank strut rows are dropped; `\tabularnewline` is a row break, and an
  optional `[0.5ex]` after a row break is spacing, not text.
- **Math:** equation, align, multline, gather, eqnarray, flalign and `\[ \]`, with one number per row and `\tag`;
  mhchem `\ce{}` as printed (H₂O, OH⁺);
  theorem and proof environments. `\underbrace{A}_{B}` is written `(A) [braced below: B]` (`above` for
  `\overbrace`). `\cancel{X}` is `cancel(X)`, `\stackrel{a}{b}` is `b^{a}`, `\mathfrak{R}` is ℜ, `\substack` rows
  are separated by "; ", and `\log\frac{a}{b}` is `log(a/b)`. A command `texmath.py` does not know is written as
  its name followed by a space (never glued to the next token) and listed in `texmath.UNKNOWN_COMMANDS`.
- **Vector charts** (`chart_points.py`): tick labels and grid lines (linear axis fit, residual reported),
  circle/square/diamond markers, curve paths and dashed polylines, and every text block. `segments` lists
  solid straight lines that are not axis, tick or grid lines: diagonal ones anywhere, and exactly vertical or
  horizontal ones outside every plot area unless they belong to a closed outline (a box). In the attention
  maps these vertical lines are a word attending to itself. `filled_boxes` lists filled rectangles. Each
  carries its colour, effective opacity (fill/stroke alpha times any soft mask) and the nearest word at
  each end, with that word's position in its row (so repeated words such as "the" stay distinct). This is
  how the attention maps in 1706.03762 (Figures 3–5) are published as data: one row per line, with weight =
  opacity.
- **Chart panels** (`panels` in the same JSON): every axis pair in the figure, found from its tick labels (a
  y-axis column with a spine or tick marks, and the x-axis row under it; no x row means a categorical axis).
  Each panel has its own linear fits, `title`, `x_label`, `y_label` and the marks inside its plot area in data
  units: `markers` (2–15 pt, filled or `open_circle`), `bars` (filled rectangles on a common baseline, each
  with `value`, `baseline_value`, `category_word` printed under its group and `series` from the legend swatch
  of its colour), `lines` (stroked polylines with every vertex, single segments such as a y = x diagonal
  included) and `point_cloud` (marks under 2 pt: count, data range and every mark's `points` in data units,
  5 significant digits). A line whose vertices lie on the edge of its plot area (the largest clip rectangle
  that holds the line and shares an edge with it) lists them as `clipped_vertices`: the curve leaves the plot
  there and is cut, so the value is the axis limit, not data. A vertex under a data marker is not listed (a
  plotted value at the axis limit, such as x = 1000 in 1810.04805 Figure 5). A panel whose data is an embedded
  image keeps its fits and says `image_only`: measure the image in figure points and convert with the fits.
  Checked on a synthetic figure with known values (bars, grouped bars with a legend, markers, two lines, a
  300-point cloud, open circles with a diagonal: all within 0.0001% of the axis range; rerun with
  `.venv/bin/python harness/tests/chart_panels/check.py` after changing `chart_points.py`), on 2611.34798
  Figure 2 (all 16 bars match the values the paper prints in Supplementary Tables 1–2 within 0.0005, and its
  10 open circles match the correlations printed on the maps), Figure S4 and 1512.03385's CIFAR curves
  Log axes, horizontal bars, stacked bars and pies are not read; check every value
  against the figure.
- **Header:** built from the metadata (including the licence), the author block as printed, title-block
  footnotes and the venue lines at the foot of page 1 when `agent/header.md` is absent.

- **Raster charts** (`raster_chart.py`): a chart stored as an image is measured in its own pixels. Tick labels
  are read with Tesseract (numbers sharing a right edge or a centre line, with a round common step, kept only if
  they lie on one line value = a·pixel + b within 1% of the range; ticks the first pass missed are read again
  where that line predicts them and kept only if they read exactly the predicted value). Each y axis makes a
  panel, with the x axis under it, an x axis shared by a stack of panels, or none (categories: bar names are
  read under the plot). Per saturated colour: `bars` (top value, category), `markers` (compact cores left after
  erosion; one with a word beside it is a `legend_swatches` entry; many small evenly spaced cores are
  `dotted_line_dots`), `curves` and reference lines. `curves` are continuous tracks: the colour's pixels left once
  markers, reference lines and words OCR reads are removed, sampled column by column, with the runs in each column
  linked to the track they continue (gaps of dashes and crossings allowed) and fragments shorter than a tenth of the
  sampled columns dropped (`curve_fragments_dropped`). Taking one middle per column instead mixed a dotted line with
  the labels printed beside it (2611.32084 Figure 7, errors up to 72%). Every value is a
  measurement with the image's precision (`units_per_pixel` per axis), not data the paper states: say so in
  the transcription, and check the overlay (plot boxes blue, markers and bars green) before using a value.
  Checked on 2611.32326 Figure 5 (30 points against Table 5 and its group means: max error 0.25, mean 0.08, on
  a 0.38-unit pixel) and Figure 7 (20 bars against the values printed on them: within their rounding, max
  0.31 for integers, 0.07 for one decimal), and 2611.32084 Figure 7 (a JPEG; values within the image's precision). Black and grey inks are measured too, one series per lightness band (marked `"neutral"`),
  without printed words, the anti-aliased edges of other inks, short strokes (hatching, frames) and flat ones
  (dashed gridlines): on 2611.31536 Figure 3b the grey "Stock" line measured by pixels agrees with the model reading to
  within 0.001 at each of three points (now `confirmed`). Several crossing lines of one
  grey are one ink, so a track could switch lines at a crossing (2611.32326 Figure 5, panel 6: one participant's
  point at 90 min measured well off the printed value). Tracks of one ink are now cut where they meet (`crossings_x`):
  the crossing columns get no value, and `crop_read.py` assigns the pieces to series by value, so that point
  has no pixel value instead of a wrong one. Tick labels: a second OCR pass at 4x, a leading "+", and axes found
  from a drawn spine's tick marks when OCR misses the labels (2611.31536 Figure 3c: the tick labels are read and
  its sensitivities measure within 1 unit of the printed values); unlabelled plots in a grid take the
  axes of the panels they line up with (`axes_shared_with`). Panel letters are read glyph by glyph; a lettered
  part with no measured panel is listed in `unread_regions` and still gets a reading packet. Stacked bars give
  only the bottom segment; log axes, horizontal bars and pies are not measured. Images too large for Tesseract are read at a smaller scale (at most 8000 px a side, 40 Mpx). An x-label
  row that runs under two side-by-side panels is split where another panel's y axis stands between two of its
  labels and no spine runs across the gap; where every label has one tick mark on the panel's spine, the axis is
  fitted on the tick marks rather than on the labels' ink (2611.33634 Figure S2: a 4% scale error removed).
- **Chart readings** (`crop_read.py`, stage 4c): pixel measurement is precise where it finds the right feature,
  but it loses lines hidden under others or crossing lines of one ink, and cannot say which legend entry a track is. A
  multimodal model given a crop and the caption reads every series, with estimates. Neither is trusted alone. For each
  chart with a `_raster.json`, the stage writes `work/reading/<name>/`: `figure.png` (long side at least
  2000 px), `panelK.png` per panel when there are several, or when the one panel covers less than half the
  image (tick labels and title included), and `panelK.prompt.txt`, which asks for one JSON object of series and
  points. The prompt fixes how series are split: a curve with a few marked points (ROC operating points) is the
  curve plus a `"<name> marker"` series; a histogram or stacked bars gives one series per colour with a point at
  every bin centre, 0 where it has no bar, and each segment's own height; a shaded band is two series only when
  the legend or caption names it; a categorical point is `[category, value]` also when the categories run down
  the side (forest plots, horizontal bars: compared on the value axis, with no pixel check); a heatmap gives one
  series per row and its `colour_bar` ticks. Each entry of `unread_regions` gets `region_<letter>.png` and
  `region_<letter>.prompt.txt` (the prompt names the panel); its points can reach `runs agree` at most. The
  stage runs no reader: each prompt goes to a reader twice (`--runs N` changes how many runs the message asks for),
  each answer is saved as `panelK.runN.txt`, and `crop_read.py --compare <paper_dir>` compares them. A run that gave an axis in raw units where
  the tick labels are scaled (161300 for 0.16) is divided by that power of ten and listed under `"rescaled"`.
  An answer saved for an older prompt is still
  compared but listed under `problems` ("answer to an older prompt"): rerun the reader. The comparison
  matches the runs' series by name (else by values, else by shared words or a unique name contained in the other), fills a run's value at an x it skipped from the line it drew
  through its neighbours, and pairs each series with the measured track it follows (one series per track; a
  second only if it lies on it just as closely). Each point in `<name>_reading.json` is `confirmed` (runs and
  pixels agree within 0.5% of the y span and 2 pixels), `runs agree` (no pixel value there), `one run` (only one
  run gave the point, usually because the runs split the series differently, and the pixels do not disagree) or
  `check` (runs or pixels disagree; with the reasons). Only `confirmed` and `runs agree` count as agreement
  for the validator. Nothing is copied into `paper.md`: use the values in the transcription or a data JSON, say they
  were read off the image, and look at every `check` point. The `"readers"` list in the reading names the commands
  recorded with the saved answers.

Not handled: raster figures whose axes `raster_chart.py` cannot read (transcribe those by hand and label them
as read off the image; a panel's `image_only` fits give the scale), log axes, horizontal, stacked and pie charts
(measure them from `work/figsrc/figN.pdf` and say how in the transcription; for a raster one, a `crop_read.py`
reading still gives proposals, with no pixel check), and the layout of inline math
in PDF-route papers (scripts and fractions come out as the PDF prints the glyphs, in text-layer order; see
below).

## PDF route (no TeX source)

The PDF's text layer is the backbone: every word in `paper.md` is a word the PDF prints, so accounting is
exact. PyMuPDF's layout model (`pymupdf4llm`) only supplies reading order and box classes (heading, text,
caption, table, picture, formula, page header/footer), and engines only *propose*:

- **Repaired text layer** (`glyphs.py`): some producers (Microsoft Word with Cambria Math, matplotlib's
  DejaVu fonts embedded as Type0) leave glyphs out of a font's character map, and extraction then returns
  the raw glyph code: stray `$`, `4`, `#` or wrong letters where the page shows a subscript `s`, `k` or a
  big bracket. The harness measures which glyphs have no usable character, then identifies each one:
  - by an exact outline match against a full copy of the font installed locally (system fonts, matplotlib's
    fonts, `C:/Windows/Fonts`, or directories in
    `PAPER_EXTRACT_FONT_DIRS`). Cambria Math is not on this machine, and the subsets Word embeds have no glyph
    names and arbitrary codes, so Word papers fall through to the next step (2611.34798 needs 57 labels) unless
    a copy is in one of those directories;
  - otherwise from `agent/glyphs.json`, labels an agent reads off the glyph sheet `work/glyphs/sheetN.png`
    (each cell shows the glyph, its key and font size, 60 to a sheet). `work/glyphs/unmapped.json` gives each
    key's printed lines (`contexts`, the glyph marked «»), and a shape-based suggestion that is right about
    80% of the time (it is often wrong for accents and big delimiters), so check each one against the page.
    Once every glyph is labelled, the sheets show all of them, including the ones matched exactly.
    A second suggestion comes from the equation proposals: each proposal that still passes the glyph check
    with the unknown glyphs hidden is aligned with the display's glyphs, and the character it has at each
    unknown glyph's spot is a reading (`work/glyphs/engine_labels.json`: votes per glyph, and the label if
    one exists). On 2611.34798 this reads 45 of the 57 glyphs, all agreeing with the agent's labels, and a
    deliberately wrong label was flagged. Readings are never applied; a label that checked proposals read
    differently is a warning in the report. Proposals do not distinguish italic from upright letters.
    A third reading needs no engine: Tesseract reads each glyph alone (`--psm 10`, 1200 dpi, up to three of its
    occurrences, the most common answer, none on a tie). Where that reading and the shape suggestion agree
    (letter case and dash variants aside), `unmapped.json` gives the glyph an `ocr_shape` reading. On
    2611.34798 all 42 such agreements matched the label (OCR alone matched 51 of 106; it reads letters and
    digits well, symbols and accents poorly), and they cover 7 of the 12 glyphs that proposals do not read.
    A label that disagrees with an `ocr_shape` reading is a warning (a label changed from 𝐾 to 𝐻 was flagged).
    The report and the **Repaired text layer** note count the agent labels that agree with a reading made
    without the agent (a checked proposal, or OCR and shape together). Accents, big delimiters and symbols
    such as ⊤ still rest on the agent's label alone.
  The PDF is copied to `work/text.pdf` with those characters added to its text layer, and every later step
  reads that copy. Glyphs still unknown are written `⍰` (U+2370), never guessed. `paper.md` opens with a
  **Repaired text layer** note (counts and sources) and, while unknown glyphs remain, an **Unknown glyphs**
  note with examples. A label that is not a single character, or a key the PDF does not have, fails the run;
  a label that disagrees with the shape suggestion is a warning to look at again.
- **Text:** taken from the PDF's own spans (in `work/text.pdf`) with their spacing, so ligatures,
  hyphenation and glyphs that the layout model cannot map (U+FFFD) come out as printed. A word hyphenated at a
  line end is joined when the line goes on in lower case or in capitals (PAS-CAL → PASCAL). Raised, smaller spans
  become `^x`; raised pieces set one after another are one script (`10^{−22}`), a smaller piece set under a
  raised one is its lower bound (`410^{+160}_{−180}`), and a smaller piece after and below a raised one is the
  script's own subscript (`e^{γ_{g}}`). Where a span stores a run of words with no space characters, only wider
  gaps (APS acknowledgments: "LIGOandconstruction…"), a gap of 7% of the font size or more is a word space; the
  validator reads the same spaces (`pdftext.text_dict`). A raised number is a footnote mark `[^N]` only when a
  footnote starting with that number is printed; otherwise (citations, affiliation marks) it is `^{N}` or
  `^{1,2}`. A page with eight or more lines starting with a small raised number (and the page after it, with
  three or more) is a numbered affiliation list: each line starts `^{N}`, not `[^N]:`. A footnote is placed after the
  paragraph it interrupts, not inside it. TeX's `cmex` glyphs are mapped (Σ, Π, ∫ and big delimiters), and
  control codes and private-use glyphs are removed.
- **Captions and objects:** `Figure N`/`Table N`, and `Supplementary Figure/Table N` (numbered `S N`; ids
  `figS1`, `table_S1`), also with a letter (`Table S2a`, id `table_S2a`). A heading printed above a table is a
  table's lead line only when it lies over the table's columns. A caption is a caption only if it starts a block and does not continue a sentence
  ("Table 2 summarizes …" is prose). The pairing is `pairing.py`. A table caption first takes the grid printed
  directly next to it, above or below (a caption next to only one grid takes it first); the other tables go to the
  side most of the paper's table captions use. Figure captions take the pictures above them, and only those joined
  to the picture right above the caption (a picture beside one of them, unless it sits right above another figure
  caption). Once the table captions have their grids, a figure caption takes an uncaptioned table block directly
  above it that none of them holds firmly (next to it, its nearest grid, or level with that one; a chart the layout
  model read as a table), with the short panel titles over it; its crop grows to the frame lines the
  block's box cuts through, in the caption's column and not past the caption. A figure caption with no block at all
  is cropped from the drawings above it. Split captions are merged, including a caption continued at the top of the
  next page. A caption the layout model classes as a heading ("Supplementary Table 4. …") is still a caption when a
  picture or table is on its page; a figure caption in a text block, when a picture or table is on its page, or when
  vector drawings sit right above it and it starts like the paper's other figure captions (the same separator after
  the number, and not a lowercase letter, comma or opening parenthesis straight after it, so "Figure 3, left,
  shows …" is prose). A figure caption printed above the
  Abstract on page 1, under a picture, is a caption, not part of the author block. A table block with a table
  caption printed inside it (over at least half the caption's width) is cut there before pairing, one table per
  part, each with only its own rows of the layout model's grid; a row the caption overlaps is clipped to the part it
  reaches into and kept only if at least 4 pt of it and some words lie in that clipped part. A ruled
  table printed in the right-hand part of a text block, with body text wrapped round it on the left, is cut out of
  the block before pairing: a span inset by at least a quarter of the block's width starts a table caption's label,
  at least two rules at least 60% as wide as the column right of it lie below it in the block, and no word crosses
  the gutter left of the label down to the last rule. The caption runs from the label to the first rule and the grid
  from the first rule to the last, and the run of rules stops before another caption's label or a blank stretch
  taller than a printed line; its cells are one row per printed line and one column per gap no word crosses. Each
  caption label of the block is tried, so two such tables in one column both come out (at most 8 per block). The
  rest of the block stays body text, where the block was, followed by each table's caption and grid.
- **Tables:** cells are rebuilt from the PDF's words (`table_grid.py`), so a word spanning two cells merges
  them. The layout model's columns are kept when they agree with the gutters the body words leave; otherwise the
  columns are fitted from those gutters, anchored on the header line (its margins count as gaps). Lines of one
  run at the left edge or centred on the table (labels, running text beside the table) are left out of the gutters,
  and a layout boundary between narrow named columns comes back after a refit. A header set with word spaces runs
  on across columns; a row of numbers splits at anything wider than its word space. A label row (its own font, or
  one run from the left edge) is a row of its own, and takes its wrapped end at the left edge. Group headers go to
  the leftmost column of their span (the `\cmidrule` under them, or a clear centre), and a cell set across several
  rows to the first row of its span. A header the PDF writes line by line is one row when its names only wrap, and
  two rows under a group header, a lone wrapped name joined in the lower one. Where the PDF
  writes the table row by row (TeX does), the content order splits a layout row holding two printed rows and joins
  a printed row spread over several; a table written in any other order keeps the layout model's rows. A cell's
  lines are joined as paragraphs are (`join_lines`). The words carry their scripts (`pdftext.script_words`): `36^{+5}_{−4}M_{⊙}`, `Ca^{2+}`. A table continued on the next pages is one table (manifest `pages`), and the repeated
  header row is given once. The validator excludes the repeated copies and lists each one in the report.
  A table printed first on a page continues the previous page's table, or takes a caption printed at the foot
  of the previous page. A table printed between a picture and its figure caption is part of the figure (a
  legend table, shown under the transcription). Wrapped text is rejoined: a column holding only the ends of
  the column to its left is merged into it, and a row that only continues text cells of the row above (that
  row holding two or more numbers this one leaves empty, or ending inside an open parenthesis) joins it. Rows
  the layout model read as paragraphs between two parts of a table are rebuilt from word positions on the
  table's columns. `agent/table_overrides.json` can fix the structure (below); it never edits a cell.
- **Figures:** cropped to `out/figures/figN.png`. Vector figures are also cut out as PDFs for
  `chart_points.py`, and their printed text is listed until a transcription exists. A picture box at most 6 pt
  tall, at least 8 times as wide, with no text is a rule (under a running head), not a figure. Lines printed in a font
  with no character map are counted and the note says to read the image.
- **Equations:** each display gets `out/equations/eqN.png` (crop), its glyphs as printed (`glyphs` in
  `equations.json`), and, with Docling installed, a LaTeX proposal. The **glyph check** (`meaning.glyph_check`)
  compares the letters, digits and operators of the proposal (as Unicode) with the PDF's glyphs, and checks
  that every word of three or more letters in it is printed as a run of letters (counting alone would pass
  `\text{spare}` for a printed "spear"). Layout (brackets, fraction bars, scripts) is not compared.
  Before the check, spacing the engine adds is removed (`I _ { b a r r i }`, `L 2 norm`; text groups keep
  their spaces), and a tag the engine copied from the page is dropped. When the proposal fails, a few
  narrow corrections taken from the glyphs are tried, and kept only if the corrected proposal then passes:
  confusable characters (`*` for a printed `⋆`, `l` for `I`, `\rightarrow` for `>`, `\nu` for a calligraphic
  V, written `\mathcal{V}` when the display's other V's are), a printed underscore read as a subscript
  minus (`step_{-} num` for `step_num`), a printed name with an underscore read as a subscript, its first part
  possibly spelled with letters swapped (`\text{spare}_{-} ct` for `spear_ct`, `\cos_{S} spot` for
  `cos_spot`), an empty slot after a comma in a subscript where the print has `·`, text the engine put after
  a tag it copied when every character of it is extra (ResNet: a made-up `matrix` after `(1)`), and a word
  cut short or missing letters where the printed run of letters supplies exactly the missing ones
  (`I_{barri}` → `I_{barrier}`, `Muti` → `Multi`). The note lists
  each correction, and `equations.json` keeps the engine's original LaTeX. The result is one of:
  - `match`: the proposal's Unicode is printed, with a note naming the engine and any corrections;
  - `partial`: the same, but the display has unknown glyphs (`⍰`), which were left out of the check (the
    note says how many characters went unchecked). Labelling the glyphs turns these into `match` or `mismatch`;
  - `mismatch`: the display is printed from its own glyphs (below), the note lists what differed, and the crop
    is the reference;
  - `unverifiable`: the display has unknown glyphs (`⍰`) and the proposal fails only by as many characters.
    The glyphs are printed and the engine's LaTeX follows, labelled unverified. Labelling the glyphs in
    `agent/glyphs.json` turns these into `match` or `mismatch`.

  A display printed from its own glyphs (no proposal, `mismatch`, `unverifiable`, or Docling off) is rebuilt
  from where the PDF draws each glyph (`eqlayout.py`): scripts, limits under ∑ or `mean`, fractions as
  `(num)/(den)`, radicals, cases blocks and stretched brackets, using every glyph once and adding only layout
  marks (`_ ^ / { } ( ) ;` and spaces). It is used only when its characters pass the same glyph check, else
  the glyphs are printed in text-layer order; `rendering` in `equations.json` says which (`proposal`,
  `layout`, `glyph order`). On 89 displays of the test papers every layout passes the check, and it agrees with
  63 of 65 passing engine proposals (59 exactly, 4 in notation only; the other 2 are an engine error).

  On the six test papers with displays, 47 of 54 proposals pass; the other 7 are engine
  errors the glyphs cannot settle (a wrong symbol, a dropped `·`, a hallucinated fragment). Every display is
  listed as a missing agent file, because the agent file adds the explanation; for a `mismatch` it also
  restores the layout. The agent's block goes through the same glyph check, and the crop pointer is added
  under it automatically.
- **Scans:** a PDF with no text layer is OCRed with `ocrmypdf` into `work/ocr.pdf` first. `paper.md` and the
  report then say that every word is OCR output and accounting is against the OCR text, not against
  text the PDF stored.
- **Title block:** page-1 text above the Abstract heading (title, authors, affiliations), whatever box class the
  layout model gives it. It is left out of the body; `header.md` replaces it and is checked word for word
  against it (every word printed there, including "and" between authors, must be in the header).
- **References:** the list stays under its own heading where the paper prints it (`references.json` has one
  entry per printed item). In a numbered list, an entry without a number continues the one before (the
  layout model splits items at a line break); in an unnumbered list, only an entry starting in lower case or
  with a URL or DOI does. An entry holding the next label ("[77] … [78] …") is split there, and a numbered list
  whose columns were read out of order ([25]–[33] before [1]) is put in label order; a numbered list printed with
  no heading (revtex letters) is ordered the same way.
- **Debugging:** `work/layout_items.json` lists every layout box after pairing: page, class, first line,
  caption number, the objects a caption owns, and whether a box was taken by an object.
- **Furniture:** boxes the layout model classes as page header or footer, and the arXiv margin stamp, are
  left out of `paper.md`. The validator excludes exactly those texts from accounting (whole words only) and
  lists each one in the report, marked NOT FOUND if it could not be excluded.

Tested on five PDF-only papers, three TeX papers forced through the PDF route and one synthetic scan: all at
100% accounting; then on two more PDF-only papers, an APS letter (1602.03837) and a
biology paper with a supplement (2611.33634).

## Ids for agent files

The `missing agent files` line printed by `assemble.py` gives the exact names to write. Figures are
`figN` by printed number, and unnumbered figures are `figU1`, `figU2`, … in source order. Tables are
`tableNN` (`table03`), with `a`/`b` suffixes when a float holds several tabulars and `tableU1`, … when
unnumbered. `table_overrides.json` accepts either the table id or its number as the key. On the PDF route,
supplementary objects are `figS1` and `table_S1`.

Equations are `eq1`, `eq2`, … in **source order, counting every display**, numbered or not, so `eqN` is
not the printed number when unnumbered displays come first (in 1706.03762, printed Eq. (2) is `eq3`).
`equations.json` and the `index.json` equation objects give each id with its printed number (`number`,
null when unnumbered). Every display gets an id, including displays that use `align` only for layout and
hold no math (BERT's `eq1` is two typeset input examples). Inline math has no agent file; explain important
inline formulas in `overview.md` (Notation).

In `paper.md` (the *output* form) numbered equations are headed `**Eq. (N).**`, displays holding several
printed numbers `**Eq. (13) to (14).**`, and unnumbered displays `**Unnumbered equation (eqN).**`. Agent
files add a title after a colon (next section). The validator finds an unnumbered display by its heading,
so agent files must keep it. Section 3 of the report counts both kinds.

## Agent-authored files (`<papers_root>/<id>/agent/`)

| File | Content | Rules |
|---|---|---|
| `header.md` | Title, authors, affiliations, contact emails as printed, arXiv/DOI/code/licence lines | From metadata and the title page only; include everything the title page prints, word for word (the validator checks it). If the page prints no affiliation or e-mail, say so. Code or funding lines printed elsewhere may be added if labelled with where they are printed. The licence is in `raw/metadata.json` (`license`, from arXiv's OAI-PMH record) |
| `overview.md` | "About this file", map of the paper, one-paragraph summary, key numbers with locations, setup, notation, abbreviations, where the printed values disagree | Every number must come from the paper, with its location |
| `figures/figN.md` | Figure type, axes and ticks, legend, data table or structured diagram (exact PDF strings), short reading | No heading line: the assembler prints `**Figure N.** caption` above it. Plotted values come from `chart_points.py`, `raster_chart.py` and `crop_read.py` (raster charts: say the values are measured or read from the image, with the axis precision, and look at every `check` point of the reading) or your own measurement of the drawing (state the method and precision), never from eyeballing. Label inferences as such. When the figure has no text layer (a raster image, or a vector figure whose text is drawn as outlines), the file must say the labels were "read off the image" (the run fails otherwise) |
| `equations/eqN.md` | Heading, a `text` block with Unicode math and the number, then `*Explanation added during extraction (not paper text):*` and bullets | PDF route: the block must hold the characters the page prints for the display (`glyphs` in `out/equations.json`, crop in `out/equations/eqN.png`), letter for letter, with words in printed order; layout is yours to restore. Heading is `**Eq. (N): title**`, `**Eq. (13) to (14): title**` for a display with several numbers (tag each row `(13)`, `(14)`), or `**Unnumbered equation (eqN): title**` with **no** `(N)` tag in the block. Explain every symbol; give parameter values the paper uses. Explanation bullets are scanned for leftover LaTeX too, so write symbols, not commands |
| `glyphs.json` (PDF route) | `{"<font xref>:<hex code>": "<character>"}` for glyphs listed in `work/glyphs/unmapped.json` | One character per key, read off `work/glyphs/sheetN.png` and the page around it (a stretched bracket is `(`, a summation sign `∑`, a hat accent `ˆ`). Only needed when `paper.md` has an **Unknown glyphs** note |
| `table_overrides.json` | `{"N": {"header_rows": k, "columns": [...], "notes": "> **Extraction note:** ..."}}`; PDF route also `"merge_columns": [[a, b]]` and `"merge_rows": [[a, b]]` (0-based, inclusive, indices of the CSV written without overrides) | Use only when automatic headers or structure are wrong or need context. `header_rows` is how many tabular rows form the header (on the TeX route each stays a row of the grid; on the PDF route they are joined per column with " / "). `columns` on the TeX route replaces the whole header with one name per tabular column, empty spacer columns included (they are then kept); on the PDF route it renames the first `len(columns)` columns of the header row. Merges join cell text with spaces; cells cannot be edited; a wrong cell is a converter bug |
| `ocr_misreads.json` (optional) | `{"figN": ["word", ...]}` | Only for a word the report says OCR reads in the image but the transcription lacks, after you have looked at the image and found that the word is not printed there (OCR misread). The word is still checked: a listed misread excuses nothing, and the report gives only how many words are listed. A file of another shape fails |
| `measure_disputes.json` (optional) | `{"figN": ["<bar category, point id or series name>", ...]}` | Only after you have looked at the image and found that `raster_chart.py` measured that bar or marker wrongly (a label over the bar, a merged marker), or that the model reading of that series is wrong. The item is still checked: a dispute excuses nothing, and the report gives only how many values were disputed. Say in the transcription how you read it instead |
| `claims.json` (optional) | `[{"claim", "where", "expr", "stated", "op", "expect"}]` | See "Claims" below |
| `data/figN.json`, `data/figN_<part>.json` (optional) | `<part>` is one lowercase panel letter (`fig1_b.json`), one of the words `curves`, `lines`, `series`, `points`, `markers`, `segments`, `bars` (`fig1_points.json`), or a letter and one of those words (`fig1_b_points.json`); any other name fails. Curated figure data (copied to `out/figures/` and linked from the figure). Checked shapes, see "Figure data JSON" below: `points` (markers), `panels[].series` or top-level `series` (lines), `panels[].segments` (word-link figures) | Record the method and the axis-fit residual. Values are published as the drawing places them (x where the vertex is drawn, even if a label says otherwise); a value at a `clipped_vertices` vertex is the axis limit, so say so and name `clipped_vertices` in the transcription (otherwise a warning lists those values). A file of none of these shapes fails, unless the figure has no chart JSON (a raster image), when it is listed as not checked |
| `code/*.py` (optional) | Executable versions of algorithms (copied to `out/code/`) | Mark every gap in the paper with `ASSUMPTION`; include a self-test |

Skeletons (copy the examples for full layouts):

```text
header.md       # Title / **Authors:** … / **Affiliations:** … / **arXiv:** id · dates · categories · pages / **Code:** … · **License:** …
overview.md     ## About this file (added during extraction, not part of the paper) / **Map of the paper** / **Paper in one
                paragraph.** / **Key numbers** (| Quantity | Value | Where |) / **Setup at a glance.** / **Notation** (| Symbol |
                Meaning |) / **Abbreviations.** / **Extraction notes** (where the printed values disagree; spellings kept as
                printed). Only the first
                line is a heading: each extra ## heading becomes a section in index.json
figures/figN.md Type: … / Axes and ticks / Legend / | data table | or nested list of boxes and arrows / Reading (no heading line)
equations/eqN.md **Eq. (N): title** / ```text <Unicode math> (N)``` / *Explanation added during extraction (not paper text):* / - `sym`: meaning
                (unnumbered: **Unnumbered equation (eqN): title** / ```text <Unicode math>``` / …)
```

**Figure data JSON.** Extra keys (`source`, `method`, `axis_fit`, `colour`, `notes`) are kept and not read.

```text
points  {"points": [{"id": "A", "<x key>": 12.3, "<y key>": 0.456}, ...], "x_key": "...", "y_key": "...",
         "panel": 0}             # x_key defaults to the first key other than id/label/score/pareto_frontier,
                                 # y_key to "score" or the next key; "panel" uses that panel's
                                 # markers and fits (default: the figure's top-level fit, or panel 0 when the
                                 # figure has no top-level markers). Each id needs a transcription row
                                 # starting with the id that prints both values.
lines   {"source_file": "cifar.pdf", "panels": [{"panel": 0, "series": [{"name": "ResNet-20",
         "points": [[x, y], ...], "error_bars": [{"x", "y", "lo", "hi"}, ...]}]}]}
                                 # "panel" indexes panels[] of work/charts/<stem>.json (default: list order);
                                 # a single-panel figure may give "series" at the top level instead of "panels";
                                 # each name ("name", "label" or "legend") must occur in the transcription,
                                 # compared on letters and digits only; error_bars are not checked. A figure
                                 # drawn in LaTeX needs no source_file: its crop work/figsrc/<id>.pdf is used.
                                 # A raster figure: "panel" indexes panels[] of work/charts/<id>_raster.json
                                 # (list order), and the values are checked against the reading (below).
segments {"panels": [{"source_file": "...", "segments": [{"from", "from_pos", "to", "to_pos", "stroke",
         "weight", "head"}]}]}  # word-link figures such as attention maps (1706.03762)
```

`chart_points.py` already gives each line its `series` name (from the legend swatch drawn in its style) and
its `error_bars` (vertical strokes of the line's colour through a vertex, with `lo`/`hi` in data units).

**Claims.** A claim checks your own arithmetic over the paper's numbers, and vouches for nothing else: no other
check reads `claims.json`. `expr` is a Python expression over numbers as the paper prints them, using `+ - * / **`,
a list, a comparison, `abs`, `min`, `max`, `round`, `sum`, `len`, `sqrt`, `log` and `exp`, and nothing else.
`stated` is the value the paper prints for it, and `op` (`==` by default, or `<`, `>`, `<=`, `>=`) the relation
the claim states. A claim that states several values ("improve by 4.5 and 7.0") gives `stated` as a list, paired
with a list of expressions (or one expression returning a list); `op` is one value or one per stated value, and
the claim holds only if every pair holds.

Every number in `expr`, and every stated value, must be printed in the paper. A number in `expr` may also be 0, 1,
2, 12, 24, 60, 365, 3600, 1024 or a power of ten, which convert a printed spelling inside `expr`: `61.7/100` for
61.7%, `43.9*1000` for 43.9K, `1 + 40/100` for +40%, `3.3*1e9` for 3.3 × 10^9. These count by value, however they
are written (`60.0` is 60, `0.01` is a power of ten), and are numbers like any other: one the paper prints takes
the precision of its coarsest printing (60 where the paper prints 60.0 is 59.95 to 60.05), and one it does not print
is exact. Any other number in e-notation in
`expr` is `ERROR`. A stated value is written in e-notation (`3.3e9`) only for a number the paper prints in
scientific notation, with that exponent and a mantissa other than zero, and is as exact as the printed mantissa; any
other stated value in e-notation is `ERROR`. Physical constants are not numbers the paper prints. How exact a number is
comes from how the paper prints it: a number printed with a decimal point stands for every value that rounds to it
(`0.50` is 0.495 to 0.505), and one printed as an integer is exact. A number in `expr` that the paper prints more than
one way takes its coarsest printing. A stated value the paper prints as the claim writes it is judged at that
printing (`34.50`, printed as 34.5 and 34.50, is 34.495 to 34.505; `34`, printed as 34 and 34.0, is exactly 34), and
one written with fewer digits than any printing takes the coarsest (`34` where the paper prints only 34.0 is 33.95 to
34.05). A number written with more digits than the paper prints (`0.750` where it prints `0.75`) does not count as
printed. A value the paper prints rounded is compared through `round()`,
which rounds a half away from zero: `round(41/97*100) == 42` for a percentage printed as 42%, `round(3**1.25) == 4`
for a power printed as 4, where `41/97*100 == 42` and `3**1.25 == 4` are `DIFF`. A `tol` key is not read.

A value code measured in a figure is known to a claim whose `where` cites that figure by number ("Figure 3",
"Fig. 3b", "Figs. 2, 3, and 4"; "Supplementary Figure 2", "Suppl. Fig. 2", "Fig. S-2" and "Figure 2 of the
Supplement" are figure S2, never Figure 2), and to no other claim. It decides nothing: a claim that rests on one is
`UNDECIDED`, and in a claim with `"expect": "mismatch"`, whose numbers must all be printed, it is `UNPRINTED`.

`==` holds when the whole range the recomputed side can take prints as the stated value, that is when it lies inside
the range the stated value stands for, ends included (papers round a half either way); it fails when none of the range does, and is `UNDECIDED` when only part does (`0.2 + 0.4` against a printed
0.6: 0.5 to 0.7). `<`, `>`, `<=` and `>=` are decided at the printed values themselves (`7.5 < 7.5` does not hold).
Inside `expr`, `==` holds between two exact equal values, fails between two that cannot meet, and is `ERROR`
otherwise. A claim is `OK` when its relation holds and `DIFF` when it does not; a comparison the outward rounding of
`sqrt`, `log`, `exp` or a power leaves undecided is `ERROR`. When the printed values themselves disagree (a total
that is not the sum of its printed rows), set `"expect": "mismatch"`: the claim is `PAPER` when they disagree even
allowing for the rounding of the stated value, half a unit of its last printed digit either side, an integer's
included (`41/97*100` against a printed 42 is not `PAPER`, against 43 it is), `STALE` when they agree at the
precision above, and `UNDECIDED` when the rounding may account for the difference. `UNPRINTED` marks a number that passes none of the rules above, `ERROR` a claim that cannot
be evaluated. `DIFF`, `STALE`, `UNDECIDED`, `UNPRINTED` and `ERROR` fail the run. The report is published and
`claims.json` is not, so the report counts the claims and the ones that do not check, and the undecided ones by
reason (a file of more than 200 claims, over 256 KB or with more than 4,000 distinct numbers fails whole); each
claim's verdict, with what its `expr` gives and what the paper prints, is on the worklist (from
`check/claim_verdicts.json`).

Where `overview.md`'s Extraction notes mention a `PAPER` claim, word it as the worklist does: "the printed values
disagree: <expr> gives X, the paper prints Y", without blaming the paper or its authors. List spellings the paper
prints as kept as printed, without calling them errors. Section 6 reads every agent file but `claims.json`,
`ocr_misreads.json` and `measure_disputes.json`, sentence by sentence, after folding look-alike letters and markup
inside a word and joining letters spaced apart ("t y p o"), and fails one that words the paper's printing as an
error. "Typo", "typographical", "misprint", "erratum", "err" (and "errs", "erred"), "mistype", "misreport",
"misstate", "miscalculate", "miscompute", "misquote", "miscopy", "mislabel" and "mistranscribe", with or without a
hyphen or space after "mis", fail in any sentence. "Wrong", "incorrect", "mistake", "erroneous", "slip", "error" with
the authors or the paper's text as its author or place, "the authors made" and "the authors got" fail in a sentence
that names the paper, its authors, its printing, a caption, a cross-reference or a reference to something, a label
or numbering, or a table, figure, equation, section or appendix by number or letter ("Table 2", "Eq. (B.3)",
"Appendix B"). A bare "error" passes (test error, error bars, rounding error), and so does one of the second group
in a sentence that names none of those ("wrong answers"). A quotation of four words or more that the paper prints
is the paper's own wording, and a word inside it does not count.
## Output bundle (`<papers_root>/<id>/out/`)

- `paper.md`: the full paper, in reading order, with labeled extraction notes
- `paper.slim.md`: the same paper with each figure, table, equation block and the reference list replaced
  by a one-line pointer to `parts/<id>.md` (33–41% fewer tokens on the five test papers). Expanding every pointer gives
  `paper.md` exactly (checked on every run).
- `index.json`: every section and object with its line range in `paper.md`, token count, page and sidecar
  files (equations also carry their `eqN` id), so an agent can load only what a question needs
- `tables/tableNN.csv|json` (JSON adds bold cells and merged-cell spans), `figures/figN.png|json`,
  `equations.json` (LaTeX + plain text; PDF route: glyphs, engine proposal and its check), `equations/eqN.png`
  (PDF route: a crop of each display),
  `references.json`, `code/`, `source_comments.md` (unpublished `%` comments, behind a warning),
  `validation_report.md`

## Reading the validation report

- The report opens with **Verdict: PASS** or **Verdict: FAIL (failures: …)**; the same list ends the run's output.
- Structure counts must match exactly, and leftover placeholders, LaTeX commands, unresolved refs, HTML
  comments (pandoc's `<!-- -->`) and symbol names written as superscripts (`^{dag}`) must be 0; each fails
  the run. Agent notes count too, so quote converter debris in code spans only if it must be quoted at all.
  Each leftover LaTeX command is listed with its `paper.md` line and the heading or object it sits under
  (explanation bullets included).
- Missing numeric tokens must be 0 (the run fails otherwise). Superscript digits count as digits.
- **Figure OCR:** a figure whose text has no text layer (a raster image, or text drawn as outlines in a vector
  figure) is read with Tesseract. A word of 4+ letters that the paper prints elsewhere, read at confidence 80
  or more, must be in the transcription, or the run fails (`figure N OCR words`); at confidence 60–80 it is a
  warning. On 37 such figures with finished transcriptions, all 679 words read at 80+ were in them, and the
  only missing words were read below 60. Words the paper prints nowhere else are not checked (on the same
  figures, every one missing at 80+ was an OCR fragment such as "marriag" or "hifla"). A misread you have
  checked on the image may be listed in `agent/ocr_misreads.json`, but it excuses nothing. A figure that prints no
  line in its text layer and in whose image OCR reads no such word at 80+ (an icon, a photo, a logo), or whose image
  OCR could not read, has nothing a transcription could be checked against: a transcription of it fails
  (`figure N text unchecked`), and the worklist asks for none. Each run writes every figure with no printed line to
  `check/figure_reference.json` (beside `out/`, not published), with how many words of the paper OCR reads in it
  (`null` when OCR did not run); the ones with none are those with nothing to check. In a vector figure, a word OCR reads that is a whole part of a word in the
  figure's text layer counts as in the text layer, because OCR can split one printed word in two (2611.33791
  Figure 4's label "LlamaExtract" is read as "Mama" and "Extract"). A part is a run of 4+ letters, cut at a
  camelCase boundary as well as at hyphens, digits and other non-letters; a word that is only a piece of a printed word, such as
  "tract" in "LlamaExtract", is still checked. OCR results are cached in `cache/ocr/`, beside `out/`, under a SHA-256 of the image, Tesseract's
  `--version` text, its language data (`eng.traineddata` and `configs/tsv`, in the folder `--list-langs` names) and
  `meaning.OCR_SETTINGS` (which pins `--oem 1` and one thread); when any of these can't be read nothing is cached, an
  entry that isn't a word-to-confidence object is a miss and is written again, and a write that fails leaves no file. A Tesseract run
  that fails (exit code not 0) is a warning naming the image and the error, is not cached, and leaves that
  figure's OCR check unrun rather than passing it on an empty reading. Images are passed by resolved path: run
  from Python, Tesseract's image library could not open files under the `/tmp` symlink on macOS.
  Numbers are not checked this way: of 666 numbers read at 80+ in these figures, 64 were missing from the
  transcriptions, and those inspected were ticks the transcription gives as a range or a step ("0 to 12 in
  steps of 1", "0.807–0.812") or fragments of one ("812"), not omissions.
- **Warnings** (under the verdict) do not fail the run: agent files not written yet, OCR words read at
  confidence 60–80 that a transcription lacks, OCR runs that failed, glyph labels that disagree with the
  shape suggestion, with checked equation proposals, or with an OCR + shape reading.
- **Text accounting must be 100%.** Every PDF word is either:
  - in an exact 8-word run shared with `paper.md`;
  - reordered between two such runs (the inline math there may be tokenized as the PDF prints it: scripts
    joined, split or glued, e.g. `ℝ^{d_{model}}` as "rdmodel", `Σ_{i=1}^{d_k}` as "Pdk", `A_jK_j^{I_j}` as
    "AjK Ij j", `\Big[ \Big]` as "h" and "i"; a PDF word may also be found inside the math written as one run
    of letters, `F^s Y_t` holding "syt", each occurrence once and only if the run's other words have not used
    it). When the 8-gram right next to a run is not in `paper.md` (dense math), the nearest one within 8 words
    bounds the window. Words between
    the two runs that an exact match already used for PDF text elsewhere do not count, so a caption placed
    between two paragraphs cannot stand in for words deleted beside it; the break rule below uses the same words;
  - split at a page, column or footnote break: the words continue the output right after the PDF text before
    them, or lead up to the output of the PDF text after them (footnotes sit at the end of `paper.md`). This
    applies only when those two contexts are *not* next to each other in `paper.md`, which would mean text
    is missing;
  - inside a figure, table, equation or the title block, belonging to that object in the source *and* present
    in that object's output (a figure's word needs to be present once, since transcriptions give labels repeated
    across panels once; a display's word may be split or joined differently, e.g. `arg max` for printed `argmax`).
    An object's source is a budget: each word is credited at most as often as the object prints it, summed
    over all runs on its page. A run (one word or more) found, with the 3 words before or after it, in a body paragraph of the
    PDF (a block of 2+ lines, mostly in the body font size, at least 30% of the page wide) gets no figure,
    table or equation credit: it is prose, and a float or display printing the same words cannot stand in
    for it. On the PDF route the reference list is an object too; its output is only the words of the list in
    `paper.md` that no exact 8-gram already covers, and each credit uses them up;
  - a brace piece: each `\underbrace`/`\overbrace` prints one stray "z", allowed once per brace on its page;
  - or removed by a named rule in `EXCLUDE` (only the arXiv margin stamp). On the PDF route, page
    headers/footers and repeated table header rows are excluded too and listed one by one.

  A passage the PDF prints more often than `paper.md` holds it would otherwise match every copy against the
  same text. So where the PDF has more copies of an 8-gram than `paper.md`, a copy is exact only if its four
  neighbouring words on each side also line up in `paper.md`; the other copies go through the rules above (and
  get no reference-list credit), and the report counts them.

  On the PDF route the source is the PDF's text layer (`work/ocr.pdf` for a scan; the report says so). A
  scan's accounting therefore shows that nothing OCR read was lost, not that OCR read the page correctly.

  The overview, figure transcriptions, the labelled explanations and `> **Extraction note:**` blockquotes
  (agent table notes and assembler notes) do not count as evidence, so a note that quotes a footnote cannot
  stand in for the footnote. Words printed
  inside a figure are credited only through that figure. Each unaccounted run is listed
  with context, what is missing, whether an in-place window was found and which objects are on the page,
  and fails the run. Fix the output; add an `EXCLUDE` rule only for text that is not paper content. Exact
  8-gram coverage is also reported (97.76% for 2611.34624). It cannot reach 100%, because figures, tables
  and equations are restructured on purpose.
- **What accounting cannot see** (measured by random deletions from `paper.md`): deleting text the PDF
  prints once was caught in 61 of 62 sentence trials and 63 of 64 trials of 2–6 words. Deleting one copy of a passage the PDF prints several times (3, 5 or 8 words, eight papers) was caught in 91 of 96 trials, and in 94 of 96 after later fixes (trials now skip explanations and extraction notes, which are not paper text). A footnote quoted in a
  table's extraction note is now caught. The two remaining misses delete words that the same object
  prints again nearby: the tail of DPO's Eq. (14), whose words the break rule finds in Eq. (13) and the next
  paragraph, and a venue name ("Conference on Computer Vision and") that other reference entries also print.
- Claims: see "Claims" above. Section 4 counts the claims and the ones that do not check.
- **Views:** expanding `paper.slim.md` must reproduce `paper.md` exactly, and every `index.json` range must
  start at its heading or object.
- **Meaning checks** (section 5, `meaning.py`). Presence of words does not prove an equation or chart is
  right, so three checks compare meaning:
  - every symbol, operator and number in the LaTeX of an equation with an agent file must appear in its
    Unicode block (TeX route). The block is split into *atoms*: a base symbol with all its scripts, whitespace
    removed (`𝔼_{x~𝒟}` is one atom), numbers, operators, function names and words. Write scripts the way the
    automatic rendering does (`Σ_yπ_ref` is one atom; `Σ_y π_ref` is read the same way). `∼` counts as `~`
    and `−` as `-`. Words must appear at least as often as in the LaTeX. Brackets and `#` are not checked.
    Extra atoms are listed for review and do not fail. On the PDF route the block goes through the glyph
    check instead (above). There is no per-equation override: if a faithful block fails because `texmath.py`
    renders a command wrongly, fix `texmath.py` rather than degrading the block;
  - every point in a figure's data JSON must lie on a vector marker of that colour in the PDF, after the axis
    fit. Overlays are drawn to `work/overlays/` for a visual check;
  - raster figures (`work/charts/<id>_raster.json` from `raster_chart.py`): each measured bar with a category
    label is compared with the numbers the transcription's tables give for that category (its column, by
    header, or its row, by first cell); the nearest must be within 3% of the y-axis span. A panel with a
    letter uses only the tables of its own part of the transcription (a bold heading `**c ...**`, `**c: ...`
    or `**Panel C: ...`) when there is one, since one category often appears in several panels on different
    scales (2611.31536 Figure 5: "Stock" in panels a and c). A raster figure
    with a `points` data JSON and no vector chart has each point matched to the nearest measured marker of
    the panel named by `"panel"` (both axes read), within 2% of each axis span, and each point's id row in
    the transcription must print both values. Measured markers no point claims are counted, not failed
    (legend swatches and annotation dots are measured too). On the test papers, categorized bars agree with
    the printed values within 0.6% of the span (18 bars of 2611.32326 Figure 7). Bars without a category,
    stacked or grey bars, and markers named only in prose are not compared. A raster figure with a lines data
    JSON (`series`) has each value compared with the model reading of the same series (`crop_read.py`, names
    matched on letters and digits) at that x, where the reading's runs agree: more than 2% of the y span apart
    fails. A value with no such reading is accepted if it lies within 2% of a measured curve, marker or dot of
    the panel; values with neither are a warning. Each reading also gets a report line (confirmed, runs agree,
    one run only, runs or pixels disagree), which never fails the run. Without a reading, a value is also checked against the colours of
    its own series: the measured inks whose tracks it follows (median within 1% of the span). A value that lies
    on another ink's track but off the track of every colour of its own fails (tracks bridged over gaps of 15%
    of the x span, where crossing lines break them); where one of its colours has no track at that x it passes,
    since a branch of a shared line may be drawn there. Moving a 2611.32084 Figure 5 value onto another line
    fails with or without a reading (four moves tested); a value moved off every line is only a
    warning. A wrong measurement you have
    checked on the image goes in `agent/measure_disputes.json`;
  - every series in a line-data JSON must lie on one drawn polyline of its panel: each vertex within half a
    unit of its last printed decimal (at least 0.5 pt), after that panel's fits, and its name must occur in the
    transcription. Drawn polylines of 3 or more vertices that no series claims are counted, not failed (a
    diagonal or reference curve may be left out on purpose);
  - a figure drawn with pgfplots: every coordinate typed in the source must lie on a polyline of its crop
    (same rule as line data), so the parsed values and the drawing agree;
  - every printed line of figure text (from the chart JSON of every source file of the figure, or of its crop
    when it is drawn in LaTeX) must appear in the transcription: verbatim with spaces ignored, or as the same
    words in the same order (case, punctuation and markup ignored; a script in TeX notation such as
    `BERT_{BASE}` also matches the printed `BERTBASE`). A vector figure is also rendered at 300 dpi and read
    with Tesseract: words it reads (4+ letters, also printed elsewhere in the paper) that are in neither the
    figure's text layer nor the transcription are a warning, since they are usually text drawn as outlines
    (BERT Figure 4's panel captions). One-word lines only show that the
    word occurs somewhere in it, and their count is reported. Figures that cannot be checked are listed as
    skipped with the reason (no transcription, no image). A figure with no text layer is checked instead for the
    "read off the image" note, and the words Tesseract reads in a 300 dpi render (those also printed elsewhere in
    the paper, which drops misread plot marks) are compared with the transcription; misses are warnings;
  - word-link figures (data JSON with `panels[].segments`): every published line must be a vector segment with the
    same end words and row positions, colour and opacity; every drawn segment must be published; and the
    transcription must have a row for each.
- **Raised marks:** footnote and affiliation marks glued to words in the PDF are dropped before matching,
  and their count is reported.

Each check was tested by mutation: a changed equation symbol, a chart
point moved 15%, a changed figure label, an edited part file, a shifted index range, deleted inline math,
footnote text or brace labels, and wrong or stale claims each fail the run.
## Reading test

`qa/README.md` describes an agent reading test: questions written from the PDF alone, answered by
separate agents from the full bundle, the slim bundle and the PDF text layer, graded by `qa/grade.py`.
