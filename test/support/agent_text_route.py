"""Cases for test/agent-text-route.test.ts: what the published report says about agent files that are not published
(claims.json, measure_disputes.json). Prints JSON. Usage: python3 agent_text_route.py <harness dir>

Every agent string here holds SENTINEL, and every number NUMBER, so the test can look for them in the report lines.
"""
import json
import sys
import tempfile
import types
from pathlib import Path

sys.path.insert(0, sys.argv[1])
# meaning.py imports pymupdf for overlays and OCR; the measure checks these cases reach use none of it
sys.modules.setdefault("pymupdf", types.ModuleType("pymupdf"))
import claims_check  # noqa: E402
import meaning  # noqa: E402
import prose_rules  # noqa: E402
import report_guard  # noqa: E402

S, NUMBER = "Zqxvsentinel", "7.31337"
# what the paper prints, for the numbers rule: NUMBER and the integers the cases use
PRINTED = f"The score is {NUMBER} on 2 runs."

CLAIMS = {
    "OK": [{"claim": f"{S} claim", "where": f"{S} where", "expr": NUMBER, "stated": float(NUMBER)}],
    "OK, several values": [{"claim": S, "where": S, "expr": [NUMBER, "2"], "stated": [float(NUMBER), 2]}],
    "DIFF": [{"claim": S, "where": S, "expr": "1 + 1", "stated": float(NUMBER)}],
    "PAPER": [{"claim": S, "where": S, "expr": "1 + 1", "stated": float(NUMBER), "expect": "mismatch"}],
    "STALE": [{"claim": S, "where": S, "expr": NUMBER, "stated": float(NUMBER), "expect": "mismatch"}],
    "unprinted": [{"claim": S, "where": S, "expr": "7.31338", "stated": float(NUMBER)}],
    # the claim's own text in a place an error message would quote: unknown name 'Zqxvsentinel', …
    "unknown name": [{"claim": S, "where": S, "expr": f"{S} + 1", "stated": 1}],
    "stated as text": [{"claim": S, "where": S, "expr": "1", "stated": S}],
    "unknown op": [{"claim": S, "where": S, "expr": "1", "stated": 1, "op": S}],
    "syntax error": [{"claim": S, "where": S, "expr": f"{S} {S}", "stated": 1}],
    "not an object": [S],
    "no expr": [{"claim": S, "where": S, "stated": 1}],
    "two claims": [{"claim": S, "where": S, "expr": NUMBER, "stated": float(NUMBER)},
                   {"claim": S, "where": S, "expr": f"{S}", "stated": 1}],
}
RAW = {
    "not a list": json.dumps({S: [NUMBER]}),
    "repeated key": '[{"claim": "a", "%s": 1, "%s": 2}]' % (S, S),
    "NaN": '[{"claim": "%s", "stated": NaN, "expr": "1"}]' % S,
    "not JSON": f"[{S}",
    "empty": "[]",
}


def claims_case(text):
    with tempfile.TemporaryDirectory() as d:
        P = Path(d)
        (P / "agent").mkdir()
        (P / "agent/claims.json").write_text(text)
        lines, failed = claims_check.check(P, prose_rules.Witness(P, {}, PRINTED))
        side = json.loads((P / "check/claim_verdicts.json").read_text())
    return {"lines": lines, "failed": failed, "verdicts": [r["verdict"] for r in side["claims"]],
            "errors": [r["why"] for r in side["claims"] if "why" in r]}


AXIS = {"ticks": [[0.0, 0.0], [10.0, 100.0]]}


def dispute_cases():
    out = {}
    with tempfile.TemporaryDirectory() as d:
        P = Path(d)
        (P / "agent/figures").mkdir(parents=True)
        (P / "agent/measure_disputes.json").write_text(json.dumps({"fig1": [S, NUMBER]}))
        (P / "agent/figures/fig1.md").write_text("| point | x | y |\n|---|---|---|\n| p1 | 1 | 1 |\n")
        bars = {"panels": [{"panel": 0, "y_axis": AXIS, "series": [{"bars": [{"category": "A", "top": 5.0}]}]}]}
        out["bars"] = meaning._check_raster_bars(P, "1", "fig1", bars, "| model | score |\n|---|---|\n| A | 5.0 |\n")
        markers = {"panels": [{"panel": 0, "x_axis": AXIS, "y_axis": AXIS,
                               "series": [{"markers": [{"x": 1.0, "y": 1.0}]}]}]}
        out["markers"] = meaning._check_points_raster(P, "1", "fig1", {"points": [{"id": "p1", "x": 1, "y": 1}]},
                                                      markers)
        lines = {"panels": [{"panel": 0, "x_axis": AXIS, "y_axis": AXIS,
                             "series": [{"color": "red", "curves": [[[1.0, 1.0], [2.0, 2.0], [3.0, 3.0]]]}]}]}
        data = {"panels": [{"panel": 0, "series": [{"name": "a", "points": [[1, 1], [2, 2], [3, 3]]}]}]}
        out["lines"] = meaning._check_lines_raster(P, "1", "fig1", data, lines, None, "series a")
    return {k: {"line": v[0], "ok": v[1]} for k, v in out.items()}


# one line each of the templates report_guard.FAIL_ONLY names, as the code that writes them would
FAIL_ONLY_LINES = {
    "meaning checks stopped": f"- FAIL; the meaning checks stopped on KeyError: '{S}'",
    "agent-text checks stopped": f"- FAIL; the agent-text checks stopped on ValueError: {S}",
    "unreadable data file": "- Figure 1: FAIL; `agent/data/fig1.json` is not a readable JSON file (JSONDecodeError)",
    "pgfplots coordinates": f"- Figure 1: FAIL; pgfplots coordinates are not numbers (could not convert '{S}')",
    "ambiguous JSON": "- FAIL; JSON that readers may take two ways (a repeated key, NaN, Infinity or a number past a "
                      "float's range): ['agent/glyphs.json (repeated key)']",
    "agent text excerpt": f"  - `agent/overview.md`: link: `https://{S}.example/x`",
}
PASS_LINES = ["- claims: 1 checked; OK", "- Figure 1: OK; 3 published raster values: no model reading (`crop_read.py` not run), "
              "3 on a curve or marker measured in the image, 0 with neither (FAIL: not checked)",
              "- links, emails, @handles, look-alike characters and instructions in 2 agent files: OK",
              "- none (no `agent/claims.json`)"]

print(json.dumps({
    "sentinel": S, "number": NUMBER,
    "claims": {**{k: claims_case(json.dumps(v)) for k, v in CLAIMS.items()},
               **{k: claims_case(v) for k, v in RAW.items()}},
    "disputes": dispute_cases(),
    "guard": {"templates": sorted(report_guard.FAIL_ONLY),
              "each": {k: report_guard.stray([v]) for k, v in FAIL_ONLY_LINES.items()},
              "pass_lines": report_guard.stray(PASS_LINES)},
}))
