#!/usr/bin/env python3
"""Stage 5: assemble the agent-ready paper.

Combines pandoc prose (work/body.tex), parsed tables, agent-authored figure/equation
transcriptions (agent/), verbatim prompts and the bibliography into out/paper.md, and writes
sidecar files: references.json, equations.json, figures/*.png. The source's commented-out passages go to
work/source_comments.md: they are not printed text, so they stay out of out/.
usage: assemble.py <paper_dir>
"""
import json, pathlib, re, shutil, sys
import safe_exec
import texmath
import agent_files
import fresh_png
from texmath import tex_to_text
import latex_tables
from views import Views, auto_header, count_tokens

P = pathlib.Path(sys.argv[1]).resolve()
W, A, O = P / "work", P / "agent", P / "out"
shutil.rmtree(O / "figures", ignore_errors=True)  # regenerated in full: no images from earlier runs
(O / "figures").mkdir(parents=True)
# Agent-curated sidecars: plotted data (figure JSON) and executable code derived from the paper.
agent_files.copy_sidecars(A, O)  # regular files only
man = json.loads((W / "manifest.json").read_text())
# A figure's id and page name files under out/figures (<id>.png, <id>_page<N>.png). prepare_tex.py makes the ids and
# keeps only digit pages; anything else is refused here too.
for _f in man["figures"]:
    if not latex_tables.SAFE_ID.fullmatch(str(_f.get("id") or "")) or (
            _f.get("page") is not None and not re.fullmatch(r"[0-9]{1,5}", str(_f["page"]))):
        sys.exit(f"figure {_f.get('id')!r} (page {_f.get('page')!r}) cannot name a file")
# One id names one float: a second float under the same id would print the first one's caption and files in its place
_ids = [str(x.get("id")) for x in man["figures"] + man["tables"]]
_twice = sorted({i for i in _ids if _ids.count(i) > 1})
if _twice:
    sys.exit(f"float ids used twice: {', '.join(_twice[:10])}")
meta = json.loads((P / "raw/metadata.json").read_text())
tables = latex_tables.main(P)

safe_exec.run(["pandoc", "--sandbox", str(W / "body.tex"), "-f", "latex", "-t", "gfm", "--wrap=none",
                "--shift-heading-level-by=1", "--log", str(W / "pandoc_log.json"), "-o", str(W / "pandoc.md")], check=True)
md = (W / "pandoc.md").read_text()
md = re.sub(r"\$`(.+?)`\$", lambda m: tex_to_text(m.group(1).replace("\n", " ")), md, flags=re.S)
md = re.sub(r"(?m)^ZZBULLETZZ ", "- ", md)
md = re.sub(r"(?m)^<div class=\"[\w-]+\">\n\n?|^</div>\n?", "", md)  # wrappers pandoc keeps for unknown environments


def unescape_prose(text):
    """Pandoc's defensive escapes outside code: \\[11, 7\\] (reads like LaTeX display math), Task \\#1, a \\* b, and
    small-caps spans. Only escapes whose removal cannot start a link, heading or emphasis are removed."""
    def fix(s):
        s = re.sub(r'<span class="smallcaps">(.*?)</span>', r"\1", s)
        s = s.replace("<!-- -->", "")      # pandoc's separator between adjacent inline pieces ("3×<!-- -->3")
        s = re.sub(r"(?<=[A-Za-z0-9])\\_(?=[A-Za-z0-9])", "_", s)   # intraword _ cannot start emphasis
        s = re.sub(r"\\\[([^\[\]\n]*?)\\\](?![(\[:])", lambda m: "[" + m.group(1) + "]" if not m.group(1).startswith("^") else m.group(0), s)
        s = re.sub(r"(?m)(?<=\S)\\#", "#", s)
        return re.sub(r"(?<= )\\\*(?= )", "*", s)
    parts = re.split(r"(```.*?```|`[^`\n]+`)", text, flags=re.S)
    return "".join(p if k % 2 else fix(p) for k, p in enumerate(parts))


md = unescape_prose(md)
float_notes = {}
md = re.sub(r"ZZ(FIGURE|TABLE)(\w+?)ZZ((?:\[\^\d+\])+)",
            lambda m: float_notes.__setitem__(m.group(2), m.group(3)) or f"ZZ{m.group(1)}{m.group(2)}ZZ", md)
missing = []
V = Views(O, meta, man)
part, parts = V.part, V.parts


def agent_file(rel):
    f = agent_files.checked(A, rel)
    if f:
        return f.read_text().strip()
    missing.append(rel)
    return None


def _safe_fig_src(s):
    """Resolve a manifest figure source path and confine it to raw/src or work/pages."""
    cand = (P / "raw/src" / s).resolve()
    allowed = ((P / "raw/src").resolve(), (P / "work/pages").resolve())
    return cand if any(cand.is_relative_to(r) for r in allowed) else None


def render_images(f):
    """Rasterize/copy each source image; figures drawn in TeX get the rendered PDF page instead."""
    fid, images = f["id"], []
    for k, s in enumerate(f.get("sources") or []):
        src = _safe_fig_src(s)
        if src is None or not src.is_file():
            continue
        name = fid if k == 0 else f"{fid}_{k + 1}"
        if src.suffix.lower() == ".pdf":
            safe_exec.run(["pdftoppm", "-png", "-r", "150", "-singlefile", str(src), str(O / f"figures/{name}")], check=True)
            images.append(f"figures/{name}.png")
        elif src.suffix.lower() in (".png", ".jpg", ".jpeg"):
            # decoded and written again, never copied: a JPEG's EXIF and comments or a PNG's text chunks would come along
            if fresh_png.write(src, O / f"figures/{name}.png"):
                images.append(f"figures/{name}.png")
    crop = W / "figsrc" / f"{fid}.pdf"           # a figure drawn in the LaTeX, cropped from the PDF by chart_points
    if not images and crop.exists():
        safe_exec.run(["pdftoppm", "-png", "-r", "200", "-singlefile", str(crop), str(O / f"figures/{fid}")], check=True)
        images.append(f"figures/{fid}.png")
    if not images and f.get("page"):
        p = f["page"]
        safe_exec.run(["pdftoppm", "-png", "-r", "110", "-f", p, "-l", p, "-singlefile", str(P / "raw/paper.pdf"),
                        str(O / f"figures/{fid}_page{p}")], check=True)
        images.append(f"figures/{fid}_page{p}.png")
    return images


def pgfplots_block(f):
    """Exact data typed into a pgfplots figure, as a table (x down the rows, one column per series)."""
    pg = f["pgfplots"]
    xs = list(dict.fromkeys(x for s in pg["series"] for x, _ in s["points"]))
    names = [s["legend"] or f"series {k + 1}" for k, s in enumerate(pg["series"])]
    lines = ["Data points copied exactly from the figure's pgfplots source (the values typed in the LaTeX, "
             "not read off the image):", ""]
    ax = pg["axis"]
    if ax:
        lines += [" · ".join(f"{k.replace('label', '-axis')}: {v}" for k, v in ax.items()), ""]
    lines += ["| " + " | ".join([ax.get("xlabel", "x")] + names) + " |", "|" + "---|" * (len(names) + 1)]
    for x in xs:
        vals = [next((y for xx, y in s["points"] if xx == x), "") for s in pg["series"]]
        lines.append("| " + " | ".join([x] + vals) + " |")
    if not (A / "data" / f"{f['id']}.json").exists():
        (O / "figures" / f"{f['id']}.json").write_text(json.dumps({"source": "pgfplots coordinates in the LaTeX", **pg},
                                                                  indent=1, ensure_ascii=False))
    return "\n".join(lines)


def pgfplots_in_transcription(f, body):
    """True when a table of the transcription has, for every x the pgfplots source types, the row x | y1 | y2 ...
    with exactly the typed strings: the automatic table would then only repeat it."""
    pg = f["pgfplots"]
    rows = {tuple(c.strip() for c in l.strip().strip("|").split("|")) for l in (body or "").splitlines() if l.startswith("|")}
    xs = list(dict.fromkeys(x for s in pg["series"] for x, _ in s["points"]))
    return bool(xs) and all(tuple([x] + [next((y for xx, y in s["points"] if xx == x), "") for s in pg["series"]]) in rows
                            for x in xs)


def vector_text_block(f):
    """Fallback for vector figures with no transcription: the text printed inside them, in PDF block order."""
    out, srcs = [], f.get("sources") or []
    paths = [(k, s, W / "charts" / f"{pathlib.Path(s).stem}.json") for k, s in enumerate(srcs)]
    if not paths:
        paths = [(0, f["id"], W / "charts" / f"{f['id']}.json")]
    for k, s, cj in paths:
        if cj.exists():
            blocks = [b.get("text_marked", b["text"]).replace("\n", " ") for b in json.loads(cj.read_text())["text_blocks"]
                      if b["text"].strip()]
            if blocks:
                # the panel's number only: a source file's name is the paper's text, kept out of the label
                out += ([f"Panel {k + 1}:"] if len(srcs) > 1 else []) + [f"- {b}" for b in blocks]
    if not out:
        return None
    return ("Text printed inside the figure, machine-extracted from the vector PDF in block order "
            "(positions and meaning not interpreted; raised and lowered characters are marked ^{…} and _{…}):\n\n"
            + "\n".join(out))


def fig_block(m):
    fid = m.group(1)
    f = next(x for x in man["figures"] if x["id"] == fid)
    n = f["number"]
    images = render_images(f)
    body = agent_file(f"figures/{fid}.md")
    files = ([A / "data" / f"{fid}.json"] if (A / "data" / f"{fid}.json").exists() else []) + sorted(
        (A / "data").glob(f"{fid}_*.json"))
    data = "".join(f" · data: `figures/{p.name}`" for p in files)
    if body:
        body = part(fid, body, "figure transcription", data)
        if f.get("pgfplots") and pgfplots_in_transcription(f, agent_file(f"figures/{fid}.md")):
            pgfplots_block(f)                     # writes figures/<id>.json unless the agent wrote one
            body += ("\n\n> **Extraction note:** every coordinate typed in the figure's pgfplots source appears, as typed, "
                     "in a row of the table above (checked when this file was assembled)"
                     + ("." if (A / "data" / f"{fid}.json").exists() else f"; machine-readable copy: `figures/{fid}.json`."))
        elif f.get("pgfplots"):
            # the values typed in the LaTeX stay with the figure; a transcription cannot replace them
            body += "\n\n" + part(f"{fid}_pgfplots", pgfplots_block(f), "figure data",
                                  "" if (A / "data" / f"{fid}.json").exists()
                                  else f" · data: `figures/{fid}.json`")
    elif f.get("pgfplots"):
        body = part(fid, pgfplots_block(f), "figure data", f" · data: `figures/{fid}.json`")
        auto = vector_text_block(f)
        if auto:
            body += "\n\n" + part(f"{fid}_text", auto, "figure text")
    else:
        auto = vector_text_block(f)
        note = "> **Extraction note:** no transcription written for this figure yet."
        body = note + ("\n\n" + part(fid, auto, "figure text") if auto else "")
    where = f"page {f['page']} of the PDF" if f.get("page") else "page not labelled in the source"
    shots = ", ".join(f"`{i}`" for i in images) or "none (no image file in the source)"
    kind = "Image" if len(images) <= 1 else "Images"
    if images and "_page" in images[0]:
        kind, where = "Image (whole PDF page; the figure is drawn in LaTeX)", where
    elif images and (W / "figsrc" / f"{fid}.pdf").exists() and not f.get("sources"):
        kind = "Image (the figure is drawn in LaTeX; cropped from the PDF, vector copy `work/figsrc/" + fid + ".pdf`)"
    title = f"**Figure {n}.**" if n else "**Figure (unnumbered).**"
    return (f"{title} {f['caption']}".rstrip() + f"\n\n*{kind}: {shots} ({where}). The transcription below was written "
            f"during extraction; it is not text from the paper.*\n\n{body}")


def table_block(m):
    key = m.group(1)
    caption, _, body = tables[key].partition("\n\n")
    csv = O / "tables" / f"{key}.csv"
    cols = csv.read_text().splitlines()[0] if csv.exists() else ""
    cols = cols if len(cols) <= 160 else cols[:157] + "…"
    rows = sum(1 for l in body.splitlines() if l.startswith("|")) - 2
    return (f"{caption}\n\n{part(key, body, f'table ({rows} rows)', f' · CSV: `tables/{key}.csv` · columns: {cols}')}"
            f"\n\n*Data: `tables/{key}.csv`*")


def eq_rows(latex):
    """Top-level rows of an align-like body; nested math environments stay intact."""
    keep = []
    prot = re.sub(r"\\begin\{(\w+\*?)\}.*?\\end\{\1\}", lambda m: keep.append(m.group(0)) or f"ZZNEST{len(keep) - 1}ZZ",
                  latex, flags=re.S)
    rows = [r for r in re.split(r"\\\\(?:\[[^\]]*\])?", prot) if r.strip()]
    return [re.sub(r"ZZNEST(\d+)ZZ", lambda m: keep[int(m.group(1))], r) for r in rows]


def eq_block(m):
    e = man["equations"][int(m.group(1)) - 1]
    custom = agent_file(f"equations/{e['id']}.md")
    if custom:
        return custom
    nums = e.get("numbers") or ([e["number"]] if e["number"] else [])
    head = ((f"**Eq. ({nums[0]}).**\n\n" if len(nums) == 1 else f"**Eq. ({nums[0]}) to ({nums[-1]}).**\n\n") if nums
            else f"**Unnumbered equation ({e['id']}).**\n\n")
    no_num = r"\\(?:nonumber|notag)\b|\\tag\*?\{[^{}]*\}"
    if len(nums) > 1:
        tagged, out, k = bool(re.search(r"\\tag\b", e["latex"])), [], 0
        for r in eq_rows(e["latex"]):
            # with \tag, only the tagged rows carry a number
            numbered = bool(re.search(r"\\tag\b", r)) if tagged else not re.search(r"\\(nonumber|notag)\b", r)
            line = tex_to_text(re.sub(no_num, "", r)).strip()
            if numbered and k < len(nums):
                line, k = f"{line} ({nums[k]})", k + 1
            out.append(line)
        return head + "```text\n" + "\n".join(out) + "\n```"
    tag = f" ({e['number']})" if e["number"] else ""
    return f"{head}```text\n{tex_to_text(re.sub(no_num, '', e['latex'])).strip()}{tag}\n```"


def prompt_block(m):
    p = man["prompts"][int(m.group(1)) - 1]
    words = len(p["text"].split())
    return (f"**{p['title']}** (verbatim from the paper)\n\n"
            f"{part(f'prompt{m.group(1)}', f'```text\n{p['text']}\n```', f'verbatim prompt ({words} words)')}")


def clean_title(b):
    return re.sub(r",\s*\d{4}$", "", b["title"])


def refs_block(_):
    # Entries keep the exact wording LaTeX printed (year, "URL", doi); only URLs become autolinks.
    link = lambda t: re.sub(r"(https?://\S+?)([.,]?)(?=\s|$)", r"<\1>\2", t)
    lines = []
    for b in man["bibliography"]:
        pr = b["printed"]
        title = f" *{pr[1]}*" if len(pr) > 1 else ""
        rest = (" " + link(" ".join(pr[2:]))) if len(pr) > 2 else ""
        lines.append(f"- **[{b['label']}]** {link(pr[0])}{title}{rest}")
    return "## References\n\n" + part("references", "\n".join(lines), f"reference list ({len(lines)} entries)",
                                        " · data: `references.json`")


md = re.sub(r"ZZFIGURE(\w+)ZZ", fig_block, md)
md = re.sub(r"ZZTABLE(\w+)ZZ", table_block, md)
md = re.sub(r"ZZEQUATION(\d+)ZZ", eq_block, md)
md = re.sub(r"ZZPROMPT(\d+)ZZ", prompt_block, md)
md = re.sub(r"ZZREFERENCESZZ", refs_block, md)
for fid, ref in float_notes.items():             # a caption footnote's reference goes back where its mark was printed
    e = next(x for x in man["figures"] + man["tables"] if x["id"] == fid)
    head = f"**{'Figure' if e in man['figures'] else 'Table'} {e['number']}.**"
    i = md.find(head)
    line_end = md.find("\n", i) if i >= 0 else -1
    tail = e.get("caption_mark_after", "")[-40:]
    j = md.find(tail, i, line_end) if tail and i >= 0 else -1
    at = j + len(tail) if j >= 0 else line_end
    if at >= 0:
        md = md[:at] + ref + md[at:]
md = re.sub(r"\n{3,}", "\n\n", md)
# \thanks footnote belongs to the title block, which is rebuilt in the header
md = re.sub(r"(?m)^\[\^1\]: Corresponding author\.\n?", "", md)

# sidecars first: V.write() lists the ones that exist
for b in man["bibliography"]:
    b["title"] = clean_title(b)
(O / "references.json").write_text(json.dumps(man["bibliography"], indent=1, ensure_ascii=False))
(O / "equations.json").write_text(json.dumps(
    [{**e, "plain_text": tex_to_text(e["latex"]).strip()} for e in man["equations"]], indent=1, ensure_ascii=False))
src_files = sorted({c.get("file", man.get("main_tex", "main.tex")) for c in man["source_comments"]})
prose = [c for c in man["source_comments"] if len(c["text"].split()) >= 12 and not c["text"].lstrip().startswith(("\\begin", "\\item", "\\subsection", "\\texttt"))]
sc = ["# Commented-out passages in the LaTeX source", "",
      "> **Warning:** none of this text appears in the published PDF. It is draft or removed material that exists only "
      "as `%` comments in " + (f"`{src_files[0]}`" if len(src_files) == 1 else "the LaTeX source files") + ". Use it only as background, never as a claim made by the paper.", ""]
for c in prose:
    sc += [f"## {c.get('file', 'main.tex')} line {c['start_line']}", "", c["text"].strip(), ""]
(W / "source_comments.md").write_text("\n".join(sc))   # not printed text: work/, never out/
header = auto_header(P, meta, man)   # the header's facts come from the metadata and the manifest, never agent text
overview = agent_file("overview.md") or ""
# a class that runs its label into the abstract ("Abstract." then the text, 2611.33896v1) prints no heading
abstract = (f"**{man['abstract_run_in']}** {man['abstract']}" if man.get("abstract_run_in")
            else f"## Abstract\n\n{man['abstract']}")
paper, slim = V.write("\n\n".join(x for x in [header, overview, abstract, md.strip()] if x) + "\n")

(W / "missing_agent_files.json").write_text(json.dumps(missing))
# what neither converter knew (texmath writes the names it had no rule for; pandoc skips what it does not know),
# recorded for validate; this stage's own entry, beside stage 2's and stage 3's
texmath.record_leaks(P, "5 assemble", extra={f"pandoc: {k}": v for k, v in texmath.skipped_by_pandoc(W / "pandoc_log.json").items()})
print(f"wrote {O/'paper.md'} ({count_tokens(paper)} tokens) and paper.slim.md ({count_tokens(slim)} tokens); "
      f"missing agent files: {missing}")
