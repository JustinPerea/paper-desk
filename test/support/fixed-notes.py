"""The note the PDF route writes under a display, and which lines validate.py excuses as that note.

Usage: python3 -I -B fixed-notes.py <harness dir>. Draws a one-page paper with a section heading, a paragraph and a
numbered display (x = a + b), runs assemble_pdf.py and validate.py on it as the harness runs them, then writes each
form of the note below into out/paper.md and paper.slim.md in place of the one assemble_pdf wrote and runs validate.py
again (out/equations holds eq1.png, which assemble_pdf wrote, and copies of it under each other name a form uses, except
eq7.png; eq2.png is a folder, eq3.png a link to a copy outside out/ and eq4.png a link to eq1.png). Then, with the note as written, it runs
validate.py with out/equations a link to a folder in out/ holding the same files, and with out/equations
unreadable (skipped as root, who can read it anyway). Prints
JSON: the notes assemble_pdf wrote, fixed_notes' notes for eq1, and per form the verdict's failures and the paper.md
lines the report counts as inserted text. The scripts are started without -I, so that they import their siblings and
stay offline (test/support/offline-python).
"""
import json, os, pathlib, re, subprocess, sys, tempfile

H = pathlib.Path(sys.argv[1]).resolve()
sys.path.insert(0, str(H))
import pymupdf  # noqa: E402
import fixed_notes  # noqa: E402

PARA = ("Widgets are counted by the sorter and each count is kept for the night report. The sorter runs every hour "
        "and writes one line per bin, so a missing bin shows up at once. We define the total as follows.")


def paper(p):
    (p / "raw").mkdir(parents=True)
    doc = pymupdf.open()
    pg = doc.new_page(width=612, height=792)
    pg.insert_text((200, 80), "Counting Widgets", fontsize=18, fontname="tibo")
    pg.insert_text((260, 105), "A. Person", fontsize=11, fontname="tiro")
    pg.insert_text((72, 150), "1  Introduction", fontsize=12, fontname="tibo")
    pg.insert_textbox(pymupdf.Rect(72, 160, 540, 230), PARA, fontsize=10, fontname="tiro")
    pg.insert_text((250, 250), "x = a + b", fontsize=11, fontname="tiit")
    pg.insert_text((520, 250), "(1)", fontsize=10, fontname="tiro")
    pg.insert_textbox(pymupdf.Rect(72, 268, 540, 360), "where a and b are the two bins. " + PARA, fontsize=10,
                      fontname="tiro")
    doc.save(p / "raw/paper.pdf")
    (p / "raw/metadata.json").write_text(json.dumps({"id": "test", "title": "Counting Widgets",
                                                     "authors": ["A. Person"], "abstract": ""}))


# the PDF route, as cli.py tells each stage: validate.py takes the route only from its environment
ROUTE_ENV = {**os.environ, "PAPER_ROUTE": "pdf", "PAPER_ROUTE_REASON": "route_forced_pdf"}


def harness(script, p):
    r = subprocess.run([sys.executable, "-B", str(H / script), str(p)], cwd=H, capture_output=True, text=True,
                       env=ROUTE_ENV)
    return r.returncode, r.stdout + r.stderr


def verdict(p):
    report = (p / "out/validation_report.md").read_text(encoding="utf-8")
    head = report.split("\n")
    # the report's head: the verdict on line 3, and on a FAIL the failure names on line 8
    assert head[2] in ("**Verdict: PASS**", "**Verdict: FAIL**"), head[:8]
    assert head[2] == "**Verdict: PASS**" or head[7].startswith("Failures: "), head[:8]
    failures = head[7][len("Failures: "):] if head[2] == "**Verdict: FAIL**" else ""
    return {"failures": [f for f in failures.split(", ") if f],
            "inserted lines": sorted({int(m) for m in re.findall(r"^  - L(\d+): `", report, re.M)})}


EQ1 = "equations/eq1.png"
DOCLING = "Docling 2.0 (formula enrichment model)"
FORMS = {
    "layout": fixed_notes.equation_note(fixed_notes.PLACED, EQ1),
    "text-layer order": fixed_notes.equation_note(fixed_notes.TEXT_LAYER, EQ1),
    "another display's crop": fixed_notes.equation_note(fixed_notes.PLACED, "equations/eq12.png"),
    "a crop not in the bundle": fixed_notes.equation_note(fixed_notes.PLACED, "equations/eq7.png"),
    "a five-digit display number": fixed_notes.equation_note(fixed_notes.PLACED, "equations/eq10001.png"),
    "a word changed": fixed_notes.equation_note(fixed_notes.PLACED, EQ1).replace("inferred", "measured"),
    "a sentence after it": fixed_notes.equation_note(fixed_notes.PLACED, EQ1) + " Checked by hand against the source.",
    "a sentence before it": "Checked by hand against the source. " + fixed_notes.equation_note(fixed_notes.PLACED, EQ1),
    "words in the crop": fixed_notes.equation_note(fixed_notes.PLACED, "equations/eq1-checked-by-the-authors.png"),
    "a folder named as the crop": fixed_notes.equation_note(fixed_notes.PLACED, "equations/eq2.png"),
    "a link to a crop outside out": fixed_notes.equation_note(fixed_notes.PLACED, "equations/eq3.png"),
    "a link to a crop in out": fixed_notes.equation_note(fixed_notes.PLACED, "equations/eq4.png"),
    "Arabic-Indic digits": fixed_notes.equation_note(fixed_notes.PLACED, "equations/eq\u0661\u0662.png"),
    "Docling's mismatch note": (f"*Automatic rendering: {fixed_notes.PLACED}. Not engine LaTeX: the LaTeX proposed by "
                                f"{DOCLING} did not match the PDF glyphs (missing {{}}, extra {{\"y\": 1}}). "
                                f"Crop: `{EQ1}`.*"),
}

out = {"notes": {k: fixed_notes.equation_note(v, EQ1) for k, v in
                 (("layout", fixed_notes.PLACED), ("text-layer order", fixed_notes.TEXT_LAYER))}}
with tempfile.TemporaryDirectory() as tmp:
    p = pathlib.Path(tmp) / "paper"
    paper(p)
    out["assemble_pdf"], log = harness("assemble_pdf.py", p)
    md = (p / "out/paper.md").read_text(encoding="utf-8")
    png = (p / "out/equations/eq1.png").read_bytes()
    for n in ("12", "10001", "1-checked-by-the-authors", "\u0661\u0662"):  # the crop exists: only the line is tested
        (p / f"out/equations/eq{n}.png").write_bytes(png)
    (p / "out/equations/eq2.png").mkdir()
    (p / "outside.png").write_bytes(png)
    (p / "out/equations/eq3.png").symlink_to(p / "outside.png")
    (p / "out/equations/eq4.png").symlink_to("eq1.png")
    slim = (p / "out/paper.slim.md").read_text(encoding="utf-8")
    written = [l for l in md.splitlines() if "Automatic rendering" in l]
    out["written"] = written
    out["validate"], _ = harness("validate.py", p)
    out["as written"] = {**verdict(p), "note line": md.splitlines().index(written[0]) + 1 if written else None}
    for name, line in FORMS.items():
        (p / "out/paper.md").write_text(md.replace(written[0], line, 1), encoding="utf-8")
        (p / "out/paper.slim.md").write_text(slim.replace(written[0], line, 1), encoding="utf-8")
        harness("validate.py", p)
        out[name] = verdict(p)
    (p / "out/paper.md").write_text(md, encoding="utf-8")
    (p / "out/paper.slim.md").write_text(slim, encoding="utf-8")
    (p / "out/equations").rename(p / "out/eqs")       # the crop's real path is in out/; the link alone must fail it
    (p / "out/equations").symlink_to(p / "out/eqs", target_is_directory=True)
    out["a linked equations folder"] = {"validate": harness("validate.py", p)[0], **verdict(p)}
    (p / "out/equations").unlink()
    (p / "out/eqs").rename(p / "out/equations")
    if os.geteuid() != 0:
        (p / "out/validation_report.md").unlink()
        (p / "out/equations").chmod(0)
        try:
            out["an unreadable equations folder"] = {"validate": harness("validate.py", p)[0], **verdict(p)}
        finally:
            (p / "out/equations").chmod(0o755)
print(json.dumps(out, ensure_ascii=False, indent=1))
