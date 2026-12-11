#!/usr/bin/env python3
"""Measured points from a raster chart: a plot stored in the PDF as an image, with no vector data to read.

The agent can only judge positions in such a figure by eye. This tool measures them in the image's own pixels:
  1. the embedded image at its native resolution (composited on white where it has a soft mask), or the figure's
     PNG/JPEG source file on the TeX route;
  2. tick labels read with Tesseract (at 2x, then numbers only at 4x where the first pass has no word; a leading
     "+" is a sign): numbers sharing a right edge (y axis) or a centre line (x axis), not next to a word on their
     line, with a round common step (1, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5 or 8 times a power of ten); each axis is a
     least-squares line value = a * pixel + b, kept only if every tick label lies on it (residual within 1% of the
     axis range). Ticks the page-wide OCR missed are read again one crop at a time where the line predicts them,
     and added only when the crop reads exactly the predicted value. An axis whose labels the OCR missed entirely
     is found from a drawn spine with tick marks, each tick's label read on its own crop (at least 3, on a round
     step);
  3. panels: one per y axis, paired with the x axis just under it, or with an x axis further down shared by a stack
     of panels when no labels of its own sit under the panel; no x axis means categories (bars), whose names are read
     from the band under the plot. A plot with spines but no labels of its own, in a grid, takes the axes of the
     panels it shares tick-mark rows and columns with ("axes_shared_with"). The plot box is refined to the drawn
     spines;
  4. series: the saturated colours in a plot area (or the colour given with --color), with a wider colour tolerance
     for JPEG images; bars are solid rectangles standing on the axis (top value, category); markers are the compact
     cores left when repeated erosion has removed the series' thin strokes, a marker with words just to its right is
     a legend swatch, and many small evenly spaced cores are a dotted line, not data; curves are the colour's pixels
     sampled column by column and linked into continuous tracks (printed words removed, fragments dropped); long
     straight runs are reference lines. Black and grey inks are measured the same way, one per lightness band
     (NEUTRAL_BANDS), without printed words, the anti-aliased edges of other inks, short strokes (hatching, frames)
     and flat strokes (dashed gridlines); they are marked "neutral". Where two tracks of one ink meet, a column
     holds one run for both lines and a track can leave on the other line: the tracks are cut there, those columns
     get no value ("crossings_x"), and crop_read.py assigns the pieces ("curves_cut_at_crossings") by value;
  5. shaded bands (a confidence interval): a light fill over a large share of the plot, in one stretch of x, with
     edges that are not both flat; its upper and lower edge per sampled column ("bands"), except where another ink
     lies on the edge;
  6. panel letters (a, b, c, ... read glyph by glyph): each letter heads a part of the figure, and a part with no
     measured panel is listed in "unread_regions", which crop_read.py gives a reading packet of its own.
Every value is read off pixels with a calibration from the printed tick labels, so it is a measurement with the
precision of the image (reported per axis as units per pixel), not data the paper states. Linear axes only.
Writes work/charts/<fig>_raster.json and an overlay <fig>_raster.png (plot boxes, markers and bars found) to check.
With --paper the images are measured in worker processes (see measure_paper); the files are the same as measuring
them one after another.
usage: raster_chart.py <paper_dir> <figure id> [--color '#rrggbb' ...]
       raster_chart.py --paper <paper_dir>   (every raster figure; writes only those whose axes it could read)
"""
import collections, concurrent.futures, json, os, pathlib, re, shutil, sys, tempfile
import numpy as np
import pymupdf
import safe_exec

TESS = safe_exec.which("tesseract") or "tesseract"
NUM = re.compile(r"^[−–+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$")


def figure_image(doc, page, bbox):
    """The embedded image that covers most of bbox, as an RGB array on white, with its xref and placement."""
    r = pymupdf.Rect(bbox)
    infos = [i for i in page.get_image_info(xrefs=True) if i["xref"]]
    if not infos:
        return None
    best = max(infos, key=lambda i: (pymupdf.Rect(i["bbox"]) & r).get_area())
    if (pymupdf.Rect(best["bbox"]) & r).get_area() < 0.3 * r.get_area():
        return None
    xref = best["xref"]
    too_large(best["width"], best["height"])
    pix = pymupdf.Pixmap(doc, xref)
    if pix.alpha:
        pix = pymupdf.Pixmap(pix, 0)
    if pix.colorspace is None or pix.colorspace.n != 3:
        pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
    arr = np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width, pix.n)[:, :, :3].astype(float)
    sm = doc.xref_get_key(xref, "SMask")
    # a soft mask is used only at the image's size, so one over the size limit is not decoded
    if sm[0] == "xref" and _xref_pixels(doc, int(sm[1].split()[0])) <= MAX_IMAGE_PX:
        m = pymupdf.Pixmap(doc, int(sm[1].split()[0]))
        if (m.width, m.height) == (pix.width, pix.height):
            a = np.frombuffer(m.samples, np.uint8).reshape(m.height, m.width, m.n)[:, :, 0:1] / 255.0
            arr = arr * a + 255 * (1 - a)
    br = pymupdf.Rect(best["bbox"])
    place = best["bbox"]
    if br.get_area() > 1.5 * max(1.0, r.get_area()) and br.width > 0 and br.height > 0:
        inter = br & r
        H, W = arr.shape[:2]
        x0 = max(0, min(W - 1, int(round((inter.x0 - br.x0) / br.width * W))))
        x1 = max(x0 + 1, min(W, int(round((inter.x1 - br.x0) / br.width * W))))
        y0 = max(0, min(H - 1, int(round((inter.y0 - br.y0) / br.height * H))))
        y1 = max(y0 + 1, min(H, int(round((inter.y1 - br.y0) / br.height * H))))
        arr = arr[y0:y1, x0:x1].copy()
        place = (inter.x0, inter.y0, inter.x1, inter.y1)
    return arr.astype(np.uint8), xref, place


def ocr_words(arr, scale=2):
    h, w = arr.shape[:2]
    if h < 2 or w < 2:
        return []
    # Leptonica refuses very large images ("Overly large image"): a big scan is read at a smaller scale, at most
    # 8000 px on a side and 40 Mpx in all; word boxes are divided by the scale actually used
    scale = min(scale, 8000 / max(w, h), (40e6 / (w * h)) ** 0.5)
    pix = pymupdf.Pixmap(pymupdf.csRGB, w, h, np.ascontiguousarray(arr).tobytes(), 0)
    pix = pymupdf.Pixmap(pix, max(1, round(w * scale)), max(1, round(h * scale)), None)
    with tempfile.TemporaryDirectory() as d:
        f = os.path.realpath(f"{d}/chart.png")     # Leptonica cannot open some symlinked paths (/tmp on macOS)
        pix.save(f)
        r = safe_exec.run([TESS, f, "stdout", "--psm", "11", "tsv"], capture_output=True, text=True,
                           stdin=safe_exec.DEVNULL)
        if r.returncode != 0:
            print(f"raster_chart: tesseract failed (exit {r.returncode}): {r.stderr.strip()[:160]}", file=sys.stderr)
        out = r.stdout
    words = []
    for line in out.splitlines()[1:]:
        c = line.split("\t")
        if len(c) < 12 or not c[11].strip():
            continue
        x, y, ww, hh = (int(v) / scale for v in c[6:10])
        words.append({"t": c[11].strip(), "conf": float(c[10]), "x0": x, "y0": y, "x1": x + ww, "y1": y + hh,
                      "cx": x + ww / 2, "cy": y + hh / 2})
    return words


def ocr_strip(arr, x0, y0, x1, y1, pad=12):
    """ocr_words on one region, padded with white so glyphs at its edge still read, in image coordinates."""
    h, w = arr.shape[:2]
    x0, y0, x1, y1 = max(0, int(x0)), max(0, int(y0)), min(w, int(x1)), min(h, int(y1))
    if x1 - x0 < 2 or y1 - y0 < 2:
        return []
    crop = np.full((y1 - y0 + 2 * pad, x1 - x0 + 2 * pad, 3), 255, np.uint8)
    crop[pad:-pad, pad:-pad] = arr[y0:y1, x0:x1]
    dx, dy = x0 - pad, y0 - pad
    return [dict(wd, x0=wd["x0"] + dx, x1=wd["x1"] + dx, cx=wd["cx"] + dx, y0=wd["y0"] + dy, y1=wd["y1"] + dy,
                 cy=wd["cy"] + dy) for wd in ocr_words(crop, 3)]


def labels_under(arr, x0, x1, y, lh):
    """Words (category names) in the band just under a plot's bottom edge y."""
    return [wd for wd in ocr_strip(arr, x0, y, x1, y + 3.5 * lh)
            if wd["conf"] >= 50 and re.search(r"[A-Za-z0-9]", wd["t"]) and not re.fullmatch(r"[|lIi1!]+", wd["t"])
            and wd["cy"] <= y + 2.4 * lh]

def number(t):
    t = t.replace("−", "-").replace("–", "-").removeprefix("+")
    if not NUM.match(t):
        return None
    return float(t.rstrip("%").replace(",", ""))


def axis_runs(nums, horizontal):
    """Tick-label axes: in each row (x) or right-aligned column (y) of numbers, the largest set lying on one line
    value = a * position + b (values rising to the right / falling downwards), taken out and searched again, so a
    stray number drops out and stacked panels sharing a column come apart. OCR boxes can take in the tick mark beside
    a label, so a column's right edges agree only to a label height or so."""
    across, along = ("y1", "cx") if horizontal else ("x1", "cy")
    hgt = float(np.median([n["y1"] - n["y0"] for n in nums])) if nums else 10
    tol = 4 if horizontal else 1.5 * hgt
    groups = []
    for n in sorted(nums, key=lambda n: n[across]):
        for g in groups:
            if abs(g[-1][across] - n[across]) <= tol:
                g.append(n)
                break
        else:
            groups.append([n])
    out = []
    for g in groups:
        pts = sorted(g, key=lambda n: n[along])
        while len(pts) >= 3:
            best = []
            for i in range(len(pts)):
                for j in range(i + 1, len(pts)):
                    dp, dv = pts[j][along] - pts[i][along], pts[j]["v"] - pts[i]["v"]
                    if dp <= 0 or dv == 0 or (dv > 0) != horizontal:
                        continue
                    a = dv / dp
                    inl = [n for n in pts if abs((n["v"] - pts[i]["v"]) / a + pts[i][along] - n[along]) <= max(3, 0.2 * hgt)]
                    # two readings of one label ("5.0" and a stray "5") keep the surer one
                    one = {}
                    for n in inl:
                        if n["v"] not in one or n["conf"] > one[n["v"]]["conf"]:
                            one[n["v"]] = n
                    inl = sorted(one.values(), key=lambda n: n[along])
                    if len(inl) > len(best):
                        best = inl
            fit = fit_axis(best, along) if len(best) >= 3 and nice_step([n["v"] for n in best]) else None
            if not fit:
                break
            out.append(fit)
            pts = [n for n in pts if all(n is not m for m in best) and not any(abs(n[along] - m[along]) <= max(3, 0.2 * hgt) for m in best)]
    return out


def nice_step(vals):
    """The common step of an axis's tick values: the largest round step (1, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5 or 8 times a
    power of ten, from a fifth of the smallest gap up to it) that every gap is a whole number of, at most 10 steps per
    gap (5, 25, 50, 75, 95 steps by 5), else None: a column of numbers in running text rarely steps like that."""
    v = sorted(set(vals))
    gaps = [b - a for a, b in zip(v, v[1:])]
    if not gaps or min(gaps) <= 0:
        return None
    d = min(gaps)
    e = np.floor(np.log10(d))
    steps = sorted({k * 10 ** p for p in (e - 1, e) for k in (1, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5, 8, 10)}, reverse=True)
    for s in steps:
        if d / 5 - 1e-12 <= s <= d * (1 + 1e-9) and max(gaps) / s <= 10.02 and \
                all(abs(g / s - round(g / s)) <= 0.02 for g in gaps):
            return float(s)
    return None


def read_tick(arr, box, want=None):
    """Numbers Tesseract reads in one crop. Its reading of a small crop is unstable, so with a value wanted it tries
    a few page modes and scales until one reads that value."""
    h, w = arr.shape[:2]
    x0, y0, x1, y1 = (int(round(v)) for v in box)
    x0, y0, x1, y1 = max(0, x0), max(0, y0), min(w, x1), min(h, y1)
    if x1 - x0 < 3 or y1 - y0 < 3:
        return []
    crop = np.full((y1 - y0 + 20, x1 - x0 + 20, 3), 255, np.uint8)
    crop[10:-10, 10:-10] = arr[y0:y1, x0:x1]
    ch, cw = crop.shape[:2]
    base = pymupdf.Pixmap(pymupdf.csRGB, cw, ch, np.ascontiguousarray(crop).tobytes(), 0)
    got = []
    with tempfile.TemporaryDirectory() as d:
        for psm, scale in ((7, 3), (6, 3), (7, 2), (7, 4)):
            f = os.path.realpath(f"{d}/tick{psm}{scale}.png")
            pymupdf.Pixmap(base, cw * scale, ch * scale, None).save(f)
            out = safe_exec.run([TESS, f, "stdout", "--psm", str(psm), "-c", "tessedit_char_whitelist=0123456789.+-−%"],
                                 capture_output=True, text=True, stdin=safe_exec.DEVNULL).stdout
            out = re.sub(r"(?<=[\d.])\s+(?=[\d.])", "", out)   # one label read as "201 5"
            got += [float(m.replace("−", "-")) for m in re.findall(r"[−-]?\d+(?:\.\d+)?", out)]
            if want is None or any(abs(g - want) < 1e-9 for g in got):
                break
    return got

def _runs(v, min_len):
    """[(start, end)] of runs of True at least min_len long in a 1-D boolean array (end inclusive)."""
    d = np.diff(np.concatenate(([0], v.astype(np.int8), [0])))
    s, e = np.nonzero(d == 1)[0], np.nonzero(d == -1)[0] - 1
    return [(int(a), int(b)) for a, b in zip(s, e) if b - a + 1 >= min_len]


def _dark(arr):
    return (arr.max(2) < 150) & (arr.max(2).astype(int) - arr.min(2) < 40)


def _spine_lines(dark, min_len, horizontal):
    """[(outer edge, start, end)] of long dark lines: the bottom row of a horizontal line, the left column of a
    vertical one."""
    h, w = dark.shape
    lines = []
    if horizontal:
        for y in range(h):
            for s, e in _runs(dark[y], min_len):
                if y + 1 < h and any(abs(s - s2) <= 3 and abs(e - e2) <= 3 for s2, e2 in _runs(dark[y + 1], min_len)):
                    continue   # not the bottom row of a thick line
                lines.append((y, s, e))
    else:
        for x in range(w):
            for s, e in _runs(dark[:, x], min_len):
                if x > 0 and any(abs(s - s2) <= 3 and abs(e - e2) <= 3 for s2, e2 in _runs(dark[:, x - 1], min_len)):
                    continue   # not the left column of a thick line
                lines.append((x, s, e))
    return lines


def _tick_marks(dark, pos, s, e, horizontal, lh):
    """Image positions of the tick marks on a spine: short strokes leaving it outwards (down from a horizontal
    spine at row pos, left from a vertical one at column pos), not lines that go on."""
    h, w = dark.shape
    s, e = max(0, int(s)), int(e)
    if horizontal:
        seg = dark[pos + 1:pos + 1 + int(lh), s:e + 1] if pos + 4 < h else None
    else:
        seg = dark[s:e + 1, max(0, pos - int(lh)):pos][:, ::-1].T if pos >= 4 else None
    if seg is None or seg.shape[0] < 3:
        return []
    tick_cols = seg[:3].all(0) & (seg.mean(0) < 0.9)
    return [s + (a + b) / 2 for a, b in _runs(tick_cols, 1) if b - a <= 3]


def shared_panels(arr, ps, xs, lh):
    """Panels in a grid that print no labels of their own on an axis they share (sharey / sharex): an L of drawn
    spines (left and bottom meeting at a corner) that no found panel covers takes the y axis of a found panel with
    the same top and bottom edges, and the x axis printed directly under it or that of a found panel with the same
    left and right edges. Only exact alignment (a few pixels) counts, and no scale is carried across: the borrowed
    axis maps the same pixel rows (y) or columns (x)."""
    dark = _dark(arr)
    min_len = max(60, int(8 * lh))
    hl, vl = _spine_lines(dark, min_len, True), _spine_lines(dark, min_len, False)
    boxes = [[vx + 2, vs, he + 1, hy - 1] for vx, vs, ve in vl for hy, hs, he in hl
             if abs(hs - vx) <= 6 and abs(ve - hy) <= 6]   # spines overshoot each other by a tick length
    near = lambda a, b: abs(a - b) <= 4
    covered = lambda bx, q: max(0, min(bx[2], q[2]) - max(bx[0], q[0])) * max(0, min(bx[3], q[3]) - max(bx[1], q[1])) > \
        0.5 * min((bx[2] - bx[0]) * (bx[3] - bx[1]), (q[2] - q[0]) * (q[3] - q[1]))
    used = {id(p["x"]) for p in ps if p["x"] is not None}
    new = []
    for _ in range(2):   # a new panel can lend its x axis to the one above it
        for bx in boxes:
            if any(covered(bx, p["box"]) for p in ps + new):
                continue
            row = sorted([p for p in ps + new if p["y"] is not None and near(p["box"][1], bx[1]) and near(p["box"][3], bx[3])],
                         key=lambda p: abs(bx[0] - p["box"][2]))   # the nearest neighbour lends its axis
            if not row:
                continue
            under = [X for X in xs if id(X) not in used and all(bx[0] - lh < n["cx"] < bx[2] + lh and
                                                                    0 < n["cy"] - bx[3] < 3 * lh for n in X["labels"])]
            col = [p for p in ps + new if p["x"] is not None and near(p["box"][0], bx[0]) and near(p["box"][2], bx[2])]
            # a shared axis has its tick marks drawn at the same rows (y) or columns (x) on this panel's spines too
            ticks_at = lambda A, edge, lo, hi, horizontal: all(
                any(abs(t - n[A["along"]]) <= 2 for t in _tick_marks(dark, edge, lo, hi, horizontal, lh)) for n in A["labels"]
                if min(abs(n[A["along"]] - lo), abs(n[A["along"]] - hi)) > 4)   # a tick at the corner merges with the other spine
            row = [p for p in row if ticks_at(p["y"], bx[0] - 2, bx[1], bx[3], False)]
            if not row:
                continue
            col = [p for p in col if ticks_at(p["x"], bx[3] + 1, bx[0] - 2, bx[2], True)]
            if under:
                X, xfrom = under[0], None
                used.add(id(X))
            elif col:
                X, xfrom = col[0]["x"], col[0]
            elif row[0]["x"] is None:   # a row of category charts: names under each plot are read on their own
                X, xfrom = None, None
            else:
                continue
            new.append({"x": X, "y": row[0]["y"], "box": bx, "shared": {"y": row[0], "x": xfrom}})
    return new


def spine_axes(arr, words, horizontal):
    """Axes found from the drawn axis lines when the page-wide OCR missed their labels (small single digits such as
    0, 0.5, 1): a long dark line with short tick marks on its outer side, each tick's label read on its own crop
    (read_tick). Kept only when at least 3 ticks read one number each, on a round step, on one line value = a*pixel+b
    rising to the right (x) or upwards (y)."""
    dark = _dark(arr)
    h, w = dark.shape
    hs = [wd["y1"] - wd["y0"] for wd in words if re.search(r"\d", wd["t"]) and wd["conf"] >= 40]
    lh = float(np.median(hs)) if hs else 10.0
    min_len = max(60, int(8 * lh))
    lines = _spine_lines(dark, min_len, horizontal)
    def label(c, box, v):
        # the label's own ink, not the crop: label heights set the distances panels are paired by
        bx0, by0 = max(0, int(box[0])), max(0, int(box[1]))
        rr, cc = np.nonzero(dark[by0:int(box[3]), bx0:int(box[2])])
        ib = (bx0 + cc.min(), by0 + rr.min(), bx0 + cc.max() + 1, by0 + rr.max() + 1) if len(rr) and v is not None else box
        return {"t": f"{v:g}" if v is not None else "", "conf": 90.0, "x0": ib[0], "x1": ib[2], "y0": ib[1], "y1": ib[3],
                "cx": c if horizontal else (ib[0] + ib[2]) / 2, "cy": (ib[1] + ib[3]) / 2 if horizontal else c,
                "v": v, "reread": True, "from_spine": True, "box": box}

    out = []
    for pos, s, e in lines:
        # tick marks: short strokes leaving the line outwards (down for x, left for y), not lines that go on
        if horizontal:
            seg = dark[pos + 1:pos + 1 + int(lh), s:e + 1] if pos + 4 < h else None
        else:
            seg = dark[s:e + 1, max(0, pos - int(lh)):pos][:, ::-1].T if pos >= 4 else None
        if seg is None or seg.shape[0] < 3:
            continue
        tick_cols = seg[:3].all(0) & (seg.mean(0) < 0.9)
        ticks = [(a + b) / 2 for a, b in _runs(tick_cols, 1) if b - a <= 3]
        if len(ticks) < 3:
            continue
        gap = min(b - a for a, b in zip(ticks, ticks[1:]))
        if gap < 1.5 * lh:
            continue
        labs = []
        for t in ticks:
            ln = 3
            while ln < seg.shape[0] and seg[ln, int(t)]:
                ln += 1
            if horizontal:
                c = s + t
                box = (c - min(0.48 * gap, 3 * lh), pos + ln + 1, c + min(0.48 * gap, 3 * lh), pos + ln + 1 + 2.2 * lh)
                # only the block of ink around the tick: the next panel's first label can sit within half a gap
                bx0 = max(0, int(box[0]))
                band = dark[int(box[1]):int(box[3]), bx0:int(box[2])].any(0)
                ink = np.nonzero(band)[0]
                if len(ink):
                    mid = int(np.argmin(np.abs(ink + bx0 - c)))
                    lo = hi = mid
                    while lo > 0 and ink[lo] - ink[lo - 1] <= 0.5 * lh:
                        lo -= 1
                    while hi < len(ink) - 1 and ink[hi + 1] - ink[hi] <= 0.5 * lh:
                        hi += 1
                    box = (bx0 + ink[lo] - 3, box[1], bx0 + ink[hi] + 4, box[3])
            else:
                c = s + t
                box = (pos - ln - 1 - 6 * lh, c - 0.9 * lh, pos - ln - 1, c + 0.9 * lh)
                # only the block of ink next to the tick: a rotated axis title further left reads as digits too.
                # The title's ink also runs above and below the label's rows, so those columns are left out.
                sub = dark[max(0, int(box[1])):int(box[3]), max(0, int(box[0])):int(box[2])]
                off = np.abs(np.arange(sub.shape[0]) + max(0, int(box[1])) - c)
                band = (sub[off <= 0.6 * lh].any(0) & ~sub[off >= 0.75 * lh].any(0))[::-1]
                ink = np.nonzero(band)[0]
                if len(ink):
                    k = ink[0]
                    for nk in ink[1:]:
                        if nk - k > 0.5 * lh:   # gaps inside a label are about a third of its height
                            break
                        k = nk
                    box = (box[2] - k - 3, box[1], box[2], box[3])
            got = set(read_tick(arr, box))
            labs.append(label(c, box, got.pop() if len(got) == 1 else None))
        along = "cx" if horizontal else "cy"
        # a tick that spoils an otherwise good axis (a stroke of the axis title in its crop) is read again on
        # narrower crops, and kept only if one reads exactly the value the other ticks predict
        good = lambda L: len(L) >= 3 and nice_step([n["v"] for n in L]) and fit_axis(L, along)
        if not good([n for n in labs if n["v"] is not None]):
            for i, n in enumerate(labs):
                rest = [m for j, m in enumerate(labs) if j != i and m["v"] is not None]
                if len(rest) < 2 or (len(rest) >= 3 and not good(rest)):
                    continue
                a, b = np.polyfit([m[along] for m in rest], [m["v"] for m in rest], 1)
                want = float(a * n[along] + b)
                span = max(m["v"] for m in rest) - min(m["v"] for m in rest)
                tol = 0.03 * span / (len(rest) - 1)   # 3% of a tick step: the tick marks are placed to a pixel
                bx = n["box"]
                for k in np.arange(1.0, (bx[2] - bx[0]) / lh, 0.5):
                    nb = (bx[2] - k * lh - 3, bx[1], bx[2], bx[3]) if not horizontal else \
                         (n["cx"] - k * lh / 2 - 3, bx[1], n["cx"] + k * lh / 2 + 3, bx[3])
                    hit = [r for r in set(read_tick(arr, nb)) if abs(r - want) <= tol]
                    if len(hit) == 1:
                        labs[i] = label(n["cx"] if horizontal else n["cy"], nb, hit[0])
                        break
        labs = [n for n in labs if n["v"] is not None]
        if not good(labs):
            continue
        fit = fit_axis(sorted(labs, key=lambda n: n[along]), along)
        if fit and ((fit["a"] > 0) == horizontal):
            out.append(fit)
    return out


def _same_axis(A, B, lh):
    """Two axes share a label position (the same axis found twice)."""
    return any(abs(a[A["along"]] - b[B["along"]]) <= lh and abs(a["cy" if A["along"] == "cx" else "cx"] - b["cy" if B["along"] == "cx" else "cx"]) <= 3 * lh
               for a in A["labels"] for b in B["labels"])


def complete_axis(arr, A, horizontal):
    """Tick labels the page-wide OCR missed: at each position the axis line predicts for the next tick value (inside
    the run, and outwards until a read fails), the crop there is read again as one line and the label is added only
    if it reads exactly the predicted value. The axis is then refitted on all its labels."""
    along = A["along"]
    labs = A["labels"]
    step = nice_step([n["v"] for n in labs])
    if step is None:
        return A
    hh = float(np.median([n["y1"] - n["y0"] for n in labs]))
    ww = max(n["x1"] - n["x0"] for n in labs)
    px = lambda v: (v - A["b"]) / A["a"]
    have = {round(n["v"] / step) for n in labs}
    lo, hi = min(have), max(have)
    h, w = arr.shape[:2]

    def try_at(k):
        v = k * step
        p = px(v)
        if not (0 <= p < (w if horizontal else h)):
            return None
        # Tesseract's reading of a small crop depends on its margins: try a tight and a roomier crop
        if horizontal:
            cy = float(np.median([n["cy"] for n in labs]))
            half = min(0.9 * ww + 4, 0.45 * abs(px(step) - px(0)))
            boxes = [(p - half, cy - f * hh, p + half, cy + f * hh) for f in (0.8, 1.2)]
        else:
            # right-aligned labels share one right edge, the smallest box edge (some OCR boxes take in the tick
            # mark); the crop stops there because a tick mark beside a label reads as a digit
            x1 = min(n["x1"] for n in labs if not n.get("reread"))
            boxes = [(x1 - 1.6 * ww - 6, p - f * hh, x1 + e, p + f * hh) for f, e in ((0.8, 2), (1.2, 2), (1.2, 4))]
        for box in boxes:
            if any(abs(r - v) < 1e-9 for r in read_tick(arr, box, v)):
                return {"t": f"{v:g}", "conf": 100.0, "x0": box[0], "x1": box[2], "y0": box[1], "y1": box[3],
                        "cx": p if horizontal else (box[0] + box[2]) / 2, "cy": (box[1] + box[3]) / 2 if horizontal else p,
                        "v": v, "reread": True}
        return None
    new = [n for n in (try_at(k) for k in range(lo + 1, hi) if k not in have) if n]
    for direction, k in ((-1, lo - 1), (1, hi + 1)):
        while (n := try_at(k)):
            new.append(n)
            k += direction
    if not new:
        return A
    labs = sorted(labs + new, key=lambda n: n[along] if horizontal else n[along])
    return fit_axis(labs, along) or A

def fit_axis(run, along):
    for drop in [None] + (list(range(len(run))) if len(run) >= 4 else []):
        pts = [n for k, n in enumerate(run) if k != drop]
        if len(pts) < 3:
            continue
        p = np.array([n[along] for n in pts])
        v = np.array([n["v"] for n in pts])
        a, b = np.polyfit(p, v, 1)
        res = np.abs(a * p + b - v).max()
        if res <= 0.01 * (v.max() - v.min()):
            return {"labels": pts, "a": float(a), "b": float(b), "residual": float(res), "along": along}
    return None


def _longest_run(v):
    """(start, end) of the longest run of True in a 1-D boolean array."""
    best, start = (0, -1), None
    for k, b in enumerate(list(v) + [False]):
        if b and start is None:
            start = k
        elif not b and start is not None:
            if k - start > best[1] - best[0] + 1:
                best = (start, k - 1)
            start = None
    return best


def frame(arr, box, X, Y, open_right=False):
    """The plot box from the drawn axis lines (spines): the longest grey row between the lowest y label and the x
    labels, and the longest grey column between the y labels and the first x label; tick-based box otherwise."""
    l, t, r, b = box
    grey = (arr.min(2) < 200) & (arr.max(2).astype(int) - arr.min(2) < 40)
    h, w = grey.shape
    x0, x1 = max(0, int(l) - 5), min(w, int(r + 0.3 * (r - l)))
    lo = int(max(0, Y["labels"][-1]["cy"]))
    # the x spine starts at the y axis: a run that starts further right belongs to something else
    rows = [(rw,) + _longest_run(grey[rw, x0:x1]) for rw in range(lo, min(h, int(b) + 3))]
    lh = float(np.median([n["y1"] - n["y0"] for n in Y["labels"]]))
    rows = [q for q in rows if q[1] <= max(12, 2 * lh)]   # (some plots leave a label height between labels and spine)
    rw, s, e = max(rows, key=lambda q: q[2] - q[1], default=(0, 0, -1))
    # (with no x axis and nothing to the right the box runs to the image edge: any spine from the y axis is better)
    if e - s > (60 if open_right else 0.6 * (r - l)):
        l, r, b = x0 + s, x0 + e, rw
    y0 = max(0, int(t - 0.3 * (b - t)))
    # the y spine ends at the x axis
    # (labels read from their ink end a tick length or so short of the spine)
    cols = [(c,) + _longest_run(grey[y0:int(b) + 1, c]) for c in range(max(0, int(l) - 8), min(w, int(l) + 10))]
    cols = [q for q in cols if q[2] >= int(b) - y0 - 6]
    c, s, e = max(cols, key=lambda q: q[2] - q[1], default=(0, 0, -1))
    if e - s > 0.6 * (b - t):
        t = y0 + s
    return [max(0, int(l) + 2), max(0, int(t)), min(w, int(r) + 1), min(h, int(b) - 1)]


def split_at_y_axes(arr, xs, ys):
    """An x-label row that runs under two side-by-side panels (a: 0.5 … 1.5, b: 2.0 … 3.5) can fit one line when
    the steps happen to agree. It is two axes where a y axis's labels stand between two of its labels just above it
    and no drawn spine runs unbroken across that gap (an inset's y axis sits over one continuous spine)."""
    grey = (arr.min(2) < 200) & (arr.max(2).astype(int) - arr.min(2) < 40)
    out = []
    todo = list(xs)
    while todo:
        X = todo.pop()
        labs = X["labels"]
        cut = None
        for Y in ys:
            right = max(n["x1"] for n in Y["labels"])
            bot = Y["labels"][-1]
            sy = (bot["cy"] - Y["labels"][0]["cy"]) / max(1, len(Y["labels"]) - 1)
            lh = bot["y1"] - bot["y0"]
            xcy = float(np.median([n["cy"] for n in labs]))
            if not 0 < xcy - bot["cy"] < 1.5 * sy + 3 * lh:
                continue
            k = next((i for i in range(1, len(labs)) if labs[i - 1]["cx"] < right < labs[i]["cx"]), None)
            if k is None:
                continue
            a, b = int(labs[k - 1]["cx"]), int(labs[k]["cx"])
            rows = grey[int(bot["cy"]):int(min(n["y0"] for n in labs)), a:b + 1]
            if rows.size and not rows.all(1).any():
                cut = k
                break
        if cut is not None:
            parts = [fit_axis(labs[:cut], X["along"]), fit_axis(labs[cut:], X["along"])]
            if all(parts):
                todo += parts
                continue
        out.append(X)
    return out

def snap_to_ticks(arr, p):
    """Tick labels are read by their ink, and a label's ink need not be centred on its tick ("0.5" set left of its
    mark puts the fitted scale 4% out). Where the panel's spine has a tick mark under (x) or beside (y) every label,
    one each, the axis is refitted on the tick marks."""
    grey = (arr.min(2) < 200) & (arr.max(2).astype(int) - arr.min(2) < 40)
    h, w = grey.shape
    l, t, r, b = p["box"]
    for key, horizontal in (("x", True), ("y", False)):
        A = p.get(key)
        if A is None or A.get("snapped") or len(A["labels"]) < 3:
            continue
        along = A["along"]
        lh = float(np.median([n["y1"] - n["y0"] for n in A["labels"]]))
        if horizontal:   # the spine's bottom row: the lowest row near the box bottom that a line covers
            rows = [y for y in range(max(0, b - 3), min(h - 4, b + 8)) if grey[y, l:r].mean() > 0.9]
            if not rows:
                continue
            ticks = _tick_marks(grey, rows[-1], l, r, True, max(lh, 6))
        else:            # the spine's left column
            cols = [x for x in range(max(4, l - 8), min(w, l + 3)) if grey[t:b, x].mean() > 0.9]
            if not cols:
                continue
            ticks = _tick_marks(grey, cols[0], t, b, False, max(lh, 6))
        pos = sorted(n[along] for n in A["labels"])
        step = min(q - o for o, q in zip(pos, pos[1:]))
        moved = []
        for n in A["labels"]:
            near = [tk for tk in ticks if abs(tk - n[along]) <= 0.3 * step]
            if len(near) != 1:
                break
            moved.append(dict(n, **{along: near[0], "label_" + along: n[along]}))
        if len(moved) < len(A["labels"]) or len({n[along] for n in moved}) < len(moved):
            continue
        fit = fit_axis(moved, along)
        if fit and len(fit["labels"]) == len(moved):
            A.update(fit, snapped=True)

def panels(arr, xs, ys):
    """One panel per y axis: paired with the x axis below it whose first label sits just right of it (directly under
    the panel, or shared by a stack of panels), or with no x axis when the x axis is categories (bars). The plot box
    spans the axes and is refined to the drawn spines."""
    h, w = arr.shape[:2]
    out = []
    for Y in ys:
        right = max(n["x1"] for n in Y["labels"])
        top, bot = Y["labels"][0], Y["labels"][-1]
        sy = (bot["cy"] - top["cy"]) / (len(Y["labels"]) - 1)
        lh = bot["y1"] - bot["y0"]
        best, r = None, None
        for X in xs:
            first, last = X["labels"][0], X["labels"][-1]
            sx = (last["cx"] - first["cx"]) / (len(X["labels"]) - 1)
            dx, dy = first["cx"] - right, first["cy"] - bot["cy"]
            # the first x label may be centred under the y spine itself (a year at the origin)
            if -lh < dx < 1.5 * sx + 15 and dy > 0 and (best is None or dy < best[0]):
                best = (dy, X, sx)
        if best and best[0] < 1.5 * sy + 3 * lh:
            _, X, sx = best
            box = [right + 3, top["cy"] - 0.75 * sy, X["labels"][-1]["cx"] + 0.75 * sx, min(n["y0"] for n in X["labels"]) - 2]
        else:
            X = best[1] if best else None
            if X:   # a stack shares the x axis below only if no labels of its own sit under this panel
                if labels_under(arr, right, X["labels"][-1]["cx"], bot["cy"] + 0.6 * lh, lh):
                    X = None
            if X:
                sx = best[2]
                r = X["labels"][-1]["cx"] + 0.75 * sx
            if not X:   # up to the next y axis to the right on the same rows, else the image edge
                nxt = [min(n["x0"] for n in O["labels"]) for O in ys if O is not Y and min(n["x0"] for n in O["labels"]) > right
                       and O["labels"][0]["cy"] < bot["cy"] and O["labels"][-1]["cy"] > top["cy"]]
                r = min(nxt) - 2 * lh if nxt else w - 1
            box = [right + 3, top["cy"] - 0.75 * sy, r, bot["cy"] + 0.75 * sy]
        open_right = X is None and r == w - 1
        fb = frame(arr, [round(v) for v in box], X, Y, open_right)
        if fb[2] - fb[0] >= 4 * lh and fb[3] - fb[1] >= 4 * lh:   # a sliver is a column of value labels, not a plot
            out.append({"x": X, "y": Y, "box": fb})
    # numbers printed beside the data inside another plot (end-of-line values) can line up like a y axis
    # (judged against panels whose own labels are outside every other box, since a false panel's box is too wide)
    inside = lambda p, q: q is not p and all(q["box"][0] < n["cx"] < q["box"][2] and q["box"][1] < n["cy"] < q["box"][3]
                                             for n in p["y"]["labels"])
    clean = [q for q in out if not any(inside(q, o) for o in out)]
    return [p for p in out if not any(inside(p, q) for q in clean)]


def erode(m):
    e = np.zeros_like(m)
    c = m[1:-1, 1:-1].copy()
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            c &= m[1 + dy:m.shape[0] - 1 + dy, 1 + dx:m.shape[1] - 1 + dx]
    e[1:-1, 1:-1] = c
    return e


def components(mask):
    ys, xs = np.nonzero(mask)
    left = set(zip(ys.tolist(), xs.tolist()))
    comps = []
    while left:
        seed = left.pop()
        stack, comp = [seed], [seed]
        while stack:
            y, x = stack.pop()
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    p = (y + dy, x + dx)
                    if p in left:
                        left.remove(p)
                        stack.append(p)
                        comp.append(p)
        comps.append(np.array(comp))
    return comps


def compact(c, loose=False):
    """Roundish: a marker core, not a stroke. Loose for JPEG images, whose noise nibbles marker shapes."""
    h = np.ptp(c[:, 0]) + 1
    w = np.ptp(c[:, 1]) + 1
    if loose:
        return max(h, w) <= 2.0 * min(h, w) and len(c) >= 0.45 * h * w
    return max(h, w) <= 1.6 * min(h, w) and len(c) >= 0.55 * h * w


def markers(mask, loose=False):
    """Centres of the compact blobs left once erosion has removed every stroke, and the erosion depth used."""
    m = mask.copy()
    for k in range(1, 25):
        m = erode(m)
        if not m.any():
            return [], k
        comps = components(m)
        good = [c for c in comps if compact(c, loose)]
        if good and (len(good) == len(comps) or (len(good) >= 3 and len(good) >= 0.7 * len(comps))):
            sizes = sorted(len(c) for c in good)
            med = sizes[len(sizes) // 2]
            keep = [c for c in good if 0.4 * med <= len(c) <= 2.5 * med]
            return [(float(c[:, 1].mean()), float(c[:, 0].mean()), k) for c in keep], k
    return [], 0


def colours(area, merge=24, min_px=40):
    """Saturated colours in a plot area: [(rgb, pixel count)], most frequent first; colours within merge of each other
    count as one."""
    px = area.reshape(-1, 3).astype(int)
    sat = px.max(1) - px.min(1)
    px = px[(sat >= 60) & (px.min(1) < 230)]
    if not len(px):
        return []
    q = (px // 16) * 16 + 8
    keys, counts = np.unique(q, axis=0, return_counts=True)
    out = []
    for k, n in sorted(zip(keys.tolist(), counts.tolist()), key=lambda t: -t[1]):
        for o in out:
            if max(abs(a - b) for a, b in zip(o[0], k)) <= merge:
                o[1] += n
                break
        else:
            out.append([k, n])
    res = []
    for k, n in out:
        if n < min_px:
            continue
        near = px[np.abs(px - np.array(k)).max(1) <= merge - 4]
        res.append((tuple(int(v) for v in np.median(near, 0)) if len(near) else tuple(k), n))
    return res


def dilate(m, k=2):
    for _ in range(k):
        d = m.copy()
        d[1:] |= m[:-1]
        d[:-1] |= m[1:]
        d[:, 1:] |= m[:, :-1]
        d[:, :-1] |= m[:, 1:]
        m = d
    return m


def series_colours(area, tol=26):
    """colours(), without anti-aliasing fringes: a colour whose pixels mostly border a stronger one's."""
    kept, near = [], np.zeros(area.shape[:2], bool)
    for rgb, n in colours(area, tol - 2):
        m = np.abs(area.astype(int) - np.array(rgb)).max(2) <= tol
        if m.sum() and (m & near).sum() > 0.6 * m.sum():
            continue
        kept.append(rgb)
        near |= dilate(m)
    return kept


# mean level of black ink, of grey ink; lighter greys are fills and gridlines (at 210 the grey CI bands of
# 2611.31536 Fig. 3 start to break its grey lines; light grey lines of 2611.32326 Fig. 5 reach 200)
NEUTRAL_BANDS = ((0, 70), (70, 200))


def neutral_mask(area, band, words=(), box=(0, 0)):
    """Pixels of one neutral ink (black or grey) in a plot area, with printed words blanked: in-plot text is black."""
    a = area.astype(int)
    lum = a.mean(2)
    m = (a.max(2) - a.min(2) < 30) & (lum >= band[0]) & (lum < band[1])
    l, t = box
    for wd in words:
        if wd["conf"] >= 40 and re.search(r"[A-Za-z0-9]", wd["t"]):
            m[max(0, int(wd["y0"] - t) - 2):max(0, int(wd["y1"] - t) + 3),
              max(0, int(wd["x0"] - l) - 2):max(0, int(wd["x1"] - l) + 3)] = False
    return m


def neutral_inks(area, colour_rgbs, tol, words, box):
    """[(band, pixels to ignore)] for the neutral bands that hold an ink of their own. The pixels to ignore are the
    anti-aliased edge of the coloured and darker inks, which falls in the grey band along every line."""
    near = np.zeros(area.shape[:2], bool)
    for rgb in colour_rgbs:
        near |= dilate(np.abs(area.astype(int) - np.array(rgb)).max(2) <= tol)
    out = []
    for band in NEUTRAL_BANDS:
        m = neutral_mask(area, band, words, box)
        n = int(m.sum())
        if n >= 40 and (m & ~near).sum() >= max(40, 0.4 * n):
            out.append((band, near.copy()))
        near |= dilate(m)
    return out


def band_fills(arr, panel):
    """Shaded bands (a confidence interval, a range) in one panel: a light fill over at least 5% of the plot box, in
    one stretch of x, whose edges are not both flat (a flat-edged fill is a highlighted zone or a background).
    [{"color", "pixels", "upper": [[x, y]], "lower": [[x, y]]}]. An edge gets no value in a column where another ink
    lies just outside it (a marker or line drawn over the edge) or where the fill meets the plot frame."""
    l, t, r, b = panel["box"]
    area = arr[t:b, l:r].astype(int)
    h, w = area.shape[:2]
    lum = area.mean(2)
    light = (lum >= 150) & (area.min(2) < 245)
    if light.sum() < 0.05 * h * w:
        return []
    keys, cnt = np.unique(area[light] // 8, axis=0, return_counts=True)
    X, Y = panel["x"], panel["y"]
    ux, uy = (abs(X["a"]) if X else 0), abs(Y["a"])
    rnd = lambda v, u: float(f"{v:.{max(0, int(-np.floor(np.log10(u))) + 1)}f}") if u > 0 else v
    xval = lambda c: rnd(X["a"] * (c + l) + X["b"], ux) if X else round(c + l, 1)
    yval = lambda y: rnd(Y["a"] * (y + t) + Y["b"], uy)
    clear = lambda ys, c: all(0 <= y < h and lum[y, c] >= 200 for y in ys)
    major = [keys[i] * 8 + 4 for i in np.argsort(-cnt) if cnt[i] >= 0.05 * h * w]
    out, taken = [], np.zeros((h, w), bool)
    for i in np.argsort(-cnt):
        if cnt[i] < 0.05 * h * w:
            break
        rgb = keys[i] * 8 + 4
        # translucent bands that overlap leave a third colour where they meet: a fill's edge only counts where it
        # meets the background itself, not through another fill
        others = np.zeros((h, w), bool)
        for q in major:
            if np.abs(q - rgb).max() > 10:
                others |= np.abs(area - q).max(2) <= 10
        fill = (np.abs(area - rgb).max(2) <= 10) & ~taken
        # a pale tint is within the tolerance of a light grey too: the anti-aliased rim of a grey marker on the edge
        # would pass for fill, so a tinted fill keeps only pixels with at least half its tint
        if np.ptp(rgb) >= 8:
            fill &= np.ptp(area, axis=2) >= np.ptp(rgb) / 2
        else:
            # and a grey fill keeps only grey pixels: a pale tinted band laid over it is a fill of its own
            fill &= np.ptp(area, axis=2) <= 3
        if fill.sum() < 0.05 * h * w:
            continue
        taken |= fill
        xs = np.nonzero(fill.sum(0) >= 3)[0]
        if len(xs) < 2:
            continue
        # bars and separate patches leave gaps in x; a band is one stretch (stray pixels of its colour elsewhere,
        # such as anti-aliased frame edges, are left out)
        runs = np.split(xs, np.where(np.diff(xs) > 0.03 * w)[0] + 1)
        xs = max(runs, key=lambda q: q[-1] - q[0])
        if xs[-1] - xs[0] < 0.3 * w or sum(len(q) for q in runs) > 1.5 * len(xs):
            continue
        back = (lum >= 248) | (area.min(2) >= 245)
        step = max(1, w // 60)
        upper, lower, ncols = [], [], 0
        for c in sorted(set(range(int(xs[0]), int(xs[-1]) + 1, step)) | {int(xs[-1])}):
            rows = np.nonzero(fill[:, c])[0]
            if len(rows) < 3:
                continue
            ncols += 1
            # the band's own extent: from its longest run of fill, across lines and markers drawn over it, up to
            # background; fill-coloured halos of markers outside the band are cut off by the background between
            pieces = np.split(rows, np.where(np.diff(rows) > 1)[0] + 1)
            core = max(pieces, key=len)
            top, bot = int(core[0]), int(core[-1])
            while top > 0 and not back[top - 1, c]:
                top -= 1
            while bot < h - 1 and not back[bot + 1, c]:
                bot += 1
            hit = rows[(rows >= top) & (rows <= bot)]
            out_top, out_bot = top, bot
            top, bot = int(hit.min()), int(hit.max())
            # the edge lies half a pixel outside the first and last filled pixel
            if top > 1 and clear(range(top - 3, top), c) and others[out_top:top, c].sum() <= 2:
                upper.append((c, top - 0.5))
            if bot < h - 2 and clear(range(bot + 1, bot + 4), c) and others[bot + 1:out_bot + 1, c].sum() <= 2:
                lower.append((c, bot + 0.5))
        # an edge on the plot frame is the fill running out of the plot, not a band edge; in the columns next to the
        # left and right frame the frame's anti-aliasing or a marker cut by it breaks the fill
        m = max(3, 0.02 * h)
        upper = [(c, y) for c, y in upper if y > m and 3 <= c <= w - 4]
        lower = [(c, y) for c, y in lower if y < h - m and 3 <= c <= w - 4]
        # where a band ends inside the plot, its end column holds the band's closing side or a marker over it: an
        # end value that jumps from its neighbour is not on the edge
        for e in (upper, lower):
            while len(e) >= 3 and abs(e[-1][1] - e[-2][1]) > 0.06 * h:
                e.pop()
            while len(e) >= 3 and abs(e[0][1] - e[1][1]) > 0.06 * h:
                e.pop(0)
        both = set(c for c, _ in upper) & set(c for c, _ in lower)
        # an edge jumps where it is a gridline or a patch boundary, not the outline of a band
        smooth = lambda e: len(e) >= 3 and np.mean(np.abs(np.diff([y for _, y in e])) <= 0.06 * h) >= 0.85
        flat = lambda e: len(e) < 3 or np.ptp([y for _, y in e]) <= 2
        # a band has two edges that can be followed along it, in the same columns; a fill with one edge on the axis
        # or the frame (a histogram, a stacked area, a shaded period or quadrant) or whose edges are hidden under
        # drawn lines is not read as one
        if (len(both) < max(3, ncols / 3) or not (smooth(upper) and smooth(lower))
                or (flat(upper) and flat(lower) and len(both) < ncols / 2)):
            continue
        out.append({"color": "#%02x%02x%02x" % tuple(int(v) for v in rgb), "pixels": int(fill.sum()),
                    "upper": [[xval(c), yval(y)] for c, y in upper], "lower": [[xval(c), yval(y)] for c, y in lower],
                    "px_upper": [[int(c + l), round(y + t, 1)] for c, y in upper],
                    "px_lower": [[int(c + l), round(y + t, 1)] for c, y in lower]})
    return out

def measure(arr, words, panel, rgb, tol=26, band=None, ignore=None):
    """Bars, markers, reference lines and curve tracks of one ink in one panel: a colour within tol of rgb, or a
    neutral band (black or grey) from NEUTRAL_BANDS without the pixels in ignore."""
    l, t, r, b = panel["box"]
    area = arr[t:b, l:r].astype(int)
    if band:
        mask = neutral_mask(area, band, words, (l, t))
        if ignore is not None:
            mask &= ~ignore
        lum = area.mean(2)[mask]
        rgb = (int(np.median(lum)),) * 3 if len(lum) else (band[0],) * 3
    else:
        mask = np.abs(area - np.array(rgb)).max(2) <= tol
    X, Y = panel["x"], panel["y"]
    fx = (lambda px: X["a"] * px + X["b"]) if X else None
    fy = lambda py: Y["a"] * py + Y["b"]
    ux, uy = (abs(X["a"]) if X else 0), abs(Y["a"])
    rnd = lambda v, u: float(f"{v:.{max(0, int(-np.floor(np.log10(u))) + 1)}f}") if u > 0 else v
    xval = lambda px: rnd(fx(px), ux) if fx else None
    lh = float(np.median([n["y1"] - n["y0"] for n in Y["labels"]]))
    # bars: solid rectangles standing on the axis (the y = 0 line if the axis has one, else the plot box bottom)
    y0px = (0 - Y["b"]) / Y["a"] - t if Y["a"] else None
    base = y0px if y0px is not None and 0 <= y0px <= b - t + 2 else b - t
    bars = []
    for c in components(mask):
        ys_, xs_ = c[:, 0], c[:, 1]
        bw, bh = np.ptp(xs_) + 1, np.ptp(ys_) + 1
        on_pos = abs(ys_.max() + 1 - base) <= 3
        on_neg = y0px is not None and 0 <= y0px <= b - t + 2 and abs(ys_.min() - base) <= 3 and not on_pos
        if bw >= 4 and bh >= 3 and len(c) >= 0.85 * bw * bh and (on_pos or on_neg):
            gx0, gx1 = xs_.min() + l, xs_.max() + 1 + l
            bc, bw_ = (gx0 + gx1) / 2, gx1 - gx0
            near = [w for w in panel.get("below", []) if abs(w["cx"] - bc) < 1.5 * bw_ and re.search(r"\w", w["t"])]
            cat = min(near, key=lambda w: abs(w["cx"] - bc))["t"] if near else None
            tip_y = (ys_.max() + 1 + t) if on_neg else (ys_.min() + t)
            bars.append({"x": xval((gx0 + gx1) / 2), "category": cat, "top": rnd(fy(tip_y), uy),
                         "px": [int(gx0), int(ys_.min() + t), int(gx1), int(ys_.max() + 1 + t)]})
            mask[ys_, xs_] = False
    bars.sort(key=lambda q: q["px"][0])
    found, depth = markers(mask, loose=tol > 30)
    pts, legend = [], []
    for cx, cy, k in found:
        gx, gy = cx + l, cy + t
        label = next((w for w in words if w["conf"] >= 70 and re.fullmatch(r"[A-Za-z][A-Za-z.()\-]{2,}", w["t"])
                      and 0 < w["x0"] - gx < 6 * k + 25
                      and abs(w["cy"] - gy) < 2 * k + 4), None)
        item = {"x": xval(gx), "y": rnd(fy(gy), uy), "px": [round(gx, 1), round(gy, 1)]}
        if label:
            legend.append(dict(item, label=label["t"]))
        else:
            pts.append(item)
    pts.sort(key=lambda p: p["px"][0])
    # a dotted line erodes to many small evenly spaced cores: report it as a line, not as data points
    dotted = False
    if len(pts) >= 12:
        q = np.array([p["px"] for p in pts])
        nn = np.sort(np.hypot(*(q[:, None] - q[None]).transpose(2, 0, 1)), 1)[:, 1]
        dotted = bool((np.abs(nn - np.median(nn)) <= 0.25 * np.median(nn)).mean() >= 0.7)
    dropped_dots = []
    if dotted:
        # dots chained at about the line's spacing are the line; a small separate group is its legend swatch
        q = np.array([p["px"] for p in pts])
        dist = np.hypot(*(q[:, None] - q[None]).transpose(2, 0, 1))
        link = dist <= 2.5 * np.median(np.sort(dist, 1)[:, 1])
        group_of = list(range(len(pts)))
        def root(i):
            while group_of[i] != i:
                group_of[i] = group_of[group_of[i]]
                i = group_of[i]
            return i
        for i, j in zip(*np.nonzero(link)):
            group_of[root(i)] = root(j)
        sizes = {}
        for i in range(len(pts)):
            sizes[root(i)] = sizes.get(root(i), 0) + 1
        keep = [i for i in range(len(pts)) if sizes[root(i)] >= max(6, 0.2 * len(pts))]
        dropped_dots = [pts[i] for i in range(len(pts)) if i not in keep]
        pts = [pts[i] for i in keep]
    # straight reference lines: a column or row the colour fills for most of the plot box
    h, w = mask.shape
    # grey gridlines are often dashed, so a neutral ink counts as a reference line at a lower fill
    share = 0.35 if band else 0.6
    vlines = [c for c in range(w) if mask[:, c].sum() > share * h]
    hlines = [rw for rw in range(h) if mask[rw, :].sum() > share * w]
    group = lambda idx: [float(np.mean(g)) for g in np.split(np.array(idx), np.where(np.diff(idx) > 1)[0] + 1)] if idx else []
    # curve: the colour's pixels left once markers, reference lines and printed words are removed, sampled column by
    # column. A column can hold several runs (a second line of the same colour, an annotation the OCR missed), so
    # runs are linked into tracks from column to column, and only tracks long enough to be a line are kept: taking
    # one middle per column mixed a dotted line with the labels printed beside it.
    cm = mask.copy()
    for c in vlines:
        cm[:, c] = False
    for rw in hlines:
        cm[rw, :] = False
    for p in found:
        rr = int(2 * p[2] + 3)
        cm[max(0, int(p[1]) - rr):int(p[1]) + rr + 1, max(0, int(p[0]) - rr):int(p[0]) + rr + 1] = False
    for wd in words:
        if wd["conf"] >= 60 and len(re.findall(r"[A-Za-z0-9]", wd["t"])) >= 2:
            cm[max(0, int(wd["y0"] - t) - 2):max(0, int(wd["y1"] - t) + 3),
               max(0, int(wd["x0"] - l) - 2):max(0, int(wd["x1"] - l) + 3)] = False
    step = max(1, w // 60)
    tracks, multi, cols = [], 0, 0
    # dashed lines and lines hidden under another series leave gaps; the allowed jump grows with the gap
    gap, jump = 8 * step, max(6.0, 0.05 * h)
    for c in range(0, w, step):
        rows = np.nonzero(cm[:, c])[0]
        if not len(rows):
            continue
        cols += 1
        runs = np.split(rows, np.where(np.diff(rows) > 2)[0] + 1)
        multi += len(runs) > 1
        taken = set()
        for y in sorted(float(np.mean(r_)) for r_ in runs):
            best = None
            for k, tr in enumerate(tracks):
                if k in taken or c - tr[-1][0] > gap:
                    continue
                pred = tr[-1][1] if len(tr) < 2 else tr[-1][1] + (tr[-1][1] - tr[-2][1]) / max(1, tr[-1][0] - tr[-2][0]) * (c - tr[-1][0])
                d = abs(y - pred)
                if d <= jump * (1 + (c - tr[-1][0] - step) / (4 * step)) and (best is None or d < best[0]):
                    best = (d, k)
            if best:
                tracks[best[1]].append((c, y))
                taken.add(best[1])
            else:
                tracks.append([(c, y)])
                taken.add(len(tracks) - 1)
    min_len = max(4, int(0.1 * cols))
    kept = sorted((tr for tr in tracks if len(tr) >= min_len and tr[-1][0] - tr[0][0] >= 0.08 * w), key=len, reverse=True)
    if band:
        # grey and black ink also draws hatching, chance lines and frames: short neutral strokes are dropped, and a
        # flat one is a reference line (often dashed, so missed by the row fill test above), not a data series
        flat = [tr for tr in kept if np.ptp([y for _, y in tr]) <= 3]
        kept = [tr for tr in kept if tr not in flat and len(tr) >= max(6, int(0.3 * cols))
                and tr[-1][0] - tr[0][0] >= 0.25 * w]
        hlines = sorted(set(hlines) | {int(round(float(np.median([y for _, y in tr])))) for tr in flat})
    # a legend line: a short flat track that ends just left of a word on its row; it names the ink, it is not data
    legend_lines = []
    for tr in list(kept):
        ys_ = [y for _, y in tr]
        if tr[-1][0] - tr[0][0] > 0.35 * w or max(ys_) - min(ys_) > lh:
            continue
        gx, gy = tr[-1][0] + l, float(np.median(ys_)) + t
        lab = [wd for wd in words if wd["conf"] >= 60 and re.search(r"[A-Za-z]{2}", wd["t"])
               and 0 <= wd["x0"] - gx < 3 * lh and abs(wd["cy"] - gy) < lh]
        if lab:
            first = min(lab, key=lambda wd: wd["x0"])
            row = sorted((wd for wd in words if abs(wd["cy"] - first["cy"]) < 0.5 * lh and wd["x0"] >= first["x0"]
                          and wd["conf"] >= 40), key=lambda wd: wd["x0"])
            text, last = [], None
            for wd in row:   # the label's words: consecutive on the row
                if last is not None and wd["x0"] - last > 1.5 * lh:
                    break
                text.append(wd["t"])
                last = wd["x1"]
            legend_lines.append({"label": " ".join(text), "y": rnd(fy(gy), uy),
                                 "px": [round(tr[0][0] + l, 1), round(gy, 1), round(gx, 1)]})
            kept.remove(tr)
    # where two tracks of this ink meet, the column holds one run for both lines, and a track can leave on the other
    # line: those columns get no value, and each track is cut there into pieces that crop_read.py assigns by value
    runs_h = [len(r_) for c in range(0, w, step) for r_ in np.split(np.nonzero(cm[:, c])[0],
              np.where(np.diff(np.nonzero(cm[:, c])[0]) > 2)[0] + 1) if len(r_)]
    # runs closer than 2 rows are joined into one, so two lines share a run once their middles are within about
    # one line width plus that
    near = float(np.median(runs_h)) + 3 if runs_h else 3.0
    kept, meet, cut = split_at_crossings(kept, step, near, gap, w)
    curves = [[[xval(c + l) if fx else c + l, rnd(fy(y + t), uy)] for c, y in tr] for tr in kept]
    return {"color": "#%02x%02x%02x" % tuple(rgb), "pixels": int(mask.sum()), "bars": bars, "markers": [] if dotted else pts,
            "dotted_line_dots": pts if dotted else [], "dotted_dots_apart": dropped_dots,
            "legend_swatches": legend, "legend_lines": legend_lines, "vertical_lines_x": [xval(v + l) if fx else round(v + l, 1) for v in group(vlines)],
            "horizontal_lines_y": [rnd(fy(v + t), uy) for v in group(hlines)],
            "curves": curves, "curve_columns_with_several_runs": multi,
            "crossings_x": [xval(c + l) if fx else c + l for c in meet], "curves_cut_at_crossings": cut,
            "curve_fragments_dropped": sum(len(tr) for tr in tracks) - sum(len(tr) for tr in kept)}

def split_at_crossings(tracks, step, near, gap, w):
    """(pieces, crossing columns, indices of the pieces that end at a crossing): tracks cut where another track of
    the same ink comes within near pixels (at a shared column, across the other's short gap, or where it ends
    beside the other while converging on it), dropping those columns."""
    def y_at(tr, c):
        cs = [q[0] for q in tr]
        i = int(np.searchsorted(cs, c))
        if i < len(cs) and cs[i] == c:
            return tr[i][1]
        if 0 < i < len(cs) and cs[i] - cs[i - 1] <= gap:
            (c0, y0), (c1, y1) = tr[i - 1], tr[i]
            return y0 + (y1 - y0) * (c - c0) / (c1 - c0)
        return None
    bad = [set() for _ in tracks]
    meet = set()
    for i, a in enumerate(tracks):
        for j, b in enumerate(tracks):
            if j <= i:
                continue
            hit = [c for c, y in a if (yb := y_at(b, c)) is not None and abs(y - yb) <= near]
            # a track that stops or starts beside the other, inside the plot, lost the line where they merged: the
            # two were converging there and are about one sampling step from merging
            for tr, other in ((a, b), (b, a)):
                for end, (c, y) in ((-1, tr[0]), (1, tr[-1])):
                    if not step <= c <= w - 2 * step or len(tr) < 2 or (yo := y_at(other, c)) is None:
                        continue
                    yn = y_at(other, c - end * step)
                    if yn is None:
                        continue
                    prev = tr[1] if end < 0 else tr[-2]
                    s_tr = (y - prev[1]) / (c - prev[0])
                    s_ot = (yo - yn) / (end * step)
                    d = abs(y - yo)
                    if d <= near + abs(s_tr - s_ot) * step and abs((y - yo) + end * step * (s_tr - s_ot)) < d:
                        hit.append(c)
            for c in hit:
                meet.add(c)
                for k in (i, j):
                    bad[k] |= {c - step, c, c + step}
    pieces, cut = [], []
    for tr, b in zip(tracks, bad):
        cur, after_cut = [], False
        for q in tr:
            if q[0] in b:
                if len(cur) >= 2:
                    cut.append(len(pieces))
                    pieces.append(cur)
                cur, after_cut = [], True
            else:
                cur.append(q)
        if len(cur) >= 2:
            if after_cut:
                cut.append(len(pieces))
            pieces.append(cur)
    # one crossing seen on several neighbouring columns is reported once, at its middle
    cols = sorted(meet)
    groups = np.split(np.array(cols), np.where(np.diff(cols) > 2 * step)[0] + 1) if cols else []
    return pieces, [int(round(float(np.mean(g_)))) for g_ in groups], cut


def _blobs(mask):
    """Bounding boxes [x0, y0, x1, y1] (end exclusive) of the 8-connected components of a boolean image."""
    runs = []   # (row, start, end)
    for y in range(mask.shape[0]):
        runs += [(y, s, e) for s, e in _runs(mask[y], 1)]
    parent = list(range(len(runs)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    prev, cur, row = [], [], -1
    for i, (y, s, e) in enumerate(runs):
        if y != row:
            prev, cur, row = (cur if y == row + 1 else []), [], y
        for j in prev:
            if runs[j][1] <= e + 1 and s <= runs[j][2] + 1:
                parent[find(i)] = find(j)
        cur.append(i)
    boxes = {}
    for i, (y, s, e) in enumerate(runs):
        b = boxes.setdefault(find(i), [s, y, e + 1, y + 1])
        b[0], b[1], b[2], b[3] = min(b[0], s), min(b[1], y), max(b[2], e + 1), max(b[3], y + 1)
    return list(boxes.values())


def panel_letters(arr, words, plot_boxes):
    """Panel letters (a, b, c, ...) printed on the figure: a small glyph with blank space around it, outside every
    plot box, that Tesseract reads as one letter. Page-wide OCR misses most of them. Kept only as a run a, b, c,
    ... with no letter twice, so a stray glyph read as a letter does not count."""
    hs = [wd["y1"] - wd["y0"] for wd in words if re.search(r"[A-Za-z0-9]", wd["t"]) and wd["conf"] >= 60]
    lh = float(np.median(hs)) if hs else 12.0
    ink = arr.min(2) < 160
    H, W = ink.shape
    integ = np.pad(ink.astype(np.int32).cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    count = lambda x0, y0, x1, y1: int(integ[min(H, y1), min(W, x1)] - integ[max(0, y0), min(W, x1)]
                                       - integ[min(H, y1), max(0, x0)] + integ[max(0, y0), max(0, x0)])
    # strokes of one glyph are joined by a small closing (a 3-pixel dilation)
    grown = ink.copy()
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            grown |= np.roll(np.roll(ink, dy, 0), dx, 1)
    m = int(0.8 * lh)

    def alone(x0, y0, x1, y1):
        """Letter-sized, outside every plot box, no other ink nearby (not part of a word or a tick label)."""
        bw, bh = x1 - x0, y1 - y0
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        return (0.6 * lh <= bh <= 2.4 * lh and 0.3 * lh <= bw <= 1.8 * lh
                and not any(b[0] <= cx <= b[2] and b[1] <= cy <= b[3] for b in plot_boxes)
                and count(x0 - m, y0 - m, x1 + m, y1 + m) <= count(x0, y0, x1, y1))
    # a letter the page-wide OCR read surely, then each lone glyph read on its own
    found = [{"letter": wd["t"].strip("()").lower(), "box": [int(wd["x0"]), int(wd["y0"]), int(wd["x1"]), int(wd["y1"])]}
             for wd in words if re.fullmatch(r"\(?[a-hA-H]\)?", wd["t"]) and wd["conf"] >= 85
             and alone(int(wd["x0"]), int(wd["y0"]), int(wd["x1"]), int(wd["y1"]))]
    for x0, y0, x1, y1 in _blobs(grown):
        if not alone(x0, y0, x1, y1):
            continue
        if any(q["box"][0] < x1 and x0 < q["box"][2] and q["box"][1] < y1 and y0 < q["box"][3] for q in found):
            continue
        bw, bh = x1 - x0, y1 - y0
        crop = np.full((bh + 2 * m, bw + 2 * m, 3), 255, np.uint8)
        crop[m:m + bh, m:m + bw] = arr[y0:y1, x0:x1]
        pix = pymupdf.Pixmap(pymupdf.csRGB, crop.shape[1], crop.shape[0], np.ascontiguousarray(crop).tobytes(), 0)
        # Tesseract's reading of one glyph is unstable: a few page modes and scales, the first that reads one letter
        t = ""
        with tempfile.TemporaryDirectory() as d:
            for psm, scale in ((10, 3), (10, 2), (8, 3), (10, 4)):
                f = os.path.realpath(f"{d}/letter{psm}{scale}.png")
                pymupdf.Pixmap(pix, crop.shape[1] * scale, crop.shape[0] * scale, None).save(f)
                out = safe_exec.run([TESS, f, "stdout", "--psm", str(psm), "-c",
                                      "tessedit_char_whitelist=abcdefghABCDEFGH()"],
                                     capture_output=True, text=True, stdin=safe_exec.DEVNULL).stdout
                t = out.strip().strip("()").lower()
                if t and len(set(t)) == 1:   # "Cc" is one c read twice
                    break
        if t and len(set(t)) == 1:
            found.append({"letter": t[0], "box": [x0, y0, x1, y1]})
    # a letter found twice: panel letters line up in the grid, so keep the one sharing a left or top edge with
    # another letter
    lined = lambda q: any(o is not q and o["letter"] != q["letter"] and
                          (abs(o["box"][0] - q["box"][0]) <= 4 or abs(o["box"][1] - q["box"][1]) <= 6) for o in found)
    keep = []
    for ch in sorted({q["letter"] for q in found}):
        same = [q for q in found if q["letter"] == ch]
        if len(same) > 1:
            same = [q for q in same if lined(q)]
        if len(same) != 1:
            return []
        keep += same
    letters = [q["letter"] for q in keep]
    if not letters or letters != [chr(ord("a") + k) for k in range(len(letters))]:
        return []
    return keep


def letter_regions(arr, letters, plot_boxes):
    """The part of the figure each panel letter heads (from the letter to the next letter to its right on its row,
    and down to the next row of letters), with "read": False for a part that holds no measured plot box."""
    H, W = arr.shape[:2]
    if not letters:
        return []
    lh = float(np.median([q["box"][3] - q["box"][1] for q in letters]))
    rows = []
    for q in sorted(letters, key=lambda q: q["box"][1]):
        if rows and abs(q["box"][1] - rows[-1][0]["box"][1]) <= 2 * lh:
            rows[-1].append(q)
        else:
            rows.append([q])
    out = []
    for i, row in enumerate(rows):
        top = max(0, min(q["box"][1] for q in row) - 2)
        bottom = min(q["box"][1] for q in rows[i + 1]) - 2 if i + 1 < len(rows) else H
        row = sorted(row, key=lambda q: q["box"][0])
        for j, q in enumerate(row):
            # row labels and tick labels can stand left of the letter: widen to the previous letter or the nearest
            # plot box on these rows, at most 8 letter heights
            stop = [b[2] + 2 for b in plot_boxes if b[2] < q["box"][0] and b[1] < bottom and b[3] > top]
            stop += [row[j - 1]["box"][2] + 2] if j else []
            left = max([0, q["box"][0] - 8 * lh] + stop)
            right = row[j + 1]["box"][0] - 2 if j + 1 < len(row) else W
            reg = [int(left), int(top), int(right), int(bottom)]
            out.append({"letter": q["letter"], "box": reg, "read": any(
                reg[0] <= (b[0] + b[2]) / 2 <= reg[2] and reg[1] <= (b[1] + b[3]) / 2 <= reg[3] for b in plot_boxes)})
    return out


def analyse(arr, tol, want=()):
    """Axes, panels and series of one chart image: (result dict, overlay image)."""
    words = ocr_words(arr)
    # a number right after or before a word on its line ("Participant 1", "8 falls") is text, not a tick label
    after_word = lambda w: any(re.search(r"[A-Za-z]{2}", o["t"]) and abs(o["cy"] - w["cy"]) < 0.5 * (w["y1"] - w["y0"])
                               and 0 <= w["x0"] - o["x1"] < 1.0 * (w["y1"] - w["y0"]) for o in words)
    before_word = lambda w: any(re.search(r"[A-Za-z]{2}", o["t"]) and abs(o["cy"] - w["cy"]) < 0.5 * (w["y1"] - w["y0"])
                                and 0 <= o["x0"] - w["x1"] < 1.0 * (w["y1"] - w["y0"]) for o in words)
    # a second pass at 4x reads small labels the 2x pass misses (and misses some it reads): numbers only, where
    # the 2x pass has no word
    overlap = lambda a, b: a["x0"] < b["x1"] and b["x0"] < a["x1"] and a["y0"] < b["y1"] and b["y0"] < a["y1"]
    words += [w for w in ocr_words(arr, 4) if number(w["t"]) is not None and not any(overlap(w, o) for o in words)]
    nums = [dict(w, v=number(w["t"])) for w in words
            if number(w["t"]) is not None and w["conf"] >= 40 and not after_word(w) and not before_word(w)]
    xs = [complete_axis(arr, A, True) for A in axis_runs(nums, True)]
    ys = [complete_axis(arr, A, False) for A in axis_runs(nums, False)]
    lh = float(np.median([n["y1"] - n["y0"] for n in nums])) if nums else 10.0
    for found, horizontal in ((xs, True), (ys, False)):
        for A in spine_axes(arr, words, horizontal):
            same = [k for k, B in enumerate(found) if _same_axis(A, B, lh)]
            if not same:
                found.append(A)
            elif len(same) == 1 and len(A["labels"]) > len(found[same[0]]["labels"]):
                found[same[0]] = A
    xs = split_at_y_axes(arr, xs, ys)
    ps = panels(arr, xs, ys)
    ps += shared_panels(arr, ps, xs, float(np.median([wd["y1"] - wd["y0"] for wd in words if re.search(r"\d", wd["t"])
                                                       and wd["conf"] >= 40] or [10.0])))
    for p in ps:
        if p["x"] is None:   # category names under the plot box, read on their own
            l, t, r, b = p["box"]
            lh = float(np.median([n["y1"] - n["y0"] for n in p["y"]["labels"]]))
            p["below"] = labels_under(arr, l, r, b, lh)
    for p in ps:
        snap_to_ticks(arr, p)
    rowh = float(np.median([p["box"][3] - p["box"][1] for p in ps])) / 2 if ps else 1
    ps.sort(key=lambda p: (round(p["box"][1] / rowh), p["box"][0]))
    out = {"colour_tolerance": tol,
           "method": "measured from the image's pixels; axes calibrated from tick labels read with Tesseract (see "
                     "raster_chart.py); values are measurements, not data the paper states",
           "panels": []}
    overlay = arr.copy()
    for k, p in enumerate(ps, 1):
        l, t, r, b = p["box"]
        cols = list(want) or series_colours(arr[t:b, l:r], tol)
        ax = lambda A: None if A is None else {"ticks": [[n["v"], round(n[A["along"]], 1)] for n in A["labels"]],
                                               "units_per_pixel": abs(A["a"]), "max_tick_residual": round(A["residual"], 6)}
        series = [measure(arr, words, p, c, tol) for c in cols]
        if not want:
            for band, ignore in neutral_inks(arr[t:b, l:r], cols, tol, words, (l, t)):
                s = measure(arr, words, p, None, tol, band, ignore)
                if any(s[kk] for kk in ("bars", "markers", "dotted_line_dots", "curves")):
                    series.append(dict(s, neutral=True))
        entry = {"panel": k, "plot_box_px": p["box"], "x_axis": ax(p["x"]), "y_axis": ax(p["y"]), "series": series}
        if not want and (bands := band_fills(arr, p)):
            entry["bands"] = bands
        if p.get("shared"):   # axes printed only on a neighbouring panel of the grid
            entry["axes_shared_with"] = {a: ps.index(q) + 1 for a, q in p["shared"].items() if q is not None}
        out["panels"].append(entry)
        overlay[t:b, [l, r - 1]] = (0, 160, 255)
        overlay[[t, b - 1], l:r] = (0, 160, 255)
        for s in entry["series"]:
            for m in s["markers"] + s["legend_swatches"]:
                x, y = (int(v) for v in m["px"])
                c = (0, 200, 0) if "label" not in m else (160, 160, 160)
                overlay[max(0, y - 7):y + 8, x] = c
                overlay[y, max(0, x - 7):x + 8] = c
            for q in s["bars"]:
                x0, y0, x1, y1 = q["px"]
                overlay[y0:y1, [x0, x1 - 1]] = (0, 200, 0)
                overlay[[y0, y1 - 1], x0:x1] = (0, 200, 0)
        for bd in entry.get("bands", []):
            for x, y in bd["px_upper"] + bd["px_lower"]:
                overlay[max(0, int(y) - 2):int(y) + 3, max(0, x - 2):x + 3] = (220, 0, 220)
    # lettered parts of the figure with no measured panel (axes not read, or not a chart): crop_read.py gives each
    # its own reading packet, so nothing printed in the figure goes unread
    regions = letter_regions(arr, panel_letters(arr, words, [p["box"] for p in ps]), [p["box"] for p in ps])
    for entry in out["panels"]:
        l, t, r, b = entry["plot_box_px"]
        hit = [g["letter"] for g in regions if g["box"][0] <= (l + r) / 2 <= g["box"][2] and g["box"][1] <= (t + b) / 2 <= g["box"][3]]
        if len(hit) == 1:
            entry["letter"] = hit[0]
    out["unread_regions"] = [{"letter": g["letter"], "box_px": g["box"]} for g in regions if not g["read"]]
    out["axes_found"] = {"x": len(xs), "y": len(ys)}
    out["axes_without_panel"] = len([A for A in xs + ys if not any(A is p["x"] or A is p["y"] for p in ps)])
    out["numbers_read"] = len(nums)
    return out, overlay


def image_file(path):
    """A figure source image as RGB on white."""
    size = image_size(path)
    if size:
        too_large(*size)
    pix = pymupdf.Pixmap(str(path))
    if pix.colorspace is None or pix.colorspace.n != 3:
        pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
    a = np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width, pix.n).astype(float)
    if pix.alpha:
        al = a[:, :, -1:] / 255.0
        a = a[:, :, :3] * al + 255 * (1 - al)
    return a[:, :, :3].astype(np.uint8)


def _vector_fallback_pdfs(P, man, fig):
    """Vector PDFs of fig whose chart_points JSON has no axis fits and no real text layer (outlined text),
    excluding multi-photo collages (e.g. microscopy panels) where raster axis OCR is meaningless."""
    pdfs = []
    root = P / man.get("src_root", "raw/src")
    for s in fig.get("sources") or []:
        if s.lower().endswith(".pdf") and (root / s).exists():
            pdfs.append((pathlib.Path(s).stem, root / s, s))
    if fig.get("drawn_in_tex") and not pdfs:
        fid = fig.get("id")
        p = P / "work/figsrc" / f"{fid}.pdf"
        if p.exists():
            pdfs.append((fid, p, f"work/figsrc/{fid}.pdf"))
    out = []
    for stem, path, rel in pdfs:
        cf = P / "work/charts" / f"{stem}.json"
        if not cf.exists():
            continue
        ch = json.loads(cf.read_text())
        if ch.get("x_axis") or ch.get("y_axis") or ch.get("panels"):
            continue
        if len(ch.get("text_blocks") or []) > 2:
            continue
        pg = pymupdf.open(path)[0]
        if len(pg.get_text("words")) >= 4 or len(pg.get_images()) > 2:
            continue
        out.append((stem, path, rel))
    return out


def _render_pdf(path, dpi=300, max_dim=1800):
    pg = pymupdf.open(path)[0]
    scale = min(dpi / 72.0, max_dim / max(pg.rect.width, pg.rect.height, 1.0))
    pix = pg.get_pixmap(matrix=pymupdf.Matrix(scale, scale))
    return np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width, pix.n)[:, :, :3].copy()


def figure_jobs(P, man, fig, doc):
    """[(name, colour tolerance, where, source)] for a raster figure: the embedded image on its page (PDF route) or its
    PNG/JPEG source files (TeX route). Falls back to rendering an outlined-text vector PDF at 300 dpi when
    chart_points.py found no axis fits and no/minimal text layer. A source is what load_source decodes:
    ("array", image) for the embedded image (decoded here, since finding it takes the PDF), ("file", path) or
    ("vector", path)."""
    if fig.get("page") and fig.get("bbox"):
        got = figure_image(doc, doc[int(fig["page"]) - 1], fig["bbox"])
        if got is not None:
            arr, xref, place = got
            # JPEG noise spreads one ink over a wide band of colours; lossless images keep near colours (red, orange) apart
            tol = 48 if "DCT" in doc.xref_get_key(xref, "Filter")[1] else 26
            return [(fig["id"], tol, {"xref": xref, "pdf_page": int(fig["page"]), "pdf_bbox": [round(v, 1) for v in place]},
                     ("array", arr))]
    srcs = [s for s in fig.get("sources") or [] if s.lower().endswith((".png", ".jpg", ".jpeg"))]
    root = P / man.get("src_root", "raw/src")
    out = []
    for k, s in enumerate(srcs, 1):
        if (root / s).exists():
            name = fig["id"] if len(srcs) == 1 else f"{fig['id']}-{k}"
            out.append((name, 48 if s.lower().endswith((".jpg", ".jpeg")) else 26, {"source": s}, ("file", str(root / s))))
    if out:
        return out
    vpdfs = _vector_fallback_pdfs(P, man, fig)
    for k, (stem, path, rel) in enumerate(vpdfs, 1):
        name = fig["id"] if len(vpdfs) == 1 else f"{fig['id']}-{k}"
        out.append((name, 26, {"vector_render": rel, "dpi": 300}, ("vector", str(path))))
    return out


def load_source(source):
    """The RGB image a figure_jobs source names."""
    kind, v = source
    if kind == "array":
        return v
    return image_file(pathlib.Path(v)) if kind == "file" else _render_pdf(pathlib.Path(v), 300)


def figure_sources(P, man, fig, doc):
    """[(name, image, colour tolerance, where)] for a raster figure, every image decoded (see figure_jobs)."""
    return [(name, load_source(src), tol, where) for name, tol, where, src in figure_jobs(P, man, fig, doc)]


def write_image(P, fig, name, where, shape, out, overlay, keep_empty=True):
    """Write one image's work/charts/<name>_raster.json and overlay; (name, panels, markers, bars), or None for an
    image with no panel when keep_empty is off (its files from an earlier run are removed)."""
    js, png = P / f"work/charts/{name}_raster.json", P / f"work/charts/{name}_raster.png"
    if not out["panels"] and not keep_empty:
        js.unlink(missing_ok=True)
        png.unlink(missing_ok=True)
        return None
    out = {"figure": fig["id"], "image": dict(where, width=shape[1], height=shape[0]), **out}
    js.parent.mkdir(parents=True, exist_ok=True)
    js.write_text(json.dumps(out, indent=1, ensure_ascii=False))
    h, w = overlay.shape[:2]
    pymupdf.Pixmap(pymupdf.csRGB, w, h, np.ascontiguousarray(overlay).tobytes(), 0).save(png)
    series = [s for p in out["panels"] for s in p["series"]]
    return name, len(out["panels"]), sum(len(s["markers"]) for s in series), sum(len(s["bars"]) for s in series)


def run_figure(P, man, fig, doc, want=(), keep_empty=True):
    """Measure one figure; returns [(name, panels, markers, bars)] for the images written."""
    done = []
    for name, arr, tol, where in figure_sources(P, man, fig, doc):
        out, overlay = analyse(arr, tol, want)
        row = write_image(P, fig, name, where, arr.shape, out, overlay, keep_empty)
        if row:
            done.append(row)
    return done


# measure_paper measures each image in a worker process of its own: this script run with --measure on a job folder,
# started through safe_exec like the harness's other stage scripts, with threads here that only wait for the workers
# (PyMuPDF is not used from them). A worker decodes and measures its image and writes its files into the job folder
# with write_image; they are copied into work/charts in the original order, so the files are those that measuring the
# images one after another writes. Workers run tesseract on one thread (OMP_THREAD_LIMIT=1): the images share the CPUs
# instead of OpenMP's threads. A worker's peak memory grows with its image's pixel count, so an image starts only while
# the estimates of the images running fit the memory budget; an image whose estimate alone is over the budget runs by
# itself. With one CPU the images are measured one after another in this process, as before; so are the figures not
# yet written when a worker can't start or ends without a result (killed for memory, say), unless it was stopped by a
# signal with no other worker running beside it: then its image fails its figure, as an exception would, since
# measuring it again in this process would stop the stage. On the PDF route this process decodes each figure's
# embedded image (figure_image) while workers run, so a figure is listed only once that decode fits the budget too.
# A worker's estimate, fitted on Ubuntu 26.04 with the sandbox's tesseract to twelve images of 0.06 to 22.8 megapixels
# from the corpus: the analysing process grew by at most 115 MB per megapixel on images of a megapixel or more, and
# tesseract's peak rises with the image to about 660 MB from 2.5 megapixels on. The line is 1.25 times the larger
# growth and clears 1.25 times (the process's peak + tesseract's peak) on every image; small images it overstates.
WORKER_BASE_MB, WORKER_MB_PER_MPX = 950.0, 150.0
# figure_image's copies: 23-29 MB per megapixel measured without a soft mask; compositing one takes about 110 bytes a pixel
STAGE_MB_PER_MPX = 128.0
# The largest image measured (figure_image and image_file refuse a larger one before decoding it, and its figure gets
# no chart reading): one at the limit, measured alone, fits three quarters of the extract sandbox's memory beside this
# process, both while this process decodes it (PDF route) and at a worker's peak. "Each vCPU includes 2 GB of memory"
# (vercel.com/docs/sandbox/pricing, updated 2026-09-10) and sandbox.ts asks for 4 vCPUs (a test holds the two together).
# This process measured 85 MB after its imports.
SANDBOX_MB, STAGE_BASE_MB = 4 * 2048, 150.0
MAX_IMAGE_PX = int((0.75 * SANDBOX_MB - STAGE_BASE_MB - WORKER_BASE_MB) / max(WORKER_MB_PER_MPX, STAGE_MB_PER_MPX) * 1e6)


class ImageTooLarge(ValueError):
    """An image over MAX_IMAGE_PX pixels: its figure gets no chart reading."""


def too_large(w, h):
    """Raise ImageTooLarge for a w x h image over the size limit."""
    if w * h > MAX_IMAGE_PX:
        raise ImageTooLarge(f"image too large to measure: {w}\u00d7{h}")


def _xref_pixels(doc, xref):
    """An image object's pixel count from its Width and Height, 0 when they can't be read."""
    try:
        w, h = (doc.xref_get_key(xref, k) for k in ("Width", "Height"))
        return int(w[1]) * int(h[1]) if w[0] == h[0] == "int" else 0
    except Exception:
        return 0


def _jpeg_size(f):
    """(width, height) from a JPEG's frame header (SOFn), or None."""
    f.seek(2)
    while True:
        c = f.read(1)
        if c != b"\xff":
            return None
        while c == b"\xff":
            c = f.read(1)
        if not c or c[0] == 0xD9:
            return None
        m = c[0]
        if m == 0x01 or 0xD0 <= m <= 0xD7:     # markers with no length
            continue
        n = f.read(2)
        if len(n) < 2:
            return None
        if 0xC0 <= m <= 0xCF and m not in (0xC4, 0xC8, 0xCC):
            d = f.read(5)
            return (int.from_bytes(d[3:5], "big"), int.from_bytes(d[1:3], "big")) if len(d) == 5 else None
        f.seek(int.from_bytes(n, "big") - 2, 1)


def image_size(path):
    """(width, height) of an image file without decoding it: from its PNG or JPEG header (the fields the decoder
    uses), or else from PyMuPDF opening it as a one-page document; None when neither tells, or a side reads 0 (a JPEG
    can give its height after the image data)."""
    wh = None
    try:
        with open(path, "rb") as f:
            head = f.read(24)
            if head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR":
                wh = (int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big"))
            elif head[:2] == b"\xff\xd8":
                wh = _jpeg_size(f)
    except OSError:
        return None
    if wh is None:
        try:
            with pymupdf.open(path) as d:
                infos = d[0].get_image_info()
            wh = (infos[0]["width"], infos[0]["height"]) if len(infos) == 1 else None
        except Exception:
            return None
    return wh if wh and wh[0] > 0 and wh[1] > 0 else None


def source_pixels(source):
    """The pixel count of a figure_jobs source without decoding it (the array's size, the file's image_size, the
    most _render_pdf draws), or None when it can't be told."""
    kind, v = source
    if kind == "array":
        return int(v.shape[0] * v.shape[1])
    if kind == "vector":
        return 1800 * 1800
    wh = image_size(v)
    return wh[0] * wh[1] if wh else None


def _words(path):
    try:
        with open(path) as f:
            return f.read().split()
    except OSError:
        return []


def memory_budget_mb():
    """What the workers may use together: three quarters of the least of the memory Linux reports available
    (MemAvailable) and what is left under this cgroup's limit; of physical memory where neither can be read."""
    free = []
    try:
        with open("/proc/meminfo") as f:
            free += [int(line.split()[1]) / 1024 for line in f if line.startswith("MemAvailable:")]
    except (OSError, ValueError, IndexError):
        pass
    lim, cur = _words("/sys/fs/cgroup/memory.max"), _words("/sys/fs/cgroup/memory.current")
    if lim and cur and lim[0].isdigit() and cur[0].isdigit():
        free.append((int(lim[0]) - int(cur[0])) / 2 ** 20)
    if not free:
        try:
            free.append(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2 ** 20)
        except (ValueError, OSError, AttributeError):
            free.append(2048.0)
    return max(0.0, min(free)) * 0.75


def cpus():
    """The CPUs this process may run on, capped by a cgroup CPU quota."""
    try:
        n = len(os.sched_getaffinity(0))
    except AttributeError:
        n = os.cpu_count() or 1
    q = _words("/sys/fs/cgroup/cpu.max")
    if len(q) == 2 and q[0].isdigit() and q[1].isdigit() and int(q[1]):
        n = min(n, int(q[0]) // int(q[1]))
    return max(1, n)


def _decode_mb(doc, fig):
    """What decoding fig's embedded image in this process may take (figure_image), from the sizes of the page's images
    over its box, read without decoding them: 0 for a figure with no page box, infinite when it can't be told."""
    if not (fig.get("page") and fig.get("bbox")):
        return 0.0
    try:
        r = pymupdf.Rect(fig["bbox"])
        infos = doc[int(fig["page"]) - 1].get_image_info(xrefs=True)
        px = max((i["width"] * i["height"] for i in infos if i["xref"] and i["width"] * i["height"] <= MAX_IMAGE_PX
                  and (pymupdf.Rect(i["bbox"]) & r).get_area() > 0), default=0)
    except Exception:
        return float("inf")
    return STAGE_MB_PER_MPX * px / 1e6


def measure_job(d):
    """--measure: measure the image job folder d describes and write its files there with write_image; the outcome
    goes to result.json: {"status": "ok", "row": write_image's row}, or "load" / "analyse" with the message of what
    raised (main() prints only an exception's message)."""
    # a worker stopped by a signal (out of memory, say) takes the programs it started (tesseract) with it, so none
    # is left running beside the image's run alone, or beside the workers that start next
    safe_exec.kill_children_on_exit()
    d = pathlib.Path(d)
    job = json.loads((d / "job.json").read_text())
    kind, v = job["source"]
    try:
        if kind == "npy":     # kept until the figure is written, so a worker that dies can be run again on it
            arr = np.load(d / v, allow_pickle=False)
        else:
            arr = load_source((kind, v))
    except Exception as e:
        res = {"status": "load", "message": str(e)}
    else:
        try:
            out, overlay = analyse(arr, job["tol"], ())
            row = write_image(d, {"id": job["figure"]}, job["name"], job["where"], arr.shape, out, overlay,
                              job["keep_empty"])
            res = {"status": "ok", "row": row}
        except Exception as e:
            res = {"status": "analyse", "message": str(e)}
    (d / "result.part").write_text(json.dumps(res, ensure_ascii=False))
    (d / "result.part").replace(d / "result.json")


def _run_worker(command, d):
    """Start a worker on job folder d and wait for it: (result, its stdout, its stderr, None, None), or (None, ...,
    why there is no result, the signal that stopped the worker or None)."""
    try:
        cp = safe_exec.run([*command, str(d)], env=dict(os.environ, OMP_THREAD_LIMIT="1"), capture_output=True,
                           text=True, errors="replace")
    except OSError as e:
        return None, "", "", f"could not start a worker process ({e})", None
    try:
        return json.loads((d / "result.json").read_text()), cp.stdout, cp.stderr, None, None
    except (OSError, ValueError):
        sig = -cp.returncode if cp.returncode < 0 else None
        why = f"stopped by signal {sig}" if sig else f"exit {cp.returncode}"
        return None, cp.stdout, cp.stderr, f"a worker process ended without a result ({why})", sig


def _place(P, d, name, row):
    """Copy a worker's files for one image into work/charts, or remove the image's files there when it wrote none
    (an image with no panel when empty ones are not kept), as write_image does."""
    for ext in ("json", "png"):
        dst = P / f"work/charts/{name}_raster.{ext}"
        if row is None:
            dst.unlink(missing_ok=True)
        else:
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes((d / f"work/charts/{name}_raster.{ext}").read_bytes())


def _place_figure(P, jobs, results):
    """run_figure's outcome for a figure from its workers' results: (rows, None), or ([], message) where run_figure
    would raise. Every image is decoded before any is measured, so a figure with an image that would not decode writes
    nothing; one whose measurement fails keeps the images written before it. Each image's output is printed as it is
    placed, for the images run_figure would have measured."""
    if any(r["status"] == "load" for r, *_ in results):
        return [], next(r["message"] for r, *_ in results if r["status"] == "load")
    rows = []
    try:
        for (d, name), (r, out, err) in zip(jobs, results):
            sys.stdout.write(out)
            sys.stderr.write(err)
            if r["status"] != "ok":
                return [], r["message"]
            _place(P, d, name, r["row"])
            if r["row"]:
                rows.append(tuple(r["row"]))
    except Exception as e:
        return [], str(e)
    return rows, None


class _WorkerFailed(Exception):
    pass


def _pooled(P, man, doc, figs, keep_empty, workers, budget, command, tmp):
    listing = iter(figs)
    order = collections.deque()     # [fig, listing error, [(job folder, name)], futures] per figure not yet written
    todo = collections.deque()      # (futures, index, job folder, estimate) per image not yet started
    running = {}                    # future -> estimate for its worker (MB)
    alone = set()                   # futures whose worker has had no other running beside it
    failed = {}                     # future -> the result standing in for a lone worker stopped by a signal
    job_of = {}                     # future -> (futures, index, job folder) of the image it measures
    again = collections.deque()     # (futures, index, job folder) per image to measure again with no other worker
    solo = set()                    # the future of such an image while it runs; nothing starts beside it
    n = 0

    def add(fig):
        """List fig's images: a job folder each, queued with its memory estimate."""
        nonlocal n
        try:
            listed, err = figure_jobs(P, man, fig, doc), None
        except Exception as e:
            listed, err = [], str(e)
        jobs, futs = [], [None] * len(listed)
        for k, (name, tol, where, src) in enumerate(listed):
            d = tmp / str(n)
            n += 1
            d.mkdir()
            px = source_pixels(src)
            if src[0] == "array":      # the embedded image, decoded here from the PDF
                np.save(d / "image.npy", src[1], allow_pickle=False)
                src = ("npy", "image.npy")
            (d / "job.json").write_text(json.dumps({"source": list(src), "tol": tol, "figure": fig["id"], "name": name,
                                                    "where": where, "keep_empty": keep_empty}, ensure_ascii=False))
            jobs.append((d, name))
            todo.append((futs, k, d, budget if px is None else WORKER_BASE_MB + WORKER_MB_PER_MPX * px / 1e6))
        order.append([fig, err, jobs, futs])

    nxt = next(listing, None)
    nxt_mb = None if nxt is None else _decode_mb(doc, nxt)
    with concurrent.futures.ThreadPoolExecutor(workers) as ex:
        while True:
            moved = True
            while moved:
                moved = False
                # the next figure is listed once the images before it have started and its decode fits the budget
                if nxt is not None and not todo and not again and not solo and (not running or sum(running.values()) + nxt_mb <= budget):
                    add(nxt)
                    nxt = next(listing, None)
                    nxt_mb = None if nxt is None else _decode_mb(doc, nxt)
                    moved = True
                if again and not running:     # an image to measure again starts alone, and nothing starts beside it
                    futs, k, d = again.popleft()
                    futs[k] = ex.submit(_run_worker, command, d)
                    alone.add(futs[k])
                    solo.add(futs[k])
                    job_of[futs[k]] = (futs, k, d)
                    running[futs[k]] = budget
                    moved = True
                elif not again and not solo and todo and (not running or (len(running) < workers and
                                                             sum(running.values()) + todo[0][3] <= budget)):
                    futs, k, d, est = todo.popleft()
                    if running:
                        alone.clear()
                    futs[k] = ex.submit(_run_worker, command, d)
                    if not running:
                        alone.add(futs[k])
                    job_of[futs[k]] = (futs, k, d)
                    running[futs[k]] = est
                    moved = True
            while order and all(f is not None and f not in running for f in order[0][3]):   # all started and done
                fig, err, jobs, futs = order.popleft()
                got = ([], err) if err is not None else _place_figure(P, jobs, [(failed.get(f) or f.result())[:3]
                                                                               for f in futs])
                for d, _ in jobs:
                    shutil.rmtree(d, ignore_errors=True)
                yield (fig, *got)
            if not order and not todo and not again and nxt is None:
                return
            done, _ = concurrent.futures.wait(list(running), return_when=concurrent.futures.FIRST_COMPLETED)
            for f in done:
                running.pop(f)
                was_alone = f in alone
                alone.discard(f)
                solo.discard(f)
                res, out, err, why, sig = f.result()
                if why is None:
                    continue
                if sig and was_alone:
                    # killed (for memory, say) or crashed with no other worker beside it: the image did that, and
                    # measuring it again in this process would stop the stage, so it fails its figure instead
                    failed[f] = ({"status": "analyse", "message": why}, out, err)
                    continue
                if sig:
                    # stopped beside other workers, it may have been short of memory because of them: it is measured
                    # again with none beside it, so whether its figure fails does not depend on which images ran with it
                    futs, k, d = job_of[f]
                    futs[k] = None
                    again.append((futs, k, d))
                    name = json.loads((d / "job.json").read_text())["name"]
                    print(f"WARNING raster_chart: {why} beside other workers; measuring {name} again on its own")
                    continue
                raise _WorkerFailed(why)     # leaving the with block waits for the other workers to end


def _one_by_one(P, man, doc, figs, keep_empty):
    """main()'s loop without workers: run_figure for each figure, in this process."""
    for fig in figs:
        try:
            rows = run_figure(P, man, fig, doc, (), keep_empty)
        except Exception as e:
            yield fig, [], str(e)
        else:
            yield fig, rows, None


def clear_job_folders(P):
    """Remove the job folders (work/raster-chart-*) a stage stopped before it could remove them left in the paper's
    work folder. A link of that name is removed, not followed."""
    for p in sorted((P / "work").glob("raster-chart-*")):
        if p.is_dir() and not p.is_symlink():
            shutil.rmtree(p)
        else:
            p.unlink()


def measure_paper(P, man, doc, figs, keep_empty=False, workers=None, budget_mb=None, command=None):
    """run_figure for each of figs, the images measured in worker processes. Yields (fig, rows, message) per figure, in
    order, after writing its files: message is that of the exception run_figure would raise for the figure (rows are
    then []), else None. command starts a worker with a job folder as its last argument (tests give their own)."""
    figs = list(figs)
    clear_job_folders(P)
    workers = cpus() if workers is None else max(1, workers)
    if figs:  # the run log says how the stage measured
        how = f"in {workers} worker processes" if workers > 1 else "one after another in this process"
        print(f"raster_chart: {len(figs)} figures, measured {how} ({cpus()} CPUs for this process)")
    if workers == 1:
        yield from _one_by_one(P, man, doc, figs, keep_empty)
        return
    budget = memory_budget_mb() if budget_mb is None else budget_mb
    command = command or [sys.executable, os.path.abspath(__file__), "--measure"]
    written = 0
    try:
        # the job folders go in the paper's work folder, so a stage stopped before it can remove them leaves them there,
        # where the next run removes them (clear_job_folders) and validate fails a paper that still has one
        with tempfile.TemporaryDirectory(prefix="raster-chart-", dir=P / "work") as tmp:
            for row in _pooled(P, man, doc, figs, keep_empty, workers, budget, command, pathlib.Path(tmp)):
                written += 1
                yield row
    except _WorkerFailed as e:
        print(f"WARNING raster_chart: {e}; measuring the other figures one after another")
        yield from _one_by_one(P, man, doc, figs[written:], keep_empty)


def reads_figure(P, man, fig):
    """Does --paper measure this figure? A raster figure, or a vector one with an outlined-text fallback render."""
    is_vec = fig.get("drawn_in_tex") or any(s.lower().endswith(".pdf") for s in fig.get("sources") or [])
    if is_vec:
        return bool(_vector_fallback_pdfs(P, man, fig))
    # no image file: a figure that only groups subfigures, or one whose source is missing
    return bool(fig.get("page") and fig.get("bbox")) or any(
        s.lower().endswith((".png", ".jpg", ".jpeg")) for s in fig.get("sources") or [])


def main():
    if sys.argv[1] == "--measure":
        measure_job(sys.argv[2])
        return
    if sys.argv[1] == "--paper":
        P = pathlib.Path(sys.argv[2]).resolve()
        man = json.loads((P / "work/manifest.json").read_text())
        doc = pymupdf.open(P / "raw/paper.pdf")
        figs = [fig for fig in man["figures"] if reads_figure(P, man, fig)]
        seen, measured = len(figs), []
        for fig, rows, msg in measure_paper(P, man, doc, figs):
            if msg is None:
                measured += rows
            else:   # one odd image must not stop the run
                print(f"WARNING raster_chart {fig.get('id')}: {msg}")
        print(f"raster_chart: {seen} raster figures, axes read in {len(measured)}"
              + (": " + ", ".join(f"{n} ({p} panels, {m} markers, {b} bars)" for n, p, m, b in measured) if measured else ""))
        return
    P = pathlib.Path(sys.argv[1]).resolve()
    fid = sys.argv[2]
    want = [tuple(int(c[k:k + 2], 16) for k in (1, 3, 5)) for c in sys.argv[3:] if c.startswith("#")]
    man = json.loads((P / "work/manifest.json").read_text())
    fig = next(f for f in man["figures"] if f.get("id") == fid)
    done = run_figure(P, man, fig, pymupdf.open(P / "raw/paper.pdf"), want)
    if not done:
        sys.exit(f"{fid}: no raster image for this figure (a vector figure: see chart_points.py)")
    for n, p, m, b in done:
        print(f"{n}: {p} panel(s), {m} markers, {b} bars -> work/charts/{n}_raster.json")


if __name__ == "__main__":
    main()
