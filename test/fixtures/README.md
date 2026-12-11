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

`iana-tlds.txt` is IANA's list of top-level domains in the root zone (https://data.iana.org/TLD/tlds-alpha-by-domain.txt), version 2026121000, fetched 2026-12-10. `test/agent-checks.test.ts` checks that no file extension the agent-text link rule lets through is one of them.

`unicode-confusables.txt` is Unicode's list of characters drawn alike (https://www.unicode.org/Public/security/latest/confusables.txt, UTS #39), version 18.0.0, dated 2026-08-06, fetched 2026-12-10 and unmodified. `unicode-license.txt` is the licence it is published under, the Unicode License V3 (https://www.unicode.org/license.txt), fetched the same day. `test/support/confusable_letters.py` builds the harness's `confusable_letters.py` from the two, with the licence notice in it, and `test/agent-checks.test.ts` checks that they agree.

`marker-shapes.json` holds chart markers as PyMuPDF reads them from the cropped figure PDFs of 2611.33791v1 (Figure 4), 2611.33896v1 (Figures 4 and 10), 2611.33402v1 (Figure 2) and 2611.27139v1 (Figure 1): each path's kinds, vertices and box, and for three figures the markers and label words the legend step receives. `test/marker-shapes.test.ts` runs the vendored `marker_shapes.py` on them.

2611.33791 is a page with no abstract block (its abstract is only on the abstract page) and starred author names; 2611.33896 has an author block with no names in it, so its names come from the abstract page. Both also hold algorithm boxes or text inside figures.

`abs-2611.33791.html` and `abs-2611.33896.html` are excerpts of the abstract pages (fetched 2026-11-28): the `citation_title`, `citation_author`, `citation_abstract` and `citation_arxiv_id` meta tags and the license block, with the rest of each page left out. Their licenses are the same as the papers' (CC BY 4.0, from the `abs-license` block). `abs-2611.27106.html` is an excerpt of the same kind with the license block only.

Other parser cases (nested tables, listings, panel tables, swallowed sections, author blocks with affiliation text) use short synthetic snippets in `test/parser-coverage.test.ts`: class names and nesting copied from real pages, text invented.

## records/

`records/2611.27139.record.json` is the reader's own output for 2611.27139 from the 2026-11-28 coverage run, with the critic pass on. It is unedited and is not a gold record: an accuracy audit found one misleading sentence and some loose wording in it (see `implementation-notes.md`, "Final measurement"). It is here so the tests and the script eval cover a record with `counter_evidence` at the size the new reader writes. The paper is CC BY 4.0.
