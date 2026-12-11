"""Every use of an exception's variable (`except ... as e`) in the harness modules named, other than type(e),
isinstance(e, ...) and re-raising it, and every name that reads the current exception without one (traceback,
sys.exc_info, sys.exception, __traceback__): each is a way an exception's text, which may quote agent files, reaches
the report. Prints JSON {module: [the source line of each use, stripped]}.
Usage: python3 exception_uses.py <harness dir> <module>...
"""
import ast
import json
import sys
from pathlib import Path

out = {}
for name in sys.argv[2:]:
    src = (Path(sys.argv[1]) / name).read_text()
    lines, uses = src.split("\n"), []
    for h in ast.walk(ast.parse(src)):
        if not isinstance(h, ast.ExceptHandler) or not h.name:
            continue
        body = ast.Module(body=h.body, type_ignores=[])
        ok = set()
        for n in ast.walk(body):
            if (isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in ("type", "isinstance")
                    and n.args and isinstance(n.args[0], ast.Name)):
                ok.add(id(n.args[0]))
            if isinstance(n, ast.Raise):
                ok |= {id(x) for x in (n.exc, n.cause) if isinstance(x, ast.Name)}
        uses += sorted({n.lineno for n in ast.walk(body) if isinstance(n, ast.Name) and n.id == h.name and id(n) not in ok})
    tree = ast.parse(src)
    uses += [n.lineno for n in ast.walk(tree)
             if (isinstance(n, ast.Name) and n.id == "traceback")
             or (isinstance(n, ast.alias) and n.name.split(".")[0] == "traceback")
             or (isinstance(n, ast.ImportFrom) and (n.module or "").split(".")[0] == "traceback")
             or (isinstance(n, ast.Attribute) and n.attr in ("exc_info", "exception", "__traceback__", "last_value"))]
    out[name] = [lines[i - 1].strip() for i in sorted(set(uses))]
print(json.dumps(out))
