"""How the vendored harness's PDF readers measure glyph boxes.

Usage: python3 -I -B pdf-geometry.py <harness dir>             (static: reads the modules' source only)
       <harness python> -I -B pdf-geometry.py <harness dir> --run  (also imports each reader, needs PyMuPDF)

pdftext switches PyMuPDF's quad corrections off when it is imported, so every import of pymupdf (or pymupdf4llm)
in the harness's top-level .py files has an import of pdftext in the same block of statements, with only imports
between the two: the switch is on before that block reads a page. An import whose name the module never uses only
checks that PyMuPDF is installed (cli.py picks its Python that way) and reads nothing.

Prints JSON:
  readers   "<module>:<line>" for every import of pymupdf or pymupdf4llm
  missing   the readers among them without an import of pdftext beside them
  probes    imports whose name is never used, as "<module>:<line>"
  switch    whether pdftext calls pymupdf.TOOLS.unset_quad_corrections(True) at module level
  others    every other call to unset_quad_corrections in the harness, as "<module>:<line>"
  setting   with --run: {module: {order: value}} for each module that imports pymupdf at module level, and pdftext:
            the setting after a fresh process runs the module's module-level imports, with pymupdf4llm imported
            before them, after them, or not at all
"""
import ast
import json
import pathlib
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

H = pathlib.Path(sys.argv[1]).resolve()
PYMUPDF = {"pymupdf", "fitz", "pymupdf4llm"}


def imported(node):
    if isinstance(node, ast.Import):
        return [a.name.split(".")[0] for a in node.names]
    if isinstance(node, ast.ImportFrom) and node.module and not node.level:
        return [node.module.split(".")[0]]
    return []


def bound(node):
    return [a.asname or a.name.split(".")[0] for a in node.names]


def is_switch(node):
    return isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "unset_quad_corrections"


trees = {p.stem: ast.parse(p.read_text(encoding="utf-8"), str(p)) for p in sorted(H.glob("*.py"))}
def blocks(tree):
    """Every list of statements in the tree: a module's, a function's, a branch's, a try's."""
    for n in ast.walk(tree):
        for field in ("body", "orelse", "finalbody", "handlers"):
            b = getattr(n, field, None)
            if isinstance(b, list) and b and isinstance(b[0], (ast.stmt, ast.excepthandler)):
                yield b


def beside(block, i):
    """Whether block[i] has an import of pdftext in its block with only imports between them."""
    is_import = lambda s: isinstance(s, (ast.Import, ast.ImportFrom))
    for j, s in enumerate(block):
        if "pdftext" in imported(s) and all(is_import(x) for x in block[min(i, j) + 1:max(i, j)]):
            return True
    return False


readers, missing, probes, module_level = [], [], [], []
for m, tree in trees.items():
    if m == "pdftext":
        continue
    used = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}
    for block in blocks(tree):
        for i, s in enumerate(block):
            if not set(imported(s)) & PYMUPDF:
                continue
            if not set(bound(s)) & used:
                probes.append(f"{m}:{s.lineno}")
                continue
            readers.append(f"{m}:{s.lineno}")
            module_level += [m] if block is tree.body else []
            if not beside(block, i):
                missing.append(f"{m}:{s.lineno}")

top = [n.value for n in trees["pdftext"].body if isinstance(n, ast.Expr)]
switch = any(is_switch(c) and ast.unparse(c) == "pymupdf.TOOLS.unset_quad_corrections(True)" for c in top)
others = [f"{m}:{n.lineno}" for m, t in trees.items() for n in ast.walk(t)
          if is_switch(n) and not (m == "pdftext" and any(n is c for c in top))]
out = {"readers": sorted(readers), "missing": sorted(missing), "probes": sorted(probes), "switch": switch,
       "others": others}

CHILD = """
import ast, pathlib, sys
harness, module, order = sys.argv[1:]
sys.path.insert(0, harness)
tree = ast.parse(pathlib.Path(harness, module + ".py").read_text(encoding="utf-8"))
imports = ast.Module(body=[n for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom))], type_ignores=[])
if order == "before":
    import pymupdf4llm
if module == "pdftext":
    import pdftext
else:      # only the module-level imports: most of these modules are scripts that do their work when loaded
    exec(compile(imports, module, "exec"), {"__name__": module})
if order == "after":
    import pymupdf4llm
import pymupdf
print(pymupdf.TOOLS.unset_quad_corrections())
"""

if "--run" in sys.argv:
    def setting(job):
        module, order = job
        # no -I: the child loads the offline runner's sitecustomize from PYTHONPATH, so it has no network either
        r = subprocess.run([sys.executable, "-B", "-c", CHILD, str(H), module, order], cwd=H,
                           capture_output=True, text=True, timeout=300)
        return job, r.stdout.strip() if r.returncode == 0 else "error: " + (r.stderr.strip().splitlines() or ["?"])[-1]

    jobs = [(m, o) for m in sorted(set(module_level)) + ["pdftext"] for o in ("before", "after", "absent")]
    out["setting"] = {}
    with ThreadPoolExecutor(4) as pool:
        for (m, o), v in pool.map(setting, jobs):
            out["setting"].setdefault(m, {})[o] = v

print(json.dumps(out, ensure_ascii=False))
