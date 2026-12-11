"""For test/figure-output.test.ts: does #47's plain view (prose_rules._plain) of each text hold an HTML comment marker?
Reads a JSON list of texts on stdin and prints a JSON list of booleans. Given {"texts": [...]} instead, prints
{"marked": [...], "deep": [...], "names": [...], "passes": n}: the same booleans, whether each text's references are
nested past the passes the rules read (prose_rules.decoded), the HTML5 reference names html.unescape knows, and
prose_rules.DECODE_PASSES. Usage: python3 -I -B figure_plain.py <harness dir>
"""
import json
import re
import sys
from html.entities import html5

sys.path.insert(0, sys.argv[1])
import prose_rules  # noqa: E402


def marked(t):
    return bool(re.search(r"<!--|--!?>", prose_rules._plain(t)))


inp = json.load(sys.stdin)
if isinstance(inp, list):
    print(json.dumps([marked(t) for t in inp]))
else:
    print(json.dumps({"marked": [marked(t) for t in inp["texts"]], "deep": [prose_rules.decoded(t)[2] for t in inp["texts"]],
                      "names": sorted(html5), "passes": prose_rules.DECODE_PASSES}))
