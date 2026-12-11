"""Runs the vendored harness's caption pairing (harness/pairing.py) on recorded layout items, without PyMuPDF.

Usage: python3 -I -B caption-pairing.py <harness dir> <fixture json>. The fixture is {"papers": {<id>: {"items": [...],
"drawings": {<page>: [[x0, y0, x1, y1], ...]}, "front": [...]}}}; each item is a record from the harness's
work/layout_items.json (k, page, cls, bbox, first_line, n_lines), with the pairing fields left out. The caption regex
is read from assemble_pdf.py, so the test pairs with the pattern the harness uses. Prints JSON per paper: each
caption's label with the k of the blocks it owns, the blocks left unowned, the front lines that stay in the author
block, and the captions left there because their lines were not found in it ("front_skipped"). A paper's optional
"front_lines" stands for the author block's lines when they are not its blocks' own. The fixture's optional "grow"
list holds synthetic cases for pairing.grow_to_frames ({"name", "region", "cap", "drawings", "page_width"}); the
result is printed under "grow" as each case's box. Its optional "cuts" list holds synthetic cases for
pairing.table_cuts ({"name", "table", "captions", "rows", optional "words"}), printed under "cuts". A paper's optional
"table_rows" ({k: [[y0, y1] or null, ...]}) holds a table block's grid rows, and "word_y" ({k: [y, ...]}) the heights
of the words inside it (each stood in for by a 2 pt word at the block's middle x) or "words" ({k: [[x0, y0, x1, y1],
...]}) their boxes, so pairing.cut_tables can cut that block before pairing; its parts are numbered "k.0", "k.1".
The optional "wraps" holds cases for pairing.wrap_table: a recorded "base" ({"block", "label", "words", "rules"}), a
"synthetic" one of the same form, and "cases", each starting from the base it names ("base": "synthetic", else the
recorded one) and replacing some of those fields or adding "extra_words" or "stops". "grids" holds regions ({name:
{"region"}}) for pairing.grid_cells on the base's words. Both are printed under the same keys. "part_tables" holds
cases for pairing.table_rows and pairing.part_table ({"name", "table", "cut", "bbox"}), printed under the same key as
{"rows", "part"}. "wrap_tables" holds cases for pairing.wrap_tables, each starting from a "wraps" base like a "wraps"
case, or from the "wraps" case it names ("from"), with "labels" and an optional "most"; printed under the same key as
{"tables", "parts"}, where "parts" gives pairing.wrap_part for the centre of each of the case's words, in order.
"""
import ast, json, re, sys


class Rect:
    def __init__(self, x0, y0, x1, y1):
        self.x0, self.y0, self.x1, self.y1 = x0, y0, x1, y1

    @property
    def width(self):
        return self.x1 - self.x0

    @property
    def height(self):
        return self.y1 - self.y0


sys.path.insert(0, sys.argv[1])
import pairing  # noqa: E402

src = open(sys.argv[1] + "/assemble_pdf.py", encoding="utf-8").read()
# the pattern is one string literal (adjacent literals joined) in a re.compile call: read it with ast, not eval
_call = next(n.value for n in ast.parse(src).body if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "CAPTION")
CAPTION = re.compile(ast.literal_eval(_call.args[0]))


def item(r):
    lines = [r["first_line"]] + ["…"] * (r["n_lines"] - 1) if r["n_lines"] else []
    return {"k": r["k"], "page": r["page"], "cls": r["cls"], "rect": Rect(*r["bbox"]), "lines": lines}


fixture = json.load(open(sys.argv[2], encoding="utf-8"))
out = {}
out["grow"] = {g["name"]: [round(v, 1) for v in pairing.grow_to_frames(
    tuple(g["region"]), Rect(*g["cap"]), [Rect(*b) for b in g["drawings"]], g.get("page_width", 612))]
    for g in fixture.get("grow") or []}
out["cuts"] = {c["name"]: pairing.table_cuts(tuple(c["table"]), [tuple(x) for x in c["captions"]],
                                             [tuple(r) if r else None for r in c["rows"]],
                                             [tuple(w) for w in c.get("words") or []])
               for c in fixture.get("cuts") or []}
out["part_tables"] = {c["name"]: {"rows": pairing.table_rows(c["table"]),
                                  "part": pairing.part_table(c["table"], [tuple(x) for x in c["cut"]], c["bbox"])}
                      for c in fixture.get("part_tables") or []}
if fixture.get("wraps"):
    base = fixture["wraps"]["base"]
    out["wraps"] = {}
    for n, c in fixture["wraps"]["cases"].items():
        c = {**fixture["wraps"][c.get("base", "base")], **c}
        out["wraps"][n] = pairing.wrap_table(tuple(c["block"]), tuple(c["label"]),
                                             [tuple(w) for w in c["words"] + c.get("extra_words", [])],
                                             [tuple(r) for r in c["rules"]], [tuple(x) for x in c.get("stops", [])])
    out["wrap_tables"] = {}
    for n, c in (fixture.get("wrap_tables") or {}).items():
        c = {**fixture["wraps"]["cases"][c["from"]], **c} if "from" in c else c
        c = {**fixture["wraps"][c.get("base", "base")], **c}
        ws = [tuple(w) for w in c["words"] + c.get("extra_words", [])]
        tables = pairing.wrap_tables(tuple(c["block"]), [tuple(x) for x in c["labels"]], ws,
                                     [tuple(r) for r in c["rules"]], c.get("most", pairing.MAX_WRAP_TABLES))
        centres = [((w[0] + w[2]) / 2, (w[1] + w[3]) / 2) for w in ws]
        out["wrap_tables"][n] = {"tables": tables, "parts": [pairing.wrap_part(tables, c) for c in centres]}
    out["grids"] = {n: [[[round(v, 1) for v in cell] for cell in row]
                        for row in pairing.grid_cells(tuple(c["region"]), [tuple(w) for w in base["words"]])]
                    for n, c in (fixture.get("grids") or {}).items()}
for pid, paper in fixture["papers"].items():
    items = [item(r) for r in paper["items"]]
    drawings = {int(p): [Rect(*b) for b in bs] for p, bs in (paper.get("drawings") or {}).items()}
    width = paper.get("page_width", 612)
    front = [dict(item(r), lines=r["lines"]) for r in paper.get("front") or []]
    front_lines = paper.get("front_lines") or [l for b in front for l in b["lines"]]
    # in the order assemble_pdf.py runs them
    skipped = []
    items = pairing.recover_front_captions(items, front, front_lines, CAPTION, skipped=skipped)
    rows, wy, wb = paper.get("table_rows") or {}, paper.get("word_y") or {}, paper.get("words") or {}

    def words_of(it):
        if str(it["k"]) in wb:
            return [tuple(w) for w in wb[str(it["k"])]]
        x = (it["rect"].x0 + it["rect"].x1) / 2
        return [(x - 1, y - 1, x + 1, y + 1) for y in wy.get(str(it["k"]), [])]

    items = pairing.cut_tables(
        items, CAPTION,
        lambda it: [tuple(r) if r else None for r in rows[str(it["k"])]] if str(it["k"]) in rows else None,
        words_of)
    n = {}
    for it in items:
        if "cut" in it:
            n[it["k"]] = n.get(it["k"], -1) + 1
            it["k"] = f'{it["k"]}.{n[it["k"]]}'
            it["cut_rows"] = [[i, round(a, 1), round(b, 1)] for i, a, b in it["cut"]]
    pairing.pair(items, CAPTION, drawn=lambda page: (drawings.get(page, []), width))
    out[pid] = {
        "captions": {it["caption"].group("label").strip(): [o["k"] for o in it.get("objs") or []]
                     for it in items if it.get("caption")},
        "legends": {it["caption"].group("label").strip(): [o["k"] for o in it["legends"]]
                    for it in items if it.get("legends")},
        "unowned": [it["k"] for it in items if it["cls"] in ("picture", "table") and not it.get("owned")],
        "owned": sorted((it["k"] for it in items if it.get("owned")), key=float),       # a cut part's k is "113.0"
        "front": front_lines,
        "cut": {it["k"]: it["cut_rows"] for it in items if "cut" in it},
        "front_skipped": [b["first_line"] for b in skipped],
    }
print(json.dumps(out, ensure_ascii=False, indent=1))
