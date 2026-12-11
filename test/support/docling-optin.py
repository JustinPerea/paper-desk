"""Whether the PDF route asks Docling for equation LaTeX, from the vendored harness, starting nothing.

Usage: python3 -I -B docling-optin.py <harness dir>. Prints JSON, one entry per case: the (formulas, engine) that
assemble_pdf.docling_formulas returns and the calls it made to safe_exec (which, run). assemble_pdf.py is a script
that reads a paper when imported, so the function is loaded from its source on its own (ast), with stand-ins for
the environment, safe_exec (a docling "found" on PATH, never started) and the paper's work folder.
"""
import ast, json, pathlib, re, sys, tempfile, types

src = (pathlib.Path(sys.argv[1]) / "assemble_pdf.py").read_text(encoding="utf-8")
fn = next(n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name == "docling_formulas")


def case(env, on_path, cached):
    calls = []
    with tempfile.TemporaryDirectory() as d:
        W = pathlib.Path(d)
        if cached:
            (W / "docling").mkdir()
            (W / "docling/formulas.json").write_text(json.dumps({"engine": "Docling 9 (cached)", "formulas": [{"latex": "x"}]}))
        exe = types.SimpleNamespace(
            which=lambda name: calls.append(["which", name]) or ("/usr/local/bin/docling" if on_path else None),
            run=lambda *a, **k: calls.append(["run"]) or types.SimpleNamespace(returncode=1, stdout="", stderr="not run"))
        ns = {"os": types.SimpleNamespace(environ=env), "json": json, "re": re, "W": W, "src_pdf": W / "paper.pdf",
              "safe_exec": exe}
        exec(compile(ast.Module(body=[fn], type_ignores=[]), "assemble_pdf.py", "exec"), ns)
        forms, engine = ns["docling_formulas"]()
    return {"used": forms is not None, "engine": engine, "calls": calls}


print(json.dumps({
    "unset_on_path": case({}, on_path=True, cached=False),
    "unset_cached": case({}, on_path=True, cached=True),
    "off_on_path": case({"PAPER_EXTRACT_DOCLING": "off"}, on_path=True, cached=False),
    "on_missing": case({"PAPER_EXTRACT_DOCLING": "1"}, on_path=False, cached=False),
    "on_cached": case({"PAPER_EXTRACT_DOCLING": "1"}, on_path=True, cached=True),
}))
