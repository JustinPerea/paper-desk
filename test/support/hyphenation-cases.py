"""Runs the vendored harness's line-joining rules (hyphenation.py) and accent merging (pdftext.compose_accents).

Usage: python3 -I -B hyphenation-cases.py <harness dir>, with a JSON object on stdin:
  decide:   [{token, next, counts: {joined, hyphenated, first, second}}]  the counts are the document's evidence
  url:      [[text, next line]]
  join:     [{lines, counts?}]                                           counts as {word or a-b pair: n}
  accents:  [[[char, x0, x1], ...]]                                      one span's characters, left to right
  long:     [n]                                                          a line holding a run of n letters, no space
Prints JSON with the same keys: "join"/"keep" and the reason, true/false, the joined text, the span's text, and for
long the seconds join_lines and Evidence.add_block took and whether join_lines kept every character.
Neither module needs PyMuPDF.
"""
import json, re, sys, time

sys.path.insert(0, sys.argv[1])
import hyphenation as hy
from pdftext import compose_accents

req = json.load(sys.stdin)
out = {}


def evidence(counts):
    ev = hy.Evidence()
    for k, n in counts.items():
        (ev.pairs if "-" in k else ev.words)[k.lower()] += n
    return ev


rows = []
for c in req.get("decide", []):
    tok = c["token"][:-1]
    a = re.search(rf"{hy.WORD}$", tok).group(0)
    b = re.match(hy.WORD, c["next"]).group(0)
    n = c.get("counts", {})
    ev = hy.Evidence()
    ev.words[(a + b).lower()] += n.get("joined", 0)
    ev.pairs[f"{a}-{b}".lower()] += n.get("hyphenated", 0)
    ev.words[a.lower()] += n.get("first", 0)
    ev.words[b.lower()] += n.get("second", 0)
    join, why = hy.decide(tok, a, b, ev)
    rows.append(["join" if join else "keep", why])
out["decide"] = rows
out["url"] = [hy.url_continues(t, ln) for t, ln in req.get("url", [])]
out["join"] = [hy.join_lines(c["lines"], evidence(c.get("counts", {}))) for c in req.get("join", [])]
out["accents"] = ["".join(c["c"] for c in compose_accents([{"c": ch, "bbox": (x0, 0, x1, 10)} for ch, x0, x1 in span]))
                  for span in req.get("accents", [])]
longs = []
for n in req.get("long", []):
    run = "x" * n
    t0 = time.perf_counter()
    joined = hy.join_lines([f"see {run} and", "the next line", f"a {run}"[:-1] + "-", "next"], hy.Evidence())
    hy.Evidence().add_block([f"a {run}-", f"{run} b", f"{run} c-", "d"])
    longs.append([time.perf_counter() - t0, joined == f"see {run} and the next line a {run[:-1]}next"])
out["long"] = longs
print(json.dumps(out, ensure_ascii=False))
