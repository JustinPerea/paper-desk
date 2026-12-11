"""For test/figure-output.test.ts: #47's link rules (prose_rules.scan_text with printed_tokens) over agent text.
Reads JSON on stdin, a list of {"md": <text>, "pdf": <the PDF's text>}, and prints JSON: for each, the link, email and
@handle hits scan_text finds in md when the PDF prints pdf (no own URLs, no manifest ids).
Usage: python3 -I -B figure_links.py <harness dir>
"""
import json
import sys

sys.path.insert(0, sys.argv[1])
import prose_rules  # noqa: E402

RULES = ("link", "email", "@handle")


def read(d):
    tokens = prose_rules.printed_tokens(d["pdf"])
    return [[rule, ex] for rule, ex in prose_rules.scan_text(d["md"], tokens) if rule in RULES]


print(json.dumps([read(x) for x in json.load(sys.stdin)]))
