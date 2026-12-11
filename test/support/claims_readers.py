"""Where the harness's code names agent/claims.json or check/claim_verdicts.json: for each module that does, the
module-level name (a function, class or assigned constant) whose code holds the text, and the text. Docstrings are
left out. Prints JSON {module: [[name, text], ...]}.
Usage: python3 claims_readers.py <harness dir>
"""
import ast
import json
import sys
from pathlib import Path

out = {}
for f in sorted(Path(sys.argv[1]).glob("*.py")):
    tree = ast.parse(f.read_text())
    docs = {id(n.body[0].value) for n in ast.walk(tree)
            if isinstance(n, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.body
            and isinstance(n.body[0], ast.Expr) and isinstance(n.body[0].value, ast.Constant)}
    hits = []
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            name = stmt.name
        elif isinstance(stmt, ast.Assign) and isinstance(stmt.targets[0], ast.Name):
            name = stmt.targets[0].id
        else:
            name = type(stmt).__name__
        hits += [[name, n.value] for n in ast.walk(stmt) if isinstance(n, ast.Constant) and isinstance(n.value, str)
                 and id(n) not in docs and ("claims.json" in n.value or "claim_verdicts" in n.value)]
    if hits:
        out[f.name] = sorted(hits)
print(json.dumps(out))
