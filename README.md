# paper-desk

Paper Desk is an [eve](https://eve.dev) agent that turns an openly licensed arXiv paper into a bundle of files an AI agent can read in pieces. The bundle holds the whole paper as Markdown, a shorter copy with the long tables and the reference list swapped for pointers, the tables as CSV, the equations and references as JSON, an index giving the line range and token count of every section, and a validation report that says whether any word of the PDF was lost. It takes only papers whose licence allows redistribution (CC BY 4.0 or CC0 1.0, checked in code), and a bundle reaches this repo only as a pull request that names the authors, the licence and the source.

An agent answering a question about a paper can read `paper.slim.md` first, look up in `index.json` what each table or section costs in tokens, and load only the parts the question needs.

This is an entry for the [eve Builder Challenge](https://eve.dev/challenge). The same agent also has a nightly mode that reads one new paper into a verified record of its claims and a short video script; see [Nights](#nights).

## What a bundle holds

A bundle is a folder, `papers/<arXiv id>/`:

| File | What it holds |
|---|---|
| `paper.md` | The whole paper as Markdown, with no LaTeX. Tables and equations are written out as text. |
| `paper.slim.md` | The same paper with each table and the reference list replaced by a one-line pointer to its part file, with the part's token count. |
| `parts/*.md` | The text behind each pointer: one file per table, and the reference list. |
| `index.json` | Every section and object with its line range in `paper.md`, byte range, token count (OpenAI's o200k_base tokenizer), part file, and the CSV or JSON files that go with it. |
| `tables/*.csv` | Table cells rebuilt from the PDF's words. |
| `equations.json` | Each display equation's printed glyphs, number, page and bounding box. |
| `references.json` | One entry per printed reference, as printed. |
| `validation_report.md` | Opens with a fixed block: the verdict, the route, the share in exact 8-word matches, the share of the PDF's words accounted for and the PDF's word count; then the failures and warnings. |
| `extraction.json` | Written by Paper Desk's own code: the PDF's source URL, size and SHA-256, the command that converted it, the commits of the converter and of Paper Desk, the verdict, every file with its SHA-256, the figure and equation image crops left out of the bundle, the empty table parts, and per-file counts of text a rendered view hides (control and format characters, HTML comments). |
| `ATTRIBUTION.md` | Title, authors, links, licence, the changes made and any text a rendered view doesn't show. See [Licences and attribution](#licences-and-attribution). |

## How it works

The conversion is done by paper-extract, a Python tool of about 13.5k lines (the "harness") kept in `agent/subagents/extractor/sandbox/workspace/paper_extract/`, where `VENDORED.md` lists what was left out of the copy and every local change. On its PDF route it checks whether the PDF is a scan and runs OCR if so, repairs glyphs that the text layer can't map to letters, rebuilds the text, tables, equations and references from PyMuPDF's view of each page, and then validates its own output against the PDF. Paper Desk runs that copy inside a Vercel Sandbox, a throwaway Linux VM, with the network turned off, because a PDF from the internet is untrusted input.

The agent is an eve app deployed on Vercel. Its root agent is the one that reads GitHub comments and calls tools; subagents are smaller agents it hands a task to. It acts on GitHub as its own GitHub App, `paper-desk[bot]`.

Two models take part, and neither writes any of the bundle. The root agent (Sonnet) calls the tool, and the extractor subagent (Haiku) makes one tool call of its own; the extractor is needed because in eve only a subagent's own session can open that subagent's sandbox. The licence check, the PASS or FAIL and the contents of the pull request all come from code.

1. **Request.** Justin Perea, who owns the repo, comments `extract <versioned id>` (for example `extract 2611.33791v1`) on a pull request or issue the bot opened, such as a night's PR. The agent starts a turn only for his comments, and only on PRs and issues that `paper-desk[bot]` opened in this repo, so a stranger's comment can't spend the model budget. The root agent calls `extract_paper`, and both it and the extractor's tool check the caller again: only Justin, through GitHub, can start an extraction, and the nightly schedule can't.
2. **Licence gate.** Code fetches the arXiv abstract page for that exact version and reads the licence link, the title and the authors from it. Only CC BY 4.0 and CC0 1.0 pass. Code then downloads the PDF (at most 50 MB, with a time limit, following a redirect only to arXiv's PDF address for that id), and keeps its SHA-256.
3. **Sandbox.** The extractor's one tool, `extract_pdf`, opens a sandbox from the extractor's template (below) with the network policy set to deny-all and 4 vCPUs, and runs a probe in the sandbox's own network namespace that stops the run if the network answers. It checks the licence again, downloads the PDF outside the sandbox and writes it in, then counts the pages with `pdfinfo` inside the sandbox. A PDF over 150 pages, or one `pdfinfo` can't read, stops the run.
4. **Convert and validate.** The sandbox runs `paper-extract run extract/<id>.pdf --route pdf --out extract/out` under a 10-minute limit (`timeout -k 30 600`; the five test papers under [Status](#status) took 14 to 47 seconds), and a run that reaches it stops as `extraction_timeout`. The harness ends with a verdict of PASS or FAIL. Anything but a PASS with exit status 0 stops the run.
5. **Upload.** On a PASS, `extract_pdf` reads the bundle back (every read is capped at the size the listing gave, 25 MB in all), writes `extraction.json` from its own values, and uploads the bundle to GitHub as blobs in one tree on a parentless commit, tagged `extract-bundle/<id>/<PDF SHA-256>`. The extractor answers in a fixed shape: codes and counts.
6. **Check.** The root's code builds the tag's name from its own id and the hash it took in step 2, and reads the bundle from that tag, so no value a model relays decides what is published. It requires allowed paths and sizes, a PASS report, `index.json` and `extraction.json` naming this paper, the PDF hash in `extraction.json` equal to the one it computed in step 2, and a file list that matches the files. Before the extractor starts, the root deletes any bundle tag an earlier run left for this paper, so an old bundle can't stand in for this one; when the run ends, it deletes every bundle tag.
7. **Pull request.** Code creates the branch `paper/<id>` and a PR adding `papers/<id>/`. The agent never merges a bundle PR; it waits for a person to review and merge it.

No paper text reaches a model on this path. The extractor sees the id; the root sees a summary built from counts and codes. The PR body holds ids, counts (among them how many files have text a rendered view doesn't show), the licence and the hash; the paper's title and authors appear only in `ATTRIBUTION.md`, as escaped plain text.

The extractor's sandbox template is prepared once, at `eve build`, and every run starts from its snapshot. It installs poppler-utils, tesseract, Python 3.12 and the harness's 22 Python packages from a lock file with hashes, and stores the tokenizer's vocabulary file so the harness can count tokens offline. Then it turns the network off and runs, on a small test PDF, the same commands the extractor's code sends: the time limit, the page count, the harness and the bundle listing. A broken install fails the build and not a paper.

## What the checks cover

The harness's validator (`harness/validate.py`) passes a run only when:

- every word of the PDF is accounted for in the output. A word counts when it sits in an 8-word run that also appears in `paper.md`, when it moved within its passage or was split at a page, column or footnote break, when it belongs to a figure, table, equation or the title and author block, or when a rule excludes it (page headers and footers);
- no number is missing and no minus sign is lost;
- the counts of figures, tables and numbered equations match (on the PDF route the reference count is not a real check; see the gaps below);
- no unresolved reference is left over;
- the body adds no words that the PDF doesn't print at that spot.

The share of words in exact 8-word matches is reported but is not a pass condition, because tables, figures and equations are restructured on purpose.

Paper Desk's code adds its own checks around the harness: the licence is read from the abstract page by code, never by a model; the files in the PR are tied by SHA-256 to the PDF the root downloaded; and only a PASS bundle with allowed paths can open a PR. It also counts, in every text file, what a rendered view hides: control characters other than tab and newline, Unicode format characters such as zero-width and bidi marks, and HTML comments. The counts go into `extraction.json`, `ATTRIBUTION.md` and the PR body for the person reviewing it; a bundle is not refused for them.

A PASS leaves these gaps:

- The validator doesn't check that table cells sit under the right caption. In 2611.27106v1, which passed, the grid under the "Table 3" caption holds Table 4's rows and Table 4's part is empty: the structure check counts table headings, not what is under them. 2611.33791v1 passed the same way. Its tables print their captions below the grid, so Table 4's rows were appended to Table 3 (`tables/table03.csv`), Table 7's grid sits under the Table 6 caption (`tables/table06.csv`), and the parts for Tables 4 and 7 are empty. Table 6's own grid appears earlier in `paper.md`, as one-cell bullet lines under a "Table (unnumbered)" label. The report counts tables by heading, and its counts say nothing about this. `ATTRIBUTION.md` lists empty table parts.
- On the PDF route the reference and citation counts read 0/0, so they can't fail. The PDF route writes an empty bibliography, and the reference count looks for bold `- **[` entries while this route writes plain `- [n]` lines. In 2611.33791v1, `validation_report.md` says references 0/0 while `references.json` holds 26 strings: 25 entries and a stray fragment of one.
- Two-column reading order is not always kept. Some sentences are split across a column break and land apart, some headings come out of order (4.1 before 4, 5.1 left empty with its text under 4.2), a figure's label and the field paths in the appendix (`holdings[14].value`) become headings, and a footnote lands in the middle of a sentence. `index.json` inherits these as sections.
- Text cleanup is incomplete. A reference whose DOI wrapped at a line end becomes a stray extra entry. A line-end hyphen is joined or kept by a word list and the paper's own usage. Checked against the LaTeX source of 18 papers, it gets 3 of 1,711 wrong: two camel-case names that TeX broke at a capital (Open-Router, Berkeley-Parser) and one compound the author wrote with a hyphen that the word list joins (sub-divided).
- Equations are the glyphs the PDF prints, placed by their position on the page, with `"latex": null`. The sandbox has neither a LaTeX engine nor Docling, the optional tool the harness can use to read equations as LaTeX, so an equation's structure (limits, fractions) is inferred from glyph positions and can be wrong. The harness uses Docling only when `PAPER_EXTRACT_DOCLING=1` is set, so a local run gives the same equations as the sandbox.
- Figures are not described. The harness has a second step in which a model writes figure descriptions, equation explanations, a header and an overview. Paper Desk doesn't run it, so a bundle has a short note wherever one of those would go, and the report warns that they are missing.
- The figure and equation image crops are left out of a bundle. `paper.md` still names the image files in code spans (they are not links), and those files aren't in the folder.

## Status

As of December 10, 2026:

- **The agent path** (`extract_paper`) is built and tested end to end against a stand-in sandbox, arXiv and GitHub (`test/extract-sim.test.ts`). Its first live run was on December 10, 2026: a comment of `extract 2611.33791v1` on PR #24, and 75 seconds later the agent opened [PR #38](https://github.com/JustinPerea/paper-desk/pull/38), which adds `papers/2611.33791v1/` with a PASS verdict and waits for a person's review; the agent never merges it. Reviews of that bundle found the gaps listed under "What the checks cover".
- **The harness** was run by hand on five CC BY 4.0 papers three times, each with the PDF route, 4 vCPUs and the network off: once in a Vercel sandbox with Vercel's default image, then twice in eve's sandbox image (Ubuntu 26.04) on the copy of the harness in this repo. All three runs gave the verdicts and percentages below; three of the five papers passed. A paper took 14 to 47 seconds.

  | Paper | Verdict | Words accounted for | Exact 8-word matches |
  |---|---|---|---|
  | 2611.27106v1 | PASS | 100% | 99.18% |
  | 2611.27139v1 | PASS | 100% | 99.90% |
  | 2611.33791v1 | PASS | 100% | 99.75% |
  | 2611.26897v1 | FAIL | 99.99% | 97.96% |
  | 2611.33896v1 | FAIL | 99.83% | 98.09% |

  2611.26897v1 failed on two unaccounted words (figure numbers on page 9) and one unresolved reference. 2611.33896v1 failed on 33 unaccounted words, where figure and table text ran into the title block, and on four inserted runs (words in the body that the PDF doesn't print at that spot).
- **Nights** ([below](#nights)): one night has run live. On 2026-11-26 the agent read arXiv 2611.33402v1, and its verified record and script merged as `nights/2026-11-26/`. A first attempt that night was closed when its script failed the check. That was before the video step existed. Nightly runs are off now.
- **The video step** has been proven in a sandbox but has not run as part of a live night.

## Run the tests

You need Node 24 or later.

```bash
npm ci --ignore-scripts
npm test
npm run typecheck
```

The tests run offline, and `npm test` enforces it. Its `test` script loads `test/support/offline.ts` (a second `--import`) before every test file. That setup throws on any connection to a host other than loopback, so a model call fails before it is sent, with the error code `ERR_PAPER_DESK_OFFLINE`. It also deletes the model API keys (OpenRouter, Anthropic, OpenAI, AI Gateway) and the Vercel and GitHub tokens from the environment, and adds itself to `NODE_OPTIONS` so that Node child processes load it too. A bare `node --test <file>` skips it; to run one file, use `node --import tsx --import ./test/support/offline.ts --test test/<file>.test.ts`. Tests start Python only through `runPython` in `test/support/python.ts`, which runs the code under a wrapper that makes DNS lookups and connections to any host but loopback raise, in that Python process and in the Python processes it starts. `test/offline.test.ts` checks the connection block, the deleted keys, the Node children and the Python wrapper. The night tests use the arXiv HTML of six CC BY 4.0 papers in `test/fixtures/`, listed with their authors and licences in `test/fixtures/README.md`. `test/extract.test.ts` covers the licence gate, the commands and their time limits, the page count, redirects, the bundle tag, the hidden-text counts, the tree check and the attribution, and `test/extract-sim.test.ts` runs the whole `extract_paper` tool against stand-ins. `test/vendored-harness.test.ts` checks that the vendored harness has no command that calls out to another agent, and that every harness module starts outside programs only through its allowlist, `safe_exec.py`. When `python3` is installed, the same test runs `safe_exec` to check that it refuses a shell, another executable (`executable=`) and code run in the child before it starts (`preexec_fn=`). `npm test` doesn't run a conversion; the harness's install and a smoke run happen when the extractor's template is built.

`npm run eval:root` and `eval:bench` are eve eval suites for the night path; they call models and need a key. `eval:gate` sends signed GitHub webhooks to the comment gate and calls no model.

## Licences and attribution

- **Which papers.** Code reads the first link in the licence block of the abstract page for the exact version requested, rewrites it to https with no `www.` and a trailing slash, and allows exactly two URLs: `https://creativecommons.org/licenses/by/4.0/` (CC BY 4.0) and `https://creativecommons.org/publicdomain/zero/1.0/` (CC0 1.0). Any other licence stops the run before the PDF is downloaded, including CC BY-SA, CC BY-NC, CC BY-ND and their combinations, and arXiv's own licence, and so does a page with no licence.
- **`ATTRIBUTION.md`** in each bundle gives the title and authors as the abstract page states them (a list of more than 50 authors ends with "and N more"), the arXiv link, the licence name and link, the PDF's URL, size and SHA-256, the harness and Paper Desk commits, and the validation numbers. Its "Changes" section says the folder is the paper converted from its PDF and annotated, how many image crops were left out, and which table parts are empty. Its last section lists, file by file, text a rendered view doesn't show, or says there is none.
- **`extraction.json`** records how the bundle was made, so anyone can check a file against its hash and the PDF against arXiv.
- The text in `papers/` keeps the paper's own licence.

## Nights

The agent's first mode reads one new arXiv paper a night and writes two things: a record of what the paper claims, with exact quotes and numbers tied to the paragraph they came from, and a script for a 60 to 110 second video. A schedule opens a `Night <date>` issue and starts the root agent on it; the switch is `NIGHTLY_RUNS` in `agent/lib/nightly.ts`.

`read_night` works through these steps:

- A picker ranks the night's candidates from the arXiv listing.
- A reader drafts a record from the paper's arXiv HTML.
- The verifier checks it, and failures go back to the reader once.
- A critic lists what the record leaves out or overstates, and the reader revises.
- The verifier checks again, and a scriptwriter writes the script.

The verifier parses the page itself and takes the paper's identity from the page, never from the record. A quote must appear in the paragraph it cites, and a number must appear in its quote. Whatever fails is dropped and listed. The script can't state a number of its own: it writes a placeholder such as `{{n3}}`, and code fills in the verified value.

`read_night` opens a PR with `record.json`, `verification.json` and `script.json`. `publish_night` re-runs the checks at the PR's head commit and squash-merges it if they pass, with no human step. A lock stops two runs of one date from overlapping, and token caps keep a night under $8. Justin can rerun a night on a chosen paper by commenting `read <arXiv id>` on its issue.

## The video

When a night's script passes its check, `read_night` asks the `renderer` subagent for a video. The renderer is a Haiku agent with one tool, `render_video`, and its own Vercel Sandbox, with no network and none of the root's GitHub credentials. In the sandbox, Kokoro-82M speaks each beat of the script, and `render-video.ts` draws one HTML page per caption, screenshots each with headless Chrome and joins them with ffmpeg into an H.264 MP4. Each slide is held as long as its words take to say.

The MP4 carries a marker with the night's date and the SHA-256 of the script it was made from. `render_video` checks the file on the eve server (`lib/video-check.ts`: MP4 header, 20 to 180 seconds, at most 25 MB, the marker) and uploads it as a git blob, and the renderer answers with the blob's sha and a result code, never free text. `read_night` checks it again before committing `nights/<date>/video.mp4`, and `publish_night` checks it a third time at the commit it merges. A video that fails any step leaves the PR as it was, with the reason as a code in the night's summary. The render sandbox's template installs ffmpeg and the Inter font, and pinned builds of Chrome for Testing and Kokoro checked by SHA-256. The settings are single values in `agent/lib/video-config.ts`.

`npm run night:local -- <out dir>` runs a whole night on your machine (read_night, the renderer, the commit and publish_night) with arXiv served from a fixture, GitHub faked and every model turn answered from fixtures. It needs a Chrome headless shell in `RENDER_CHROME`, and `TTS_HOME` and `TTS_PYTHON` for narration. `scripts/prove-render.sh` holds the steps for proving the render path on Vercel.

## Files

- `agent/tools/extract_paper.ts` and `agent/lib/extract-*.ts`: the extraction tool, the licence gate, the tree check, the attribution and the PR.
- `agent/subagents/extractor/`: the extractor subagent, its `extract_pdf` tool, its sandbox template and the vendored harness.
- `agent/tools/read_night.ts`, `publish_night.ts`, `get_night.ts` and `agent/lib/read-flow.ts`: the night path. `get_night` is served read-only to outside callers over MCP.
- `agent/subagents/{picker,reader,critic,scriptwriter,renderer}/`: the night's subagents.
- `lib/arxiv-html.ts` parses an arXiv HTML page (LaTeXML) into the abstract, sections, paragraphs, tables and figure captions, each with the id arXiv gives it (`S3.p2`, `S4.T1`). Those ids are the anchors quotes point to.
- `lib/record.ts` is the record schema, `lib/verify.ts` the quote and number verifier, and `lib/script.ts` the script schema and its check.
- `agent/lib/comment-gate.ts` decides whose GitHub comments start a turn.
- `agent/lib/models.ts` picks the provider for every model turn: OpenRouter (the default) or Anthropic directly, with the same Claude models either way.
- `lib/sanitize.ts` strips markup, caps lengths, keeps only http(s) URLs, and flags text that reads like an instruction to an agent. Paper text is still treated as untrusted after these steps.
- `implementation-notes.md` has the decisions, measurements and known problems in detail.

## Licence

Apache-2.0, the vendored harness included. The fixture papers in `test/fixtures/` and any bundle in `papers/` keep their own CC BY 4.0 or CC0 1.0 licences.

The harness's English word list, `harness/data/en_US.txt` under `agent/subagents/extractor/sandbox/workspace/paper_extract/`, is from SCOWL (release 2026.02.25), copyright 2000-2026 Kevin Atkinson. It is used under the permission notice in `README_en_US.txt` next to it, and `harness/data/README.md` says where it comes from.
