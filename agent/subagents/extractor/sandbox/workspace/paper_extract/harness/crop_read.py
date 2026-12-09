#!/usr/bin/env python3
"""A model's reading of each raster chart, from a crop, checked against itself and against the pixel measurement.

raster_chart.py measures a raster chart precisely where it finds the right feature, but it loses lines hidden under
others or crossing lines of the same ink (several grey lines), and it cannot say which legend entry a track belongs to. A multimodal model given a
crop of the chart and its caption reads every series, but its values are estimates. Neither
is trusted alone. This stage:
  1. writes a reading packet per chart in work/reading/<name>/: the figure image (upscaled to at least 2000 px on
     its long side), one crop per panel when the chart has several (with tick labels and title), and a prompt that
     asks for one JSON object of series and points (no prose);
  2. runs a reader command on each packet RUNS times (default 2), when PAPER_EXTRACT_READER is set, e.g.
     PAPER_EXTRACT_READER='droid exec -m custom:claude-opus-5-5-0 --enabled-tools Read'
     (the prompt is passed as the last argument, in the packet directory). PAPER_EXTRACT_READER_2, when set, is
     used for the even runs, so a second model reads each chart: runs of one model share mistakes.
     Without a reader the packets are left for an
     agent to give to subagents: save each answer as work/reading/<name>/panelK.runN.txt and run --compare;
  3. compares the runs with each other and with the pixel measurement (markers, dotted-line dots, curve tracks and
     bars of work/charts/<name>_raster.json) and writes work/charts/<name>_reading.json. Each point gets a status:
       confirmed     the runs agree and the pixel measurement agrees (each within 0.5% of the y-axis span, and at
                     least 2 pixels)
       runs agree    the runs agree; no pixel measurement at that x (an untraced series, a band, a line lost where it crosses another)
       one run       only one run gave the point (the runs split the series differently, or one skipped it), and
                     the pixel measurement, if any, does not disagree
       check         the runs disagree, or the pixel measurement disagrees
     A run's answer is a proposal: nothing here is copied into paper.md. The agent writing the transcription uses
     confirmed values, looks at every "check" point on the image, and says the values were read off the image.
usage: crop_read.py --paper <paper_dir> [--runs N] [--force]     (every chart with a work/charts/*_raster.json)
       crop_read.py <paper_dir> <name> [--runs N] [--force]
       crop_read.py --compare <paper_dir> [<name>]                (only step 3, from saved answers)
"""
import concurrent.futures as cf, hashlib, json, os, pathlib, re, shlex, statistics as st, subprocess, sys
import numpy as np
import pymupdf

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import raster_chart  # noqa: E402

AGREE = 0.005    # runs, and runs against pixels, agree within this share of the y-axis span (at least 2 pixels)
LONG_SIDE = 2000
PROMPT = """You are reading the values plotted in one chart from a scientific paper. Use only the image files
named below; do not open any other file.

Figure {number} caption, as printed: "{caption}"

{images}

Task: read the plotted data of {target} as numbers.
- Calibrate each axis from its printed tick labels and read every value against the ticks and gridlines.
- A series is one legend entry, or one visually distinct set of marks (colour and style), across all categories
  and x values (not one series per category). Include every series drawn there, grey or background lines too.
- A shaded band that the legend or the caption names (a confidence interval, a range) is two series,
  "<name> lower" and "<name> upper". Leave out other shading (a highlighted region, a background zone).
- Give one point per marker. For a line without markers, give a point at every x where the data has a value
  (every year, every category, or every x tick label when the spacing of the data is not visible).
- A number printed on the chart next to a point is that point's value: use it and add "printed" as a third item.
- On a categorical axis, the category label as printed is the first item of each point and the value the
  second: [category, value], also when the categories run down the side (a forest plot, horizontal bars).
- Name each series with its legend text as printed; when it has none, by its colour and style.
- A curve with a few marked points on it (operating points, thresholds, an optimum): the curve is one series and
  its marked points are a second series named "<curve name> marker".
- A histogram or stacked bars: one series per legend entry or colour, and a point at the centre of every bin from
  the first bin to the last, with 0 where that series has no bar. In stacked bars, y is the segment's own height,
  not the running total.
- A heatmap (a grid of coloured cells with a colour bar): one series per row, named with the row label as
  printed; x is the column label, y is the cell's value read against the colour bar (style "bars"); give the
  colour bar's label and tick labels as "colour_bar".
Return one JSON object and nothing else:
{{"x_axis": {{"label": "...", "ticks": [...]}}, "y_axis": {{"label": "...", "ticks": [...]}},
 "colour_bar": {{"label": "...", "ticks": [...]}} (only for a heatmap),
 "series": [{{"name": "...", "colour": "...", "style": "solid|dashed|dotted|markers|bars|band",
             "points": [[x, y], [x, y, "printed"], ...]}}],
 "notes": "anything you could not read or are unsure of"}}
"""


def save_png(arr, path):
    h, w = arr.shape[:2]
    pix = pymupdf.Pixmap(pymupdf.csRGB, w, h, np.ascontiguousarray(arr).tobytes(), 0)
    scale = max(1.0, LONG_SIDE / max(w, h))
    if scale > 1:
        pix = pymupdf.Pixmap(pix, round(w * scale), round(h * scale), None)
    pix.save(str(path))


def panel_crop(arr, box):
    """A panel's plot box widened to take its tick labels, axis titles and panel title."""
    l, t, r, b = box
    H, W = arr.shape[:2]
    w, h = r - l, b - t
    return arr[max(0, int(t - 0.33 * h)):min(H, int(b + 0.22 * h)), max(0, int(l - 0.3 * w)):min(W, int(r + 0.06 * w))]


def _find_figure(man, name):
    """Locate the manifest figure dict for a figure id or chart stem."""
    figs = man.get("figures") or []
    for f in figs:
        fid = f.get("id") or f"fig{f.get('number')}"
        if fid == name:
            return f
    base = re.sub(r"-\d+$", "", name)
    for f in figs:
        fid = f.get("id") or f"fig{f.get('number')}"
        if fid == base:
            return f
    return None


def _figure_image_array(P, man, fig, name):
    """Return an RGB numpy array for a figure even when no work/charts/<name>_raster.json exists."""
    fid = fig.get("id") or f"fig{fig.get('number')}"
    pdf_path = P / "raw/paper.pdf"
    doc = pymupdf.open(pdf_path) if pdf_path.exists() else None
    try:
        if doc is not None:
            srcs = raster_chart.figure_sources(P, man, fig, doc)
            src = next((s for s in srcs if s[0] == name), None)
            if src is None and srcs and name == fid:
                src = srcs[0]
            if src is not None:
                return src[1]
        for cand in (P / "work/figures_hires" / f"{fid}.png", P / "out/figures" / f"{fid}.png"):
            if cand.exists():
                return raster_chart.image_file(cand)
        vpdf = P / "work/figsrc" / f"{fid}.pdf"
        if vpdf.exists():
            return raster_chart._render_pdf(vpdf, 300)
        if doc is not None and fig.get("page") and fig.get("bbox"):
            pg = doc[int(fig["page"]) - 1]
            clip = pymupdf.Rect(fig["bbox"])
            scale = min(300 / 72.0, 2400 / max(clip.width, clip.height, 1.0))
            pix = pg.get_pixmap(matrix=pymupdf.Matrix(scale, scale), clip=clip)
            return np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width, pix.n)[:, :, :3].copy()
    finally:
        if doc is not None:
            doc.close()
    return None


def _fallback_raster_spec(P, name, man):
    """Build a synthetic panel/region spec for an uncalibrated figure lacking *_raster.json."""
    fig = _find_figure(man, name)
    if fig is None:
        return None, None, None
    arr = _figure_image_array(P, man, fig, name)
    if arr is None:
        return None, None, None
    unread = []
    try:
        words = raster_chart.ocr_words(arr)
        letters = raster_chart.panel_letters(arr, words, [])
        regions = raster_chart.letter_regions(arr, letters, [])
        unread = [{"letter": g["letter"], "box_px": g["box"]} for g in regions]
    except Exception:
        unread = []
    fid = fig.get("id") or f"fig{fig.get('number')}"
    spec = {"figure": fid, "panels": [], "unread_regions": unread, "fallback": "uncalibrated_figure"}
    return spec, fig, arr


def find_omitted_plot_figures(P, man):
    """Return sorted figure IDs whose transcription states plotted values were omitted and lack readings/data."""
    import meaning as meaning_mod  # local import to keep startup light
    out = []
    for f in man.get("figures") or []:
        fid = f.get("id") or f"fig{f.get('number')}"
        tf = P / "agent/figures" / f"{fid}.md"
        if not tf.exists():
            continue
        if f.get("pgfplots") or (P / "work/charts" / f"{fid}_reading.json").exists():
            continue
        if meaning_mod._data_files(P, fid):
            continue
        if meaning_mod._OMITTED_PLOT_RE.search(tf.read_text()):
            out.append(fid)
    return sorted(set(out))


def packets(P, name, man):
    """Write work/reading/<name>/ and return [(panel number, prompt)]."""
    rj_path = P / f"work/charts/{name}_raster.json"
    if rj_path.exists():
        rj = json.loads(rj_path.read_text())
        fid = rj["figure"]
        fig = next(f for f in man["figures"] if f.get("id") == fid)
        arr = _figure_image_array(P, man, fig, name)
        if arr is None:
            return []
    else:
        rj, fig, arr = _fallback_raster_spec(P, name, man)
        if rj is None or arr is None:
            return []
        fid = rj["figure"]
    D = P / "work/reading" / name
    D.mkdir(parents=True, exist_ok=True)
    if not rj_path.exists():
        (D / "spec.json").write_text(json.dumps(rj, indent=1, ensure_ascii=False) + "\n")
    save_png(arr, D / "figure.png")
    caption = re.sub(r"\s+", " ", fig.get("caption") or "").replace('"', "'")
    out = []
    H, W = arr.shape[:2]
    part = lambda b: (b[2] - b[0]) * (b[3] - b[1]) < 0.5 * W * H
    is_fallback_regions = bool(rj.get("fallback") == "uncalibrated_figure" and rj.get("unread_regions"))
    if not is_fallback_regions and (not rj["panels"] or (len(rj["panels"]) == 1 and not part(rj["panels"][0]["plot_box_px"]))):
        k = rj["panels"][0]["panel"] if rj["panels"] else 1
        out.append((k, PROMPT.format(number=fig.get("number") or fid, caption=caption,
                                     images=f"Image: {D / 'figure.png'}", target="this chart")))
    elif not is_fallback_regions:
        for p in rj["panels"]:
            k = p["panel"]
            save_png(panel_crop(arr, p["plot_box_px"]), D / f"{stem(k)}.png")
            out.append((k, PROMPT.format(
                number=fig.get("number") or fid, caption=caption,
                images=(f"Image 1, the whole figure (for the legend and context): {D / 'figure.png'}\n"
                        f"Image 2, one panel of it: {D / f'{stem(k)}.png'}"),
                target="the panel in Image 2 only (use Image 1 only for the legend)")))
    if out and len(out) == 1 and rj.get("unread_regions"):
        out = [(out[0][0], out[0][1].replace("read the plotted data of this chart",
                                             "read the plotted data of the chart whose axes are measured (not the "
                                             "lettered parts sent separately)"))]
    # a lettered part of the figure where no axes were read gets its own packet: no pixel check, so its points
    # can at most be "runs agree"
    for g in rj.get("unread_regions") or []:
        k = g["letter"]
        l, t, r, b = g["box_px"]
        save_png(arr[t:b, l:r], D / f"{stem(k)}.png")
        out.append((k, PROMPT.format(
            number=fig.get("number") or fid, caption=caption,
            images=(f"Image 1, the whole figure (for the legend and context): {D / 'figure.png'}\n"
                    f"Image 2, panel ({k}) of it: {D / f'{stem(k)}.png'}"),
            target=f"panel ({k}) in Image 2 only (use Image 1 only for the legend). If it is not a chart with "
                   "axes (a table, a diagram, an image), return an empty series list and say what it is in notes")))
    for k, prompt in out:
        (D / f"{stem(k)}.prompt.txt").write_text(prompt)
    return out


def stem(k):
    """File stem of a packet: panelK for a measured panel, region_<letter> for a lettered part with no axes read."""
    return f"panel{k}" if isinstance(k, int) else f"region_{k}"


def parse_answer(text):
    """The JSON object in a reader's answer (code fences and surrounding prose tolerated), or None."""
    text = re.sub(r"```(?:json)?", "", text)
    start = text.find("{")
    while start >= 0:
        depth = 0
        for i in range(start, len(text)):
            depth += {"{": 1, "}": -1}.get(text[i], 0)
            if depth == 0:
                try:
                    obj = json.loads(text[start:i + 1])
                    if isinstance(obj, dict) and isinstance(obj.get("series"), list):
                        return obj
                except ValueError:
                    pass
                break
        start = text.find("{", start + 1)
    return None


def _run_key(prompt, cmd, n, legacy=False):
    # the prompt names its images by absolute path: the key leaves out where the paper directory is, so a copied
    # or moved paper keeps its answers (legacy: the key of answers saved before that, path included)
    if not legacy:
        prompt = re.sub(r"/\S*?/work/reading/", "<paper>/work/reading/", prompt)
    return hashlib.sha256((prompt + " ".join(cmd) + str(n)).encode()).hexdigest()[:16]


def _key_matches(key, prompt, cmd, n):
    return key in (_run_key(prompt, cmd, n), _run_key(prompt, cmd, n, legacy=True))


def run_reader(D, k, n, prompt, cmd, force):
    raw, meta = D / f"{stem(k)}.run{n}.txt", D / f"{stem(k)}.run{n}.meta.json"
    key = _run_key(prompt, cmd, n)
    if raw.exists() and meta.exists() and not force and _key_matches(json.loads(meta.read_text()).get("key"), prompt, cmd, n):
        return "cached"
    r = subprocess.run(cmd + [prompt], cwd=D, capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=900)
    raw.write_text(r.stdout)
    meta.write_text(json.dumps({"key": key, "command": cmd, "exit": r.returncode, "stderr": r.stderr[-6000:]}))
    return "ok" if r.returncode == 0 and parse_answer(r.stdout) else f"failed (exit {r.returncode})"


# ---- comparison -----------------------------------------------------------------------------------------------

def _num(v):
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return float(v)
    try:
        return float(str(v).replace(",", "").replace("−", "-").strip().rstrip("%"))
    except ValueError:
        return None


def _key(s):
    return re.sub(r"[^a-z0-9]", "", str(s).lower())


def _span(ax):
    vals = [v for v, _ in (ax or {}).get("ticks", [])]
    return (max(vals) - min(vals)) if len(vals) >= 2 else None


def _points(series):
    """{x key: (x, y, printed)} for one reader series; x is a number or a category key."""
    out = {}
    for q in series.get("points") or []:
        if not isinstance(q, (list, tuple)) or len(q) < 2:
            continue
        y = _num(q[1])
        if y is None:
            continue
        x = _num(q[0])
        out[round(x, 6) if x is not None else _key(q[0])] = (x if x is not None else str(q[0]), y,
                                                             len(q) > 2 and str(q[2]).lower() == "printed")
    return out


def _pixel_tracks(panel):
    """[(label, kind, data, cut, ink)] measured in one raster panel: curve tracks, marker sets and bars, per colour;
    cut is True for a curve piece that ends at a crossing of two lines of its ink."""
    out = []
    for s in panel.get("series", []):
        c = s["color"]
        cut = set(s.get("curves_cut_at_crossings") or [])
        for j, tr in enumerate(s.get("curves") or []):
            out.append((f"{c} curve {j}", "curve", sorted(tuple(v) for v in tr if v[0] is not None), j in cut, c))
        for kind in ("markers", "dotted_line_dots"):
            pts = [(m["x"], m["y"]) for m in s.get(kind) or [] if m.get("x") is not None]
            if pts:
                out.append((f"{c} {kind}", "points", sorted(pts), False, c))
        bars = [(b.get("x"), _key(b.get("category") or ""), b["top"]) for b in s.get("bars") or []]
        if bars:
            out.append((f"{c} bars", "bars", bars, False, c))
    # a shaded band's edges are lines a reader gives as series of their own
    for b in panel.get("bands") or []:
        for edge in ("upper", "lower"):
            if len(b.get(edge) or []) >= 3:
                out.append((f"{b['color']} band {edge} edge", "curve", sorted(tuple(v) for v in b[edge]), False,
                            f"{b['color']} band"))
    return out


def _pixel_value(kind, data, x, xspan):
    if kind == "bars":
        if isinstance(x, str):
            hit = [t for bx, cat, t in data if cat and cat == _key(x)]
        else:
            hit = [t for bx, cat, t in data if bx is not None and xspan and abs(bx - x) <= 0.02 * xspan]
        return hit[0] if len(hit) == 1 else None
    if isinstance(x, str) or not xspan:
        return None
    if kind == "points":
        near = [y for px, y in data if abs(px - x) <= 0.015 * xspan]
        return near[0] if len(near) == 1 else None
    lo = [q for q in data if q[0] <= x]
    hi = [q for q in data if q[0] >= x]
    if not lo or not hi or hi[0][0] - lo[-1][0] > 0.06 * xspan:     # dotted and dashed tracks have gaps
        return None
    a, b = lo[-1], hi[0]
    return a[1] if b[0] == a[0] else a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0])


def _words(s):
    return {w for w in re.findall(r"[a-z0-9]+", str(s).lower()) if w not in ("of", "the", "layer", "stack")}


def _match_runs(runs, yspan, xspan=None):
    """Group the series of several runs: same name, else the closest values at the same x (or within 0.5% of
    the x span, or on the line a run drew), else a name sharing most of its words."""
    groups = [[(0, s)] for s in runs[0]]
    for n, run in enumerate(runs[1:], 1):
        free = list(run)
        for g in groups:
            ref = g[0][1]
            same = [s for s in free if _key(s.get("name")) == _key(ref.get("name"))]
            if not same:
                rp = _points(ref)
                def dist(s):
                    sp = _points(s)
                    near = sorted((v[0], v[1]) for v in sp.values() if not isinstance(v[0], str))
                    d = []
                    for x, (xv, yv, _) in rp.items():
                        if x in sp:
                            d.append(abs(sp[x][1] - yv))
                        elif not isinstance(xv, str):
                            hit = [q for q in near if xspan and abs(q[0] - xv) <= 0.005 * xspan]
                            v = hit[0][1] if hit else _interp_run(s, xv)
                            if v is not None:
                                d.append(abs(v - yv))
                    return st.median(d) if d and len(d) >= min(2, len(rp)) else float("inf")
                cand = sorted(free, key=dist)
                same = [cand[0]] if cand and dist(cand[0]) <= 6 * AGREE * yspan else []
            if not same:
                rw = _words(ref.get("name"))
                sim = [(len(rw & _words(s.get("name"))) / max(1, len(rw | _words(s.get("name")))), i)
                       for i, s in enumerate(free)]
                sim = sorted((v, i) for v, i in sim if v >= 0.5)
                if sim and (len(sim) == 1 or sim[-1][0] > sim[-2][0]):
                    same = [free[sim[-1][1]]]
                else:
                    # one name is the other plus extra words ("<1M" / "(a) <1M share band"); only if unique
                    sub = [s for s in free if rw and _words(s.get("name")) and
                           (rw <= _words(s.get("name")) or _words(s.get("name")) <= rw)]
                    if len(sub) == 1:
                        same = sub
            if same:
                g.append((n, same[0]))
                free.remove(same[0])
        groups += [[(n, s)] for s in free]
    return groups

def _interp_run(series, x):
    """A run's value at x on a line it drew through points on both sides (not for markers or bars)."""
    if isinstance(x, str) or str(series.get("style", "")).lower() in ("markers", "bars"):
        return None
    pts = sorted((v[0], v[1]) for v in _points(series).values() if not isinstance(v[0], str))
    lo = [q for q in pts if q[0] < x]
    hi = [q for q in pts if q[0] > x]
    if not lo or not hi:
        return None
    a, b = lo[-1], hi[0]
    return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0])


def compare_panel(answers, panel):
    """Per-point statuses for one panel from the parsed answers of its runs and the raster panel."""
    def axis_span(key):
        got = _span(panel.get(key))
        if got:
            return got
        for a in answers:
            ticks = [[_num(v), 0] for v in (a.get(key) or {}).get("ticks", []) if _num(v) is not None]
            if _span({"ticks": ticks}):
                return _span({"ticks": ticks})
        if key == "y_axis":
            # a heatmap's values are read on its colour bar; without its ticks, the range of the values read
            for a in answers:
                ticks = [[_num(v), 0] for v in (a.get("colour_bar") or {}).get("ticks", []) if _num(v) is not None]
                if _span({"ticks": ticks}):
                    return _span({"ticks": ticks})
            ys = [y for a in answers for s in a["series"] for v in _points(s).values() if (y := v[1]) is not None]
            if ys and max(ys) > min(ys):
                return max(ys) - min(ys)
        return None
    yspan, xspan = axis_span("y_axis") or 1.0, axis_span("x_axis")
    tol = max(AGREE * yspan, 2 * ((panel.get("y_axis") or {}).get("units_per_pixel") or 0))
    tracks = _pixel_tracks(panel)
    nruns = len(answers)
    groups = []
    for g in _match_runs([a["series"] for a in answers], yspan, xspan):
        pts, interp = {}, set()
        items = sorted(((x, n, v) for n, s in g for x, v in _points(s).items()),
                       key=lambda t: (isinstance(t[0], str), t[0] if not isinstance(t[0], str) else str(t[0])))
        key = None
        for x, n, v in items:
            # the runs of a scatter read the same marker at slightly different x
            if (key is not None and not isinstance(x, str) and not isinstance(key, str) and xspan
                    and abs(x - key) <= 0.005 * xspan and n not in pts[key]):
                pts[key][n] = v
                continue
            key = x
            pts.setdefault(key, {})[n] = v
        # a run that drew the same line through fewer points (a flat band edge given at its ends) still has a value
        for x, d in pts.items():
            for n, s in g:
                if n not in d and (v := _interp_run(s, next(iter(d.values()))[0])) is not None:
                    d[n] = (next(iter(d.values()))[0], v, False)
                    interp.add((x, n))
        means = {x: st.mean(v[1] for v in d.values()) for x, d in pts.items()}
        cands = []
        for ti, (label, kind, data, cut, ink) in enumerate(tracks):
            diffs = [abs(pv - m) for x, m in means.items()
                     if (pv := _pixel_value(kind, data, next(iter(pts[x].values()))[0], xspan)) is not None]
            # a piece between two crossings covers only part of the series, so it must agree closely instead
            if diffs and ((len(diffs) >= max(2, min(3, len(means)), len(means) // 3) and st.median(diffs) <= 3 * tol)
                          or (cut and len(diffs) >= 2 and max(diffs) <= tol)):
                cands.append((st.median(diffs), -len(diffs), ti))
        groups.append({"g": g, "pts": pts, "interp": interp, "cands": sorted(cands), "track": None, "more": []})
    # each pixel track follows one series; a second series may share it only if it lies on it just as closely
    # (two lines drawn on top of each other)
    order = sorted((c[0], c[1], c[2], gi) for gi, G in enumerate(groups) for c in G["cands"])
    taken = set()
    for share in (False, True):
        for med, _, ti, gi in order:
            G = groups[gi]
            if G["track"] is None and ((ti not in taken) if not share else med <= tol):
                G["track"] = ti
                taken.add(ti)
    # the rest of a line cut at crossings: further curve pieces of the same ink, beside the ones taken in x, that agree
    span = lambda ti: (tracks[ti][2][0][0], tracks[ti][2][-1][0])
    for med, _, ti, gi in order:
        G = groups[gi]
        if (ti in taken or G["track"] is None or tracks[ti][1] != "curve" or tracks[G["track"]][1] != "curve"
                or tracks[ti][4] != tracks[G["track"]][4]):
            continue
        mine = [G["track"]] + G["more"]
        if all(span(ti)[1] < span(o)[0] or span(o)[1] < span(ti)[0] for o in mine):
            G["more"].append(ti)
            taken.add(ti)
    out = []
    for G in groups:
        g, pts = G["g"], G["pts"]
        best = tracks[G["track"]] if G["track"] is not None else None
        pieces = [best] + [tracks[ti] for ti in G["more"]] if best else []
        rows = []
        for x, d in sorted(pts.items(), key=lambda t: (isinstance(t[0], str), t[0] if not isinstance(t[0], str) else 0)):
            xv = next(iter(d.values()))[0]
            ys = [d[n][1] for n in sorted(d)]
            given = [n for n in d if (x, n) not in G["interp"]]
            printed = all(d[n][2] for n in given)
            value = st.median(ys)
            pix = next((v for q in pieces if (v := _pixel_value(q[1], q[2], xv, xspan)) is not None), None)
            spread = (max(ys) - min(ys)) / yspan
            tiebreak_used = False
            # When 3+ runs read a point, a strict majority agreeing within tol resolves a single outlier run
            if len(ys) >= 3 and spread * yspan > tol:
                best_cluster = []
                for y0 in ys:
                    cl = [y for y in ys if abs(y - y0) <= tol]
                    if len(cl) > len(best_cluster):
                        best_cluster = cl
                if len(best_cluster) * 2 > len(ys) and (max(best_cluster) - min(best_cluster)) <= tol:
                    cand = st.median(best_cluster)
                    if pix is None or abs(pix - cand) <= tol:
                        value = cand
                        spread = (max(best_cluster) - min(best_cluster)) / yspan
                        tiebreak_used = True
            why = []
            # a point only one run gave is not a disagreement (the runs split the chart into series differently, or
            # one skipped it): it gets its own status unless the pixel measurement disagrees with it
            if 1 < len(d) < nruns and not tiebreak_used:
                why.append(f"only {len(d)} of {nruns} runs gave this point")
            if spread * yspan > tol:
                why.append(f"runs differ by {spread:.1%} of the y span")
            if pix is not None and abs(pix - value) > tol:
                why.append(f"pixel measurement {pix:.4g} differs by {abs(pix - value) / yspan:.1%} of the y span")
            if why:
                status = "check"
            elif len(d) == 1:
                status = "one run"
            elif pix is not None:
                status = "confirmed"
            else:
                status = "runs agree"
            row = {"x": xv, "y": round(value, 6), "runs": [round(v, 6) for v in ys], "status": status}
            if tiebreak_used:
                row["tiebreak"] = True
            if printed:
                row["printed"] = True
            if len(given) < len(d):
                row["interpolated_runs"] = len(d) - len(given)
            if pix is not None:
                row["pixel"] = round(pix, 6)
            if why:
                row["why"] = why
            rows.append(row)
        names = sorted({str(s.get("name")) for _, s in g})
        out.append({"name": names[0] if len(names) == 1 else names, "colour": g[0][1].get("colour"),
                    "style": g[0][1].get("style"), "runs_with_series": sorted(n for n, _ in g),
                    "pixel_track": (best[0] if not G["more"] else [q[0] for q in pieces]) if best else None,
                    "points": rows})
    return out, yspan, xspan

def _to_tick_units(answer, panel):
    """Rescale a run that gave an axis in raw units (161300) where the tick labels carry a multiplier (0.16 with
    "x10^6" printed by the axis): its values are divided by the power of ten that puts them among the printed ticks.
    Returns notes on what was rescaled."""
    notes = []
    for j, key in ((0, "x_axis"), (1, "y_axis")):
        ticks = [v for v, _ in ((panel.get(key) or {}).get("ticks") or [])]
        if len(ticks) < 2:
            ticks = [v for v in (_num(t) for t in (answer.get(key) or {}).get("ticks") or []) if v is not None]
        if len(ticks) < 2:
            continue
        lo, hi = min(ticks), max(ticks)
        span = hi - lo
        vals = [_num(q[j]) for s in answer["series"] for q in s.get("points") or []
                if isinstance(q, (list, tuple)) and len(q) >= 2]
        vals = [v for v in vals if v is not None]
        inside = lambda f: sum(lo - span <= v / f <= hi + span for v in vals) / len(vals)
        if not vals or inside(1) >= 0.5:
            continue
        f = next((10.0 ** e for e in sorted(range(-9, 10), key=abs) if e and inside(10.0 ** e) >= 0.9), None)
        if f is None:
            continue
        for s in answer["series"]:
            for q in s.get("points") or []:
                if isinstance(q, list) and len(q) >= 2 and _num(q[j]) is not None:
                    q[j] = _num(q[j]) / f
        notes.append(f"{key[0]} values divided by {f:g} to match the tick labels")
    return notes


def compare(P, name):
    D = P / "work/reading" / name
    rj_path = P / f"work/charts/{name}_raster.json"
    spec_path = D / "spec.json"
    if rj_path.exists():
        rj = json.loads(rj_path.read_text())
    elif spec_path.exists():
        rj = json.loads(spec_path.read_text())
    else:
        rj = {"figure": name, "panels": [], "unread_regions": [], "fallback": "uncalibrated_figure"}
    panels, counts, problems = [], {}, []
    regions = [{"panel": g["letter"], "series": [], "region_px": g["box_px"]} for g in rj.get("unread_regions") or []]
    if rj.get("fallback") == "uncalibrated_figure" and regions:
        targets = regions
    else:
        targets = (rj["panels"] or [{"panel": 1, "series": []}]) + regions
    for p in targets:
        k = p["panel"]
        answers, rescaled = [], []
        pf = D / f"{stem(k)}.prompt.txt"
        for raw in sorted(D.glob(f"{stem(k)}.run*.txt")):
            mf = raw.with_name(raw.name[:-len(".txt")] + ".meta.json")
            if pf.exists() and mf.exists():
                m = json.loads(mf.read_text())
                n = int(re.search(r"run(\d+)", raw.name).group(1))
                if not _key_matches(m.get("key"), pf.read_text(), m.get("command") or [], n):
                    problems.append(f"{raw.name}: answer to an older prompt (rerun with the reader, or delete it)")
            a = parse_answer(raw.read_text())
            if a is None:
                problems.append(f"{raw.name}: no JSON object with a series list")
            else:
                rescaled += [f"{raw.name}: {t}" for t in _to_tick_units(a, p)]
                answers.append(a)
        if not answers:
            continue
        # a horizontal chart (forest plot, horizontal bars): runs give [value, category] or [category, value], so
        # every point becomes [category, value] and the value axis gives the span; raster_chart.py measures only
        # vertical value axes, so there are no pixels
        swapped = 0
        for a in answers:
            for s in a["series"]:
                pts = []
                for q in s.get("points") or []:
                    if isinstance(q, (list, tuple)) and len(q) >= 2 and _num(q[0]) is not None and _num(q[1]) is None:
                        q, swapped = [q[1], q[0], *q[2:]], swapped + 1
                    pts.append(q)
                s["points"] = pts
        numeric = lambda ax: [_num(t) is not None for t in (ax or {}).get("ticks") or []]
        sideways = [a for a in answers if numeric(a.get("x_axis")) and all(numeric(a.get("x_axis")))
                    and numeric(a.get("y_axis")) and not any(numeric(a.get("y_axis")))]
        horizontal = bool(swapped) or len(sideways) > len(answers) / 2
        if horizontal:
            for a in sideways:
                a["x_axis"], a["y_axis"] = a.get("y_axis"), a.get("x_axis")
            series, yspan, xspan = compare_panel(answers, {"series": [], "y_axis": None, "x_axis": None})
        else:
            series, yspan, xspan = compare_panel(answers, p)
        for s in series:
            for q in s["points"]:
                counts[q["status"]] = counts.get(q["status"], 0) + 1
        panels.append({"panel": k, "crop": str((D / (f"{stem(k)}.png" if (D / f"{stem(k)}.png").exists() else "figure.png"))
                                                .relative_to(P)),
                       **({"region_px": p["region_px"], "letter": k} if "region_px" in p else
                          {"letter": p["letter"]} if p.get("letter") else {}),
                       **({"value_axis": "x (horizontal chart: points are [category, value])"} if horizontal else {}),
                       "runs": len(answers), "y_span": yspan, "x_span": xspan,
                       "notes": [a.get("notes") for a in answers if a.get("notes")],
                       **({"rescaled": rescaled} if rescaled else {}), "series": series})
    if not panels:
        return None
    out = {"figure": rj["figure"], "name": name,
           **({"fallback": rj["fallback"]} if rj.get("fallback") else {}),
           "method": "a multimodal model read a crop of the chart (prompt in work/reading/); each run is a proposal. "
                     f"Statuses: confirmed = runs agree and the pixel measurement agrees, each within {AGREE:.1%} of the "
                     "y-axis span (at least 2 pixels); runs agree = no pixel measurement at that x; one run = only one "
                     "run gave the point and nothing disagrees with it; check = runs or pixels disagree",
           "readers": sorted({" ".join(json.loads(m.read_text()).get("command") or []) for m in D.glob("*.run*.meta.json")})
                      or ["saved answers"],
           "counts": counts, "problems": problems, "panels": panels}
    charts_dir = P / "work/charts"
    charts_dir.mkdir(parents=True, exist_ok=True)
    (charts_dir / f"{name}_reading.json").write_text(json.dumps(out, indent=1, ensure_ascii=False))
    return out


def main():
    args = sys.argv[1:]
    runs = int(args[args.index("--runs") + 1]) if "--runs" in args else 2
    force = "--force" in args
    tiebreak = "--tiebreak" in args or bool(os.environ.get("PAPER_EXTRACT_READER_3"))
    include_omitted = "--omitted" in args
    args = [a for i, a in enumerate(args)
            if a not in ("--force", "--runs", "--tiebreak", "--omitted") and (i == 0 or args[i - 1] != "--runs")]
    only_compare = args[0] == "--compare"
    if args[0] in ("--paper", "--compare"):
        P = pathlib.Path(args[1]).resolve()
        man = json.loads((P / "work/manifest.json").read_text())
        if args[2:]:
            names = args[2:]
        else:
            charts_dir = P / "work/charts"
            raster_names = sorted(f.name[:-len("_raster.json")] for f in charts_dir.glob("*_raster.json")) if charts_dir.is_dir() else []
            omitted_names = find_omitted_plot_figures(P, man) if include_omitted else []
            names = sorted(set(raster_names) | set(omitted_names))
    else:
        P = pathlib.Path(args[0]).resolve()
        man = json.loads((P / "work/manifest.json").read_text())
        names = args[1:2]
    cmd = shlex.split(os.environ.get("PAPER_EXTRACT_READER", ""))
    cmds = [cmd] + ([shlex.split(os.environ["PAPER_EXTRACT_READER_2"])] if cmd and os.environ.get("PAPER_EXTRACT_READER_2") else [])
    cmd3 = shlex.split(os.environ.get("PAPER_EXTRACT_READER_3", "")) or (cmds[-1] if cmds else [])
    jobs = []
    if not only_compare:
        for name in names:
            for k, prompt in packets(P, name, man):
                jobs += [(P / "work/reading" / name, k, n, prompt) for n in range(1, runs + 1)]
        if not cmd:
            print(f"crop_read: {len(names)} charts, {len(jobs) // max(1, runs)} reading packets in work/reading/ "
                  "(PAPER_EXTRACT_READER not set: give each panelK.prompt.txt to a reader, save the answers as "
                  "panelK.runN.txt, then run crop_read.py --compare)")
        else:
            with cf.ThreadPoolExecutor(int(os.environ.get("PAPER_EXTRACT_READER_JOBS", "6"))) as ex:
                res = list(ex.map(lambda j: run_reader(*j, cmds[(j[2] - 1) % len(cmds)], force), jobs))
            bad = [f"{j[0].name} panel{j[1]} run{j[2]}: {r}" for j, r in zip(jobs, res) if r not in ("ok", "cached")]
            print(f"crop_read: {len(jobs)} reader runs ({res.count('cached')} cached)" + (f"; FAILED: {bad}" if bad else ""))
    # Optional targeted 3rd-reader tiebreak on panels that still have `check` points
    if not only_compare and tiebreak and cmd3 and runs == 2:
        tb_jobs = []
        for name in names:
            out0 = compare(P, name)
            if not out0:
                continue
            D = P / "work/reading" / name
            for p in out0["panels"]:
                if any(q["status"] == "check" for s in p["series"] for q in s["points"]):
                    pf = D / f"{stem(p['panel'])}.prompt.txt"
                    if pf.exists():
                        tb_jobs.append((D, p["panel"], 3, pf.read_text()))
        if tb_jobs:
            with cf.ThreadPoolExecutor(int(os.environ.get("PAPER_EXTRACT_READER_JOBS", "6"))) as ex:
                res = list(ex.map(lambda j: run_reader(*j, cmd3, force), tb_jobs))
            print(f"crop_read: {len(tb_jobs)} tiebreak run(s) ({res.count('cached')} cached)")
    summary = []
    for name in names:
        out = compare(P, name)
        if out:
            summary.append(f"{name} " + ", ".join(f"{v} {k}" for k, v in sorted(out["counts"].items())))
    if summary:
        print("crop_read: " + "; ".join(summary))


if __name__ == "__main__":
    main()
