"""For test/figure-output.test.ts: #47's numbers rule (prose_rules.numbers and witnessed) over agent text.
Reads JSON on stdin, {"md": <text>, "pdf": <the PDF's text>, "vals": [<measured values>]} or a list of those, and
prints JSON: for each, every number the rule reads in md, with where the PDF text or the values witness it from (null
when nothing does). Usage: python3 figure_numbers.py <harness dir>
"""
import json
import sys

sys.path.insert(0, sys.argv[1])
import prose_rules  # noqa: E402


def read(d):
    pdf = prose_rules._prep(d["pdf"])
    paper, words = prose_rules.paper_numbers(pdf), prose_rules.words(pdf)
    vals = d.get("vals", [])
    return [{"text": n.text, "canon": n.canon, "witnessed": prose_rules.witnessed(n, paper, vals, pdf, words)}
            for n in prose_rules.numbers(d["md"])]


d = json.load(sys.stdin)
print(json.dumps([read(x) for x in d] if isinstance(d, list) else read(d)))
