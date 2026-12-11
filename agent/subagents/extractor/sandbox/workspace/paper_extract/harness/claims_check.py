"""Section 4 of the validation report: the arithmetic re-checks listed in agent/claims.json.

Each claim is {"claim", "where", "expr", "stated", "op"?, "tol"?, "expect"?}: expr is recomputed (an AST walk over
arithmetic, comparisons and a few functions; no eval) and compared with stated. The report is published with the
bundle and claims.json is not, so a report line names a claim by its position in the file and gives its verdict, and
an error line gives the exception's type: no claim, where or expr text, no stated or recomputed value and no
exception message (which can quote an expr name) reaches it. The agent reads its own claims.json beside the report.
"""
import ast, math, operator

import agent_data

SAFE = {"abs": abs, "min": min, "max": max, "round": round, "sum": sum, "sqrt": math.sqrt,
        "log": math.log, "exp": math.exp, "len": len}
_AST_BIN = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
    ast.Div: operator.truediv, ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod,
}
_AST_UN = {ast.UAdd: operator.pos, ast.USub: operator.neg}
_AST_CMP = {
    ast.Eq: operator.eq, ast.NotEq: operator.ne, ast.Lt: operator.lt,
    ast.LtE: operator.le, ast.Gt: operator.gt, ast.GtE: operator.ge,
}
OPS = {"==": None, "<": float.__lt__, ">": float.__gt__, "<=": float.__le__, ">=": float.__ge__}


def eval_expr(expr):
    """Evaluate a pure arithmetic/comparison claim expression via AST (no eval, attributes, or builtins)."""
    tree = ast.parse(str(expr), mode="eval")

    def _ev(node, env):
        if isinstance(node, ast.Expression):
            return _ev(node.body, env)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float, bool)):
            return node.value
        if isinstance(node, ast.Name):
            if node.id in env:
                return env[node.id]
            raise ValueError(f"unknown name {node.id!r}")
        if isinstance(node, ast.UnaryOp) and type(node.op) in _AST_UN:
            return _AST_UN[type(node.op)](_ev(node.operand, env))
        if isinstance(node, ast.BinOp):
            left, right = _ev(node.left, env), _ev(node.right, env)
            if isinstance(node.op, ast.Pow):
                if abs(float(right)) > 1000:
                    raise ValueError(f"exponent too large: {right}")
                return left ** right
            if type(node.op) in _AST_BIN:
                return _AST_BIN[type(node.op)](left, right)
        if isinstance(node, ast.Compare):
            left = _ev(node.left, env)
            for op, comp in zip(node.ops, node.comparators):
                if type(op) not in _AST_CMP:
                    raise ValueError(f"unsupported comparison: {type(op).__name__}")
                right = _ev(comp, env)
                if not _AST_CMP[type(op)](left, right):
                    return False
                left = right
            return True
        if isinstance(node, (ast.List, ast.Tuple)):
            vals = [_ev(e, env) for e in node.elts]
            return vals if isinstance(node, ast.List) else tuple(vals)
        if isinstance(node, ast.ListComp) and len(node.generators) == 1:
            gen = node.generators[0]
            if not isinstance(gen.target, ast.Name):
                raise ValueError("unsupported comprehension target")
            seq = _ev(gen.iter, env)
            if not isinstance(seq, (list, tuple)) or len(seq) > 10000:
                raise ValueError("comprehension iterable must be a bounded list/tuple")
            out = []
            for item in seq:
                sub = dict(env)
                sub[gen.target.id] = item
                if all(_ev(cond, sub) for cond in gen.ifs):
                    out.append(_ev(node.elt, sub))
            return out
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in SAFE and not node.keywords:
            return SAFE[node.func.id](*(_ev(a, env) for a in node.args))
        raise ValueError(f"unsupported syntax: {type(node).__name__}")

    return _ev(tree, {})


def verdict(c):
    """OK, DIFF, PAPER or STALE for one claim; raises on a claim it cannot evaluate."""
    # a claim may state several values ("84.4 vs 82.2"): stated is then a list, paired with a list of expressions
    # (or one expression returning a list); op and tol are one value or one per stated value
    many = isinstance(c["stated"], list)
    stated = c["stated"] if many else [c["stated"]]
    if isinstance(c["expr"], list):
        vals = [float(eval_expr(e)) for e in c["expr"]]
    else:
        v = eval_expr(c["expr"])
        vals = [float(x) for x in v] if many and isinstance(v, (list, tuple)) else [float(v)]
    if len(vals) != len(stated):
        raise ValueError("recomputed and stated values differ in number")
    each = lambda key, dflt: (c[key] if isinstance(c.get(key), list) else [c.get(key, dflt)] * len(stated))
    ops, tols = each("op", "=="), each("tol", 0.005)
    if len(ops) != len(stated) or len(tols) != len(stated):
        raise ValueError("op or tol differs in number from the stated values")
    holds = all(abs(v - float(s)) <= float(t) if o == "==" else OPS[o](v, float(s))
                for v, s, o, t in zip(vals, stated, ops, tols))
    if c.get("expect", "match") == "mismatch":   # a known inconsistency in the paper, written up in overview.md
        return "PAPER" if not holds else "STALE"
    return "OK" if holds else "DIFF"


def check(P):
    """(report lines, failed) for section 4 of the paper folder P."""
    cf = P / "agent/claims.json"
    if not cf.exists():
        return ["- none (no `agent/claims.json`)"], False
    try:
        claims = agent_data.load_json(cf.read_text())
    except agent_data.AmbiguousJSON as e:
        return [f"- FAIL; `agent/claims.json`: {e.reason}"], True
    except (ValueError, RecursionError, OSError, UnicodeDecodeError):
        return ["- FAIL; `agent/claims.json` is not readable JSON"], True
    if not isinstance(claims, list):
        return ["- FAIL; `agent/claims.json` is not a list of claims"], True
    lines, failed = [], False
    for i, c in enumerate(claims, 1):
        try:
            tag = verdict(c)
        except Exception as ex:      # the type only: a message can quote the claim's own text
            lines.append(f"- ERROR claim {i} ({type(ex).__name__})")
            failed = True
            continue
        lines.append(f"- {tag} claim {i}")
        failed |= tag in ("DIFF", "STALE")
    return lines or ["- none (`agent/claims.json` lists no claims)"], failed
