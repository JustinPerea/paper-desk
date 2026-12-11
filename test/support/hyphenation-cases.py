"""Runs the vendored harness's line-joining rules (hyphenation.py), accent merging (pdftext.compose_accents) and the
places assemble_pdf.py joins and normalises text.

Usage: python3 -I -B hyphenation-cases.py <harness dir>, with a JSON object on stdin:
  decide:   [{token, next, counts: {joined, hyphenated, first, second}}]  the counts are the document's evidence
  url:      [[text, next line, counts?]]
  join:     [{lines, counts?}]                                           counts as {word or a-b pair: n}
  accents:  [[[char, x0, x1], ...]]                                      one span's characters, left to right
  long:     [n]                                                          a line holding a run of n letters, no space
  carry:    [{para, text, counts?}]   assemble_pdf.carry_on: a paragraph broken by a column or page change
  refs:     [{refs, numbered, counts?}]   assemble_pdf.join_split_refs; a ref is its text or {text, geo}
  footnote: [text]                        whether assemble_pdf.FOOTNOTE_START reads it as a footnote's start
  refline:  [entry]                       assemble_pdf.reference_line, and the bibliography entries it records (keyed)
  fnentry:  [[text, x, [edge, ...]]]       assemble_pdf.footnote_entry
  headless: [[paper.md line, ...]]         assemble_pdf.headless_references: the lines after it, and how many keys it recorded
  fold:     [text]                                                       assemble_pdf.fold_accents
  clip:     [[[char, x0, x1], ...]]   assemble_pdf.clip_lines on a page whose text layer is one line of these
  box:      [[span text, ...]]        assemble_pdf.box_lines on a layout box with one line of these spans
Prints JSON with the same keys: "join"/"keep" and the reason, true/false, the joined text, the span's text, for long
the fastest of three runs' seconds (join_lines and Evidence.add_block on that line, and join_lines on a URL ending in
the run and a digit) and whether join_lines kept every character, carry_on's text or null, and each function's result.
The assemble_pdf.py functions are read from its source (ast), as assemble_pdf.py is a script that opens a paper when
imported; the layout model's helpers box_lines calls are stood in for by ones that pass the text through.
None of it needs PyMuPDF.
"""
import ast, json, re, sys, time, types, unicodedata

sys.modules.setdefault("pymupdf", types.SimpleNamespace())
sys.path.insert(0, sys.argv[1])
import hyphenation as hy
import pdftext
from pdftext import compose_accents
from eqlayout import cmex_text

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
out["url"] = [hy.url_continues(c[0], c[1], evidence(c[2] if len(c) > 2 else {})) for c in req.get("url", [])]
out["join"] = [hy.join_lines(c["lines"], evidence(c.get("counts", {}))) for c in req.get("join", [])]
out["accents"] = ["".join(c["c"] for c in compose_accents([{"c": ch, "bbox": (x0, 0, x1, 10)} for ch, x0, x1 in span]))
                  for span in req.get("accents", [])]
longs = []
for n in req.get("long", []):
    run = "x" * n
    best = None
    for _ in range(3):
        t0 = time.perf_counter()
        joined = hy.join_lines([f"see {run} and", "the next line", f"a {run}"[:-1] + "-", "next"], hy.Evidence())
        hy.Evidence().add_block([f"a {run}-", f"{run} b", f"{run} c-", "d"])
        url = hy.join_lines([f"see https://{run}/{run}1", "next"], hy.Evidence())
        dt = time.perf_counter() - t0
        best = dt if best is None else min(best, dt)
    longs.append([best, joined == f"see {run} and the next line a {run[:-1]}next"
                  and url == f"see https://{run}/{run}1 next"])
out["long"] = longs

# the functions of assemble_pdf.py these cases run, and what they call
src = open(sys.argv[1] + "/assemble_pdf.py", encoding="utf-8").read()
WANT = {"join_lines", "carry_on", "join_split_refs", "fold_accents", "clean_text", "clip_lines", "box_lines",
        "hanging_indents", "_ref_columns", "ref_side", "REF_LABEL", "REF_NUMBER", "FOOTNOTE_START", "reference_line",
        "borrowed_indents", "AUTHOR_START", "footnote_entry", "APPENDIX", "YEAR", "reference_shape", "headless_references",
        "numbered_list_order"}
A = {"re": re, "unicodedata": unicodedata, "hyphenation": hy, "ACCENTS": pdftext.ACCENTS,
     "text_dict": pdftext.text_dict, "cmex_text": cmex_text, "EVIDENCE": hy.Evidence(),
     "line_spans": lambda l, pno: l["spans"], "span_text": lambda s, pno, k, sp: s["text"],
     "merge_scripts": lambda t: t, "radical_groups": lambda t, lbox, pno: t}
exec(compile(ast.Module(body=[n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name in WANT
                              or isinstance(n, ast.Assign) and any(getattr(t, "id", None) in WANT for t in n.targets)],
                        type_ignores=[]), "assemble_pdf.py", "exec"), A)


class Page:
    """The one call clip_lines makes, through pdftext.text_dict: get_text("rawdict", clip=…)."""
    def __init__(self, chars):
        self.chars = chars

    def get_text(self, kind, clip=None):
        assert kind == "rawdict"
        span = {"font": "CMR10", "size": 10.0, "flags": 0,
                "chars": [{"c": c, "bbox": (x0, 0, x1, 10), "origin": (x0, 8)} for c, x0, x1 in self.chars]}
        return {"blocks": [{"type": 0, "lines": [{"spans": [span], "bbox": (0, 0, 200, 10)}]}]}


carry = []
for c in req.get("carry", []):
    A["EVIDENCE"] = evidence(c.get("counts", {}))
    carry.append(A["carry_on"](c["para"], c["text"]))
out["carry"] = carry
refs = []
for c in req.get("refs", []):
    A["EVIDENCE"] = evidence(c.get("counts", {}))
    refs.append(A["join_split_refs"](c["refs"], c["numbered"]))
out["refs"] = refs
out["footnote"] = [bool(A["FOOTNOTE_START"].match(t)) for t in req.get("footnote", [])]
out["fnentry"] = [A["footnote_entry"](t, x, edges) for t, x, edges in req.get("fnentry", [])]
out["headless"] = []
for lines in req.get("headless", []):
    _k = []
    A["headless_references"](lines, _k)
    out["headless"].append({"out": lines, "keyed": len(_k)})
_keyed = []
out["refline"] = [A["reference_line"](t, _keyed) for t in req.get("refline", [])]
out["keyed"] = _keyed
out["fold"] = [A["fold_accents"](t) for t in req.get("fold", [])]
out["clip"] = [A["clip_lines"](Page(chars), None) for chars in req.get("clip", [])]
out["box"] = [A["box_lines"](types.SimpleNamespace(boxclass="text", textlines=[{"bbox": (0, 0, 200, 10), "spans": [
    {"text": s, "bbox": (20 * k, 0, 20 * k + 18, 10), "size": 10.0} for k, s in enumerate(spans)]}]), 0)
    for spans in req.get("box", [])]
print(json.dumps(out, ensure_ascii=False))
