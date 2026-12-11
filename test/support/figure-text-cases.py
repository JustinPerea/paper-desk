"""Runs the PDF route's rules for text a figure or a code listing prints (harness/assemble_pdf.py): fixed_width_block
(with font_pitch and monospaced) and code_block, and claim_figure_text, on made-up blocks, without PyMuPDF.

Usage: python3 -I -B figure-text-cases.py <harness dir>, with a JSON object on stdin:
  mono:   [[[[char, advance as a share of the font size, font], ...], ...]]   one block's lines of characters, at 10 pt
          on page 1 (line k at y 20k to 20k + 10); fixed_width_block on each block
  mono_below: [[char, advance, font], ...]                       a line page 1 prints under each of those blocks (y 200)
  mono_doc: [[char, advance, font], ...]                         a line page 2 prints, which font_pitch also reads
  fence:  [[line, ...]]                                          code_block on these lines
  crop:   [{region, claimed: [[rect, [line, ...]], ...], has_text}]   crop_with_claims: [crop, text listed beside it]
  claims: [{region, caption, prose?, objs?, clips?, words?, blocks: [{cls, rect, spans: [[text, font, size, bbox?], ...],
          lines?, caption?}]}]   one captioned figure on page 1: figure_region gives region, prose_rects gives prose
          (the line boxes of validate.py's body paragraphs), objs are the figure's pictures, graphic_clips gives clips,
          words_in reads words ([text, bbox], counted in a box when their centre is);
          each span's bbox defaults to its block's rect, each block's lines to one line per span; a block with
          caption: true is a table's caption
  prose:  [{width, size, blocks: [{bbox, lines: [{bbox, spans: [[text, size]]}]}], points: [[x, y]]}]
          prose_line_boxes on text-layer blocks, and whether each point is on one of the boxes it gives
Prints {"mono": [true | false], "fence": [text], "claims": [{"claimed": [[text, rule]], "cut": [text]}],
"prose": [[bool]]}:
for claims, the blocks the figure takes with the rule that took each, and what is left of each block that lost
spans to the figure or its caption. The functions are read from assemble_pdf.py's source (ast), as assemble_pdf.py is
a script that opens a paper when imported; figure_region, prose_rects and _text_part (which reads a layout box) are
stood in for.
"""
import ast, json, re, sys, types
from collections import Counter

sys.modules.setdefault("pymupdf", types.SimpleNamespace())
sys.path.insert(0, sys.argv[1])
import hyphenation as hy


class Point:
    def __init__(self, x, y):
        self.x, self.y = x, y


class Rect:
    """What the rules read of pymupdf.Rect."""
    def __init__(self, *a):
        a = a[0] if len(a) == 1 else a
        self.x0, self.y0, self.x1, self.y1 = (a or (0, 0, 0, 0))

    @property
    def is_empty(self):
        return self.x1 <= self.x0 or self.y1 <= self.y0

    def get_area(self):
        return 0 if self.is_empty else (self.x1 - self.x0) * (self.y1 - self.y0)

    def __and__(self, o):
        return Rect(max(self.x0, o.x0), max(self.y0, o.y0), min(self.x1, o.x1), min(self.y1, o.y1))

    def __or__(self, o):
        if self.is_empty:
            return Rect(o.x0, o.y0, o.x1, o.y1)
        return Rect(min(self.x0, o.x0), min(self.y0, o.y0), max(self.x1, o.x1), max(self.y1, o.y1))

    def __iter__(self):
        return iter((self.x0, self.y0, self.x1, self.y1))

    def __getitem__(self, i):
        return (self.x0, self.y0, self.x1, self.y1)[i]

    def __add__(self, d):
        return Rect(self.x0 + d[0], self.y0 + d[1], self.x1 + d[2], self.y1 + d[3])

    def contains(self, p):
        return self.x0 <= p.x <= self.x1 and self.y0 <= p.y <= self.y1


req = json.load(sys.stdin)
src = open(sys.argv[1] + "/assemble_pdf.py", encoding="utf-8").read()
WANT = {"join_lines", "sec_number", "_spans", "_style", "span_style", "body_style", "inside", "_centre",
        "in_prose_block", "claim_figure_text", "fixed_width_block", "font_pitch", "_pitch", "ADDRESS", "monospaced", "code_block", "SECNUM",
        "prose_line_boxes", "clip_growth", "crop_growth", "crop_with_claims",
        "NARROW_LETTERS", "WIDE_LETTERS"}
A = {"re": re, "Counter": Counter, "hyphenation": hy, "EVIDENCE": hy.Evidence(),
     "pymupdf": types.SimpleNamespace(Rect=Rect, Point=Point), "line_spans": lambda l, pno: l["spans"]}
exec(compile(ast.Module(body=[n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name in WANT
                              or isinstance(n, ast.Assign) and any(getattr(t, "id", None) in WANT
                                                                   or isinstance(t, ast.Tuple) and any(getattr(e, "id", None) in WANT for e in t.elts)
                                                                   for t in n.targets)],
                        type_ignores=[]), "assemble_pdf.py", "exec"), A)
missing = WANT - set(A)
assert not missing, f"not found in assemble_pdf.py: {sorted(missing)}"


def text_part(it, keep, cls):
    """assemble_pdf._text_part on a made-up block: the spans whose centres keep() accepts."""
    tl = [dict(l, spans=[s for s in l["spans"] if keep(A["_centre"](s["bbox"]))]) for l in it["box"].textlines]
    tl = [l for l in tl if l["spans"]]
    if not tl:
        return None
    sp = [s for l in tl for s in l["spans"]]
    r = Rect(min(s["bbox"][0] for s in sp), min(s["bbox"][1] for s in sp), max(s["bbox"][2] for s in sp), max(s["bbox"][3] for s in sp))
    return {**it, "cls": cls, "rect": r, "lines": ["".join(s["text"] for s in l["spans"]) for l in tl],
            "box": types.SimpleNamespace(textlines=tl)}


A["_text_part"] = text_part
out = {}
def printed(chars, y):
    """Characters set at 10 pt on one line, at y to y + 10, each after the one before: (char, bbox, size, font)."""
    out, x = [], 0.0
    for c, w, font in chars:
        out.append((c, (x, y, x + w * 10.0, y + 10), 10.0, font))
        x += w * 10.0
    return out


out["mono"] = []
A["doc"] = [None, None]
for block in req.get("mono", []):
    page1 = [c for k, line in enumerate(block) for c in printed(line, 20 * k)] + printed(req.get("mono_below", []), 200)
    pages = [page1, printed(req.get("mono_doc", []), 0)]
    A["page_chars"] = lambda pno, pages=pages: pages[pno]
    A["_pitch"] = None           # font_pitch measures each made-up document afresh
    tl = [{"bbox": (0, 20 * k, sum(w for _, w, _ in line) * 10.0, 20 * k + 10), "spans": []} for k, line in enumerate(block)]
    out["mono"].append(A["fixed_width_block"]({"page": 1, "box": types.SimpleNamespace(textlines=tl)}))
out["fence"] = [A["code_block"](lines) for lines in req.get("fence", [])]
out["crop"] = []
for c in req.get("crop", []):
    r, beside = A["crop_with_claims"](Rect(c["region"]), [{"rect": Rect(x), "lines": l} for x, l in c["claimed"]], c["has_text"])
    out["crop"].append([[r.x0, r.y0, r.x1, r.y1], beside])
claims = []
for case in req.get("claims", []):
    blocks = []
    for b in case["blocks"]:
        r = b["rect"]
        lines = [{"spans": [{"text": t, "font": f, "size": z, "bbox": tuple(bb[0] if bb else r)}]} for t, f, z, *bb in b["spans"]]
        blocks.append({"cls": b["cls"], "page": 1, "rect": Rect(r), "lines": b.get("lines", [s[0] for s in b["spans"]]),
                       "box": types.SimpleNamespace(textlines=lines), **({"caption": True, "kind": "table"} if b.get("caption") else {})})
    objs = [{"cls": "picture", "page": 1, "rect": Rect(r), "lines": [], "owned": True,
             "box": types.SimpleNamespace(textlines=[])} for r in case.get("objs", [])]
    cap = {"cls": "caption", "page": 1, "rect": Rect(case["caption"]), "lines": ["Figure 1. A figure."],
           "caption": True, "kind": "figure", "objs": objs, "box": types.SimpleNamespace(textlines=[])}
    items = blocks + objs + [cap]
    A["graphic_clips"] = lambda pno, cs=case.get("clips", []): [Rect(c) for c in cs]
    # the page's printed words, each counted inside a box when its centre is
    A["words_in"] = lambda pno, r, ws=case.get("words", []): Counter(
        t for t, bb in ws if r.contains(Point((bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2)))
    A["figure_region"] = lambda c, objs, r=case["region"]: Rect(r)
    A["prose_rects"] = lambda pno, rs=case.get("prose", []): [Rect(x) for x in rs]
    log = A["claim_figure_text"](items)
    claims.append({"claimed": [[A["join_lines"](b["lines"]), why] for _, b, why in log if why != "cut"],
                   "cut": [A["join_lines"](b["lines"]) for _, b, why in log if why == "cut"]})
out["claims"] = claims
out["prose"] = []
for case in req.get("prose", []):
    blocks = [{"type": 0, "bbox": b["bbox"], "lines": [{"bbox": l["bbox"], "spans": [{"text": t, "size": z} for t, z in l["spans"]]}
                                                      for l in b["lines"]]} for b in case["blocks"]]
    boxes = A["prose_line_boxes"](blocks, case["width"], case["size"])
    out["prose"].append([any(r.contains(Point(x, y)) for r in boxes) for x, y in case["points"]])
print(json.dumps(out, ensure_ascii=False))
