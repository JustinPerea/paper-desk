"""md_escape for test/md-escape.test.ts through runPython: escape each case, scan each document with prose_rules'
raw-text scans, or time escape on hostile shapes.

usage: md_escape_run.py <harness dir> escape <cases.json>   each case [text, line_start, before]: prints the outputs
       md_escape_run.py <harness dir> scan <docs.json>      prints, for each document, what the scans find in it
       md_escape_run.py <harness dir> time <shapes.json>    each shape [unit, line_start, before, head?, tail?]:
                                                            prints, for each, escape's time on head + 4n repeats +
                                                            tail over its time on head + n repeats + tail
"""
import json
import sys
import time

sys.path.insert(0, sys.argv[1])
import md_escape  # noqa: E402
import prose_rules  # noqa: E402


def scans(doc):
    """What prose_rules finds in doc read as written: comments, processing instructions, declarations and CDATA
    sections, their openers left unclosed, tag starts and HTML first on a line (backslash-escaped < read as
    prose_rules._raw reads it), and paper_hidden_html where prose_rules has it."""
    found = ["comment"] * len(prose_rules._COMMENT.findall(doc))
    found += [kind for _, _, kind in prose_rules.raw_other(doc)]
    found += ["opener " + m.group(0) for m in prose_rules._RAW_OPEN.finditer(doc)]
    raw = prose_rules._raw(doc)
    found += ["tag " + name for name, _ in prose_rules.tag_starts(raw)]
    found += ["HTML first on a line"] * len(prose_rules.line_starts(raw))
    if hasattr(prose_rules, "paper_hidden_html"):
        found += prose_rules.paper_hidden_html(doc, [])
    return found


def ratio(unit, line_start, before, head="", tail="", n=2000):
    def best(k):
        text, out = head + unit * k + tail, []
        for _ in range(5):
            t = time.perf_counter()
            md_escape.escape(text, line_start, before)
            out.append(time.perf_counter() - t)
        return min(out)
    return best(4 * n) / max(best(n), 1e-6)


with open(sys.argv[3], encoding="utf-8") as f:
    items = json.load(f)
mode = sys.argv[2]
if mode == "escape":
    print(json.dumps([md_escape.escape(t, ls, b) for t, ls, b in items]))
elif mode == "scan":
    print(json.dumps([scans(d) for d in items]))
elif mode == "time":
    print(json.dumps([ratio(*shape) for shape in items]))
else:
    sys.exit(f"unknown mode {mode}")
