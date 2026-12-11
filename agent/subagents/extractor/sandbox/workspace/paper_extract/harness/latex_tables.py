#!/usr/bin/env python3
"""Stage 3: parse LaTeX tabular bodies from the manifest into flat, merged-cell-free tables.

- \\multicolumn is expanded (value repeated across spanned header columns, kept once in data rows, where the
  span is recorded in the JSON "spans" field and in a note under the markdown table)
- \\multirow is filled down into the rows it spans
- header rows are joined per column with " / " (e.g. "LME / Score")
Writes <paper>/out/tables/tableNN.{csv,json} and returns markdown via render_markdown().
Per-table overrides: <paper>/agent/table_overrides.json  {"<number>": {"header_rows": 3, "columns": [...], "notes": "..."}}
"""
import csv, json, re, shutil, sys, pathlib
from texmath import find_group, cell_to_text

RULES = re.compile(r"\\(hline|toprule|midrule|bottomrule|addlinespace)\b(?:\s*\[[^\]]*\])?|\\cline\{[^}]*\}|\\cmidrule(\([^)]*\))?\{[^}]*\}"
                   r"|\\specialrule\{[^}]*\}\{[^}]*\}\{[^}]*\}|\\arrayrulecolor(?:\[[^\]]*\])?\{[^}]*\}")


# what a table or figure id in work/manifest.json may be: it names files under out/ (tables/<id>.csv, figures/<id>.png)
SAFE_ID = re.compile(r"[A-Za-z0-9_]{1,40}")


def split_top(s, sep):
    """Split on sep at brace depth 0, ignoring escaped separators."""
    parts, depth, cur, i = [], 0, [], 0
    while i < len(s):
        if s[i] == "\\" and i + 1 < len(s):
            if sep == "\\\\" and s[i + 1] == "\\" and depth == 0:
                parts.append("".join(cur)); cur = []; i += 2
                if i < len(s) and s[i] == "[":
                    i = s.index("]", i) + 1
                continue
            cur.append(s[i:i + 2]); i += 2; continue
        if s[i] == "{": depth += 1
        elif s[i] == "}": depth -= 1
        if sep == "&" and s[i] == "&" and depth == 0:
            parts.append("".join(cur)); cur = []; i += 1; continue
        cur.append(s[i]); i += 1
    parts.append("".join(cur))
    return parts


STRUTS = re.compile(r"\\rule(\[[^\]]*\])?\{[^}]*\}\{[^}]*\}|\\strut\b|\\[vh]space\*?\{[^}]*\}")


def parse_cell(c):
    c = STRUTS.sub("", c).strip()
    span, rows = 1, 1
    m = re.match(r"\\multicolumn\s*\{(\d+)\}\s*\{(?:[^{}]|\{[^{}]*\})*\}\s*\{", c)   # column spec may nest: {p{2cm}}
    if m:
        span = int(m.group(1))
        c, _ = find_group(c, m.end() - 1)
        c = c.strip()
    m = re.match(r"\\multirow\{(\d+)\}\{[^}]*\}\{", c)
    if m:
        rows = int(m.group(1))
        c, _ = find_group(c, m.end() - 1)
    return {"text": cell_to_text(c), "span": span, "rows": rows}


NESTED = re.compile(r"\\begin\{tabular\}(?:\[[^\]]*\])?\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}(.*?)\\end\{tabular\}", re.S)


def parse_tabular(body):
    body = re.sub(r"\\(small|centering|scriptsize|footnotesize)\b", "", body)
    body = re.sub(r"\\tabularnewline\b", r"\\\\", body)
    # a tabular inside a cell (\tabincell-style stacked text) becomes one cell with its lines & columns joined
    body = NESTED.sub(
        lambda m: " ".join(
            " ".join(c.strip() for c in split_top(row, "&") if c.strip())
            for row in split_top(m.group(1), "\\\\")
            if row.strip()
        ),
        body,
    )
    raw_rows = split_top(body, "\\\\")
    # what follows a row break \\ may be its star and spacing argument (\\[0.5ex], \\*[-2mm]): not cell text
    raw_rows = raw_rows[:1] + [re.sub(r"^\*?\s*\[\s*-?[\d.]+\s*(?:ex|em|pt|mm|cm|in|bp|pc|sp|mu|\\[A-Za-z]+)\s*\]|^\*", "", r)
                               for r in raw_rows[1:]]
    rows, rule_after = [], []
    for r in raw_rows:
        if RULES.search(r):
            rule_after.append(len(rows))
        r = RULES.sub("", r)
        if not r.strip():
            continue
        cells = []
        for c in split_top(r, "&"):
            pc = parse_cell(c)
            cells.append(pc)
            cells.extend({"text": None, "span": 0, "rows": 1, "cont": pc["text"]} for _ in range(pc["span"] - 1))
        rows.append(cells)
    width = max((len(r) for r in rows), default=0)
    for r in rows:
        r.extend({"text": "", "span": 1, "rows": 1} for _ in range(width - len(r)))
    pending = {}
    for r in rows:
        for j, c in enumerate(r):
            has_text = (c["text"] or "") != ""
            if j in pending and pending[j][1] > 0:
                if not has_text:
                    c["text"] = pending[j][0]; c["filled"] = True
                    pending[j][1] -= 1
                else:
                    # A non-empty cell overrides any stale pending \multirow carry-down
                    pending.pop(j, None)
            if c["rows"] > 1:
                pending[j] = [c["text"], c["rows"] - 1]
    # rows made only of filled-down \multirow copies and blanks repeat the row above, and all-blank rows are
    # spacing struts (&&&\\[-2ex]): drop them
    keep = [k for k, r in enumerate(rows) if not all((c["text"] or "") == "" for c in r)
            and (k == 0 or not all(c.get("filled") or (c["text"] or "") == "" for c in r))]
    if len(keep) < len(rows):
        remap = {old: new for new, old in enumerate(keep)}
        rule_after = [remap.get(k, next((remap[o] for o in keep if o > k), len(keep))) for k in rule_after]
        rows = [rows[k] for k in keep]
    return rows, sorted(set(rule_after))


def build(t, override):
    rows, rules = parse_tabular(t["tabular"])
    hdr_n = override.get("header_rows")
    if hdr_n is None:
        # the first rule between rows ends the header; rules only above and below the rows: no header row
        hdr_n = next((k for k in rules if 0 < k < len(rows)), 0 if rules and len(rows) > 1 else 1)
        # grouped header: spanning group labels, then a rule, then the column names (no numbers yet)
        nxt = next((k for k in rules if k > hdr_n), None)
        numeric = re.compile(r"[\d.,%±+−\-–\s]+")
        if (hdr_n and nxt and nxt < len(rows) and nxt - hdr_n <= 2 and any(c["text"] is None for c in rows[hdr_n - 1])
                and not any(numeric.fullmatch(c["text"] or "x") for r in rows[hdr_n:nxt] for c in r)):
            hdr_n = nxt
    header, data = rows[:hdr_n], rows[hdr_n:]
    cols = []
    for j in range(len(rows[0]) if rows else 0):
        parts = []
        for r in header:
            v = r[j]["text"] if r[j]["text"] is not None else r[j].get("cont", "")
            if v and (not parts or parts[-1] != v):
                parts.append(v)
        cols.append(" / ".join(parts))  # an empty header stays empty: no invented names
    out_rows = [[(c["text"] if c["text"] is not None else "") for c in r] for r in data]
    spans = [(i, j, j + c["span"] - 1) for i, r in enumerate(data) for j, c in enumerate(r) if c["span"] > 1 and c["text"]]
    if "columns" in override:
        return override["columns"], out_rows, spans
    keep = [j for j in range(len(cols)) if cols[j] or any(r[j] for r in out_rows)]  # spacer columns go
    pos = {j: k for k, j in enumerate(keep)}
    spans = [(i, pos[a], max(pos[j] for j in range(a, b + 1) if j in pos)) for i, a, b in spans if a in pos]
    cols = [cols[j] for j in keep]
    # row labels and group-label rows start in column 0; a span over columns sharing one header is one column
    spans = [s for s in spans if s[1] > 0 and s[2] > s[1] and len(set(cols[s[1]:s[2] + 1])) > 1]
    return cols, [[r[j] for j in keep] for r in out_rows], spans


def strip_md(v):
    return re.sub(r"\*\*(.*?)\*\*|`(.*?)`", lambda m: m.group(1) or m.group(2), v)


def span_note(cols, rows, spans):
    """One line per data cell printed across several columns, which the flat table keeps in its first column."""
    if not spans:
        return ""
    name = lambda j: cols[j] or f"column {j + 1}"
    label = lambda i: f'row "{strip_md(rows[i][0])}"' if rows[i][0] else f"row {i + 1}"
    items = [f'{label(i)}: "{strip_md(rows[i][a])}" spans {name(a)} through {name(b)}' for i, a, b in spans]
    return "*Merged cells (one printed value covering several columns, kept in the first of them):* " + "; ".join(items) + "."


def render_markdown(t, cols, rows, notes=None, spans=()):
    esc = lambda v: v.replace("|", "\\|")
    title = f"Table {t['number']}" + (f", part {t['part']}" if t.get("part") else "") if t["number"] else "Table (unnumbered)"
    lines = [f"**{title}.** {t['caption']}".rstrip(), ""]
    lines.append("| " + " | ".join(esc(c) for c in cols) + " |")
    lines.append("|" + "|".join("---" for _ in cols) + "|")
    for r in rows:
        lines.append("| " + " | ".join(esc(v) for v in r) + " |")
    if spans:
        lines += ["", span_note(cols, rows, spans)]
    if notes:
        lines += ["", notes]
    return "\n".join(lines)


def main(paper):
    P = pathlib.Path(paper)
    man = json.loads((P / "work/manifest.json").read_text())
    ov_path = P / "agent/table_overrides.json"
    overrides = json.loads(ov_path.read_text()) if ov_path.exists() else {}
    outdir = P / "out/tables"
    shutil.rmtree(outdir, ignore_errors=True)  # regenerated in full: no files from earlier runs
    outdir.mkdir(parents=True)
    rendered = {}
    for t in man["tables"]:
        if not SAFE_ID.fullmatch(str(t.get("id") or "")):
            sys.exit(f"table id {t.get('id')!r} cannot name a file")
        ov = overrides.get(t["id"], {} if t.get("part") else overrides.get(str(t["number"]), {}))
        cols, rows, spans = build(t, ov)
        stem = t["id"]
        with open(outdir / f"{stem}.csv", "w", newline="") as f:
            w = csv.writer(f); w.writerow([strip_md(c) for c in cols])
            w.writerows([[strip_md(v) for v in r] for r in rows])
        (outdir / f"{stem}.json").write_text(json.dumps({
            "number": t["number"], "label": t["label"], "caption": t["caption"], "page": t["page"],
            "columns": [strip_md(c) for c in cols], "rows": [[strip_md(v) for v in r] for r in rows],
            "bold_cells": [[i, j] for i, r in enumerate(rows) for j, v in enumerate(r) if v.startswith("**")],
            "spans": [{"row": i, "first_col": a, "last_col": b} for i, a, b in spans],
            "notes": ov.get("notes")}, indent=1, ensure_ascii=False))
        rendered[t["id"]] = render_markdown(t, cols, rows, ov.get("notes"), spans)
    (P / "work/tables_rendered.json").write_text(json.dumps(rendered, indent=1, ensure_ascii=False))
    return rendered


if __name__ == "__main__":
    import texmath
    for k, v in main(sys.argv[1]).items():
        print(v, "\n")
    texmath.record_leaks(sys.argv[1], "3 tables")
