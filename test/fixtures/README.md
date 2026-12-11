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

`caption-pairing.json` holds layout items from the PDF route of six of these papers (2611.33791v1, 2611.26897v1, 2611.27106v1, 2611.33402v1, 2611.27139v1, 2611.33896v1; titles, authors and licence in the table above, all CC BY 4.0). Each item is a record of the harness's `work/layout_items.json` from a run of the main-branch harness on the arXiv PDF (2026-12-10): block number, page, layout class, box, first line (at most 90 characters) and line count, with the pairing fields left out, for the pages the tests use. Three more things were recorded from the same PDFs with PyMuPDF: the text of 2611.26897v1's page-1 caption, with the box PyMuPDF's `search_for` gives for its words (the layout block's own box was not recorded) ("Figure 1. PROBEAGENT overview. …") and of its "Code Docs" line (both one line), which the harness puts in the author block, and the drawing boxes on 2611.33896v1's page 1. For 2611.33896v1 the fixture also holds its caption-class figure captions from other pages, so the test sees the paper's caption style. The papers whose names start with `synthetic-` are invented pages, text written for the test: a table caption, its grid and a figure caption (`synthetic-above`, `synthetic-below`, `synthetic-table-far`, `synthetic-table-column`, and `synthetic-table-far-chart` with a chart read as a table lower on the page), a text block that reads like a figure caption over vector drawings (`synthetic-drawn*`), two figures side by side and three panels over one short caption, and caption-like lines in the author block (`synthetic-front`). The `grow` list holds invented boxes and drawing lines for the chart-crop growth. `test/caption-pairing.test.ts` pairs them with the vendored harness.

2611.33791 is a page with no abstract block (its abstract is only on the abstract page) and starred author names; 2611.33896 has an author block with no names in it, so its names come from the abstract page. Both also hold algorithm boxes or text inside figures.

`abs-2611.33791.html` and `abs-2611.33896.html` are excerpts of the abstract pages (fetched 2026-11-28): the `citation_title`, `citation_author`, `citation_abstract` and `citation_arxiv_id` meta tags and the license block, with the rest of each page left out. Their licenses are the same as the papers' (CC BY 4.0, from the `abs-license` block). `abs-2611.27106.html` is an excerpt of the same kind with the license block only.

Other parser cases (nested tables, listings, panel tables, swallowed sections, author blocks with affiliation text) use short synthetic snippets in `test/parser-coverage.test.ts`: class names and nesting copied from real pages, text invented.

## records/

`records/2611.27139.record.json` is the reader's own output for 2611.27139 from the 2026-11-28 coverage run, with the critic pass on. It is unedited and is not a gold record: an accuracy audit found one misleading sentence and some loose wording in it (see `implementation-notes.md`, "Final measurement"). It is here so the tests and the script eval cover a record with `counter_evidence` at the size the new reader writes. The paper is CC BY 4.0.
