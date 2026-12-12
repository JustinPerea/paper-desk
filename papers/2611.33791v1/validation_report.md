# Validation report

**Verdict: PASS** (every check below that can fail the run passed)

**Warnings** (do not fail the run):

- agent files not written yet: ['figures/unnumbered1.md', 'figures/fig1.md', 'figures/fig2.md', 'figures/fig3.md', 'equations/eq1.md', 'figures/fig4.md', 'figures/fig5.md', 'figures/fig6.md', 'figures/fig7.md', 'figures/fig8.md', 'figures/fig9.md', 'figures/fig10.md', 'figures/fig11.md', 'figures/fig12.md', 'figures/fig13.md', 'figures/fig14.md', 'figures/fig15.md', 'header.md', 'overview.md'] (the run can pass without them, but the extraction is not finished; see the README's agent-file table)

Route: PDF text layer (no TeX source). Equation LaTeX engine: not installed (put the docling executable on PATH to enable).

## 1. Text accounting

- PDF words: 13302 (of which 27 excluded by rule); paper.md words used as evidence: 14310 (overview, figure transcriptions, extraction explanations and extraction notes not counted)
- Footnote/affiliation marks dropped from the PDF text before matching: 1 (raised digits/symbols in the text font, note numbers that start footnote lines, and raised note letters); paper.md's `[^N]` marks are dropped too
- Words hyphenated across a column, page or footnote break, joined: 1 (p7: demonstrat- … ing (p7))
- Passages the PDF prints more often than paper.md holds them: 1 copy not lined up with their neighbouring words, checked like any other run
- Exact 8-gram coverage (strictest view): **99.75%**
- Accounted for: **100.00%**

| Status | Words | Share |
|---|---:|---:|
| exact 8-gram match | 13242 | 99.55% |
| same words, reordered in place | 22 | 0.17% |
| same words, split at a page, column or footnote break | 7 | 0.05% |
| \underbrace/\overbrace pieces, which extract as "z" | 0 | 0.00% |
| figure text → transcription / figure JSON | 0 | 0.00% |
| table text → Markdown table | 4 | 0.03% |
| equation glyphs → equation block | 0 | 0.00% |
| title block → header | 0 | 0.00% |
| unaccounted | 0 | 0.00% |
| excluded: page header/footer (layout model; listed in the report) | 27 | 0.20% |

Page headers/footers and repeated table headers excluded (35; text as printed, NOT FOUND = not excluded):

- p1 (page-header): `arXiv:2611.33791v1 [cs.AI] 25 Nov 2026`
- p1 (page-footer): `1` NOT FOUND
- p2 (page-footer): `2`
- p3 (page-footer): `3`
- p4 (page-footer): `4`
- p5 (page-footer): `5` NOT FOUND
- p6 (page-footer): `6` NOT FOUND
- p7 (page-footer): `7`
- p8 (page-footer): `8`
- p9 (page-footer): `9`
- p10 (page-footer): `10`
- p11 (page-footer): `11` NOT FOUND
- p12 (page-footer): `12` NOT FOUND
- p13 (page-header): `A.2.1 Interpretation rules`
- p13 (page-footer): `13` NOT FOUND
- p14 (page-footer): `14`
- p15 (page-footer): `15` NOT FOUND
- p16 (page-footer): `16` NOT FOUND
- p17 (page-footer): `17` NOT FOUND
- p18 (page-footer): `18` NOT FOUND
- p19 (page-footer): `19` NOT FOUND
- p20 (page-footer): `20` NOT FOUND
- p21 (page-footer): `21` NOT FOUND
- p22 (page-footer): `22` NOT FOUND
- p23 (page-footer): `23` NOT FOUND
- p24 (page-footer): `24` NOT FOUND
- p25 (page-footer): `25` NOT FOUND
- p26 (page-footer): `26`
- p27 (page-footer): `27`
- p28 (page-footer): `28`
- p29 (page-footer): `29` NOT FOUND
- p30 (page-footer): `30`
- p31 (page-footer): `31` NOT FOUND
- p32 (page-footer): `32` NOT FOUND
- p33 (page-footer): `33`

Unaccounted runs (0):


- Body-prose exact 8-gram precision (output -> PDF): **98.40%** (4433/4505 prose tokens); ungrounded inserted runs: 0

## 2. Numbers

- distinct numeric tokens in PDF: 577; missing from output: 0; signed negatives: 4 (missing sign: 0)

## 3. Structure

- figures: 16/16 OK
- tables: 11/11 OK
- numbered equations: 1/1 OK
- unnumbered equations: 0/0 OK
- prompts: 0/0 OK
- references: 0/0 OK
- leftover placeholders: 0 []
- leftover latex commands: 0 []
- leftover unresolved refs: 0 []
- leftover html comments: 0 []
- leftover symbol names as superscripts: 0 []
- bibliography entries cited in text: 0/0

## 3b. Slim view and index

- expanding every pointer in paper.slim.md reproduces paper.md exactly: OK
- index.json: 54 sections, 26 objects; ranges that do not start at their heading/object: 0
- tokens (o200k_base): paper.md 24538, paper.slim.md 14138

## 4. Claim re-computation

- none (no `agent/claims.json`)

## 5. Meaning checks (agent-written content vs source)

### Equations (Unicode block vs LaTeX)

- eq1: automatic rendering (no agent block) — skipped

### Chart data (JSON ↔ vector markers ↔ transcription)

- none

### Figure text (every printed line appears verbatim in the transcription)

- Figure unnumbered1: skipped (no agent transcription)
- Figure 1: skipped (no agent transcription)
- Figure 2: skipped (no agent transcription)
- Figure 3: skipped (no agent transcription)
- Figure 4: skipped (no agent transcription)
- Figure 5: skipped (no agent transcription)
- Figure 6: skipped (no agent transcription)
- Figure 7: skipped (no agent transcription)
- Figure 8: skipped (no agent transcription)
- Figure 9: skipped (no agent transcription)
- Figure 10: skipped (no agent transcription)
- Figure 11: skipped (no agent transcription)
- Figure 12: skipped (no agent transcription)
- Figure 13: skipped (no agent transcription)
- Figure 14: skipped (no agent transcription)
- Figure 15: skipped (no agent transcription)

### Figure-note peak/extremum audit (calibrated vector charts)

- no peak/extremum prose claims on calibrated vector charts

