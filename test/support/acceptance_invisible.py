"""prose_rules.invisible on each text of a JSON list read from stdin, for test/acceptance-tables.test.ts through runPython.

The JSON printed on stdout lists, for each text, the invisible characters the verifier reports (U+XXXX).
usage: acceptance_invisible.py <harness dir> < texts.json
"""
import json
import sys

sys.path.insert(0, sys.argv[1])
import prose_rules  # noqa: E402

print(json.dumps([prose_rules.invisible(text) for text in json.load(sys.stdin)]))
