"""Display equations rebuilt from where the PDF draws each glyph.

When no engine proposal survives the glyph check, the display is printed from its own glyphs. The text layer gives
them in content-stream order, which loses scripts, limits and fractions ("mean (k,g) r k,g"). This module puts the
same glyphs back in reading order from their geometry:
  - a glyph that is smaller than the line and raised or lowered, or the same size and shifted by more than a quarter
    of its size, is a superscript or subscript of the item before it;
  - a run of such glyphs stacked under or over an operator (∑, ∏, ...) or an upright word (mean, max) is its limit;
  - glyphs right above and below a thin horizontal rule are a fraction, "(num)/(den)";
  - a √ glyph touching the left end of a rule is a radical over the glyphs under the rule;
  - rows stacked beside a brace inside a row (cases) become "{ row ; row }" in that row; other rows are separate lines.
Every glyph is used once and the only characters added are the layout marks _ ^ / { } ( ) ; and spaces, so the result
is the PDF's own text with its structure inferred. Stretched delimiter pieces (⎧ ⎨ ⎩ ...) become one bracket.
usage: eqlayout.py <pdf> <page (1-based)> <x0> <y0> <x1> <y1>
"""
import math, re, sys, unicodedata
import pymupdf

BIG_OPS = set("∑∏∐⋃⋂⨄⨆⨁⨂⨀∫∮⋁⋀ΣΠ")
PIECES = {**dict.fromkeys("⎧⎨⎩⎪", "{"), **dict.fromkeys("⎫⎬⎭", "}"), **dict.fromkeys("⎛⎜⎝", "("),
          **dict.fromkeys("⎞⎟⎠", ")"), **dict.fromkeys("⎡⎢⎣", "["), **dict.fromkeys("⎤⎥⎦", "]"), **dict.fromkeys("⏐⎮", "|")}
DELIMS = set("()[]{}⟨⟩|‖∥⌊⌋⌈⌉√") | set(PIECES)


def atoms_of(page, rect, clean=lambda t, f: t):
    """Glyphs inside rect: text, box, baseline and font size. Combining marks join the glyph before them."""
    out = []
    for b in page.get_text("rawdict", clip=rect)["blocks"]:
        for l in b.get("lines", []):
            space = True
            for s in l["spans"]:
                for ch in s["chars"]:
                    x0, y0, x1, y1 = ch["bbox"]
                    cb = pymupdf.Rect(ch["bbox"])
                    if (cb.intersect(rect).get_area() < 0.5 * cb.get_area()) if cb.get_area() > 0 \
                            else not rect.contains(pymupdf.Point((x0 + x1) / 2, (y0 + y1) / 2)):
                        continue
                    t = clean(ch["c"], s["font"])
                    if not t.strip():
                        space = True
                        continue
                    if out and all(unicodedata.combining(c) for c in t):
                        out[-1]["t"] += t
                        continue
                    out.append({"t": t, "x0": x0, "x1": x1, "y0": y0, "y1": y1, "base": ch["origin"][1],
                                "size": s["size"], "sp": space, "ox": ch["origin"][0]})
                    space = False
    return attach_accents(out)


ACCENTS = set("¯‾ˆ˜˙¨ˇ˘^~→⃗´`")
# the combining mark each accent becomes on its glyph: ¯ over c is c + U+0304. An arrow, ^ and ~ stay as printed
# (meaning.glyph_check compares them as glyphs; it ignores these accents in either form).
COMBINING = {"¯": "\u0304", "‾": "\u0305", "ˆ": "\u0302", "˜": "\u0303", "˙": "\u0307", "¨": "\u0308",
             "ˇ": "\u030c", "˘": "\u0306", "´": "\u0301", "`": "\u0300"}


def attach_accents(atoms):
    """A spacing accent drawn over a glyph (a bar, hat or tilde as its own glyph) follows that glyph as a combining
    mark."""
    keep = []
    for a in atoms:
        if a["t"] in ACCENTS:
            cx = _cx(a)
            ov = lambda b: min(a["x1"], b["x1"]) - max(a["x0"], b["x0"])
            # Bound vertical gap so an accent or binary arrow ("→") never attaches to an unrelated glyph on another row
            max_dy = 1.15 if a["t"] == "→" else 1.5
            under = [b for b in atoms if b is not a and b["t"] not in ACCENTS
                     and (ov(b) > 0 if a["t"] == "→" else (ov(b) > 0 or b["x0"] - 1 <= cx <= b["x1"] + 1))
                     and (0 < _cy(b) - _cy(a) <= max_dy * b["size"] if a["t"] == "→" else -1 < _cy(b) - _cy(a) <= max_dy * b["size"])]
            if under:
                b = min(under, key=lambda b: (-b["size"], -ov(b), _cy(b) - _cy(a)))
                b.setdefault("accents", []).append(a["t"])
                continue
        keep.append(a)
    for a in keep:
        a["t"] = unicodedata.normalize("NFC", a["t"] + "".join(COMBINING.get(c, c) for c in a.pop("accents", [])))
    return keep


def bars_of(page, rect):
    """Thin horizontal rules inside rect: fraction bars and radical rules, as (x0, x1, y)."""
    bars = []
    for d in page.get_drawings():
        for it in d["items"]:
            if it[0] == "re":
                r = it[1]
                if r.height <= 1.6 and r.width >= 3 and r.intersects(rect):
                    bars.append((r.x0, r.x1, (r.y0 + r.y1) / 2))
            elif it[0] == "l":
                p, q = it[1], it[2]
                if abs(p.y - q.y) < 0.3 and abs(p.x - q.x) >= 3 and rect.contains(pymupdf.Point((p.x + q.x) / 2, p.y)):
                    bars.append((min(p.x, q.x), max(p.x, q.x), p.y))
    return sorted(set(bars))


def _cy(a):
    return (a["y0"] + a["y1"]) / 2


def _cx(a):
    return (a["x0"] + a["x1"]) / 2


def _wrap(s):
    s = s.strip()
    if len(s) <= 1 or re.fullmatch(r"\w+", s):
        return s
    if s.startswith("√") and _wrap(s[1:]) == s[1:]:
        return s
    depth = 0
    for k, c in enumerate(s):           # already one bracketed group: (a+b)
        depth += c == "("
        depth -= c == ")"
        if depth == 0 and k < len(s) - 1:
            break
    else:
        if s[0] == "(":
            return s
    return f"({s})"


def _script(s):
    s = s.strip()
    return s if len(s) == 1 else "{" + s + "}"


def _composite(t, parts, extra_x=(), base=None):
    xs = [p["x0"] for p in parts] + list(extra_x)
    xe = [p["x1"] for p in parts] + list(extra_x)
    return {"t": t, "x0": min(xs), "x1": max(xe), "y0": min(p["y0"] for p in parts), "y1": max(p["y1"] for p in parts),
            "base": base, "size": max(p["size"] for p in parts), "comp": True,
            "sp": min(parts, key=lambda p: p["x0"]).get("sp", True)}


def fold(atoms, bars):
    """Radicals (narrowest first), then fractions (widest first), each becoming one composite atom."""
    atoms, bars = list(atoms), list(bars)
    # a stretched √ keeps a normal-size box, so only its right edge meeting the rule's left end is reliable; a
    # fraction inside the radical can start at the same x, so the rule is the topmost bar there
    rules = {}
    for root in (a for a in atoms if a["t"] == "√"):
        touching = [b for b in bars if abs(root["x1"] - b[0]) < 2 and b[2] <= root["y1"] and _cy(root) - b[2] < 3 * root["size"]]
        if touching:
            rules[min(touching, key=lambda b: b[2])] = root
    for bar in sorted(rules, key=lambda b: b[1] - b[0]):
        bx0, bx1, by = bar
        root = rules[bar]
        low = max(root["y1"], by + 3.5 * root["size"])
        inner = [a for a in atoms if a is not root and bx0 - 0.5 <= _cx(a) <= bx1 + 0.5 and by < _cy(a) < low]
        if not inner:
            continue
        ib = [b for b in bars if b is not bar and bx0 - 0.5 <= b[0] and b[1] <= bx1 + 0.5 and by < b[2] < low]
        body = group(inner, ib, one_line=True)
        bases = sorted(a["base"] for a in inner if not a.get("comp") and a["base"] is not None)
        comp = _composite("√" + _wrap(body), inner + [root], (bx1,), bases[len(bases) // 2] if bases else by + root["size"])
        used = {id(a) for a in inner} | {id(root)}
        return fold([a for a in atoms if id(a) not in used] + [comp], [b for b in bars if b is not bar and b not in ib])
    for bar in sorted(bars, key=lambda b: b[0] - b[1]):
        bx0, bx1, by = bar
        inside = [a for a in atoms if bx0 - 1.5 <= a["x0"] and a["x1"] <= bx1 + 1.5]
        num = [a for a in inside if by - 2.2 * a["size"] < _cy(a) < by]
        den = [a for a in inside if by < _cy(a) < by + 2.2 * a["size"]]
        if not num or not den:
            continue
        rest = [b for b in bars if b is not bar]
        nb = [b for b in rest if bx0 - 1 <= b[0] and b[1] <= bx1 + 1 and min(a["y0"] for a in num) - 1 < b[2] < by]
        db = [b for b in rest if bx0 - 1 <= b[0] and b[1] <= bx1 + 1 and by < b[2] < max(a["y1"] for a in den) + 1]
        size = max(a["size"] for a in num + den)
        comp = _composite(_wrap(group(num, nb, one_line=True)) + "/" + _wrap(group(den, db, one_line=True)),
                          num + den, (bx0, bx1), by + 0.25 * size)
        used = {id(a) for a in num + den}
        return fold([a for a in atoms if id(a) not in used] + [comp], [b for b in rest if b not in nb and b not in db])
    return atoms


# How far a limit the layout model cut off its display may sit from its operator, in the display's base size. Of the
# limits linear() finds inside the PDF-route test papers' displays (2026-12-11), those under an operator start up to
# 0.67 below its glyph box and those over it end up to 0.55 above it.
LIMIT_GAP = 1.0


def _hosts(atoms, bs):
    """The glyphs of a display that take limits in linear(): an operator (∑, ∏, ...) or an upright word of two or more
    letters, merged as linear() merges them."""
    words = []
    for a in sorted((a for a in atoms if a["size"] >= 0.88 * bs and not a.get("comp")), key=lambda a: (a["x0"], a["y0"])):
        w = next((w for w in words if _upright_letter(a["t"]) and _upright_letter(w["t"][-1:])
                  and 0 <= a["x0"] - w["x1"] < 0.2 * bs and abs(a["base"] - w["base"]) < 0.3 * bs), None)
        if w is not None:
            w.update(t=w["t"] + a["t"], x1=a["x1"], y0=min(w["y0"], a["y0"]), y1=max(w["y1"], a["y1"]))
        else:
            words.append({"t": a["t"], "x0": a["x0"], "x1": a["x1"], "y0": a["y0"], "y1": a["y1"], "base": a["base"]})
    return [w for w in words if w["t"] in BIG_OPS or len(w["t"]) > 1 and w["t"].isalpha()]


def limit_boxes(boxes):
    """Which display boxes on one page are a limit the layout model cut off another display (the i under a displayed
    max in 2611.33402v1's eq. 3 became a box of its own). boxes: each box's glyphs, as atoms_of gives them. Returns,
    per box, the index of the display it belongs to, or None. Box k belongs to display j when, taken as one run of
    glyphs, it is a limit of j as linear() places limits: every glyph is script size against j's base size (under 0.88
    of it, as in _is_script), and the run sits under or over one of j's hosts (_hosts) with its centre within the
    host's width (0.5 pt of slack, as linear() allows), starting no higher than a quarter of the base size above the
    host's bottom (or ending that far below its top) and at most LIMIT_GAP of the base size away. Of several such
    hosts, the nearest wins. A limit of such a limit belongs to the display the first one belongs to. A box with a
    glyph size that is not a positive number takes no part, and a chain longer than the page's boxes (a cycle, which
    sizes as printed cannot make) ends with the box kept as a display."""
    sized = lambda run: all(isinstance(a["size"], (int, float)) and math.isfinite(a["size"]) and a["size"] > 0
                            for a in run)
    out, best = [None] * len(boxes), [None] * len(boxes)
    for j, other in enumerate(boxes):
        if not other or not sized(other):
            continue
        bs = _base_size(other)
        hosts = _hosts(other, bs)
        for k, run in enumerate(boxes):
            if k == j or not run or not sized(run) or max(a["size"] for a in run) >= 0.88 * bs:
                continue
            rx0, rx1 = min(a["x0"] for a in run), max(a["x1"] for a in run)
            ry0, ry1 = min(a["y0"] for a in run), max(a["y1"] for a in run)
            cx = (rx0 + rx1) / 2
            for h in hosts:
                if not h["x0"] - 0.5 <= cx <= h["x1"] + 0.5:
                    continue
                gap = (ry0 - h["y1"]) if ry0 >= h["y1"] - 0.25 * bs else (h["y0"] - ry1) if ry1 <= h["y0"] + 0.25 * bs else None
                if gap is not None and gap <= LIMIT_GAP * bs and (best[k] is None or gap / bs < best[k]):
                    out[k], best[k] = j, gap / bs
    top = []
    for k, j in enumerate(out):
        steps = 0
        while j is not None and out[j] is not None and steps < len(out):
            j, steps = out[j], steps + 1
        top.append(None if steps >= len(out) else j)
    return top


def _base_size(atoms):
    plain = [a for a in atoms if not a.get("comp") and a["t"] not in DELIMS]
    return max((a["size"] for a in plain), default=max(a["size"] for a in atoms))


def _line(atoms, bs):
    """The row's baseline: that of its leftmost ordinary full-size glyph (a row does not start with a script)."""
    anchors = [a for a in atoms if a["base"] is not None and a["size"] >= 0.88 * bs
               and a["t"] not in DELIMS and a["t"] not in BIG_OPS]
    if not anchors:
        anchors = [a for a in atoms if a["base"] is not None] or atoms
    a = min(anchors, key=lambda a: a["x0"])
    return a["base"] if a["base"] is not None else _cy(a)


def _is_script(a, line, bs):
    if a["t"] in BIG_OPS or a["base"] is None or a["t"] in DELIMS and a["size"] >= 0.88 * bs:
        return False
    if a.get("comp"):
        # Composite atoms (e.g. a small stacked fraction in e^{1/2}) are scripts only when clearly smaller and raised/lowered
        return a["size"] < 0.88 * bs and abs(_cy(a) - (line - 0.35 * bs)) > 0.28 * bs
    shift = abs(a["base"] - line)
    return (a["size"] < 0.88 * bs and shift > 0.1 * bs) or shift > 0.25 * a["size"]


def _runs(scripts, bs):
    """Script glyphs grouped into horizontal runs (one limit, one subscript), so a limit wider than its operator
    stays one piece."""
    runs = []
    for a in sorted(scripts, key=lambda a: a["x0"]):
        for r in runs:
            last = r[-1]
            ov = min(a["y1"], max(x["y1"] for x in r)) - max(a["y0"], min(x["y0"] for x in r))
            h = min(a["y1"] - a["y0"], last["y1"] - last["y0"])
            same_line = abs(a["base"] - last["base"]) < 0.3 * min(a["size"], last["size"])
            if a["x0"] - max(x["x1"] for x in r) < 0.3 * bs and (same_line and ov > 0.3 * h or ov > 0.75 * h):
                r.append(a)
                break
        else:
            runs.append([a])
    return runs


def _wordish(c):
    # ⍰: a glyph with no character, often a letter. The sum and product signs space as the letters Σ and Π did, by
    # the text layer: TeX's thin space in "log ∑_y" is narrower than the gap test in linear()
    return c.isalnum() or c == "⍰" or c >= MARK or c in "∑∏"


def _upright_letter(c):
    return c.isascii() and c.isalpha()


def linear(atoms):
    """One row: base items left to right, each with its limits and scripts."""
    if not atoms:
        return ""
    bs = _base_size(atoms)
    line = _line(atoms, bs)
    script = {id(a) for a in atoms if _is_script(a, line, bs)}
    grew = True
    while grew:        # a small glyph touching a script (a prime after a subscript) belongs to it
        grew = False
        for a in atoms:
            if id(a) in script or a.get("comp") or a["size"] >= 0.88 * bs or a["t"] in BIG_OPS:
                continue
            if any(a["x0"] - 0.15 * bs < b["x1"] and b["x0"] < a["x1"] + 0.15 * bs
                   for b in atoms if id(b) in script and min(a["y1"], b["y1"]) - max(a["y0"], b["y0"]) > 0):
                script.add(id(a))
                grew = True
    base = [a for a in atoms if id(a) not in script]
    items = []
    for a in sorted(base, key=lambda a: (a["x0"], a["y0"])):
        prev = items[-1] if items else None
        if prev and not a.get("comp") and not prev["comp"] and _upright_letter(a["t"]) \
                and _upright_letter(prev["t"][-1:]) and a["x0"] - prev["x1"] < 0.2 * bs:
            prev["t"] += a["t"]
            prev["x1"], prev["y0"], prev["y1"] = a["x1"], min(prev["y0"], a["y0"]), max(prev["y1"], a["y1"])
            continue
        items.append({"t": a["t"], "x0": a["x0"], "x1": a["x1"], "y0": a["y0"], "y1": a["y1"], "comp": bool(a.get("comp")),
                      "sp": a.get("sp", True), "sc": {"under": [], "over": [], "sub": [], "sup": []}})
    for run in _runs([a for a in atoms if id(a) in script], bs):
        rx0, rx1 = min(a["x0"] for a in run), max(a["x1"] for a in run)
        ry0, ry1 = min(a["y0"] for a in run), max(a["y1"] for a in run)
        cx = (rx0 + rx1) / 2
        host = next((it for it in items if it["x0"] - 0.5 <= cx <= it["x1"] + 0.5
                     and (it["t"] in BIG_OPS or len(it["t"]) > 1 and it["t"].isalpha())
                     and (ry0 >= it["y1"] - 0.25 * bs or ry1 <= it["y0"] + 0.25 * bs)), None)
        if host is not None:
            host["sc"]["under" if ry0 >= host["y1"] - 0.25 * bs else "over"] += run
            continue
        before = [it for it in items if it["x0"] < rx0 - 0.1]
        mean_base = sum(a["base"] for a in run) / len(run)
        if before:
            before[-1]["sc"]["sup" if mean_base < line else "sub"] += run
        else:
            items.insert(0, {"t": "", "x0": rx0, "x1": rx0, "y0": ry0, "y1": ry1, "comp": False, "sp": True,
                             "sc": {"under": [], "over": [], "sub": [], "sup": run}})
    out, prev = [], None
    for it in items:
        s, sc = it["t"], it["sc"]
        for kind, mark in (("under", "_"), ("over", "^"), ("sub", "_"), ("sup", "^")):
            if sc[kind]:
                s += mark + _script(group(sc[kind], [], one_line=True))
        if prev is not None:
            # between two letters or digits a space changes the words, so it follows the text layer, except after a
            # script the layout moved there ("𝑟_{𝑘,𝑔} corr", printed "𝑟𝑘,𝑔corr"); elsewhere it only reflects the gap
            if _wordish(s[:1]) and _wordish(prev["text"][-1:]):
                space = it["sp"] or prev["scripted"]
            else:
                space = it["x0"] - prev["right"] > 0.2 * bs
            if space:
                out.append(" ")
        out.append(s)
        prev = {"right": max([it["x1"]] + [x["x1"] for v in sc.values() for x in v]), "text": s,
                "scripted": any(sc.values()), "word": it["t"]}
    return "".join(out)


def _rows(atoms):
    """Row clusters by baseline: [(key, [atoms])], top to bottom."""
    bs = _base_size(atoms)
    keyed = sorted(((a["base"], a) for a in atoms if a["base"] is not None and a["size"] >= 0.88 * bs
                    and a["t"] not in DELIMS and a["t"] not in BIG_OPS), key=lambda p: p[0])
    clusters = []
    for y, a in keyed:
        if clusters and y - clusters[-1][0] < 0.45 * bs:
            clusters[-1][1].append(a)
        else:
            clusters.append([y, [a]])
    return clusters, bs


def group(atoms, bars, one_line=False):
    """Text of a set of glyphs: fractions and radicals folded, then rows."""
    if not atoms:
        return ""
    atoms = fold(atoms, bars)
    clusters, bs = _rows(atoms)
    if len(clusters) <= 1:
        return linear(atoms)
    keys = [c[0] for c in clusters]
    home = lambda a: min(range(len(keys)), key=lambda i: abs(keys[i] - (a["base"] if a["base"] is not None else _cy(a))))
    # a stacked block (cases): rows that all sit inside a gap of the widest row, some above it and some below
    main = max(range(len(clusters)), key=lambda i: max(a["x1"] for a in clusters[i][1]) - min(a["x0"] for a in clusters[i][1]))
    others = [i for i in range(len(clusters)) if i != main]
    bx0 = min(a["x0"] for i in others for a in clusters[i][1])
    bx1 = max(a["x1"] for i in others for a in clusters[i][1])
    inside_main = [a for a in clusters[main][1] if bx0 - 0.5 < _cx(a) < bx1 + 0.5]
    above = any(keys[i] < keys[main] for i in others)
    below = any(keys[i] > keys[main] for i in others)
    if not inside_main and above and below:
        main_ids = {id(a) for a in clusters[main][1]}
        block = [a for a in atoms if bx0 - 0.5 <= _cx(a) <= bx1 + 0.5 and id(a) not in main_ids]
        block_ids = {id(a) for a in block}
        by0, by1 = min(a["y0"] for a in block), max(a["y1"] for a in block)
        near = lambda a: a["t"] in DELIMS and id(a) not in block_ids and by0 - 2 <= _cy(a) <= by1 + 2 \
            and abs(a["base"] - keys[main]) > 0.25 * bs if a["base"] is not None else False
        left = [a for a in atoms if near(a) and a["x1"] <= bx0 + 1 and bx0 - a["x1"] < 0.6 * bs]
        right = [a for a in atoms if near(a) and a["x0"] >= bx1 - 1 and a["x0"] - bx1 < 0.6 * bs]
        okeys = [keys[i] for i in others]
        rows = {}
        for a in block:
            y = a["base"] if a["base"] is not None else _cy(a)
            rows.setdefault(min(range(len(okeys)), key=lambda i: abs(okeys[i] - y)), []).append(a)
        open_ = PIECES.get(left[0]["t"], left[0]["t"]) if left else "{"
        close = (" " + PIECES.get(right[0]["t"], right[0]["t"])) if right else ""
        text = open_ + " " + " ; ".join(linear(rows[i]) for i in sorted(rows, key=lambda i: okeys[i])) + close
        used = block_ids | {id(a) for a in left + right}
        comp = _composite(text, block + left + right, base=keys[main])
        return linear([a for a in atoms if id(a) not in used] + [comp])
    lines = {}
    for a in atoms:
        lines.setdefault(home(a), []).append(a)
    sep = " ; " if one_line else "\n"
    return sep.join(linear(lines[i]) for i in sorted(lines, key=lambda i: keys[i]))


# TeX's extension font (cmex): delimiters at codes 0x00-0x2F in four sizes, extracted as control characters or
# ASCII punctuation when the font has no character map; 0x28/0x29 is the largest brace, read as "(" ")".
# 0x20 stays unmapped: it reads as a space, which the extractor also inserts between glyphs on its own.
# Its tall-bracket pieces extract as Adobe Symbol private-use code points.
CMEX_CODES = dict(zip(map(chr, range(0x30)), "()[]⌊⌋⌈⌉{}⟨⟩|‖/\\()()[]⌊⌋⌈⌉{}⟨⟩/\\()[]⌊⌋⌈⌉{}⟨⟩/\\/\\"))
del CMEX_CODES[" "]
CMEX_CODES.update(zip(map(chr, range(0xF8E6, 0xF8FF)), "⏐⎯   ⎛⎜⎝⎡⎢⎣⎧⎨⎩⎪⎮⎞⎟⎠⎤⎥⎦⎫⎬⎭"))
# \Big brackets, floors, ceilings and braces sit at 0x68-0x6F and extract as the letters "h" to "o".
CMEX_CODES.update(zip("hijklmno", "[]⌊⌋⌈⌉{}"))
# The big operators sit at 0x46-0x61, each in a text size and a display size, and extract as the ASCII character at
# that code (the OMX encoding, as in the AMS cmex10.afm): ∑ is "P" in text and "X" in display, ∫ "R" and "Z".
# The sum and product are the operators ∑ (U+2211) and ∏ (U+220F), not the letters Σ and Π: a paper can print both
# (a sum over a covariance Σ).
CMEX_BIG_OPS = {
    "F": "⨆", "G": "⨆", "H": "∮", "I": "∮", "J": "⨀", "K": "⨀", "L": "⨁", "M": "⨁", "N": "⨂", "O": "⨂",
    "P": "∑", "Q": "∏", "R": "∫", "S": "⋃", "T": "⋂", "U": "⨄", "V": "⋀", "W": "⋁",
    "X": "∑", "Y": "∏", "Z": "∫", "[": "⋃", "\\": "⋂", "]": "⨄", "^": "⋀", "_": "⋁", "`": "∐", "a": "∐",
}


def cmex_text(t, font, big_ops=True):
    """Text in TeX's extension font (cmex, LM Math Extension) with each code mapped once, character by character
    (CMEX_BIG_OPS unless big_ops is false, then CMEX_CODES); text in any other font is returned unchanged, so a
    roman X stays X."""
    if re.match(r"CMEX|LMMathExtension", font, re.I):
        return "".join((big_ops and CMEX_BIG_OPS.get(c)) or CMEX_CODES.get(c, c) for c in t)
    return t


def cmex_clean(t, font):
    """One glyph's text: cmex codes mapped (cmex_text), control and private-use codes dropped."""
    t = cmex_text(t, font)
    return re.sub(r"[\x00-\x08\x0b-\x1f\x7f\ue000-\uf8ff]", "", t)


MARK = "\U000F0000"     # layout_marked: the k-th ⍰ glyph travels through the layout as chr(MARK + k)


def layout_marked(page, rect, clean=cmex_clean, pick=lambda a: a["t"].startswith("⍰")):
    """layout() with the glyphs pick(atom) selects (default: ⍰, a glyph with no character) shown as ⍰, plus each
    one's origin (x, baseline y) in text order."""
    atoms = atoms_of(page, rect, clean)
    unknown = [a for a in atoms if pick(a)]
    for k, a in enumerate(unknown):
        a["t"] = chr(ord(MARK) + k) + a["t"][1:]
    text = group(atoms, bars_of(page, rect)) if atoms else ""
    order = [unknown[ord(c) - ord(MARK)] for c in text if c >= MARK]
    return re.sub("[\U000F0000-\U000FFFFD]", "⍰", text), [(a["ox"], a["base"]) for a in order]


def layout(page, rect, clean=cmex_clean):
    """The display's glyphs in layout order, one line per independent row. clean(text, font) maps raw glyph codes."""
    atoms = atoms_of(page, rect, clean)
    return group(atoms, bars_of(page, rect)) if atoms else ""


if __name__ == "__main__":
    pdf, pno, *box = sys.argv[1:]
    doc = pymupdf.open(pdf)
    print(layout(doc[int(pno) - 1], pymupdf.Rect(*map(float, box))))
