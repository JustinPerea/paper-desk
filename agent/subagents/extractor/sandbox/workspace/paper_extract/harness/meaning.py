"""Meaning checks for agent-written content (used by validate.py, section 5).

The text-accounting check proves the words are present; these check that agent-written blocks say
the same thing as the source:
- equations: the math atoms (symbols with their scripts, operators, numbers, functions, \\text words)
  of each Unicode equation block must match the LaTeX. Missing atoms fail; extra atoms are listed.
- charts: every curated data point (agent/data/figN.json) must land on a vector marker when projected
  back through the axis fit, every data marker must be claimed by a point, and the transcription's
  table must agree with the JSON at its printed precision. An overlay PNG is written for inspection.
- figure text: every line of text printed inside a figure must appear verbatim in its transcription. A raster
  figure has no text layer: its transcription must say the labels were read off the image, and the words OCR
  reads in the image that the paper prints elsewhere must be in it: missing at confidence 80 or more fails,
  below that warns, and agent/ocr_misreads.json excuses words the agent found misread. The same holds for
  words OCR reads in a vector figure that are in neither its text layer (text drawn as outlines) nor the
  transcription. OCR can split a printed word in two, so a word that is a whole part of a word in the text layer
  (split at a camelCase boundary, a hyphen or a digit/letter edge, 4+ letters) counts as in the text layer.
  The other way round, what a raster figure's transcription says it read off the image ("- Read:" lines) must be read
  by OCR in the image too, in up to six passes (image_text_verdict): its words, the short words that change meaning,
  its numbers digit for digit and its Greek letters. A figure that fails has its transcription refused.
"""
import hashlib, json, math, os, re, statistics as st, tempfile, unicodedata
from collections import Counter
from pathlib import Path

import pymupdf
import agent_data
import owned
import safe_exec
from texmath import tex_to_text
from prose_rules import _ESCAPE

FUNCS = {"log", "exp", "max", "min", "Eval", "softmax", "argmax", "argmin", "sin", "cos", "lim", "ln", "tan", "det",
         "sup", "inf"}
OPS = set("=+-/<>≤≥≠≈≡±∓¬∂∇∞←→↔⇒⇔∈∉⊆⊂⊃⊇∪∩∀∃∝√Σ∏∑|·×…") - {"·", "…"}
WARNINGS = []     # findings that do not fail the run; validate.py lists them under the verdict
# the declared blocks (blocks.json): the figure step writes model text between model_text's markers
_BLOCKS = json.loads(Path(__file__).with_name("blocks.json").read_text(encoding="utf-8"))
CANON = {"−": "-", "′": "'", "∑": "Σ", "∏": "Π", "∼": "~", "\u2009": " ", "\u00a0": " "}


def _canon(s):
    for a, b in CANON.items():
        s = s.replace(a, b)
    return s


_SUP_MAP = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻", "0123456789+-")
_SUB_MAP = str.maketrans("₀₁₂₃₄₅₆₇₈₉₊₋", "0123456789+-")


def atoms(text):
    """Atoms of a Unicode math string: base symbol + scripts, numbers, operators, function names, words."""
    s = _canon(unicodedata.normalize("NFC", text))   # "β" + combining bar and precomposed letters tokenise alike
    s = re.sub(r"[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+", lambda m: "^" + m.group(0).translate(_SUP_MAP), s)
    s = re.sub(r"[₀₁₂₃₄₅₆₇₈₉₊₋]+", lambda m: "_" + m.group(0).translate(_SUB_MAP), s)
    s = re.sub(r"\s*\(\d+\)\s*$", "", s.strip())              # equation number tag
    s = re.sub(r"(?m)(?:^|\s+)\(\d+[a-z]?\)[ \t]*$", "", s)      # per-row tags of a multi-number display
    s = re.sub(r"\$([^$]*)\$", r"\1", s)
    # separate adjacent big operators so Σ_{n=1}^NΣ_{h=1}^H does not swallow the second Σ into ^N
    s = re.sub(r"(?<=[^\s{_(])(?=[ΣΠ∫])", " ", s)
    # "Σ_y π" and "Σ_yπ" are the same sum; a following word such as "exp" stays separate
    s = re.sub(r"([ΣΠ](?:[_^](?:\{[^{}]*\}|\w))+)\s+(?=[^\W\d_](?![^\W\d_]))", r"\1", s)
    script = r"(?:[_^](?:\{[^{}]*\}|\([^()]*\)|[\w'∗*]+))"
    out = Counter()
    for m in re.finditer(rf"([A-Za-z]{{2,}})|([^\W\d_]{script}*'?{script}*)|(\d+(?:\.\d+)?)|(\S)", s):
        word, sym, num, op = m.groups()
        if word:
            out[("fn" if word in FUNCS else "word", word)] += 1
        elif sym:
            base, scr = sym[0], sym[1:]
            subs = sorted(re.findall(r"([_^])(\{[^{}]*\}|\([^()]*\)|[\w'∗*]+)", scr))
            norm = base + "".join(k + re.sub(r"\s+", "", v.strip("{}")) for k, v in subs) + ("'" if scr.rstrip().endswith("'") and not subs else "")
            out[("sym", norm)] += 1
        elif num:
            out[("num", num)] += 1
        elif op in OPS:
            out[("op", op)] += 1
    return out


# Letters, digits and operators that a rendering must share with the PDF's glyphs. Brackets, bars, slashes, script
# markers and spacing are layout (a stacked fraction prints no "/" and no parentheses; a tall norm prints as several
# bar pieces), so they are not compared.
# the big operators are compared too: the PDF's cmex codes reach the check already mapped (⨁, not "L" or "M")
_GLYPH = re.compile(r"[^\W_]|[=+\-<>≤≥≠≈≡∼~∈∉⊂⊆⊃⊇∪∩→←↦⇒⇔∞∂∇∀∃¬∧∨∝≻≺⪰⪯±×·*⋆⊤'ΣΠ∫√⋃⋂⨁⨂⨀⨄⨆⋀⋁∮∐]")
# spacing accents (a hat or tilde printed as its own glyph after the letter) are accents, like combining marks
_SPACING_ACCENTS = re.compile("[\u02c6\u02dc\u02c7\u02d8\u02d9\u00a8\u00af\u00b4\u02ca\u02cb\u203e]")


def glyph_chars(s, tags=()):
    s = unicodedata.normalize("NFKC", _SPACING_ACCENTS.sub("", s))
    # accents print as separate glyphs (ĥ is h plus a hat), but negation overlays are meaning (≠, ∉)
    s = "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c) or c == "\u0338")
    s = unicodedata.normalize("NFKC", s)
    s = _canon(s).replace("∏", "Π").replace("−", "-").replace("∗", "*").replace("⋅", "·").replace("★", "⋆").replace("∆", "Δ")
    for t in tags:   # the printed equation number is not part of the formula
        s = re.sub(r"\(\s*" + re.escape(str(t)) + r"\s*\)(?!.*\(\s*" + re.escape(str(t)) + r"\s*\))", " ", s, flags=re.S)
    return Counter(_GLYPH.findall(s))


def _letters(s):
    """s as plain letters for word comparison: compatibility forms folded (𝑠 → s), accents and spaces removed."""
    s = unicodedata.normalize("NFKC", _SPACING_ACCENTS.sub("", s))
    s = "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))
    return unicodedata.normalize("NFKC", s)


def unprinted_words(rendering, glyphs):
    """Words of three or more letters in the rendering that the PDF does not print as a run of letters: the
    character count alone passes an anagram (\text{spare} for a printed "spear")."""
    g = re.sub(r"\s+", "", _letters(glyphs))
    return sorted({w for w in re.findall(r"[^\W\d_]{3,}", _letters(rendering)) if w not in g})


def glyph_check(rendering, glyphs, tags=(), unmapped=0):
    """Compare a rendering (Unicode text, e.g. tex_to_text of LaTeX, or an agent's block) with the glyphs the PDF
    prints for that display. Returns (ok, missing, extra): characters the rendering lacks or adds; words of the
    rendering that the PDF does not print in that letter order are listed in missing as "word «w»".
    unmapped: glyphs the text layer gives no usable character for (already removed from glyphs); the rendering
    may have that many extra characters, which are then unchecked."""
    # glyphs arrive with TeX's extension-font codes already mapped by font (assemble_pdf.clean_text): a cmex "X" is Σ
    # there, and a letter X in any other font stays X, so Σ never stands in for a printed letter
    a, g = glyph_chars(rendering, tags), glyph_chars(glyphs, tags)
    missing, extra = g - a, a - g
    missing, extra = +missing, +extra
    if not unmapped:      # with unknown glyphs in the display, a word may span one; letters are still counted
        for w in unprinted_words(rendering, glyphs):
            missing[f"word «{w}»"] = 1
    return not missing and sum(extra.values()) <= unmapped, dict(missing), dict(extra)

def check_equations(P, O, man):
    rep, fails = ["### Equations (Unicode block vs LaTeX)", ""], []
    for e in man["equations"]:
        f = P / "agent/equations" / f"{e['id']}.md"
        if not f.exists():
            rep.append(f"- {e['id']}: automatic rendering (no agent block) — skipped")
            continue
        block = re.search(r"```text\n(.*?)```", f.read_text(), re.S).group(1)
        if e.get("glyphs") is not None and not e.get("latex"):   # PDF route: the PDF's glyphs are the source
            nums = e.get("numbers") or ([e["number"]] if e["number"] else [])
            ok, miss, extra = glyph_check(block, e.get("glyphs_checked", e["glyphs"]), nums, e.get("glyphs_unmapped", 0))
            label = f"Eq. ({e['number']})" if e["number"] else f"Unnumbered equation ({e['id']})"
            rep.append(f"- {label}: {'OK' if ok else 'FAIL'}; glyph check against the PDF ({sum(glyph_chars(e['glyphs'], nums).values())} "
                       f"letters, digits and operators)" + (f"; missing {miss}" if miss else "") + (f"; extra {extra}" if extra else ""))
            if not ok:
                fails.append(f"equation {e['number'] or e['id']} meaning")
            continue
        # a brace label written as a bare \text{..} (\underbrace{..}_\text{label}) keeps its braces when \text goes
        src = re.sub(r"(?<=\})([_^])\s*\\text\{([^{}]*)\}", r"\1{\2}", e["latex"])
        src = re.sub(r"\\text\{([^{}]*)\}", lambda m: " " + m.group(1) + " ", src)
        want, have = atoms(tex_to_text(src)), atoms(block)
        # a case split may repeat the left-hand side, so extra copies of an atom are fine; absences are not
        missing = {f"{k[1]}": n - have[k] for k, n in want.items() if have[k] < n and k[0] != "word"}
        missing_words = sorted({k[1] for k in want if k[0] == "word" and have[k] < want[k]})
        extra = sorted({k[1] for k in have if not want[k] and k not in (("word", "if"), ("word", "for"))})
        ok = not missing and not missing_words
        label = f"Eq. ({e['number']})" if e["number"] else f"Unnumbered equation ({e['id']})"
        rep.append(f"- {label}: {'OK' if ok else 'FAIL'}; atoms {sum(want.values())}"
                   + (f"; missing {missing}" if missing else "") + (f"; missing words {missing_words}" if missing_words else "")
                   + (f"; extra (review): {extra}" if extra else ""))
        if not ok:
            fails.append(f"equation {e['number'] or e['id']} meaning")
    return rep, fails


def _num_cells(row):
    """Numbers printed in a Markdown table row, with the tolerance implied by their precision."""
    vals = []
    for cell in row.split("|"):
        for m in re.finditer(r"((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?)\s*([KM])?\b", cell):
            mult = {"K": 1e3, "M": 1e6}.get(m.group(3) or "", 1)
            dec = len(m.group(2) or "")
            vals.append((float(m.group(1).replace(",", "")) * mult, 0.5 * 10 ** -dec * mult + 1e-9))
    return vals


def _manifest_figure(P, fid):
    """Figure fid's manifest entry, for a caller that has only the id; None without one."""
    mf = P / "work/manifest.json"
    figs = json.loads(mf.read_text()).get("figures", []) if mf.exists() else []
    return next((f for f in figs if f.get("id", f"fig{f.get('number')}") == fid), None)


# The one-page copies prepare_tex.image_source makes for \includegraphics[page=N] or [trim=..., clip], as it writes
# them into the manifest (relative to raw/src): ../../work/pages/<figure file stem> with _p<n>, _t<l-b-r-t> or both.
_TEX_COPY = re.compile(r"\.\./\.\./work/pages/([^/\\]+?(?:_p\d+(?:_t[-+.\de]+)?|_t[-+.\de]+)\.pdf)")


def _own_name(P, name):
    """May the chart lookup use a name from a figure's manifest entry? A plain relative name, yes. The only other shape
    is a one-page TeX copy: the whole name matches _TEX_COPY, and read relative to raw/src as prepare_tex wrote it, it
    is a regular file, not a symlink, whose real path is in this paper's own work/pages."""
    if "\\" in name:
        return False
    if not (name.startswith("/") or ".." in name.split("/")):
        return True
    m = _TEX_COPY.fullmatch(name)
    if not m:
        return False
    pages = P.resolve() / "work" / "pages"
    try:
        if (P / "work" / "pages").resolve(strict=True) != pages or (P / "work" / "pages" / m.group(1)).is_symlink():
            return False
        real = (P / "raw" / "src" / name).resolve()
    except (OSError, RuntimeError):
        return False
    return real == pages / m.group(1) and real.is_file()


def _panel_chart(P, f, source_file, from_manifest=False):
    """The chart JSON for a figure file named in figure f's data (f: its manifest entry). Only the figure's own files
    count (its manifest sources, its source_file and its drawn crop), so a name can't reach another figure's chart.
    A page of a multi-page PDF or a trimmed part of one has its own chart, named after the one-page copy prepare_tex
    makes (<stem>_p2, <stem>_t0-0-0-36). The figure's file of exactly that stem wins; otherwise None when no chart,
    or more than one, matches.
    from_manifest: source_file is the figure's own manifest entry or drawn crop, which the caller took from there.
    Otherwise the agent wrote it, and a backslash, a ".." segment or a leading "/" gets None, as agent_data's gate
    refuses it, even when the name equals a manifest entry. A manifest name counts only as _own_name allows."""
    if not isinstance(source_file, str) or not isinstance(f, dict):
        return None
    names = {s for s in (f.get("sources") or []) + [f.get("source_file"), _drawn_src(P, f)]
             if isinstance(s, str) and _own_name(P, s)}
    if from_manifest:
        if source_file not in names:
            return None
    elif "\\" in source_file or source_file.startswith("/") or ".." in source_file.split("/"):
        return None
    stem = re.sub(r"\.[A-Za-z0-9]{1,5}$", "", source_file.rsplit("/", 1)[-1])
    part = re.compile(re.escape(stem) + r"(?:_p\d+)?(?:_t[-+.\de]+)?")
    own = {Path(s).stem for s in names}
    hits = sorted(P / "work/charts" / f"{o}.json" for o in own if part.fullmatch(o))
    hits = [h for h in hits if h.exists()]
    exact = [h for h in hits if h.stem == stem]
    return exact[0] if exact else hits[0] if len(hits) == 1 else None


def _check_segments(P, n, fid, data, fig=None):
    """Attention-style figures: every published line must be a vector segment in the source PDF (same end words
    and row positions, same colour, same opacity), every drawn segment must be published, the head number must
    be the position of the legend swatch drawn in the line's colour, and the transcription must have a row for it."""
    tr_rows = [l for l in (P / "agent/figures" / f"{fid}.md").read_text().splitlines() if l.startswith("|")]
    cells = lambda r: [c.strip().strip("*") for c in r.strip().strip("|").split("|")]
    row_keys = {tuple(cells(r)) for r in tr_rows}
    total, bad, unclaimed, rowmiss = 0, [], 0, []
    for k, panel in enumerate(data["panels"], 1):
        cf = _panel_chart(P, fig or _manifest_figure(P, fid), panel["source_file"])
        if cf is None:
            bad.append(f"panel {k}: no chart JSON for its source_file")
            continue
        ch = json.loads(cf.read_text())
        segs = ch["segments"]
        # the legend's swatches: chart_points moves a legend column's markers to marker_legend
        swatches = sorted((m for m in ch["markers"] + ch.get("marker_legend", []) if m.get("fill")),
                          key=lambda m: m["center_pt"][0])
        same = lambda a, b: a and b and all(abs(x - y) <= 0.01 for x, y in zip(a, b))
        used = set()
        for s in panel["segments"]:
            total += 1
            hit = next((i for i, c in enumerate(segs) if i not in used and c["start_text"] == s["from"]
                        and c["start_pos"] == s["from_pos"] and c["end_text"] == s["to"] and c["end_pos"] == s["to_pos"]
                        and same(c["stroke"], s["stroke"]) and abs(c["opacity"] - s["weight"]) <= 0.0005), None)
            if hit is None:
                bad.append(f"panel {k}: {s['from']}({s['from_pos']})->{s['to']}({s['to_pos']}) not drawn")
                continue
            used.add(hit)
            if not (0 < s["head"] <= len(swatches) and same(swatches[s["head"] - 1]["fill"], s["stroke"])):
                bad.append(f"panel {k}: head {s['head']} swatch colour differs from line colour")
            key = (str(k), str(s["head"]), f"{s['from']} ({s['from_pos']})", f"{s['to']} ({s['to_pos']})", f"{s['weight']:.4f}")
            if key not in row_keys:
                rowmiss.append(" | ".join(key))
        unclaimed += len(segs) - len(used)
    ok = not bad and not unclaimed and not rowmiss
    line = (f"- Figure {n}: {'OK' if ok else 'FAIL'}; {total} line segments matched to vector lines by end words, "
            f"colour and opacity; unpublished drawn segments: {unclaimed}; mismatches: {len(bad)}; "
            f"missing table rows: {len(rowmiss)}" + (f" {bad[:5]}" if bad else "") + (f" {rowmiss[:5]}" if rowmiss else ""))
    return line, ok

def _data_files(P, fid):
    """agent/data/<fid>.json and every agent/data/<fid>_*.json, as assemble_pdf reads them; one whose part is not
    agent_data.DATA_PART is checked here too, and fails as claimed by no figure."""
    d = P / "agent/data"
    if not d.is_dir():
        return []
    return ([d / f"{fid}.json"] if (d / f"{fid}.json").exists() else []) + sorted(d.glob(f"{fid}_*.json"))


def _drawn_src(P, f):
    """A figure drawn in the LaTeX has no figure file; chart_points crops its printed area to work/figsrc/<id>.pdf."""
    fid = f.get("id", f"fig{f['number']}")
    if f.get("drawn_in_tex") and (P / "work/charts" / f"{fid}.json").exists():
        return f"work/figsrc/{fid}.pdf"
    return None


def _src_root(P, man):
    sr = man.get("src_root", "raw/src")
    p = Path(sr)
    if p.is_absolute() or ".." in p.parts:
        raise ValueError(f"unsafe manifest src_root: {sr!r}")
    return P / p


def _confine(roots, cand):
    r = cand.resolve()
    if not any(r.is_relative_to(root.resolve()) for root in roots):
        raise ValueError(f"path escapes allowed directory: {cand}")
    return r


def _fig_pdf(P, man, src):
    sroot = _src_root(P, man)
    if src.startswith("work/figsrc/") and (P / src).exists():
        return _confine((P / "work/figsrc",), P / src)
    return _confine((sroot, P / "work/pages"), sroot / src)


def _key(s):
    return re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFKC", s).lower())


def _to_pt(v, ax):
    # chart_points fits value (or log10(value) for scale="log10") = slope * pos + intercept
    y = math.log10(v) if ax.get("scale") == "log10" else v
    return (y - ax["intercept"]) / ax["slope"]


def _tol_pt(v, ax):
    """Half a unit of the published value's last decimal, in points, and never under 0.5 pt."""
    s = repr(float(v))
    if "e" in s or "E" in s:
        mant, exp = s.lower().split("e")
        dec = len(mant.split(".")[1]) if "." in mant else 0
        dv = 0.5 * 10 ** (int(exp) - dec)
    else:
        dec = len(s.split(".")[1]) if "." in s else 6
        dv = 0.5 * 10 ** -dec
    if ax.get("scale") == "log10" and v > 0:
        return max(0.5, abs((math.log10(v + dv) - math.log10(v)) / ax["slope"]))
    return max(0.5, abs(dv / ax["slope"]))


def _check_lines(P, n, fid, data, default_src, tr_text, fig=None, default_from_manifest=False):
    """Line charts: every published vertex must lie on one drawn polyline of the named panel (after that panel's axis
    fits), and every series name must appear in the transcription."""
    total, far, nolines, names_missing, unpublished, on_cut = 0, [], [], [], 0, []
    for k, panel in enumerate(data["panels"]):
        named = panel.get("source_file") or data.get("source_file")     # written by the agent
        src = named or default_src
        cf = _panel_chart(P, fig or _manifest_figure(P, fid), src, not named and default_from_manifest) if src else None
        if cf is None:
            nolines.append(f"panel {k}: no chart JSON for {src}")
            continue
        panels = json.loads(cf.read_text()).get("panels") or []
        idx = panel.get("panel", k)
        if idx >= len(panels):
            nolines.append(f"panel {idx}: chart has {len(panels)} panels")
            continue
        cp = panels[idx]
        use_y2 = panel.get("y_axis") == "y2" and cp.get("y2_axis") is not None
        xa, ya = cp["x_axis"], (cp["y2_axis"] if use_y2 else cp["y_axis"])
        if not (xa and ya):
            nolines.append(f"panel {idx}: no axis fit")
            continue
        drawn = [[(_to_pt(x, xa), _to_pt(y, ya)) for x, y in (l.get("points_y2") if use_y2 and l.get("points_y2") else l["points"])]
                 for l in cp["lines"]]
        used = set()
        for s in panel.get("series", []):
            pts = s.get("points") or s.get("points_x_y") or []
            name = s.get("name") or s.get("label") or s.get("legend") or ""
            total += 1
            if name and tr_text is not None and _key(name) not in _key(tr_text):
                names_missing.append(name)
            best, worst = None, None
            for j, line in enumerate(drawn):
                d = max((min(((px - _to_pt(x, xa)) ** 2 + (py - _to_pt(y, ya)) ** 2) ** 0.5 for px, py in line)
                         - max(_tol_pt(x, xa), _tol_pt(y, ya)) for x, y in pts), default=0)
                if worst is None or d < worst:
                    best, worst = j, d
            if best is None or worst > 0:
                far.append(f"{name or 'series'} (panel {idx}): "
                           + ("no drawn line" if best is None else f"{worst:.2f} pt beyond tolerance"))
            else:
                used.add(best)
                cut = set(cp["lines"][best].get("clipped_vertices") or [])
                for x, y in pts:
                    v = min(range(len(drawn[best])), key=lambda q: (drawn[best][q][0] - _to_pt(x, xa)) ** 2
                            + (drawn[best][q][1] - _to_pt(y, ya)) ** 2)
                    if v in cut:
                        on_cut.append(f"{name or 'series'} ({x}, {y})")
        unpublished += sum(1 for j, l in enumerate(drawn) if j not in used and len(l) >= 3)
    ok = not far and not nolines and not names_missing
    line = (f"- Figure {n}: {'OK' if ok else 'FAIL'}; {total} published series checked against the drawn polylines "
            f"(each vertex within half a unit of its last decimal, at least 0.5 pt); off the drawing: {len(far)}; "
            f"series names missing from the transcription: {len(names_missing)}; drawn polylines of 3+ vertices not "
            f"published: {unpublished}" + (f" {far[:5]}" if far else "") + (f" {nolines[:3]}" if nolines else "")
            + (f" {names_missing[:5]}" if names_missing else "")
            + (f"; published values at a vertex where the curve is cut by the plot edge: {len(on_cut)}" if on_cut else ""))
    if on_cut and "clipped_vertices" not in (tr_text or ""):
        WARNINGS.append(f"Figure {n}: {len(on_cut)} published values sit where the curve is cut by the plot edge "
                        f"(the axis limit, not a data value) {on_cut[:4]}; say so in the transcription "
                        f"(name `clipped_vertices` there)")
    return line, ok


def check_charts(P, O, man, out_dir):
    rep, fails = ["### Chart data (JSON ↔ vector markers ↔ transcription)", ""], []
    out_dir.mkdir(parents=True, exist_ok=True)
    for f in man["figures"]:
        fid = f.get("id", f"fig{f['number']}")
        n = f["number"] or fid
        files = _data_files(P, fid)
        tf = P / "agent/figures" / f"{fid}.md"
        tr_text = tf.read_text().lower() if tf.exists() else ""
        for data_f in files:
            rel = f"agent/data/{data_f.name}"
            try:
                data = agent_data.load_json(data_f.read_text())
            except (ValueError, RecursionError, OSError, UnicodeDecodeError) as e:
                rep.append(f"- Figure {n}: FAIL; `{rel}` is not a readable JSON file "
                           f"({e.reason if isinstance(e, agent_data.AmbiguousJSON) else type(e).__name__})")
                fails.append(f"figure {n} data")
                continue
            # every key is one the checks below compare: a file is published as figures/<name>, so a key no check
            # reads would ship unchecked
            bad = agent_data.schema_errors(data)
            if bad:
                rep.append(f"- Figure {n}: FAIL; `{rel}` has fields the chart checks do not compare, so they would be "
                           f"published unchecked ({len(bad)}): {bad[:6]}")
                fails.append(f"figure {n} data")
                continue
            # the chart a file is checked against is chosen by the source_file it names, so a name must be this
            # figure's own; otherwise the file could be checked against another figure's chart
            stems = {Path(s).stem for s in (f.get("sources") or []) + [f.get("source_file"), _drawn_src(P, f)] if s}
            foreign = [s for s in agent_data.source_files(data) if not agent_data.own_source(s, stems)]
            if foreign:
                rep.append(f"- Figure {n}: FAIL; `{rel}` names source files that are not this figure's, so it would be "
                           f"checked against another chart: {foreign[:4]}")
                fails.append(f"figure {n} data")
                continue
            panels = data.get("panels") if isinstance(data, dict) and isinstance(data.get("panels"), list) else []
            if not panels and isinstance(data, dict) and isinstance(data.get("series"), list):
                data = {**data, "panels": [{"panel": 0, "series": data["series"]}]}       # one panel, series at the top
                panels = data["panels"]
            kind = ("segments" if any("segments" in p for p in panels) else
                    "lines" if any("series" in p for p in panels) else
                    "points" if isinstance(data, dict) and data.get("points") else None)
            named = data.get("source_file") if isinstance(data, dict) else None     # written by the agent
            src = named or f.get("source_file") or _drawn_src(P, f)
            raster_f = P / "work/charts" / f"{fid}_raster.json"
            chart = _panel_chart(P, f, src, not named) if src else None
            if kind == "points" and raster_f.exists() and not chart:
                line, ok = _check_points_raster(P, n, fid, data, json.loads(raster_f.read_text()))
                rep.append(line.replace(f"- Figure {n}:", f"- Figure {n} (`{data_f.name}`):", 1) if len(files) > 1 else line)
                if not ok:
                    fails.append(f"figure {n} data")
                continue
            if kind == "lines" and raster_f.exists() and not chart:
                rf = P / "work/charts" / f"{fid}_reading.json"
                line, ok = _check_lines_raster(P, n, fid, data, json.loads(raster_f.read_text()),
                                               json.loads(rf.read_text()) if rf.exists() else None, tr_text)
                rep.append(line.replace(f"- Figure {n}:", f"- Figure {n} (`{data_f.name}`):", 1) if len(files) > 1 else line)
                if not ok:
                    fails.append(f"figure {n} data")
                continue
            if not chart:
                # a data file is published as figures/<name>; one with nothing measured by code to compare it with
                # would ship values nobody checked
                rep.append(f"- Figure {n}: FAIL; `{rel}` has nothing measured by code to be checked against (no vector "
                           f"chart JSON for this figure"
                           + (f", and `work/charts/{fid}_raster.json` holds no measurement of this shape"
                              if raster_f.exists() else ", and no raster measurement") + ")")
                fails.append(f"figure {n} data")
                continue
            if kind is None:
                rep.append(f"- Figure {n}: FAIL; `{rel}` has none of the checked shapes (`points`, `panels[].series`, "
                           f"`panels[].segments`; see the README)")
                fails.append(f"figure {n} data")
                continue
            if kind == "segments":
                line, ok = _check_segments(P, n, fid, data, f)
            elif kind == "lines":
                line, ok = _check_lines(P, n, fid, data, src, tr_text, f, not named)
            else:
                line, ok = _check_points(P, man, n, fid, data, src, chart, out_dir)
            rep.append(line.replace(f"- Figure {n}:", f"- Figure {n} (`{data_f.name}`):", 1) if len(files) > 1 else line)
            if not ok:
                fails.append(f"figure {n} data")
        rep += _reading_summary(P, n, fid)
        raster_f = P / "work/charts" / f"{fid}_raster.json"
        if raster_f.exists() and tr_text:
            line, ok = _check_raster_bars(P, n, fid, json.loads(raster_f.read_text()), tf.read_text())
            if line:
                rep.append(line)
                if not ok:
                    fails.append(f"figure {n} raster bars")
        # the coordinates typed in a pgfplots source must be the lines the PDF draws
        if f.get("pgfplots") and _drawn_src(P, f):
            pgf = f["pgfplots"]
            if pgf.get("n_axes", 1) > 1 or pgf.get("stacked"):
                rep.append(f"- Figure {n} (pgfplots source vs `{_drawn_src(P, f)}`): "
                           f"multi-axis or stacked pgfplots ({pgf.get('n_axes', 1)} axes, {len(pgf['series'])} series); "
                           f"single-panel polyline check skipped")
            else:
                try:
                    pg = {"panels": [{"panel": 0, "series": [
                        {"name": s.get("legend") or "", "points": [[float(x), float(y)] for x, y in s["points"]]}
                        for s in pgf["series"]]}]}
                    line, ok = _check_lines(P, n, fid, pg, _drawn_src(P, f), tr_text if tr_text else None, f, True)
                except ValueError as e:
                    line, ok = f"- Figure {n}: FAIL; pgfplots coordinates are not numbers ({e})", False
                rep.append(line.replace(f"- Figure {n}:", f"- Figure {n} (pgfplots source vs `{_drawn_src(P, f)}`):", 1))
                if not ok:
                    fails.append(f"figure {n} pgfplots")
    # a disputes file of another shape is read as excusing nothing (_disputes); it still fails, since it is published
    df = P / "agent/measure_disputes.json"
    if df.exists():
        try:
            d = agent_data.load_json(df.read_text())
            ok = isinstance(d, dict) and all(isinstance(v, list) and all(isinstance(x, str) for x in v) for v in d.values())
        except (ValueError, RecursionError, OSError, UnicodeDecodeError):
            ok = False
        if not ok:
            rep.append("- FAIL; `agent/measure_disputes.json` is not {\"<figure id>\": [\"<category or point id>\", ...]}")
            fails.append("measure_disputes.json shape")
    # every file in agent/data is copied into the bundle; one that no figure claims is never checked
    if (P / "agent/data").is_dir():
        names = sorted(f.name for f in (P / "agent/data").iterdir())
        mine = agent_data.claimed([f.get("id", f"fig{f['number']}") for f in man["figures"]], names)
        for name in (x for x in names if x not in mine):
            rep.append(f"- FAIL; `agent/data/{name}` belongs to no figure of the paper (a figure's data is "
                       f"`<figure id>.json` or `<figure id>_<part>.json`), so it would be published unchecked")
            fails.append(f"agent/data/{name} unclaimed")
    return rep, fails


def _check_points(P, man, n, fid, data, src, chart, out_dir):
    ch = json.loads(chart.read_text())
    # a figure with several axis pairs keeps its markers and fits per panel
    if "panel" in data or not ch.get("markers"):
        cp = (ch.get("panels") or [{}])[data.get("panel", 0)]
        xa, ya, markers = cp.get("x_axis"), cp.get("y_axis"), [m for m in cp.get("markers", []) if m.get("center_pt")]
    else:
        xa, ya, markers = ch["x_axis"], ch["y_axis"], [m for m in ch["markers"] if m.get("center_pt")]
    if not (xa and ya and markers):
        return f"- Figure {n}: FAIL; no axis fit or no vector markers to compare the points with", False
    p0 = data["points"][0]
    xkey = data.get("x_key") or next(k for k in p0 if k not in ("id", "pareto_frontier", "score", "label"))
    ykey = data.get("y_key") or ("score" if "score" in p0 else next(k for k in p0 if k not in ("id", xkey)))
    to_pos = _to_pt
    claimed, dists = set(), []
    for p in data["points"]:
        px, py = to_pos(p[xkey], xa), to_pos(p[ykey], ya)
        k, d = min(((k, ((m["center_pt"][0] - px) ** 2 + (m["center_pt"][1] - py) ** 2) ** 0.5)
                    for k, m in enumerate(markers)), key=lambda t: t[1])
        claimed.add(k)
        dists.append((p["id"], round(d, 2), px, py))
    # data values may be rounded to printed labels: derive per-point tolerance from each value's own precision & axis slope
    far = [(p["id"], d) for p, (_, d, _, _) in zip(data["points"], dists)
           if d > max(_tol_pt(p[xkey], xa), _tol_pt(p[ykey], ya), 1.5)]
    tol_pt = max((max(_tol_pt(p[xkey], xa), _tol_pt(p[ykey], ya), 1.5) for p in data["points"]), default=1.5)
    x_lo, x_hi = sorted(t["pos"] for t in xa["ticks"])[0] - 40, sorted(t["pos"] for t in xa["ticks"])[-1] + 40
    y_lo, y_hi = sorted(t["pos"] for t in ya["ticks"])[0] - 40, sorted(t["pos"] for t in ya["ticks"])[-1] + 40
    # every marker drawn in the same style as the data markers must be claimed by a data point
    # (other shapes are arrowheads, legend swatches, highlights)
    style = lambda m: (m["shape"], round(m["size_pt"]), tuple(round(v, 2) for v in (m.get("fill") or [])))
    data_styles = {style(markers[k]) for k in claimed}
    unclaimed = [m.get("nearest_text") or m["center_pt"] for k, m in enumerate(markers) if k not in claimed
                 and style(m) in data_styles and x_lo <= m["center_pt"][0] <= x_hi and y_lo <= m["center_pt"][1] <= y_hi]
    # transcription table vs JSON
    tr = (P / "agent/figures" / f"{fid}.md").read_text()
    mism = []
    for p in data["points"]:
        row = points_row(tr, p["id"])
        if row is None:
            mism.append(f"{p['id']}: no table row")
            continue
        cells = _num_cells(row)
        for key in (xkey, ykey):
            if not any(abs(v - p[key]) <= t for v, t in cells):
                mism.append(f"{p['id']}.{key}={p[key]} not in row")
    ok = not far and not mism and not unclaimed
    line = (f"- Figure {n}: {'OK' if ok else 'FAIL'}; {len(data['points'])} points, max distance to a vector "
            f"marker {max(d for _, d, _, _ in dists):.2f} pt (limit {tol_pt:.2f}); unclaimed data markers: "
            f"{len(unclaimed)}; table/JSON mismatches: {len(mism)}"
            + (f" {far}" if far else "") + (f" {unclaimed}" if unclaimed else "") + (f" {mism}" if mism else ""))
    doc = pymupdf.open(_fig_pdf(P, man, src))
    page = doc[0]
    for pid, _, px, py in dists:
        page.draw_circle((px, py), 6, color=(0.85, 0, 0.6), width=1.2)
        page.insert_text((px + 7, py - 7), pid, fontsize=6, color=(0.85, 0, 0.6))
    page.get_pixmap(dpi=200).save(out_dir / f"fig{n}_overlay.png")
    return line + f"\n  - overlay: `work/overlays/fig{n}_overlay.png` (magenta rings = published JSON values)", ok


RASTER_BAR_TOL = 0.03   # share of the axis span: measured bars agree with printed values to 0.6%
RASTER_PT_TOL = 0.02


def points_cell(row):
    """A table row's first cell as a reader sees it: the row split at its unescaped pipes, emphasis asterisks at the
    cell's ends dropped (an escaped one kept), and every backslash escape of ASCII punctuation resolved. So a point
    named "Top-1 >90%" finds the row the figure step writes as "| Top-1 \\>90% |"."""
    cell = re.split(r"(?<!\\)\|", row)[1].strip()
    cell = re.sub(r"^\*+", "", re.sub(r"(?<!\\)\*+$", "", cell))
    return _ESCAPE.sub(r"\1", cell)


def points_row(tr, name):
    """The transcription table row a points file entry is checked against: the first row whose first cell, as a
    reader sees it, is the entry's name or starts with the name and a space."""
    for r in tr.splitlines():
        if r.startswith("|"):
            c = points_cell(r)
            if c == name or c.startswith(name + " "):
                return r
    return None


def _md_tables(text):
    """Markdown tables of a transcription as lists of rows of cells (separator rows dropped)."""
    out, cur = [], []
    for l in text.split("\n") + [""]:
        if l.startswith("|"):
            cells = [c.strip().strip("*") for c in l.strip().strip("|").split("|")]
            if not all(re.fullmatch(r":?-+:?", c) for c in cells if c):
                cur.append(cells)
        elif cur:
            out.append(cur)
            cur = []
    return out


def _cell_numbers(s):
    return [float(m.replace("−", "-").replace(",", "")) for m in re.findall(r"[−-]?\d+(?:,\d{3})*(?:\.\d+)?", s)]


def _category_values(tables, cat):
    """Numbers a transcription prints for a category: its column (header cell) or its row (first cell)."""
    c, vals = _key(cat), []
    for t in tables:
        for k, h in enumerate(t[0]):
            if _key(h) == c:
                vals += [v for row in t[1:] if k < len(row) for v in _cell_numbers(row[k])]
        vals += [v for row in t[1:] if row and _key(row[0]) == c for cell in row[1:] for v in _cell_numbers(cell)]
    return vals


def _span(ax):
    v = [t[0] for t in ax["ticks"]]
    return max(v) - min(v)


def _disputes(P):
    """agent/measure_disputes.json: {"figN": ["<bar category or point id>", ...]} where the agent has checked the
    image and found the raster measurement wrong. The report lists them; they excuse nothing, since the agent that
    wrote the value would be vouching for it."""
    f = P / "agent/measure_disputes.json"
    if not f.exists():
        return {}
    try:
        d = agent_data.load_json(f.read_text())
    except (ValueError, RecursionError, OSError, UnicodeDecodeError):
        return {}
    # a file of another shape excuses nothing either; it is listed as nothing rather than crashing the check
    return {str(k): {str(x) for x in v if isinstance(x, (str, int, float))} for k, v in d.items()
            if isinstance(v, list)} if isinstance(d, dict) else {}


def _panel_sections(text):
    """{panel letter: its part of a transcription}, split at bold panel headings ("**a ...", "**b: ...",
    "**Panel C: ...")."""
    out, cur = {}, None
    for l in text.split("\n"):
        m = re.match(r"\*\*(?:Panel\s+)?\(?([a-hA-H])\)?(?=[\s.:)*])", l)
        if m:
            cur = m.group(1).lower()
            out.setdefault(cur, "")
        if cur:
            out[cur] += l + "\n"
    return out


def _disputed(excused):
    """The report's note on a figure's measure disputes: a count, since the entries are the agent's own text and the
    report is published."""
    return (f"; {len(excused)} measured value{'s' if len(excused) != 1 else ''} disputed in agent/measure_disputes.json "
            f"(excuses nothing)" if excused else "")


def _check_raster_bars(P, n, fid, raster, tr_text):
    """Bars that raster_chart.py measured and labelled with a category, against the values the transcription's
    tables give for that category: the tables of the panel's own part when the panel has a letter that the
    transcription heads a part with (one category is often in several panels, on different scales)."""
    all_tables, sections = _md_tables(tr_text), _panel_sections(tr_text)
    excused = _disputes(P).get(fid, set())
    given, far, absent, skipped = [], [], [], 0
    for p in raster["panels"]:
        if not p.get("y_axis"):
            continue
        tables = _md_tables(sections[p["letter"]]) if p.get("letter") in sections else all_tables
        span = _span(p["y_axis"])
        for s in p["series"]:
            for b in s.get("bars", []):
                cat = b.get("category")
                if not cat:
                    skipped += 1
                    continue
                vals = _category_values(tables, cat)
                if not vals:
                    absent.append(cat)
                    continue
                err = min(abs(v - b["top"]) for v in vals) / span
                given.append(err)
                if err > RASTER_BAR_TOL:
                    far.append(f"panel {p['panel']} {cat}: measured {b['top']:g}, nearest transcribed "
                               f"{min(vals, key=lambda v: abs(v - b['top'])):g} ({err:.1%} of the axis span)")
    if not given:
        return None, True
    ok = not far
    line = (f"- Figure {n} (bars measured in the image, `work/charts/{fid}_raster.json`): {'OK' if ok else 'FAIL'}; "
            f"{len(given)} bar{'s' if len(given) != 1 else ''} with a category label {'have' if len(given) != 1 else 'has'} a transcription table value for that category, max "
            f"difference {max(given):.1%} of the axis span (limit {RASTER_BAR_TOL:.0%})"
            + (f"; FAIL: {far[:6]}" if far else "")
            + (f"; categories with no table value (not compared): {sorted(set(absent))[:8]}" if absent else "")
            + (f"; bars without a category label (not compared): {skipped}" if skipped else "")
            + _disputed(excused))
    return line, ok


def _check_points_raster(P, n, fid, data, raster):
    """Data JSON points of a raster figure against the markers raster_chart.py measured (data coordinates)."""
    panels = [p for p in raster["panels"] if p.get("x_axis") and p.get("y_axis")]
    k = data.get("panel", 0)
    if not (0 <= k < len(panels)):
        return f"- Figure {n}: FAIL; no measured panel {k} with both axes in `work/charts/{fid}_raster.json`", False
    p = panels[k]
    xs, ys = _span(p["x_axis"]), _span(p["y_axis"])
    markers = [m for s in p["series"] for m in s.get("markers", []) if m.get("x") is not None]
    if not markers:
        return f"- Figure {n}: FAIL; no markers measured in panel {k} of `work/charts/{fid}_raster.json`", False
    p0 = data["points"][0]
    xkey = data.get("x_key") or next(k for k in p0 if k not in ("id", "pareto_frontier", "score", "label"))
    ykey = data.get("y_key") or ("score" if "score" in p0 else next(k for k in p0 if k not in ("id", xkey)))
    excused = _disputes(P).get(fid, set())
    claimed, far, worst = set(), [], 0.0
    for q in data["points"]:
        j, d = min(((j, max(abs(m["x"] - q[xkey]) / xs, abs(m["y"] - q[ykey]) / ys)) for j, m in enumerate(markers)),
                   key=lambda t: t[1])
        claimed.add(j)
        if d > RASTER_PT_TOL:
            far.append(f"{q['id']}: nearest measured marker ({markers[j]['x']:g}, {markers[j]['y']:g}), {d:.1%} of the axis span")
        else:
            worst = max(worst, d)
    rows = [l for l in (P / "agent/figures" / f"{fid}.md").read_text().splitlines() if l.startswith("|")]
    first = lambda r: r.split("|")[1].strip().strip("*")
    mism = []
    for q in data["points"]:
        row = next((r for r in rows if first(r) == str(q["id"]) or first(r).startswith(f"{q['id']} ")), None)
        if row is None:
            mism.append(f"{q['id']}: no table row")
            continue
        for key in (xkey, ykey):
            if not any(abs(v - q[key]) <= t for v, t in _num_cells(row)):
                mism.append(f"{q['id']}.{key}={q[key]} not in row")
    unclaimed = len(markers) - len(claimed)
    ok = not far and not mism
    line = (f"- Figure {n}: {'OK' if ok else 'FAIL'}; {len(data['points'])} points against the markers measured in "
            f"the image (`work/charts/{fid}_raster.json`, panel {k}): max difference {worst:.1%} of the axis span "
            f"(limit {RASTER_PT_TOL:.0%}); measured markers no point claims: {unclaimed} (not a failure: legend and "
            f"annotation dots are measured too); points far from every measured marker: {len(far)}"
            + (f" {far[:6]}" if far else "") + f"; table/JSON mismatches: {len(mism)}" + (f" {mism[:6]}" if mism else "")
            + _disputed(excused))
    return line, ok


def _reading_points(reading, panel_no):
    """{series key: (name, [(x, y, status)])} of one panel of a crop_read.py reading."""
    out = {}
    for p in (reading or {}).get("panels", []):
        if p["panel"] != panel_no:
            continue
        for s in p["series"]:
            names = s["name"] if isinstance(s["name"], list) else [s["name"]]
            out[_key(names[0])] = (names, [(q["x"], q["y"], q["status"]) for q in s["points"]])
    return out


def _check_lines_raster(P, n, fid, data, raster, reading, tr_text):
    """Line data of a raster figure: each point against the model reading of the same series at that x where the
    pixel measurement confirms that reading (crop_read.py status "confirmed"), else against the curves, markers and
    dots raster_chart.py measured in that panel. A point that matches neither fails."""
    panels = raster.get("panels") or []
    tol_share = RASTER_PT_TOL
    total, by_read, by_pixel, unchecked, far, names_missing, nopanel = 0, [], 0, 0, [], [], []
    for k, dp in enumerate(data["panels"]):
        idx = dp.get("panel", k)
        if not (0 <= idx < len(panels)) or not panels[idx].get("y_axis"):
            nopanel.append(f"panel {idx}")
            continue
        rp = panels[idx]
        yspan, xspan = _span(rp["y_axis"]), (_span(rp["x_axis"]) if rp.get("x_axis") else None)
        read = _reading_points(reading, rp["panel"])
        # the tracks of each measured colour: a series is checked against the colour it lies on, not against any
        # line of the panel, so a value moved onto another line is caught without a reading
        by_colour = {}
        for s in rp["series"]:
            trs = [sorted(tuple(v) for v in c if v[0] is not None) for c in s.get("curves") or []]
            trs += [sorted((m["x"], m["y"]) for m in s.get(kind) or [] if m.get("x") is not None)
                    for kind in ("markers", "dotted_line_dots")]
            by_colour.setdefault(s["color"], []).extend(t for t in trs if t)
        tracks = [t for trs in by_colour.values() for t in trs]

        def at(trs, x, gap=0.06):
            vals = []
            for tr in trs:
                lo = [t for t in tr if t[0] <= x]
                hi = [t for t in tr if t[0] >= x]
                if xspan and lo and hi and hi[0][0] - lo[-1][0] <= gap * xspan:
                    a, b = lo[-1], hi[0]
                    vals.append(a[1] if b[0] == a[0] else a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]))
            return vals
        owned = []
        for s in dp.get("series", []):
            name = s.get("name") or s.get("label") or s.get("legend") or ""
            if name and _key(name) not in _key(tr_text or ""):
                names_missing.append(name)
            pts = [(float(q[0]), float(q[1])) for q in s.get("points") or []]
            # every colour the series fits is its own: series that share values (a scenario branching off a base
            # line) fit each other's colours, and the branch may be drawn where no track was measured
            own = []
            if xspan:
                for c, trs in by_colour.items():
                    d = [min(abs(v - y) for v in vals) / yspan for x, y in pts if (vals := at(trs, x))]
                    if len(d) >= max(2, len(pts) // 3) and st.median(d) <= tol_share / 2:
                        own.append(c)
            owned.append(own)
        for k2, s in enumerate(dp.get("series", [])):
            name = s.get("name") or s.get("label") or s.get("legend") or ""
            rs = next((v for kk, v in read.items() if kk and _key(name) and (kk in _key(name) or _key(name) in kk)), None)
            own = owned[k2]
            for q in s.get("points") or []:
                x, y = float(q[0]), float(q[1])
                total += 1
                hit = None
                if rs and xspan:
                    hit = next((ry for rx, ry, stt in rs[1] if not isinstance(rx, str) and abs(rx - x) <= 0.005 * xspan
                                and stt == "confirmed"), None)
                if hit is not None:
                    d = abs(hit - y) / yspan
                    by_read.append(d)
                    if d > tol_share:
                        far.append(f"{name} x={x:g}: {y:g} vs read {hit:g} ({d:.1%} of the axis span)")
                    continue
                vals = at(tracks, x)
                # own tracks are bridged over wider gaps: a measured track breaks where another line crosses it
                own_vals = [at(by_colour[c], x, gap=0.15) for c in own]
                if any(abs(v - y) / yspan <= tol_share for v in vals):
                    if own and all(own_vals) and not any(abs(v - y) / yspan <= tol_share for vs in own_vals for v in vs):
                        # on another colour's line, and every colour of its own has a measured line here that it is
                        # off: the value was taken from the wrong series. Where one of its colours has no measured line
                        # at this x it stays a match, since that colour may draw it there
                        vals = [v for vs in own_vals for v in vs]
                        d = min(abs(v - y) for v in vals) / yspan
                        far.append(f"{name} x={x:g}: {y:g} lies on a line of another colour, not on the measured line "
                                   f"of its own colour ({min(vals, key=lambda v: abs(v - y)):.4g}, {d:.1%} of the axis span)")
                    else:
                        by_pixel += 1
                else:
                    unchecked += 1
    excused = _disputes(P).get(fid, set())
    # a value is published only when code confirmed it in the image: a reading whose runs agree but that no pixel
    # measurement confirms is a model vouching for itself, and a value that matches nothing is not checked at all
    ok = not far and not names_missing and not nopanel and not unchecked
    line = (f"- Figure {n}: {'OK' if ok else 'FAIL'}; {total} published raster values: "
            + (f"{len(by_read)} against the model reading of the same series where the pixel measurement confirms it "
               f"(`work/charts/{fid}_reading.json`" + (f", max difference {max(by_read):.1%} of the axis span" if by_read else "")
               + f", limit {tol_share:.0%}), " if reading else "no model reading (`crop_read.py` not run), ")
            + f"{by_pixel} on a curve or marker measured in the image, {unchecked} with neither (FAIL: not checked)"
            + (f"; FAIL: {far[:6]}" if far else "") + (f"; series names missing from the transcription: {names_missing[:5]}" if names_missing else "")
            + (f"; no measured panel: {nopanel}" if nopanel else "")
            + _disputed(excused))
    return line, ok


def _reading_summary(P, n, fid):
    """One report line per crop_read.py reading of the figure: how many read values are confirmed, agree or need a look."""
    lines = []
    for f in sorted((P / "work/charts").glob(f"{fid}*_reading.json")):
        r = json.loads(f.read_text())
        if r.get("figure") != fid:
            continue
        c = r.get("counts", {})
        lines.append(f"- Figure {n} (model reading of the image, `work/charts/{f.name}`): {sum(c.values())} values; "
                     f"confirmed by the pixel measurement {c.get('confirmed', 0)}, runs agree {c.get('runs agree', 0)}, "
                     f"given by one run only {c.get('one run', 0)}, runs or pixels disagree (check on the image) "
                     f"{c.get('check', 0)}" + (f"; unreadable answers: {r['problems']}" if r.get("problems") else "")
                     + " (proposals for the transcription, not a check of it)")
    return lines

def _tesseract():
    exe = safe_exec.which("tesseract") or "tesseract"
    return exe if Path(exe).exists() else None


def _raster_image(P, man, f, vector=False):
    """A 300 dpi PNG of a figure for OCR: the source image (TeX route), the figure's region of the PDF (PDF route),
    or a render of a vector figure file whose text has no text layer."""
    if vector:
        out = Path(tempfile.mkdtemp()) / "fig.png"
        src = f.get("source_file") or _drawn_src(P, f)
        pymupdf.open(_fig_pdf(P, man, src))[0].get_pixmap(dpi=300).save(out)
        return out
    if f.get("source_file") and Path(f["source_file"]).suffix.lower() in (".png", ".jpg", ".jpeg"):
        sroot = _src_root(P, man)
        src = _confine((sroot, P / "work/pages"), sroot / f["source_file"])
        return src if src.exists() else None
    if f.get("bbox") and f.get("page") and (P / "raw/paper.pdf").exists():
        doc = pymupdf.open(P / "raw/paper.pdf")
        out = Path(tempfile.mkdtemp()) / "fig.png"
        doc[int(f["page"]) - 1].get_pixmap(dpi=300, clip=pymupdf.Rect(f["bbox"])).save(out)
        return out
    return None


OCR_FAIL = 80     # confidence from which an OCR word the transcription lacks fails the run (warning from 60)


# Tesseract's command line after the image, the environment variables set for it, and how its TSV is read. The OCR
# cache key holds all of it, so a change here misses every old entry; format numbers the cache's own layout. --oem 1
# pins the LSTM engine, which the default picks only when the language data has it, and OMP_THREAD_LIMIT=1 one thread,
# so that neither the data nor the machine's core count changes the reading.
OCR_SETTINGS = {"args": ["stdout", "-l", "eng", "--oem", "1", "--psm", "11", "tsv"], "env": {"OMP_THREAD_LIMIT": "1"},
                "min_conf": 60, "words": "[a-z]{4,}", "normalize": "NFKC", "format": 1}
_OCR_TOOL, _FILE_SHA = {}, {}


def _stat_key(p):
    s = Path(p).stat()
    return (str(p), s.st_ino, s.st_size, s.st_mtime_ns)


def _sha256_file(p):
    k = _stat_key(p)
    if k not in _FILE_SHA:
        _FILE_SHA[k] = hashlib.sha256(Path(p).read_bytes()).hexdigest()
    return _FILE_SHA[k]


def _ocr_identity(exe):
    """What decides Tesseract's reading besides the image and OCR_SETTINGS: its --version text (Tesseract, Leptonica
    and the image libraries) and the SHA-256 of the language data it loads, eng.traineddata, configs/tsv and the Greek
    data ell.traineddata (None when it isn't installed) in the folder --list-langs names (TESSDATA_PREFIX moves it, and
    --list-langs follows). None when any of the rest can't be read."""
    try:
        k = _stat_key(exe)
        if k not in _OCR_TOOL:
            run = lambda *a: safe_exec.run([exe, *a], capture_output=True, stdin=safe_exec.DEVNULL)
            v, l = run("--version"), run("--list-langs")
            m = re.search(rb'List of available languages in "([^"\n]+)"', l.stdout + l.stderr)
            _OCR_TOOL[k] = ((v.stdout + v.stderr).decode("utf-8", "replace").strip() if v.returncode == 0 else "",
                            Path(m.group(1).decode("utf-8", "replace")) if l.returncode == 0 and m else None)
        version, data = _OCR_TOOL[k]
        if not version or data is None:
            return None
        ell = data / "ell.traineddata"
        return {"tesseract": version, "data": {**{n: _sha256_file(data / n) for n in ("eng.traineddata", "configs/tsv")},
                                               "ell.traineddata": _sha256_file(ell) if ell.exists() else None}}
    except OSError:
        return None


_own = owned.own


def _cache_folder(cache):
    """A descriptor for the OCR cache folder, made with mode 0700 when it is missing, or None when it is a symlink, not
    a directory, or not this user's own (owned.folder): the cache is then off, with no reads and no writes. Each entry
    is opened through it, so the folder checked is the folder read."""
    return owned.folder(cache)


def _cached_words(folder, name):
    """The {word: confidence} entry name holds in the cache folder (a descriptor), or None: a missing entry, a symlink,
    anything that isn't a regular file of this user's own (owned.read_json), or anything that isn't such an object is
    a miss."""
    words = owned.read_json(folder, name)
    if isinstance(words, dict) and all(isinstance(w, str) and type(c) in (int, float) and math.isfinite(c)
                                       for w, c in words.items()):
        return dict(sorted(words.items()))
    return None


def _ocr_words(img, cache=None):
    """{word: best confidence}, sorted by word, for the words of OCR_SETTINGS["words"] that Tesseract reads at
    confidence OCR_SETTINGS["min_conf"] or more. With a cache folder (<paper>/cache/ocr) a result is kept there under
    a SHA-256 of the image, _ocr_identity and OCR_SETTINGS, so a rerun on the same image with the same Tesseract
    costs nothing. Nothing is cached when any part of that key can't be read, and an entry that isn't a
    {word: confidence} object is a miss and is written again. Every part of the key can be worked out from the paper
    folder, so the cache reads only entries the validator itself wrote: the folder and each entry must be this user's
    own and writable by no one else (_cache_folder, _cached_words). The folder is not published."""
    exe = _tesseract()
    if not exe or not img:
        return None
    folder = None
    if cache:
        ident = _ocr_identity(exe)
        if ident is not None:
            folder = _cache_folder(cache)
    try:
        return _ocr_run(exe, img, ident if folder is not None else None, folder)
    finally:
        if folder is not None:
            os.close(folder)


def _ocr_run(exe, img, ident, folder):
    """_ocr_words with the cache folder open (folder, a descriptor, or None for no cache). The TSV words of the same
    Tesseract call are kept for this run as the image-text check's as_is pass (_RUN_TOKENS), so it costs no call."""
    sha = hashlib.sha256(Path(img).read_bytes()).hexdigest()
    name = None
    if folder is not None:
        key = {"image": sha, **ident, "settings": OCR_SETTINGS}
        name = hashlib.sha256(json.dumps(key, sort_keys=True).encode()).hexdigest() + ".json"
        words = _cached_words(folder, name)
        if words is not None:
            return words
    tokens = _tess_tokens(exe, img)
    if tokens is None:
        return None
    _RUN_TOKENS[_run_key(sha, "as_is", "eng", _ocr_identity(exe))] = tokens
    words = _words_of(tokens)
    if name:
        # Written whole or not at all (owned.write_text): a write that fails leaves the result uncached; the words read
        # this run still count.
        owned.write_text(folder, name, json.dumps(words, sort_keys=True))
    return words


def _tess_tokens(exe, img, lang="eng"):
    """{text: best confidence} of the words (TSV rows) Tesseract reads in img with OCR_SETTINGS, its language set to
    lang, at confidence OCR_SETTINGS["min_conf"] or more, each text as read; None when Tesseract fails (warned)."""
    args = list(OCR_SETTINGS["args"])
    args[args.index("-l") + 1] = lang
    # a resolved path: Leptonica cannot open some symlinked paths (/tmp on macOS) when Tesseract runs from Python
    r = safe_exec.run([exe, str(Path(img).resolve()), *args], capture_output=True,
                       stdin=safe_exec.DEVNULL, env={**os.environ, **OCR_SETTINGS["env"]})
    if r.returncode != 0:
        err = r.stderr.decode("utf-8", "replace").strip().splitlines()
        WARNINGS.append(f"OCR failed on `{img}` (tesseract exit {r.returncode}: {err[0][:160] if err else 'no message'}); "
                        f"the OCR checks of that figure did not run")
        return None
    tokens = {}
    for row in r.stdout.decode("utf-8", "replace").splitlines()[1:]:
        cols = row.split("\t")
        # plot marks and map tiles come back as words at low confidence ("green" at 7 in a hexagon map)
        if len(cols) == 12 and cols[11] and float(cols[10] or -1) >= OCR_SETTINGS["min_conf"]:
            tokens[cols[11]] = max(tokens.get(cols[11], 0), round(float(cols[10]), 1))
    return dict(sorted(tokens.items()))


def _words_of(tokens):
    """The words of OCR_SETTINGS["words"] in tokens ({text: confidence}), after OCR_SETTINGS["normalize"] and
    lowercasing, each at its best confidence, sorted by word."""
    words = {}
    for t, c in tokens.items():
        for w in re.findall(OCR_SETTINGS["words"], unicodedata.normalize(OCR_SETTINGS["normalize"], t).lower()):
            words[w] = max(words.get(w, 0), c)
    return dict(sorted(words.items()))


# The image-text check (check_figure_text) reads a raster figure's image in these passes, in this order: the image as
# OCR_SETTINGS reads it for the recall check (as_is), turned a quarter clockwise (labels set vertically), black where
# its ITU-R 601 luma is under 160, 96 or 128 and white elsewhere (light text on colour, faint text), and scaled 2x with
# MuPDF's smooth scaling (small labels). A pass after as_is runs only while the figure's image text holds a word of 4+
# letters, a short word of IMAGE_TEXT_SHORT or a number that no pass so far has read. short_cap is the most short words
# and spelled forms (IMAGE_TEXT_SPELLED) a figure's image text may leave unread; format numbers the passes and the
# cache layout of their entries, so a change to either misses every old entry.
IMAGE_TEXT = {"passes": ("as_is", "turned", "grey160", "grey96", "grey128", "upscaled"), "short_cap": 12, "format": 1}
# short words that change what a line says: each must be read, whatever the cap
IMAGE_TEXT_SHORT = frozenset(("no not non nor isn don won nil off on up out min max low hi lo all any few one two six "
                              "ten or").split())
# words the prompt asks the model to write for a symbol it can't type: a word is read when OCR reads it as a word or
# reads one of its symbols
IMAGE_TEXT_SPELLED = {"squared": ("²",), "cubed": ("³",), "above": ("≥", "⩾"), "below": ("≤", "⩽"), "to": ("–", "—"),
                      "and": ("&",), "um": ("µm", "μm"), "micrometer": ("µm", "μm"), "micrometers": ("µm", "μm"),
                      "dollars": ("$",), "euros": ("€",), "pounds": ("£",), "yen": ("¥",)}
# a Greek letter's name, and the letters Tesseract's Greek data (ell) may read for it. A letter that looks like a Latin
# letter (α, ο, ν, ρ, χ, γ, ι, κ, υ, and the capitals Α Β Ε Ζ Η Ι Κ Μ Ν Ο Ρ Τ Υ Χ) is left out: the Greek data reads
# Latin text as it, so reading it vouches for nothing, and a name with no letter left (alpha) is never read this way.
GREEK_NAMES = {"alpha": "", "beta": "β", "gamma": "", "delta": "δΔ", "epsilon": "εϵ", "zeta": "ζ", "eta": "η",
               "theta": "θϑΘ", "iota": "", "kappa": "", "lambda": "λΛ", "mu": "μ", "nu": "", "xi": "ξΞ", "omicron": "",
               "pi": "πϖΠ", "rho": "", "sigma": "σςΣ", "tau": "τ", "upsilon": "", "phi": "φϕΦ", "chi": "", "psi": "ψΨ",
               "omega": "ωΩ"}
_SCRIPT_DIGITS = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉", "01234567890123456789")
_NUMBER = re.compile(r"[0-9]+(?:[.,][0-9]+)*")
_FIGURE_IMG = {}


def _fold(s):
    """s lowercased after NFKC, with combining marks taken off (é reads e): the model's alphabet has no accented letter,
    so a label printed Cramér can only come back as Cramer. Only what that alphabet can't write is folded."""
    s = unicodedata.normalize("NFKD", unicodedata.normalize("NFKC", s))
    return unicodedata.normalize("NFKC", "".join(ch for ch in s if not unicodedata.combining(ch))).lower()


def _numbers(s):
    """The digit strings of s, each with its separators (7.5, 1,000): a superscript or subscript digit run is a number
    of its own, so 10² holds 10 and 2, never 102."""
    scripts = re.findall(r"[⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉]+", s)
    rest = unicodedata.normalize("NFKC", re.sub(r"[⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉]+", " ", s))
    return _NUMBER.findall(rest) + [x.translate(_SCRIPT_DIGITS) for x in scripts]


def _count(n, noun):
    return f"{n} {noun}{'' if n == 1 else 's'}"


def _read_lines(body):
    """A figure file's image text: the text of each line that starts "- Read:", without blocks.json's model_text
    markers around it. Every such line counts, marked or not."""
    o, c = _BLOCKS["model_text"]["open"], _BLOCKS["model_text"]["close"]
    out = []
    for m in re.finditer(r"(?m)^- Read:[ \t]*(.*?)[ \t]*$", body):
        t = m.group(1)
        if t.startswith(o) and t.endswith(c) and len(t) >= len(o) + len(c):
            t = t[len(o):len(t) - len(c)]
        out.append(t)
    return out


def image_text_verdict(lines, read, read_greek):
    """Whether OCR reads, in the image, what a raster figure's image text (lines) says the image prints: a dict with
    ok, reasons (a list of word, short word, number, Greek letter, short words: the rules not met), passes (the passes
    read, in order), words and numbers (how many the lines hold), unchecked (short words and spelled forms left
    unread) and unread (per reason, what was not read; for tests, never reported). read(name) gives
    {text: confidence} for a pass of IMAGE_TEXT, or None when OCR could not run; read_greek() the same for the Greek
    data, run only when a Greek letter's name isn't read as a word. The rules:
    - every word of 4+ letters is read as a word (_fold), or is a spelled form whose symbol is read;
    - every short word of IMAGE_TEXT_SHORT is read as a word;
    - every number is read as the same digit string, separators included (7.5 read as 75 is not read);
    - every Greek letter's name is read as a word, or the Greek data reads one of its letters (GREEK_NAMES);
    - other short words and unread spelled forms are at most IMAGE_TEXT["short_cap"].
    Nothing in the lines vouches for anything: the reads come from the image alone."""
    text = " ".join(lines)
    words = re.findall(r"[a-z]+", _fold(text))
    numbers = _numbers(text)
    raw, passes = [], []
    for name in IMAGE_TEXT["passes"]:
        got = read(name)
        passes.append(name)
        raw += list(got or {})
        U = {w for t in raw for w in re.findall(r"[a-z]+", _fold(t))}
        have = {n for t in raw for n in _numbers(t)}
        long_ = [w for w in words if len(w) >= 4 and w not in U and w not in IMAGE_TEXT_SPELLED and w not in GREEK_NAMES]
        short = [w for w in words if w in IMAGE_TEXT_SHORT and w not in U]
        nums = [n for n in numbers if n not in have]
        if not (long_ or short or nums):
            break
    sym = "".join(raw)
    spelled_unread = [w for w in words if w in IMAGE_TEXT_SPELLED and w not in U
                      and not any(s in sym for s in IMAGE_TEXT_SPELLED[w])]
    greek = [w for w in words if w in GREEK_NAMES and w not in U]
    if greek:
        letters = "".join(read_greek() or {})
        greek = [w for w in greek if not any(ch in letters for ch in GREEK_NAMES[w])]
    other_short = [w for w in words if len(w) <= 3 and w not in U and w not in IMAGE_TEXT_SHORT
                   and w not in IMAGE_TEXT_SPELLED and w not in GREEK_NAMES]
    unchecked = len(other_short) + len(spelled_unread)
    unread = {"word": long_, "short word": short, "number": nums, "Greek letter": greek,
              "short words": other_short + spelled_unread if unchecked > IMAGE_TEXT["short_cap"] else []}
    reasons = [k for k, v in unread.items() if v]
    return {"ok": not reasons, "reasons": reasons, "passes": passes, "words": len(words), "numbers": len(numbers),
            "unchecked": unchecked, "unread": unread}


def _pass_image(img, name, folder):
    """img as pass name reads it, written to a PNG in folder (img itself for as_is)."""
    if name == "as_is":
        return img
    pix = pymupdf.Pixmap(str(img))
    if pix.alpha:
        pix = pymupdf.Pixmap(pix, 0)
    if pix.n not in (1, 3):
        pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
    out = Path(folder) / f"{name}.png"
    if name == "upscaled":
        pymupdf.Pixmap(pix, pix.width * 2, pix.height * 2, None).save(out)
        return out
    import numpy as np
    a = np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width, pix.n)
    if name == "turned":
        a = np.ascontiguousarray(np.rot90(a, 3))
    elif name.startswith("grey"):
        luma = a[..., 0] if pix.n == 1 else a[..., 0] * 0.299 + a[..., 1] * 0.587 + a[..., 2] * 0.114
        a = np.where(luma < int(name[4:]), 0, 255).astype(np.uint8)
    else:
        raise ValueError(name)
    h, w = a.shape[:2]
    cs = pymupdf.csGRAY if a.ndim == 2 or a.shape[2] == 1 else pymupdf.csRGB
    pymupdf.Pixmap(cs, w, h, a.tobytes(), False).save(out)
    return out


def _tokens_name(sha, ident, name, lang):
    """The cache entry of a pass's TSV words: the image's SHA-256, _ocr_identity, OCR_SETTINGS, the pass, its language
    and IMAGE_TEXT's format."""
    key = {"image": sha, **ident, "settings": OCR_SETTINGS, "pass": name, "lang": lang, "image_text": IMAGE_TEXT["format"]}
    return hashlib.sha256(json.dumps(key, sort_keys=True).encode()).hexdigest() + ".json"


# {(image SHA-256, pass, language, _ocr_identity): tokens} for this run, so no pass reads an image twice: _ocr_run puts
# the recall check's own read here as the as_is eng pass
_RUN_TOKENS = {}


def _run_key(sha, name, lang, ident):
    return (sha, name, lang, json.dumps(ident, sort_keys=True))


def _image_tokens(img, name, cache=None, lang="eng"):
    """{text: best confidence} of the TSV words Tesseract reads at confidence OCR_SETTINGS["min_conf"] or more in pass
    name of IMAGE_TEXT over img, with language lang (eng, or ell for the Greek data), text as read; None when OCR can't
    run (or the Greek data isn't installed: a Greek letter is then never read). Cached as _ocr_words caches, one entry
    per pass and language; the as_is eng pass is the recall check's own read when this run made it (_ocr_run)."""
    exe = _tesseract()
    if not exe or not img:
        return None
    sha = hashlib.sha256(Path(img).read_bytes()).hexdigest()
    ident = _ocr_identity(exe)
    if lang == "ell" and (ident is None or not ident["data"].get("ell.traineddata")):
        note = ("OCR: the Greek language data (ell.traineddata) is not installed, so no Greek letter a figure's image "
                "text names can be read")
        if note not in WARNINGS:
            WARNINGS.append(note)
        return None
    key = _run_key(sha, name, lang, ident)
    folder = _cache_folder(cache) if cache and ident is not None else None
    try:
        entry = _tokens_name(sha, ident, name, lang) if folder is not None else None
        cached = _cached_words(folder, entry) if entry else None
        tokens = _RUN_TOKENS[key] if key in _RUN_TOKENS else cached
        if key not in _RUN_TOKENS and tokens is None:
            tmp = tempfile.mkdtemp()
            try:
                tokens = _tess_tokens(exe, _pass_image(img, name, tmp), lang)
            finally:
                for p in Path(tmp).iterdir():
                    p.unlink()
                os.rmdir(tmp)
        if tokens is not None and entry and cached is None:
            # written whole or not at all (owned.write_text); a write that fails leaves the pass uncached
            owned.write_text(folder, entry, json.dumps(tokens, sort_keys=True))
    finally:
        if folder is not None:
            os.close(folder)
    _RUN_TOKENS[key] = tokens
    return tokens


def _misreads(P):
    """agent/ocr_misreads.json: {"figN": ["word", ...]}, words the agent says it checked in the image and found
    misread. The report counts them; they excuse nothing, since the agent that wrote the transcription would be
    vouching for it. A file of another shape reads as nothing here (excuse_counts fails it)."""
    f = P / "agent/ocr_misreads.json"
    if not f.exists():
        return {}
    try:
        d = agent_data.load_json(f.read_text())
    except (ValueError, RecursionError, OSError, UnicodeDecodeError):
        return {}
    return {str(k): {x for x in v if isinstance(x, str)} for k, v in d.items()
            if isinstance(v, list)} if isinstance(d, dict) else {}


def _misreads_shape_ok(P):
    """True when agent/ocr_misreads.json is missing or is {"<figure id>": ["<word>", ...]}."""
    f = P / "agent/ocr_misreads.json"
    if not f.exists():
        return True
    try:
        d = agent_data.load_json(f.read_text())
    except (ValueError, RecursionError, OSError, UnicodeDecodeError):
        return False
    return isinstance(d, dict) and all(isinstance(v, list) and all(isinstance(x, str) for x in v) for v in d.values())


def _listed(n):
    """The report's note on a figure's entries in agent/ocr_misreads.json: a count, since the entries are the agent's
    own words and the report is published."""
    return (f"; {n} word{'s' if n != 1 else ''} listed in agent/ocr_misreads.json (excuses nothing)" if n else "")


def figure_id(f):
    """A figure's id in check/figure_reference.json: its manifest id when that is a non-empty string, else
    fig<number>."""
    i = f.get("id")
    return i if isinstance(i, str) and i else f"fig{f.get('number')}"


def _chart_files(P, f):
    """The work/charts files of a figure that exist: one per source file and one for its drawn region."""
    cfs = [P / "work/charts" / f"{Path(s).stem}.json" for s in (f.get("sources") or [f.get("source_file")]) + [_drawn_src(P, f)] if s]
    return [c for c in cfs if c.exists()]


def _printed_lines(cfs):
    """The non-blank lines of the text blocks in the chart files cfs: what the figure prints in its text layer."""
    return [l for c in cfs for b in json.loads(c.read_text())["text_blocks"] for l in b["text"].split("\n") if l.strip()]


_VOCAB, _FIGURE_OCR = {}, {}


def _paper_vocab(P, man):
    """The 4+ letter words of the paper's text layer: OCR words outside it are mostly misreads of plot marks."""
    key = str(P)
    if key not in _VOCAB:
        pdf = P / man.get("text_pdf", "work/text.pdf" if (P / "work/text.pdf").exists() else "raw/paper.pdf")
        _VOCAB[key] = set(re.findall(r"[a-z]{4,}", _fig_norm(" ".join(p.get_text() for p in pymupdf.open(pdf)))))
    return _VOCAB[key]


def _figure_ocr(P, man, f, cache):
    """(image, words) for a figure with no printed line: image is "raster", "vector" (a figure file whose text is drawn
    as outlines) or None when no image is found or its page or box can't be read; words is {word: confidence} of what
    OCR reads in it (OCR_SETTINGS) that the paper prints somewhere (_paper_vocab), {} with no image, or None when OCR did
    not run. Kept for the run, so the figure check and check/figure_reference.json read one OCR."""
    key = (str(P), json.dumps(f, sort_keys=True, default=str))
    if key not in _FIGURE_OCR:
        vector = bool(_chart_files(P, f))
        try:
            img = _raster_image(P, man, f, vector=vector)
        except Exception:       # a page or box the PDF doesn't have: no image, so nothing to check a transcription by
            img = None
        if img is None:
            _FIGURE_OCR[key] = (None, {})
        else:
            try:
                words = _ocr_words(img, cache)
            except OSError:
                words = None
            if words is not None:
                vocab = _paper_vocab(P, man)
                words = {w: c for w, c in words.items() if w in vocab}
            _FIGURE_OCR[key] = ("vector" if vector else "raster", words)
        _FIGURE_IMG[key] = img
    return _FIGURE_OCR[key]


def _figure_image(P, man, f, cache):
    """The image _figure_ocr read for a figure with no printed line (None when it found none)."""
    _figure_ocr(P, man, f, cache)
    return _FIGURE_IMG.get((str(P), json.dumps(f, sort_keys=True, default=str)))


def figure_reference(P, man, f, cache=None):
    """What a figure's transcription can be checked against: {"printed_lines": the non-blank lines of its text layer,
    "ocr_words": for a figure with none, how many words OCR reads in its image at confidence OCR_FAIL or more that the
    paper prints elsewhere (4+ letters): 0 with no image, None when OCR did not run}. ocr_words is None for a figure
    with printed lines, whose transcription is checked line by line. A transcription of a figure with neither passes
    nothing (check_figure_text), and the worklist asks for none."""
    cfs = _chart_files(P, f)
    printed = len(_printed_lines(cfs))
    if printed:
        return {"printed_lines": printed, "ocr_words": None}
    _, words = _figure_ocr(P, man, f, cache)
    return {"printed_lines": 0, "ocr_words": None if words is None else sum(c >= OCR_FAIL for c in words.values())}


def write_figure_reference(P, man, cache=None):
    """(report lines, failures) for <paper>/check/figure_reference.json, written on every run: {"version": 1,
    "figures": {"<figure id>": figure_reference(...)}} for each figure with no printed line, by figure_id; an id two
    figures share gets no entry. The folder must be the validator's own (owned.folder); a run that can't write the file
    fails, so no reader takes an older one for this run's."""
    refs, seen = {}, Counter(figure_id(f) for f in man["figures"])
    for f in man["figures"]:
        fid = figure_id(f)
        if seen[fid] == 1:
            r = figure_reference(P, man, f, cache)
            if r["printed_lines"] == 0:
                refs[fid] = r
    text = json.dumps({"version": 1, "figures": dict(sorted(refs.items()))}, indent=1, sort_keys=True) + "\n"
    fd = owned.folder(P / "check")
    ok = fd is not None
    if ok:
        try:
            ok = owned.write_text(fd, "figure_reference.json", text)
        finally:
            os.close(fd)
    if ok:
        return [f"- `check/figure_reference.json`: {len(refs)} figure{'s' if len(refs) != 1 else ''} with no printed "
                f"line"], []
    return ["- FAIL; `check/figure_reference.json` could not be written (`check/` must be a folder of this user's own, "
            "not a symlink, writable by no one else)"], ["figure reference not written"]


# where a printed word's parts meet in a way lowercasing hides: a small letter before a capital (LlamaExtract) and a
# capital before a capital and a small letter (LLaMAExtract). Hyphens, digits and every other non-letter split the
# lowercased text by themselves, since the parts are read as runs of [a-z].
_PART_EDGE = re.compile(r"(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")


def _printed_parts(lines):
    """The 4+ letter parts of the words a figure's text layer prints, split where _PART_EDGE says, before lowercasing
    (where the case changes is lost after it): "LlamaExtract" gives llama and extract, and "tract" is no part of it."""
    return {w for l in lines for w in re.findall(r"[a-z]{4,}", _PART_EDGE.sub(" ", unicodedata.normalize("NFKC", l)).lower())}


def _outlined_words(ocr, vocab, printed):
    """{word: confidence} of the words OCR reads in a vector figure's render that the paper prints somewhere (vocab)
    but the figure's text layer does not: candidates for text drawn as outlines. A word that is a whole part of a
    printed word is in the text layer: OCR can split one word in two (LlamaExtract read as "Mama" and "Extract")."""
    norm = lambda s: re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s)).strip().lower()
    layer = set(re.findall(r"[a-z]{4,}", norm(" ".join(printed)))) | _printed_parts(printed)
    return {w: c for w, c in ocr.items() if w in vocab and w not in layer}


def _ocr_verdict(words, have):
    """(missing words at fail confidence, missing words below it) of one figure's OCR words. Nothing the agent writes
    excuses a word (_misreads)."""
    miss = {w: c for w, c in words.items() if w not in have}
    return sorted(w for w, c in miss.items() if c >= OCR_FAIL), sorted(w for w, c in miss.items() if c < OCR_FAIL)

_OMITTED_PLOT_RE = re.compile(
    r"(?:plotted\s+(?:values|points|data|bars|curves)|curves,\s*points|data\s+points|individual\s+(?:scores|values|points)|map\s+colou?rs|violin\s+shapes)"
    r"[^.\n]{0,80}\bnot\s+(?:transcribed|digitized|extracted|converted\s+to\s+numbers)\b"
    r"|\b(?:omits?|does\s+not\s+(?:transcribe|digitize|convert|include))\s+(?:individual\s+|the\s+)?(?:plotted\s+)?(?:values|points|numbers|data)\b",
    re.I,
)


def _check_omitted_plot_values(P, f, fid, n, body):
    """Warn when a figure transcription explicitly states plotted values were omitted and no calibrated data sidecar exists."""
    has_data = bool(_data_files(P, fid) or f.get("pgfplots") or (P / "work/charts" / f"{fid}_reading.json").exists())
    if not has_data and _OMITTED_PLOT_RE.search(body):
        WARNINGS.append(
            f"Figure {n or fid}: transcription states plotted values were omitted/not digitized "
            f"(visual coverage gap for quantitative chart queries)"
        )
        return True
    return False


def _fig_norm(s):
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s)).strip().lower()


# The transcription as a reader sees it, in one pass from the left: a CommonMark backslash escape of ASCII punctuation
# (prose_rules' _ESCAPE, the class #47's rules resolve) gives its character, and only an unescaped ** (bold) or
# backtick (code) is dropped, so the figure step's escaped \] or \*\* reads as the printed ] or **.
_MARKUP = re.compile(_ESCAPE.pattern + r"|\*\*|`")


def transcription_views(raw_tf):
    """(tr, tr_j): a transcription's text as a reader sees it, normalized, and the same with TeX scripts joined."""
    tr = _fig_norm(_MARKUP.sub(lambda m: m.group(1) or "", raw_tf))
    # a script written in TeX notation (BERT_{BASE}) prints joined to its base (BERTBASE)
    tr_j = re.sub(r"(?<=\w)[_^](\w)", r"\1", re.sub(r"(?<=\w)[_^]\{([^{}]*)\}", r"\1", tr))
    return tr, tr_j


def figure_line_finder(raw_tf):
    """found(line) for a transcription's text: "verbatim", "in_order" (the same words in the same order) or None."""
    tr, tr_j = transcription_views(raw_tf)
    flat = re.sub(r"\s+", "", tr) + "\n" + re.sub(r"\s+", "", tr_j)
    words = " " + " ".join(re.findall(r"[a-z0-9]+", tr)) + " \n " + " ".join(re.findall(r"[a-z0-9]+", tr_j)) + " "

    def found(l):
        toks = re.findall(r"[a-z0-9]+", _fig_norm(l))
        # a line with no letter or digit (->, **, ]) is found only as a whole line or a whitespace-delimited token of
        # a view: "]" is not found inside "[1]", nor "->" inside "a->b"
        if not toks:
            whole = re.compile(r"(?:^|\s)" + re.escape(_fig_norm(l)) + r"(?=\s|$)")
            return "verbatim" if _fig_norm(l) and (whole.search(tr) or whole.search(tr_j)) else None
        # a one-word label must match a whole word: "linear" is not found inside "nonlinear"
        if len(toks) != 1 and re.sub(r"\s+", "", _fig_norm(l)) in flat:
            return "verbatim"
        if toks and f" {' '.join(toks)} " in words:
            return "in_order"                 # same words in the same order; punctuation/icons differ
        return None
    return found


def check_figure_text(P, O, man):
    rep, fails = ["### Figure text (every printed line appears verbatim in the transcription)", ""], []
    norm = _fig_norm
    cache, misreads = P / "cache/ocr", _misreads(P)
    for f in man["figures"]:
        n, fid = f["number"], f.get("id", f"fig{f['number']}")
        tf = P / "agent/figures" / f"{fid}.md"
        cfs = _chart_files(P, f)
        if not tf.exists():
            rep.append(f"- Figure {n or fid}: skipped (no agent transcription)")
            continue
        blocks = [(b["text"], b.get("text_marked")) for c in cfs for b in json.loads(c.read_text())["text_blocks"]]
        printed = _printed_lines(cfs)
        if not printed:       # a raster image, or a vector figure whose text is drawn as outlines: read off the image
            kind, words = _figure_ocr(P, man, f, cache)
            if not figure_reference(P, man, f, cache)["ocr_words"]:
                why = ("no image of it was found" if kind is None else
                       "OCR did not run on its image (tesseract not found or failed; see the warnings)" if words is None
                       else f"OCR reads no word of the paper in its image at confidence {OCR_FAIL}+")
                rep.append(f"- Figure {n or fid}: FAIL: it prints no line in its text layer and {why}, so nothing in "
                           f"its transcription can be checked; a figure like this gets no transcription (remove "
                           f"`agent/figures/{fid}.md`)")
                fails.append(f"figure {n or fid} text unchecked")
                continue
            body = tf.read_text()
            omitted_vals = _check_omitted_plot_values(P, f, fid, n, body)
            marked = re.search(r"read off the (?:[\w-]+ ){0,3}images?\b", body, re.I) is not None
            have = set(re.findall(r"[a-z]{4,}", norm(body)))
            strong, weak = _ocr_verdict(words, have)
            # what the transcription says it read off the image, against what OCR reads there: a reason and counts in
            # the report, never the words, which are the model's
            read = _read_lines(body)
            seen = None
            if read:
                img = _figure_image(P, man, f, cache)
                seen = image_text_verdict(read, lambda name: _image_tokens(img, name, cache),
                                          lambda: _image_tokens(img, "as_is", cache, lang="ell"))
            ocr = (f"{sum(w in have for w in words)} of {len(words)} words OCR reads in the image (4+ letters, also "
                   f"printed elsewhere in the paper) occur in the transcription"
                   + (f"; FAIL: missing at OCR confidence {OCR_FAIL}+: {strong[:12]}" if strong else "")
                   + (f"; missing at lower confidence (not a failure): {weak[:12]}" if weak else "")
                   + _listed(len(misreads.get(fid, ())))
                   + (f"; image text: {_count(seen['words'], 'word')} and {_count(seen['numbers'], 'number')}, OCR "
                      f"read in {len(seen['passes'])} of {len(IMAGE_TEXT['passes'])} passes" if seen else "")
                   + (f"; FAIL: OCR does not read every {', '.join(seen['reasons'])} of the image text, so the "
                      f"transcription is refused" if seen and not seen["ok"] else ""))
            rep.append(f"- Figure {n or fid}: {'vector figure with no text layer' if kind == 'vector' else 'raster image'}; "
                       f"{'labels marked as read off the image' if marked else 'FAIL: the transcription does not say its labels were read off the image'}; "
                       f"{ocr}" + ("; WARNING: plotted values omitted/not digitized" if omitted_vals else ""))
            if not marked:
                fails.append(f"figure {n or fid} raster label")
            if strong:
                fails.append(f"figure {n or fid} OCR words")
            if seen and not seen["ok"]:
                fails.append(f"figure {n or fid} image text unread")
            if weak:
                WARNINGS.append(f"Figure {n or fid}: OCR reads {weak[:8]} in the image (confidence under {OCR_FAIL}), "
                                f"not in the transcription (check the image; OCR can misread)")
            continue
        raw_tf = tf.read_text()
        _check_omitted_plot_values(P, f, fid, n, raw_tf)
        tr, tr_j = transcription_views(raw_tf)          # also for the OCR of the render below
        found = figure_line_finder(raw_tf)
        # a block whose scripts are marked (10^{−8}, where the text layer has "108") is checked line by line in that
        # form, each line also as its scripts flattened; a transcription that quotes the text layer as stored passes
        # on the stored lines instead
        lines = []
        for t, mk in blocks:
            res = None
            if mk:
                res = [(l, found(l) or found(re.sub(r"[_^]\{([^{}]*)\}", r"\1", l))) for l in mk.split("\n") if l.strip()]
                res = res if all(k for _, k in res) else None
            lines += res or [(l, found(l)) for l in t.split("\n") if l.strip()]
        verbatim = sum(k == "verbatim" for _, k in lines)
        in_order = sum(k == "in_order" for _, k in lines)
        missing = [l for l, k in lines if not k]
        one_word = sum(len(re.findall(r"[a-z0-9]+", norm(l))) == 1 for l, _ in lines)
        ok = not missing
        # "- Read:" lines claim text read off the image, which a figure with a text layer has no OCR to check by
        read_here = len(_read_lines(raw_tf))
        if read_here:
            fails.append(f"figure {n or fid} image text unread")
        # part of a vector figure's text can be drawn as outlines (no text layer): OCR the render and look for words
        # that neither the text layer nor the transcription has
        outlined = {}
        pdfs = [s for s in (f.get("sources") or [f.get("source_file")]) if s and s.lower().endswith(".pdf")] \
            + ([_drawn_src(P, f)] if _drawn_src(P, f) else [])
        for s in pdfs:
            if not _fig_pdf(P, man, s).exists():
                continue
            img = Path(tempfile.mkdtemp()).resolve() / "fig.png"
            pymupdf.open(_fig_pdf(P, man, s))[0].get_pixmap(dpi=300).save(img)
            ocr = _ocr_words(img, cache)
            if ocr is None:
                break
            vocab = _paper_vocab(P, man)
            have = set(re.findall(r"[a-z]{4,}", tr)) | set(re.findall(r"[a-z]{4,}", tr_j))
            for w, c in _outlined_words(ocr, vocab, printed).items():
                if c > outlined.get(w, 0):
                    outlined[w] = c
        strong, weak = _ocr_verdict(outlined, have if outlined else set())
        if strong:
            fails.append(f"figure {n} OCR words")
        if weak:
            WARNINGS.append(f"Figure {n}: OCR of the vector figure reads {weak[:8]} (confidence under {OCR_FAIL}), in "
                            f"neither its text layer nor the transcription (text drawn as outlines? OCR can misread)")
        rep.append(f"- Figure {n}: {len(lines)} printed lines: {verbatim} verbatim, {in_order} same words in order"
                   f" (punctuation or spacing differs), {len(missing)} missing" + (f": {missing}" if missing else "")
                   + (f"; {one_word} are one-word lines, which only show the word occurs somewhere in the transcription"
                      if one_word else "")
                   + (f"; FAIL: OCR of the render reads, at confidence {OCR_FAIL}+, words in neither the text layer "
                      f"nor the transcription (text drawn as outlines?): {strong[:8]}" if strong else "")
                   + (f"; OCR of the render reads, at lower confidence, {weak[:8]} (not a failure)" if weak else "")
                   + _listed(len(misreads.get(fid, ())))
                   + (f"; FAIL: {read_here} line{'s' if read_here != 1 else ''} say{'s' if read_here == 1 else ''} it "
                      f"was read off the image, which only a figure with no printed line may hold, so the "
                      f"transcription is refused" if read_here else ""))
        if not ok:
            fails.append(f"figure {n} text")
    return rep, fails



_PEAK_CLAIM_RE = re.compile(
    r"\b(peak(?:s|ing)?|max(?:imum)?|min(?:imum)?)\b[^.\n;]{0,45}?\b(?:at|near|around|of)\s+"
    r"(?:[a-zA-Z_][a-zA-Z0-9_]*\s*[=≈~]\s*)?([−-]?\d+(?:\.\d+)?(?:\s*(?:×|x|\*)\s*10\^?[−-]?\d+|e[−+-]?\d+)?)",
    re.I,
)


def _parse_sci_num(s):
    s = s.replace("−", "-").replace(" ", "")
    m = re.match(r"^([+-]?\d+(?:\.\d+)?)(?:[×x\*]10\^?([+-]?\d+))$", s, re.I)
    if m:
        return float(m.group(1)) * (10.0 ** int(m.group(2)))
    try:
        return float(s)
    except ValueError:
        return None


def _chart_extrema(ch):
    """Calibrated extrema (value, axis_span, axis_scale) from a chart_points JSON."""
    vals = []
    pans = ch.get("panels") or []
    if not pans and (ch.get("x_axis") or ch.get("y_axis")):
        pans = [ch]
    for p in pans:
        xa, ya = p.get("x_axis"), p.get("y_axis")
        if not (xa and ya):
            continue
        x_ticks = [t["value"] for t in xa.get("ticks") or [] if isinstance(t.get("value"), (int, float))]
        y_ticks = [t["value"] for t in ya.get("ticks") or [] if isinstance(t.get("value"), (int, float))]
        xspan = (max(x_ticks) - min(x_ticks)) if len(x_ticks) >= 2 else None
        yspan = (max(y_ticks) - min(y_ticks)) if len(y_ticks) >= 2 else None
        for l in p.get("lines") or []:
            pts = l.get("points") or []
            if len(pts) < 2:
                continue
            for fn in (min, max):
                for key_fn in (lambda q: q[0], lambda q: q[1], lambda q: abs(q[0]), lambda q: abs(q[1])):
                    px, py = fn(pts, key=key_fn)
                    vals.append((px, xspan, xa.get("scale")))
                    vals.append((py, yspan, ya.get("scale")))
        for bnd in p.get("bands") or []:
            for pt in bnd.get("points") or []:
                if isinstance(pt, (list, tuple)) and len(pt) >= 3:
                    vals.append((pt[0], xspan, xa.get("scale")))
                    vals.append((pt[1], yspan, ya.get("scale")))
                    vals.append((pt[2], yspan, ya.get("scale")))
        for m in p.get("markers") or []:
            if isinstance(m.get("x"), (int, float)):
                vals.append((m["x"], xspan, xa.get("scale")))
            if isinstance(m.get("y"), (int, float)):
                vals.append((m["y"], yspan, ya.get("scale")))
        for b in p.get("bars") or []:
            for k in ("x", "value", "top", "y"):
                if isinstance(b.get(k), (int, float)):
                    vals.append((b[k], yspan, ya.get("scale")))
    return vals


def _extrema_match(v, extrema):
    for ev, span, scale in extrema:
        if ev == 0 and v == 0:
            return True
        if scale in ("log10", "symlog") and v * ev > 0:
            if abs(math.log10(abs(v)) - math.log10(abs(ev))) <= 0.12:
                return True
        elif span and span > 0:
            if abs(v - ev) <= max(0.04 * span, 0.08 * abs(ev)):
                return True
        elif abs(ev) > 0 and abs(v - ev) / abs(ev) <= 0.08:
            return True
    return False


def check_figure_extrema(P, O, man):
    """Audit explicit peak/extremum numbers quoted in agent/figures/*.md against calibrated vector chart JSON."""
    rep, fails = ["### Figure-note peak/extremum audit (calibrated vector charts)", ""], []
    checked = 0
    for f in man["figures"]:
        n, fid = f["number"], f.get("id", f"fig{f['number']}")
        tf = P / "agent/figures" / f"{fid}.md"
        if not tf.exists():
            continue
        srcs = [s for s in (f.get("sources") or [f.get("source_file")]) + [_drawn_src(P, f)] if s]
        cfs = [P / "work/charts" / f"{Path(s).stem}.json" for s in srcs]
        cfs = [c for c in cfs if c.exists()]
        if not cfs:
            continue
        ext = []
        for c in cfs:
            ext += _chart_extrema(json.loads(c.read_text()))
        if not ext:
            continue
        txt = re.sub(r"[`*]+", "", tf.read_text())
        claims = []
        for m in _PEAK_CLAIM_RE.finditer(txt):
            v = _parse_sci_num(m.group(2))
            if v is not None:
                claims.append((m.group(0).strip(), v))
        if not claims:
            continue
        checked += len(claims)
        unmatched = [(snippet, v) for snippet, v in claims if not _extrema_match(v, ext)]
        # a dispute excuses nothing here either: the claim and the dispute are both the agent's
        disputed = _disputed(_disputes(P).get(fid, set()))
        if unmatched:
            rep.append(
                f"- Figure {n or fid}: FAIL; {len(claims) - len(unmatched)}/{len(claims)} peak/extremum claims "
                f"matched calibrated vector extrema; unmatched: {[u[0] for u in unmatched[:4]]}" + disputed
            )
            fails.append(f"figure {n or fid} extrema")
        else:
            rep.append(f"- Figure {n or fid}: OK; {len(claims)}/{len(claims)} peak/extremum claims match calibrated "
                       f"vector extrema" + disputed)
    if checked == 0:
        rep.append("- no peak/extremum prose claims on calibrated vector charts")
    return rep, fails


def excuse_counts(P, man):
    """How many entries agent/measure_disputes.json and agent/ocr_misreads.json hold, and how many are under a figure
    of this paper (the others no check reads). Counts only: the entries are the agent's own words, and the report is
    published."""
    ids = {f.get("id", f"fig{f['number']}") for f in man["figures"]}
    rep = ["### Agent excuse files (counts only)", ""]
    for name, read in (("measure_disputes.json", _disputes), ("ocr_misreads.json", _misreads)):
        if (P / "agent" / name).exists():
            d = read(P)
            n, k = sum(len(v) for v in d.values()), sum(len(v) for fid, v in d.items() if fid in ids)
            rep.append(f"- `agent/{name}`: {n} entr{'y' if n == 1 else 'ies'}, {k} under a figure of this paper")
    # a misreads file of another shape is read as nothing (_misreads); it still fails, like a disputes file
    if not _misreads_shape_ok(P):
        rep.append("- FAIL; `agent/ocr_misreads.json` is not {\"<figure id>\": [\"<word>\", ...]}")
        return rep, ["ocr_misreads.json shape"]
    return rep, []


def run(P, O, man):
    rep, fails = ["", "## 5. Meaning checks (agent-written content vs source)", ""], []
    ref_lines, ref_fails = write_figure_reference(P, man, P / "cache/ocr")
    for r, f in (
        check_equations(P, O, man),
        check_charts(P, O, man, P / "work/overlays"),
        check_figure_text(P, O, man),
        check_figure_extrema(P, O, man),
        excuse_counts(P, man),
        # what each figure with no printed line can be checked against, for the worklist and the figure step
        (["### Figure references", ""] + ref_lines, ref_fails),
    ):
        rep += r + (["- none"] if len(r) == 2 else []) + [""]
        fails += f
    return rep, fails
