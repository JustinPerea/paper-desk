"""For test/figure-output.test.ts: #47's numbers rule (prose_rules.numbers and witnessed) over a rendered figure file.
Reads JSON {"md": <figure file>, "pdf": <the PDF's text>} on stdin and prints JSON: each number the rule reads in the
file, with where the PDF text witnesses it from (null when it doesn't). Usage: python3 figure_numbers.py <harness dir>
"""
import json
import sys

sys.path.insert(0, sys.argv[1])
import prose_rules  # noqa: E402

d = json.load(sys.stdin)
pdf = prose_rules._prep(d["pdf"])
paper, words = prose_rules.paper_numbers(pdf), prose_rules.words(pdf)
print(json.dumps([{"text": n.text, "canon": n.canon, "witnessed": prose_rules.witnessed(n, paper, [], pdf, words)}
                  for n in prose_rules.numbers(d["md"])]))
