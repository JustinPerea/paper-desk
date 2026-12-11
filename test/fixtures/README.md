# Fixtures

arXiv LaTeXML HTML pages, fetched with curl from `https://arxiv.org/html/<id>` on 2026-11-24 (2611.33402v1, 2611.33791v1 and 2611.33896v1 on 2026-11-28). Each is licensed CC BY 4.0, as stated on its arXiv abstract page (checked on the day it was fetched). The files are unmodified copies, kept so the tests run offline.

| arXiv id | License | Title | Authors |
|---|---|---|---|
| [2611.27106v1](https://arxiv.org/abs/2611.27106v1) | [CC BY 4.0](http://creativecommons.org/licenses/by/4.0/) | Schema-Validated LLM Workflows: A Benchmark Protocol and Comparative Evaluation Across Six Python Implementations | Sidney Shapiro, Sanad Al-Khatib, Aurora Pinzón Arzola, Emiliano Sebastian Gonzalez Venegas, Daniel Pearson |
| [2611.27139v1](https://arxiv.org/abs/2611.27139v1) | [CC BY 4.0](http://creativecommons.org/licenses/by/4.0/) | Do Senior Agents Do Their Job? Measuring Role Integrity in How LLM Agents Use Subordinate Material | Jinxiang Xie, Xinyi Zhang, Changjiang Jiang, Kexu Liu, Qi Yang, Yuxin Su |
| [2611.26897v1](https://arxiv.org/abs/2611.26897v1) | [CC BY 4.0](http://creativecommons.org/licenses/by/4.0/) | ProbeAgent: Principled Diagnosis of Agent Failures in Verifiable Environments | Yue Huang, Yuchen Ma, Shuhang Lin, Yuyang Wu, Zixuan Weng, Zixiang Xu, Xiangqi Wang, Yuexing Hao, Yujun Zhou, Yue Zhao, Olexandr Isayev, Stefan Feuerriegel, Xiangliang Zhang |
| [2611.33402v1](https://arxiv.org/abs/2611.33402v1) | [CC BY 4.0](http://creativecommons.org/licenses/by/4.0/) | Partial Routing: Trace-Tuned Delegation for Resource-Efficient Agentic Workflows | Siddharth Arya, Kshitij Jain |
| [2611.33791v1](https://arxiv.org/abs/2611.33791v1) | [CC BY 4.0](http://creativecommons.org/licenses/by/4.0/) | ExtractBench Pro: The Long Tail of Document Extraction | Boyang Zhang, Justin Xu, Adrian Lyjak, Eli Stewart, Simon Suo |
| [2611.33896v1](https://arxiv.org/abs/2611.33896v1) | [CC BY 4.0](http://creativecommons.org/licenses/by/4.0/) | Looped Models are Fast Multi-Token Predictors | Ayhan Suleymanzade, Sean McLeish, Sehoon Kim, Jinwoo Kim, Antoine Bosselut |

`gold/` holds a hand-written `FullRecord` and `Script` for 2611.27106 (read from the parsed paragraphs).

`cmex-display-sum.json` holds the glyphs that the 2611.27106v1 PDF prints for its equations (1) and (2), as PyMuPDF reads them (`rawdict`, clipped to each display's box), and each display's fraction bars. `test/cmex-big-operators.test.ts` lays them out with the vendored harness.

`marker-shapes.json` holds chart markers as PyMuPDF reads them from the cropped figure PDFs of 2611.33791v1 (Figure 4), 2611.33896v1 (Figures 4 and 10), 2611.33402v1 (Figure 2) and 2611.27139v1 (Figure 1): each path's kinds, vertices and box, and for three figures the markers and label words the legend step receives. `test/marker-shapes.test.ts` runs the vendored `marker_shapes.py` on them.

`caption-pairing.json` holds layout items from the PDF route of six of these papers (2611.33791v1, 2611.26897v1, 2611.27106v1, 2611.33402v1, 2611.27139v1, 2611.33896v1; titles, authors and licence in the table above, all CC BY 4.0). Each item is a record of the harness's `work/layout_items.json` from a run of the main-branch harness on the arXiv PDF (2026-12-10): block number, page, layout class, box, first line (at most 90 characters) and line count, with the pairing fields left out, for the pages the tests use. Three more things were recorded from the same PDFs with PyMuPDF: the text of 2611.26897v1's page-1 caption, with the box PyMuPDF's `search_for` gives for its words (the layout block's own box was not recorded) ("Figure 1. PROBEAGENT overview. …") and of its "Code Docs" line (both one line), which the harness puts in the author block, and the drawing boxes on 2611.33896v1's page 1. For 2611.33896v1 the fixture also holds its caption-class figure captions from other pages, so the test sees the paper's caption style. The papers whose names start with `synthetic-` are invented pages, text written for the test: a table caption, its grid and a figure caption (`synthetic-above`, `synthetic-below`, `synthetic-table-far`, `synthetic-table-column`, and `synthetic-table-far-chart` with a chart read as a table lower on the page, and `synthetic-table-between*` with a caption between two grids and a figure caption under the lower one), a text block that reads like a figure caption over vector drawings (`synthetic-drawn*`, with `synthetic-drawn-ok-*` for the real caption starts it must accept), two figures side by side and three panels over one short caption, and caption-like lines in the author block (`synthetic-front`). The `grow` list holds invented boxes and drawing lines for the chart-crop growth. `test/caption-pairing.test.ts` pairs them with the vendored harness.

2611.33791 is a page with no abstract block (its abstract is only on the abstract page) and starred author names; 2611.33896 has an author block with no names in it, so its names come from the abstract page. Both also hold algorithm boxes or text inside figures.

`abs-2611.33791.html` and `abs-2611.33896.html` are excerpts of the abstract pages (fetched 2026-11-28): the `citation_title`, `citation_author`, `citation_abstract` and `citation_arxiv_id` meta tags and the license block, with the rest of each page left out. Their licenses are the same as the papers' (CC BY 4.0, from the `abs-license` block). `abs-2611.27106.html` is an excerpt of the same kind with the license block only.

Other parser cases (nested tables, listings, panel tables, swallowed sections, author blocks with affiliation text) use short synthetic snippets in `test/parser-coverage.test.ts`: class names and nesting copied from real pages, text invented.

## ground-truth/

One JSON file per paper above, recording what each PDF prints. The PDFs are the v1 files from arXiv, and their licences were checked again on the abstract pages on 2026-12-10 (CC BY 4.0 each). Each record was read from images of the printed pages (150 dpi, with 300 dpi crops for small print and accents) by a reader that saw no converter output. The reader copied ordinary spelling from `pdftotext`, but never accents, symbols, reading order or caption pairing. Each record was then compared with the LaTeXML HTML in this folder. Every disagreement was settled on the page image, because the HTML is built from the TeX source and can differ from the PDF: 2611.33896's appendix is lettered A to C in the PDF and numbered 7 to 9 in the HTML.

On 2026-12-10 every quoted string in the records (caption starts, cells, headings, reference starts, hyphen contexts, accented names, break sentences) was looked for in its page's PDF text layer by a script, and each one not found was read on the page image. Seven hyphen contexts had been shortened or mistyped by hand, one of them dropping a number that sits between the break and the word before it; they were corrected and each change is in `flags[]`. The other misses come from how the page is printed: headings set in capitals or small capitals, accents that the text layer stores as separate glyphs, and sentences broken mid-word by a page or a table.

Fields, each with the page it is printed on. Every field is required: `null` or `[]` says the PDF has none, and the checks fail a truth file that leaves one out.

- `tables.count`: the number of numbered tables printed. `tables.items[]`: label, caption above or below the grid, the caption's first words, the first printed row, and `distinct_cell`. `distinct_cell` is a cell that appears in no other table of the paper. It comes from the first row where one qualifies and from a data row otherwise (`distinct_cell_row`), and it was checked as a whole cell against every table in the HTML and counted in the PDF text.
- `headings[]`: every heading printed on a line of its own, in reading order, with `text_directly_under` saying whether body text follows before the next heading. Run-in headings that start a paragraph are left out.
- `references`: the number of printed entries, and the first words of the first and last.
- `line_end_hyphens[]`: a hand-read sample of words the PDF splits across a line end with a hyphen, and the word as it reads joined. The complete list is in `hyphens/` (below), which must hold each of these as it is.
- `accented_names[]`: names printed with a diacritic, in composed form.
- `breaks[]`: sentences that a column end, a page end, a footnote or a float interrupts.
- `equation1`: the symbols of the display numbered (1) in reading order, and a LaTeX description. `unordered` lists groups of runs the PDF prints with no order between them, such as a subscript set at the x of its superscript. Each group is backed by glyph positions in `flags[]`, and the check takes a group's runs in either order and every other symbol in place.
- `flags[]`: anything the reader was unsure of, and every later change with its reason.

## ground-truth/tables/

One JSON file per paper, with every printed row of every table in that paper's truth file, in the same order. `loadTruth` in `lib/acceptance.ts` reads it into `table_grids`, and a paper with tables and no grid file fails the truth check. The `table-shape`, `table-numbers` and `table-cells` families (`lib/acceptance-tables.ts`) use it.

Each table has `pages`, `header_rows`, `header_lines`, `body_rows`, `columns` (leaf columns), `rows[]`, `flags[]`, and `spans[]` where a header label spans columns. Each row has a `part` (`header`, `body`, or `group` for a label row spanning the width) and one cell per leaf column.

How the rows were read, on 2026-12-10:

- One reader per paper worked only from the PDF, page images at 150 dpi, 300 dpi crops it made itself, and `pdftotext -layout` of each page. It saw no converter output and no HTML. It could copy ordinary words and digits from the text layer, and checked every digit on the image.
- A cell spanning several columns is in the leftmost one, with `""` in the rest. A cell centred across several rows is in the first row it covers, with the cells below it empty. Both conventions are the coordinator's rulings for both routes (2026-12-10). Text that wraps inside a cell is one cell, and a word hyphenated at the wrap is written whole.
- Small capitals are written as capitals, as they appear on the page. In these papers the text layer holds capitals too (2611.27139v1 Table 8: "ADOPTED" at 8 pt).
- `spans[]` lists every header label that spans columns: its row and column (from 1) and how many columns it covers. They were taken from the LaTeXML HTML's colspans, on 2026-12-10. Four labels have empty cells to their right that the span does not cover; for those the rule drawn under the label on the page was measured and agrees with the HTML: "Obligation" covers 3 columns in 2611.27139v1 Table 1 and 4 in Table 4, "Coding agents" 10 in 2611.33791v1 Table 9, and "Saving (%)" in 2611.33402v1 Table 10 spans none.
- A line-end hyphen inside a cell is settled the way `line_end_hyphens` are: by the HTML at the same place. 2611.27106v1 Table 1 first had "Agent-Bench", read as a compound broken at its hyphen. The HTML reads "AgentBench" there (the benchmark's name), so the truth now joins it; the TeX lane found it. Then all 57 line-end hyphens the text layer shows inside the six papers' table cells were compared with the truth: 53 against the HTML at the same place, three against the same word printed elsewhere in the PDF, and "Cross-references" (2611.33791v1 Table 1) by hand, where the HTML keeps the author's own hyphen before a line break typed into the header. No other disagrees.
- Raised text is written `^{…}` and lowered text `_{…}`, each read on a crop. A list of the page's small or off-baseline spans, taken from the text layer, pointed to places to look. A minus sign is U+2212 whatever glyph is printed, and a dash meaning "no value" is kept as printed.
- `header_rows` counts logical header rows, with a wrapped label as one row. `header_lines` counts the header's printed text lines. A label centred between the two lines of a wrapped neighbour is not a line of its own (2611.33791v1 Tables 1, 3, 4 and 6 have one; each is flagged).
- Each reader ran a self-check: every row has `columns` cells, and the numbers in its rows equal the numbers in the text-layer lines of the grid. Where neighbouring text shared those lines (side-by-side tables in 2611.33402v1, prose beside a table), the difference was read on the image and is in `flags[]`.
- Then a script compared each table's numbers, row count and column count with the LaTeXML HTML table of the same caption. All 76 tables agree on every number and on columns. Rows agree everywhere except 2611.33402v1 Table 3, whose two-line labels the HTML sets as two rows. The page shows the labels wrapping, so the truth has `header_rows` 2 and `header_lines` 3. The acceptance lane also read a sample of each paper on the page image: every value in 2611.27139v1 Tables 4 and 13, 2611.26897v1 Table 2, 2611.27106v1 Table 6, 2611.33402v1 Tables 2 and 10, and 2611.33896v1 Table 2, and the headers of every table whose `header_lines` exceeds its `header_rows`.
- 2611.33896v1 Table 12: the note "prompts exceed max context length" is one cell, written in its first row. Its second line is in the text layer, in content order with the first, but the next row's shading is drawn over it, so only "prompts exceed" shows on the page image. Table 1 prints the same note in full. The truth records the whole cell (flagged, on the coordinator's ruling). The tables lane's sweep of wrong cells was read against these records; every other item agrees with them.

## ground-truth/hyphens/

One JSON file per paper, with every hyphen that ends a line of the PDF's text layer: 657 in the six papers. `loadTruth` reads it into `hyphens`, and the `hyphen` family (`lib/acceptance-hyphens.ts`) grades each entry at its place in paper.md. A paper whose truth samples hyphens and has no file here fails the truth check. `build.py` writes the files from the PDF, the LaTeXML HTML (`test/fixtures/<id>.html`) and the grid truth; run with PyMuPDF 2.2 (the version the harness pins), it reproduces the committed files byte for byte.

Each file has `found`, the hyphens the text layer shows, and lists each of them once, in `entries[]` or in `excluded[]`:

| Paper | Found | Entries | Inside table cells |
|---|---|---|---|
| 2611.26897v1 | 113 | 113 | 0 |
| 2611.27106v1 | 79 | 32 | 47 |
| 2611.27139v1 | 95 | 89 | 6 |
| 2611.33402v1 | 159 | 156 | 3 |
| 2611.33791v1 | 201 | 200 | 1 |
| 2611.33896v1 | 10 | 10 | 0 |

How the files were made, on 2026-12-11:

- Found: the last word of a line, in PyMuPDF's word boxes, that ends in a hyphen after a letter or digit. `pdftotext -raw` finds the same hyphens on the same pages in all six papers. For seven of them pdftotext's next line is a running head or a table, because the word continues after a page break or past a table set between the columns: 2611.26897v1 "ref-/erence", "Termi-/nus" and "envi-/ronments", 2611.27139v1 "con-/trol", 2611.33402v1 "cri-/terion" and "pro-/filed", 2611.33791v1 "demonstrat-/ing". Each of those continuations was read on the page image.
- `kind`: `split` is a word broken at the line end ("re-/view" is "review"), `compound` a compound whose own hyphen falls there ("multi-/hop" is "multi-hop"), and `suspended` a hyphen kept before "and", "or" or "to" ("pre-/and post-"). None of the six papers ends a line with a suspended hyphen.
- `tier` names the evidence that settled the kind, taken in this order (the coordinator's ruling, 2026-12-10): `html`, the LaTeXML HTML at the same place, matched by the words around the break, with the words it matched in `evidence`; `pdf`, the same word printed unbroken elsewhere in the PDF, only joined or only hyphenated; `dictionary`, which always carries a flag; and a reader, with a flag. The HTML settled 597 entries and the PDF three (2611.26897v1 "near-/est", 2611.33402v1 "sub-/task" and 2611.33896v1 "Ap-/pendix"); none needed a dictionary or a reader. `elsewhere` gives every entry's joined and hyphenated counts in the rest of the PDF. No HTML reading disagrees with them; one that did would need a flag. One word, 2611.33402v1 "Sub-/agent", is printed both joined and hyphenated in the HTML; two words either side match the joined form once and the hyphenated form nowhere.
- `excluded[]`: a hyphen whose whole line, with the broken word joined, runs on in one cell of a table printed on that page. `table-cells` grades every cell, so these 57 are left to it. Each one's HTML match lies inside an HTML table: 55 found by the words around them, and "Controllable" (2611.33402v1) and "Cross-references" (2611.33791v1) in the HTML's own table cells, where it keeps the author's line break.
- `context` is up to four words either side, from the hyphen's text block and its continuation's, in a word stream where every other break is already joined. A heading number, the next reference or a running head is never in it.
- `anchor` says how many context tokens either side the check reads: one each side unless stated. A side whose nearest word is math (a math font or a math character) or part of a URL reads none, because the routes write those differently; the entry says so in `flags[]`. Every anchor was checked against the PDF's own text with every break joined: no broken form of the word occurs at it anywhere in the PDF, so none had to be widened.
- `repeats` counts the anchored form in that text; 101 entries occur more than once. The check asks for the form once. Asking for as many as the PDF prints turned one correct PASS on the TeX route into a FAIL: 2611.33791v1 prints "conditional aggregation, relational" in the abstract and again as column heads on page 8, which the TeX bundle does not write as adjacent text.
- Entries that share an anchored form don't vouch for each other: 2611.33402v1 page 8 has four breaks at "Accessed 2026-10-06", and the check needs the form four times. Nine groups in the six papers share one.
- The 47 hand-read entries in the truth files' `line_end_hyphens` are each an entry with the same page, printed form and word.

## records/

`records/2611.27139.record.json` is the reader's own output for 2611.27139 from the 2026-11-28 coverage run, with the critic pass on. It is unedited and is not a gold record: an accuracy audit found one misleading sentence and some loose wording in it (see `implementation-notes.md`, "Final measurement"). It is here so the tests and the script eval cover a record with `counter_evidence` at the size the new reader writes. The paper is CC BY 4.0.

## bundles/

`bundles/2611.33791v1-pr38/` is the text of the extraction bundle in PR #38, from branch `paper/2611.33791v1` at commit `9dd6c740ab19d907ad275cd3726dfd06487e313c`, folder `papers/2611.33791v1/`: `paper.md`, `index.json`, `references.json`, `equations.json` and `parts/*.md`. There are no images. The paper is CC BY 4.0 (see the table at the top), and the bundle is its text as the PDF route converted it. It is kept as a record of known defects: `test/acceptance.test.ts` pins every verdict the acceptance checks (`lib/acceptance.ts`, `scripts/acceptance.ts`) give on it, with the evidence for each failure. Do not repair it; the tests make repaired copies in a temp folder.
