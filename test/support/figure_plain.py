"""For test/figure-output.test.ts: does #47's plain view (prose_rules._plain) of each text hold an HTML comment marker?
Reads a JSON list of texts on stdin and prints a JSON list of booleans. Usage: python3 -I -B figure_plain.py <harness dir>
"""
import json
import re
import sys

sys.path.insert(0, sys.argv[1])
import prose_rules  # noqa: E402

print(json.dumps([bool(re.search(r"<!--|--!?>", prose_rules._plain(t))) for t in json.load(sys.stdin)]))
