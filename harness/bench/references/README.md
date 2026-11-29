# Coverage references

One file per saved paper, `<arxiv id>.json`, used by the coverage evals (`coverage/saved` and `coverage/papers`) and the bench's coverage judge. Each file lists the points a careful reader of the paper should learn from a record of it.

## How they were made (2026-11-28)

- Two reviewers read each paper's full arXiv HTML page independently, without seeing any record of the paper, and each listed the paper's central and supporting points.
- The two lists were merged. Each merged item was then checked against the page: its numbers and wording against the blocks it names. Items that could not be confirmed on the page, or that were evaluative readings rather than facts, were dropped or rewritten to their factual core; the `dropped` list and `notes` in each file say which and why.
- The files are copied here unchanged.

## Fields

- `items[]`: `id`, `tier` (`must` for central points, `should` for supporting ones), `kind` (claim, result, limit, caveat), `text` (the fact in one or two sentences, with exact numbers), `where` (the block ids, or `abstract`, where the page states or shows it), `basis` (`stated_by_paper`, `shown_in_tables` or `reviewer_inference`), `listed_by` (which reviewers listed it) and `evidence` (text from the page).
- `dropped[]`: items considered and left out, with the reason.
- `notes`: how the two reviews differed and how that was settled.

The judge marks every item (it is not shown the tiers) covered, partly (a key number or qualifier missing) or missing, and names the record fields that state it. Each record is judged three times in fresh sessions. In code, a covered or partly verdict whose fields are not in the record counts as missing, and each item takes the majority of its three verdicts (partly when all three differ). Must coverage and should coverage are each (covered + 0.5 x partly) / items of that tier (`harness/bench/agent/lib/coverage-grade.ts`). The only items on how a headline setting was chosen are r18 of 2611.33402 and r21 of 2611.26897, both `should`; the coverage evals report them on their own.

## In-sample paper

2611.33402 is the paper of the 2026-11-26 night, whose record's audit led to the reader and critic changes graded here. The reader's and critic's instructions were written in general terms, with nothing taken from this paper, but the audit's findings informed what the instructions ask for, so the score on 2611.33402 is in-sample.
