"""The shape an agent/data file may have: exactly the fields meaning.check_charts compares with the drawing.

assemble_pdf.py and assemble.py copy every file in agent/data into the bundle as figures/<name>. meaning.py checks
the points, series vertices and segments of a data file against what code measured in the figure, and reads
nothing else, so any other key would be published without a check. schema_errors() lists every such key, every
value of the wrong type and every shape meaning.py would skip; check_charts fails the file when the list is not
empty. Standard library only, so npm test can run it without the harness's packages.
"""
import json
import math
import re

NAME_KEYS = ("name", "label", "legend")
SEGMENT_KEYS = {"from", "from_pos", "to", "to_pos", "stroke", "weight", "head"}


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _index(v):
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def point_keys(data, p0):
    """The x and y keys of a points file, chosen as meaning._check_points chooses them."""
    xkey = data.get("x_key") or next((k for k in p0 if k not in ("id", "pareto_frontier", "score", "label")), None)
    ykey = data.get("y_key") or ("score" if "score" in p0 else next((k for k in p0 if k not in ("id", xkey)), None))
    return xkey, ykey


def panels_of(data):
    """The panels meaning.check_charts reads: data["panels"], or one panel made from a top-level "series"."""
    if isinstance(data.get("panels"), list):
        return data["panels"]
    if isinstance(data.get("series"), list):
        return [{"panel": 0, "series": data["series"]}]
    return []


def kind(data):
    """"segments", "lines" or "points", as meaning.check_charts decides; None for none of them."""
    if not isinstance(data, dict):
        return None
    panels = [p for p in panels_of(data) if isinstance(p, dict)]
    if any("segments" in p for p in panels):
        return "segments"
    if any("series" in p for p in panels):
        return "lines"
    if data.get("points"):
        return "points"
    return None


def _extra(where, have, allowed):
    return [f"{where}: unknown key {k!r}" for k in sorted(set(have) - set(allowed), key=str)]


def _points_errors(data):
    errs = _extra("top level", data, {"points", "x_key", "y_key", "panel", "source_file"})
    pts = data["points"]
    if not isinstance(pts, list) or not all(isinstance(p, dict) for p in pts):
        return errs + ["points: must be a list of objects"]
    for key in ("x_key", "y_key"):
        if key in data and not (isinstance(data[key], str) and data[key]):
            return errs + [f"{key}: must be a non-empty string"]
    if not pts:
        return errs + ["points: empty"]
    xkey, ykey = point_keys(data, pts[0])
    if xkey is None or ykey is None or xkey == ykey:
        return errs + ["points: no distinct x and y keys"]
    for i, p in enumerate(pts):
        errs += _extra(f"points[{i}]", p, {"id", xkey, ykey})
        if not isinstance(p.get("id"), (str, int)) or isinstance(p.get("id"), bool) or p.get("id") == "":
            errs.append(f"points[{i}].id: must be a non-empty string or an integer")
        for key in (xkey, ykey):
            if not _num(p.get(key)):
                errs.append(f"points[{i}].{key}: must be a finite number")
    return errs


def _lines_errors(data):
    errs = _extra("top level", data, {"panels", "series", "source_file"})
    if "panels" in data and "series" in data:
        errs.append("top level: give panels or series, not both")
    for i, p in enumerate(panels_of(data)):
        where = f"panels[{i}]"
        if not isinstance(p, dict):
            errs.append(f"{where}: must be an object")
            continue
        if "segments" in p or "series" not in p:
            errs.append(f"{where}: every panel of a line chart needs series (and no segments)")
            continue
        errs += _extra(where, p, {"panel", "source_file", "y_axis", "series"})
        if "panel" in p and not _index(p["panel"]):
            errs.append(f"{where}.panel: must be an integer, 0 or more")
        if "y_axis" in p and p["y_axis"] not in ("y", "y2"):
            errs.append(f"{where}.y_axis: must be \"y\" or \"y2\"")
        series = p["series"]
        if not isinstance(series, list) or not series:
            errs.append(f"{where}.series: must be a non-empty list")
            continue
        for j, s in enumerate(series):
            sw = f"{where}.series[{j}]"
            if not isinstance(s, dict):
                errs.append(f"{sw}: must be an object")
                continue
            names = [k for k in NAME_KEYS if k in s]
            errs += _extra(sw, s, {"points", *NAME_KEYS})
            if len(names) > 1:
                errs.append(f"{sw}: give one of name, label or legend")
            if names and not isinstance(s[names[0]], str):
                errs.append(f"{sw}.{names[0]}: must be a string")
            pts = s.get("points")
            if not isinstance(pts, list) or not pts:
                errs.append(f"{sw}.points: must be a non-empty list of [x, y]")
                continue
            for k, q in enumerate(pts):
                if not (isinstance(q, list) and len(q) == 2 and all(_num(v) for v in q)):
                    errs.append(f"{sw}.points[{k}]: must be [x, y], two finite numbers")
    return errs


def _segments_errors(data):
    errs = _extra("top level", data, {"panels", "source_file"})
    for i, p in enumerate(panels_of(data)):
        where = f"panels[{i}]"
        if not isinstance(p, dict):
            errs.append(f"{where}: must be an object")
            continue
        if "series" in p or "segments" not in p:
            errs.append(f"{where}: every panel of a segment figure needs segments (and no series)")
            continue
        errs += _extra(where, p, {"panel", "source_file", "segments"})
        if not (isinstance(p.get("source_file"), str) and p["source_file"]):
            errs.append(f"{where}.source_file: must be a non-empty string")
        segs = p["segments"]
        if not isinstance(segs, list) or not segs:
            errs.append(f"{where}.segments: must be a non-empty list")
            continue
        for j, s in enumerate(segs):
            sw = f"{where}.segments[{j}]"
            if not isinstance(s, dict):
                errs.append(f"{sw}: must be an object")
                continue
            errs += _extra(sw, s, SEGMENT_KEYS)
            errs += [f"{sw}: missing {k!r}" for k in sorted(SEGMENT_KEYS - set(s))]
            for k in ("from", "to"):
                if k in s and not isinstance(s[k], str):
                    errs.append(f"{sw}.{k}: must be a string")
            for k in ("from_pos", "to_pos", "weight"):
                if k in s and not _num(s[k]):
                    errs.append(f"{sw}.{k}: must be a finite number")
            if "head" in s and not (_index(s["head"]) and s["head"] > 0):
                errs.append(f"{sw}.head: must be an integer, 1 or more")
            if "stroke" in s and not (isinstance(s["stroke"], list) and s["stroke"] and all(_num(v) for v in s["stroke"])):
                errs.append(f"{sw}.stroke: must be a list of numbers")
    return errs


def schema_errors(data):
    """Every way the data file differs from what meaning.check_charts compares; [] when it has exactly that shape."""
    if not isinstance(data, dict):
        return ["top level: must be an object"]
    k = kind(data)
    if k is None:
        return ["none of the checked shapes (points, panels[].series, panels[].segments)"]
    errs = {"points": _points_errors, "lines": _lines_errors, "segments": _segments_errors}[k](data)
    if "source_file" in data and not (isinstance(data["source_file"], str) and data["source_file"]):
        errs.append("source_file: must be a non-empty string")
    if "panel" in data and not _index(data["panel"]):
        errs.append("panel: must be an integer, 0 or more")
    return errs


def source_files(data):
    """The source_file values a data file names, at the top level and on its panels."""
    if not isinstance(data, dict):
        return []
    out = [data.get("source_file")] + [p.get("source_file") for p in data.get("panels") or [] if isinstance(p, dict)]
    return [s for s in out if isinstance(s, str)]


def own_source(name, stems):
    """Does a source_file a data file names belong to the figure whose source stems are given? It may be one of them, or
    a stem one of them extends with a panel or threshold suffix (<stem>_p<n>, <stem>_t<value>), as the chart lookup
    allows."""
    if not isinstance(name, str) or "\\" in name or name.startswith("/") or ".." in name.split("/"):
        return False                     # a path that climbs out, or a Windows path, names no source of the paper
    st = re.sub(r"\.[A-Za-z0-9]{1,5}$", "", name.rsplit("/", 1)[-1])
    return any(re.fullmatch(re.escape(st) + r"(?:_p\d+)?(?:_t[-+.\de]+)?", o) for o in stems)


class AmbiguousJSON(ValueError):
    """JSON that readers may take two ways: a repeated key (json.loads keeps the last, a byte-for-byte copy keeps
    both), NaN or Infinity, or a number too large for a float. The reason is one of three fixed phrases, never the
    file's own text, since the report that names it is published."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def _unique_pairs(pairs):
    keys = [k for k, _ in pairs]
    if len(set(keys)) != len(keys):
        raise AmbiguousJSON("repeated key")
    return dict(pairs)


def _no_constant(name):
    raise AmbiguousJSON("NaN or Infinity")


def _finite(text):
    v = float(text)
    if not math.isfinite(v):
        raise AmbiguousJSON("number past a float's range")
    return v


def load_json(text):
    """json.loads for a file an agent wrote: AmbiguousJSON on a repeated key, NaN, Infinity or a number that is not
    finite as a float, since the checks would read one thing and a published copy hold another."""
    return json.loads(text, object_pairs_hook=_unique_pairs, parse_constant=_no_constant, parse_float=_finite)


class Spelled:
    """A JSON number as the file writes it (0.750 keeps its last zero, which says how precise the value is)."""
    __slots__ = ("text",)

    def __init__(self, text):
        self.text = text

    def __repr__(self):
        return f"Spelled({self.text!r})"


def load_json_spelled(text):
    """load_json, with every number a Spelled instead of an int or float; the same three refusals."""
    def num(s):
        _finite(s)
        return Spelled(s)
    return json.loads(text, object_pairs_hook=_unique_pairs, parse_constant=_no_constant, parse_float=num,
                      parse_int=num)


# the part of a data file's name after <fid>_: a fixed word for what the file holds, a panel letter, or a panel
# letter and a word (fig1_curves.json, fig1_b.json, fig1_b_points.json). The checks tell a file's kind by its shape,
# not its name, so the vocabulary only keeps a name from carrying text: the report and the bundle both show it.
DATA_WORDS = ("curves", "lines", "series", "points", "markers", "segments", "bars")
DATA_PART = rf"(?:[a-z](?:_(?:{'|'.join(DATA_WORDS)}))?|(?:{'|'.join(DATA_WORDS)}))"


def claimed(fids, names):
    """The file names in agent/data that belong to one of the figures: <fid>.json and <fid>_<part>.json with part
    from DATA_PART (fig1_curves.json), as meaning._data_files finds them. Anything else in agent/data is claimed by
    no figure and fails, since the assemble steps publish every file there as figures/<name>."""
    own = set()
    for fid in fids:
        pat = re.compile(re.escape(fid) + rf"(?:_{DATA_PART})?\.json")
        own |= {n for n in names if pat.fullmatch(n)}
    return own
