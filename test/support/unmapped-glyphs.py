"""Glyphs the PDF gives no character, shown as ⍰: what the glyph check accepts there, from the vendored harness.

Usage: python3 -I -B unmapped-glyphs.py <harness dir>. Prints JSON:
  check        meaning.glyph_check of renderings of a display printing ⍰_i x_i (one unmapped glyph): [ok, missing, extra]
  agent_block  meaning.check_equations on agent blocks for that display: (report line, failed)
  vote         meaning.vote_fits, the engine glyph vote's own test, on the same renderings
  flow         where assemble_pdf.py uses the vote: the statements that read glyph_votes, and what the block that
               turns votes into readings writes
"""
import ast, json, pathlib, sys, tempfile, types

harness = pathlib.Path(sys.argv[1])
sys.modules["pymupdf"] = types.SimpleNamespace()     # meaning imports it; nothing here reads a PDF
sys.path.insert(0, str(harness))
import meaning, texmath  # noqa: E402

# what equation_block records for a display printing ⍰_i x_i (2611.34798 prints its sums this way): the glyph string,
# the same without ⍰ (glyphs_checked), and the count of ⍰
GLYPHS, CHECKED, UNMAPPED = "⍰ i x i", "i x i", 1
renderings = {
    "rebuild": "⍰_{i} x_i",                                      # what the writer's rebuild prints
    "agent_sum": "∑_{i} x_i",                                    # an agent block writing ∑ where ⍰ is printed
    "proposal_sum": texmath.tex_to_text(r"\sum_{i} x_i"),       # an engine proposal, as the check reads it
    "dropped": "_{i} x_i",                                       # a rendering that leaves the glyph out
    "doubled": "⍰⍰_{i} x_i",
}
out = {"check": {k: list(meaning.glyph_check(r, CHECKED, (), UNMAPPED)) for k, r in renderings.items()},
       # a harness from before the vote had its own test has no vote_fits: None, so the test fails on its output
       "vote": {k: meaning.vote_fits(r, CHECKED, (), UNMAPPED) if hasattr(meaning, "vote_fits") else None
                for k, r in renderings.items()},
       "no_unmapped": list(meaning.glyph_check("∑_{i} x_i", "∑ i x i"))}

with tempfile.TemporaryDirectory() as d:
    P = pathlib.Path(d)
    (P / "agent/equations").mkdir(parents=True)
    man = {"equations": []}
    for k in ("rebuild", "agent_sum", "dropped"):
        (P / f"agent/equations/eq_{k}.md").write_text(f"```text\n{renderings[k]}\n```\n", encoding="utf-8")
        man["equations"].append({"id": f"eq_{k}", "number": None, "numbers": [], "glyphs": GLYPHS, "latex": None,
                                 "glyphs_checked": CHECKED, "glyphs_unmapped": UNMAPPED})
    rep, fails = meaning.check_equations(P, P, man)
    out["agent_block"] = {e["id"]: [next(l for l in rep if e["id"] in l), f"equation {e['id']} meaning" in fails]
                          for e in man["equations"]}

# the vote's data flow in assemble_pdf.py
tree = ast.parse((harness / "assemble_pdf.py").read_text(encoding="utf-8"))
parents = {}
for node in ast.walk(tree):
    for ch in ast.iter_child_nodes(node):
        parents[ch] = node


def enclosing(node, pred):
    while node in parents:
        node = parents[node]
        if pred(node):
            return node
    return None


def calls(node, name):
    return [n for n in ast.walk(node) if isinstance(n, ast.Call) and
            (getattr(n.func, "id", None) == name or getattr(n.func, "attr", None) == name)]


votes = {"glyph_votes", "glyph_vote_eqs"}
vote_ifs = [n for n in ast.walk(tree) if isinstance(n, ast.If) and calls(n.test, "vote_fits")]
labels_block = next(n for n in tree.body if isinstance(n, ast.If) and getattr(n.test, "id", None) == "un_glyphs")
where = []
for n in ast.walk(tree):
    if isinstance(n, ast.Name) and n.id in votes:
        if any(enclosing(n, lambda p, v=v: p is v) for v in vote_ifs):
            where.append("vote")
        elif enclosing(n, lambda p: p is labels_block):
            where.append("labels")
        elif isinstance(parents[n], ast.Tuple) and isinstance(parents[parents[n]], ast.Assign) \
                and parents[parents[n]] in tree.body:
            where.append("initialised")
        else:
            where.append(f"line {n.lineno}")
writes = sorted({ast.unparse(c.func.value) for c in calls(labels_block, "write_text")})
stores = sorted({ast.unparse(t.value) for n in ast.walk(labels_block) if isinstance(n, (ast.Assign, ast.AugAssign))
                 for t in (n.targets if isinstance(n, ast.Assign) else [n.target]) for t in
                 (t.elts if isinstance(t, ast.Tuple) else [t]) if isinstance(t, ast.Subscript)})
out["flow"] = {"vote_fits_calls": len(calls(tree, "vote_fits")), "glyph_votes_uses": sorted(set(where)),
               "labels_block_writes": writes, "labels_block_stores_into": stores}
print(json.dumps(out, ensure_ascii=False))
