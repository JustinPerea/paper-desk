"""For test/figure-output.test.ts: #47's words() (the lowered words with a digit in them) of each text, as the numbers
rule reads the PDF's words. Reads a JSON list of texts on stdin and prints a JSON list of sorted word lists.
Usage: python3 -I -B figure_words.py <harness dir>
"""
import json
import sys

sys.path.insert(0, sys.argv[1])
import prose_rules  # noqa: E402

print(json.dumps([sorted(prose_rules.words(prose_rules._prep(t))) for t in json.load(sys.stdin)]))
