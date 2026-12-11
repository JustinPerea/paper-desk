"""texmath's leak record on its own (test/tex-route.test.ts): the names tex_to_text and cell_to_text had no rule for,
what pandoc's JSON log says it skipped, and record_leaks writing one entry per stage. Prints one JSON object.

usage: tex-leaks.py <harness dir> <scratch dir>"""
import json
import pathlib
import sys

harness, tmp = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
sys.path.insert(0, str(harness))
import safe_exec  # noqa: E402
import texmath  # noqa: E402

out = {}
texmath.LEAKS.clear()
texmath.tex_to_text(r"x + \zzmathcmd y")
texmath.cell_to_text(r"A \zzcellcmd{b} c and \textbf{bold}")
out["recorded"] = {k: v["count"] for k, v in texmath.LEAKS.items()}

tex = tmp / "body.tex"
tex.write_text("Users: \\zznumprint{2622} of them.\n\n\\begin{zzdefinition}[Probe]\nA probe.\n\\end{zzdefinition}\n\n"
               "\\textbf{Known} \\emph{commands}.\n")
log = tmp / "pandoc_log.json"
safe_exec.run(["pandoc", "--sandbox", str(tex), "-f", "latex", "-t", "gfm", "--log", str(log), "-o", str(tmp / "o.md")],
              check=True)
out["skipped"] = texmath.skipped_by_pandoc(log)
out["markdown"] = (tmp / "o.md").read_text()

P = tmp / "paper"
texmath.record_leaks(P, "2 prepare TeX")
texmath.tex_to_text(r"\zzother")
texmath.record_leaks(P, "5 assemble", extra={f"pandoc: {k}": v for k, v in out["skipped"].items()})
out["file"] = json.loads((P / "work/tex_leaks.json").read_text())
out["cleared"] = texmath.LEAKS == {}
print(json.dumps(out))
