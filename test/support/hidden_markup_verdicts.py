"""prose_rules.hidden_markup on each text of a JSON list, for test/hidden-markup-oracle.test.ts through runPython.

Each item is [path, text]. The JSON printed on stdout lists, for each, the kinds the rule returned.
usage: hidden_markup_verdicts.py <harness dir> <cases.json>
"""
import json
import sys

sys.path.insert(0, sys.argv[1])
import prose_rules  # noqa: E402

with open(sys.argv[2], encoding="utf-8") as f:
    cases = json.load(f)
print(json.dumps([prose_rules.hidden_markup(text, path) for path, text in cases]))
