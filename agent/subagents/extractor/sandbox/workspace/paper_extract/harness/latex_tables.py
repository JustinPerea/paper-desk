#!/usr/bin/env python3
"""Stage 3: parse LaTeX tabular bodies from the manifest into flat, merged-cell-free tables.

- a \\multicolumn label sits in the leftmost column of its span and the other cells of the span stay empty, in the
  header and in data rows (a data-row span is also recorded in the JSON "spans" field and in a note under the
  markdown table)
- a \\multirow label sits in the first row of its span; the cells below it stay empty
- each header row is a row of the grid: a grouped header (labels over a \\cmidrule, column names under it) is two
  rows, the first one the CSV's and the markdown's header line, the rest its first rows
- the header is the rows above the first rule; when that is three rows or more, the header ends at the first row
  set unlike the first one (another \\rowcolor, or bold where it is plain) if the row colour changes there and a
  data row (a label in its first cell, a number in another) comes before the rule: a style with no rule under its
  banded header row puts the first rule further down the body
- colours (\\rowcolor with its overhang arguments, \\rowcolors, \\arrayrulecolor, \\cellcolor) set no cell text:
  they go before the row is split into cells, each argument read as a balanced group
Writes <paper>/out/tables/tableNN.{csv,json} and returns markdown via render_markdown().
Per-table overrides: <paper>/agent/table_overrides.json  {"<number>": {"header_rows": 3, "columns": [...], "notes": "..."}}
"""
import csv, json, re, shutil, sys, pathlib
from texmath import brace_ends, find_group, cell_to_text

RULES = re.compile(r"\\(hline|toprule|midrule|bottomrule|addlinespace)\b(?:\s*\[[^\]]*\])?|\\cline\{[^}]*\}|\\cmidrule(\([^)]*\))?\{[^}]*\}"
                   r"|\\specialrule\{[^}]*\}\{[^}]*\}\{[^}]*\}")
# colortbl's and xcolor's commands that set a colour and print no cell text, each with its arguments in order ("o" an
# optional [..], "m" a {..} group): a row's background (\rowcolor[model]{colour}[left overhang][right overhang]), a
# cell's, the rules' after it, alternating row colours, and switching those on and off
COLOUR_ARGS = {"rowcolors": "ommm", "rowcolor": "omoo", "cellcolor": "om", "arrayrulecolor": "om",
               "hiderowcolors": "", "showrowcolors": ""}
COLOUR_CMD = re.compile(r"\\(" + "|".join(COLOUR_ARGS) + r")(?![A-Za-z])\*?")
# a cell set as a header (bold, or makecell's \thead); a paper's own header macro reaches here expanded
HEADER_FORMAT = re.compile(r"\\(?:thead|textbf|bfseries)\b|\\bf\b")
# a rule under some columns only (booktabs' \cmidrule, \cline): {first-last}, counted from 1
PARTIAL = re.compile(r"\\(?:cmidrule(?:\([^)]*\))?|cline)\{\s*(\d+)\s*-\s*(\d+)\s*\}")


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


# a cell that holds a number: digits with decimal marks, group separators, signs, ± and %, at least one digit
NUMBER_CELL = re.compile(r"(?=.*\d)[\d.,%±+−\-–\s]+")


def data_row(r):
    """A row that reads as data: a label in its first cell and a number in another."""
    return bool(r and r[0]["text"]) and any(c["text"] and NUMBER_CELL.fullmatch(c["text"]) for c in r[1:])


def bracket_ends(s):
    """For every '[' in s, the index just after the ']' that closes it, or -1 when none does. Brackets nest, a
    backslash takes the next character with it, and a '}' that closes a group opened before a '[' leaves that '['
    unclosed (TeX reads an optional argument inside the group it starts in). One pass, like texmath's brace_ends."""
    ends, stack, j, n = {}, [], 0, len(s)
    while j < n:
        c = s[j]
        if c == "\\":
            j += 2
            continue
        if c in "{[":
            stack.append((c, j))
        elif c == "}":
            while stack and stack[-1][0] == "[":
                ends[stack.pop()[1]] = -1
            if stack:
                stack.pop()
        elif c == "]" and stack and stack[-1][0] == "[":
            ends[stack.pop()[1]] = j + 1
        j += 1
    for c, k in stack:
        if c == "[":
            ends[k] = -1
    return ends


def strip_colours(r):
    """A row's text without its colour commands, and the colour of its last \\rowcolor (None without one). Each
    argument is read as a balanced group or a balanced [..], so an expression with braces in it (red!{20}) leaves
    nothing behind. Arguments are read up to the first that is missing or never closes: the command and the arguments
    before it go, and the rest is left as text, so an unclosed [ or { drops nothing printed. Every
    group's and bracket's end is found in one pass over the row, so a row of unclosed arguments costs no more than its
    length to read."""
    out, colour, i, ends = [], None, 0, None
    while m := COLOUR_CMD.search(r, i):
        if ends is None:
            ends = {**brace_ends(r), **bracket_ends(r)}
        j, args = m.end(), []
        for kind in COLOUR_ARGS[m.group(1)]:
            k = j
            while k < len(r) and r[k].isspace():
                k += 1
            if not r.startswith("[" if kind == "o" else "{", k):
                if kind == "o":
                    continue
                break
            e = ends.get(k, -1)
            if e < 0:
                break
            if kind == "m":
                args.append(r[k + 1:e - 1])
            j = e
        out.append(r[i:m.start()])
        if m.group(1) == "rowcolor" and args:
            colour = args[0].strip()
        i = j
    out.append(r[i:])
    return "".join(out), colour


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
    rows, rule_after, partial, styles = [], [], {}, []
    for r in raw_rows:
        # the row's colour is the last \rowcolor before its cells (\totalrow then \headrow: the header band)
        r, colour = strip_colours(r)
        found = [m.group(0) for m in RULES.finditer(r)]
        if found:
            rule_after.append(len(rows))
            # columns (from 0) under each partial rule here; None when a rule here runs the table's width
            for f in found:
                m = PARTIAL.fullmatch(f.strip())
                partial.setdefault(len(rows), []).append((int(m.group(1)) - 1, int(m.group(2)) - 1) if m else None)
        r = RULES.sub("", r)
        if not r.strip():
            continue
        cells, header_set = [], True
        for c in split_top(r, "&"):
            pc = parse_cell(c)
            if pc["text"] and not HEADER_FORMAT.search(c):
                header_set = False
            cells.append(pc)
            cells.extend({"text": None, "span": 0, "rows": 1, "cont": pc["text"]} for _ in range(pc["span"] - 1))
        rows.append(cells)
        styles.append((colour, header_set))
    width = max((len(r) for r in rows), default=0)
    for r in rows:
        r.extend({"text": "", "span": 1, "rows": 1} for _ in range(width - len(r)))
    # a \multirow label stays in the first row of its span: the cells below it are left empty, as printed
    # all-blank rows are spacing struts (&&&\\[-2ex]), or the rest of a \multirow label's span with nothing else in
    # it: drop them
    keep = [k for k, r in enumerate(rows) if not all((c["text"] or "") == "" for c in r)]
    if len(keep) < len(rows):
        remap = {old: new for new, old in enumerate(keep)}
        at = lambda k: remap.get(k, next((remap[o] for o in keep if o > k), len(keep)))
        rule_after = [at(k) for k in rule_after]
        moved = {}
        for k, v in partial.items():
            moved.setdefault(at(k), []).extend(v)
        partial = moved
        rows = [rows[k] for k in keep]
        styles = [styles[k] for k in keep]
    return rows, sorted(set(rule_after)), partial, styles


def group_rule(rows, k, ranges):
    """Rules before row k that only underline spanning labels of row k - 1 (\\cmidrule under \\multicolumn): the
    header goes on below them."""
    if k < 1 or k >= len(rows) or not ranges or None in ranges:
        return False
    starts = {j: j + c["span"] - 1 for j, c in enumerate(rows[k - 1]) if c["span"] > 1}
    return all(a in starts and starts[a] == b for a, b in ranges)


def build(t, override):
    """(header line, rows, data-row spans): the header's first row; its other rows, then the data rows, each cell as
    printed (a spanning label in the leftmost column of its span, the rest empty). Also sets t["header_rows"], the
    number of header rows in the grid, and t["column_names"], each column's header labels joined with " / " (for
    the merged-cell note)."""
    rows, rules, partial, styles = parse_tabular(t["tabular"])
    hdr_n = override.get("header_rows")
    if hdr_n is None:
        # the first rule between rows ends the header, but not a \cmidrule that underlines the spanning labels of
        # the row above it (a grouped header goes on below it); rules only above and below the rows: no header row
        ends = [k for k in rules if not group_rule(rows, k, partial.get(k))]
        hdr_n = next((k for k in ends if 0 < k < len(rows)), None)
        if hdr_n is None:
            ends = rules
            hdr_n = next((k for k in ends if 0 < k < len(rows)), 0 if ends and len(rows) > 1 else 1)
        # three rows or more above that rule: the header is the leading run of rows set like the first (its
        # \rowcolor, and whether every cell is bold) when the row colour changes where the run ends and a data row
        # follows before the rule: a label in its first cell and a number in another (a \multirow label sits in the
        # first row of its group). A style that draws no rule under a banded header row puts the first rule several
        # body rows down. A header the rule closes keeps all its rows: its names, units and sub-labels hold no
        # numbers, and a row of numeric labels (years, shot counts) leaves the stub cell empty. Group-label rows at the
        # top (a cell spanning two or more columns; a \multirow stub spans rows and doesn't count) head the rows below
        # them however they are set, so the run is measured from the first row under them.
        numeric = re.compile(r"[\d.,%±+−\-–\s]+")
        start = 0
        while start < hdr_n and any(c["span"] > 1 for c in rows[start]):
            start += 1
        run = start + 1
        while run < hdr_n and styles[run] == styles[start]:
            run += 1
        if (hdr_n >= 3 and run < hdr_n and styles[run][0] != styles[start][0]
                and any(data_row(r) for r in rows[run:hdr_n])):
            hdr_n = run
        else:
            # grouped header: spanning group labels, then a rule, then the column names (no numbers yet)
            nxt = next((k for k in ends if k > hdr_n), None)
            if (hdr_n and nxt and nxt < len(rows) and nxt - hdr_n <= 2 and any(c["text"] is None for c in rows[hdr_n - 1])
                    and not any(numeric.fullmatch(c["text"] or "x") for r in rows[hdr_n:nxt] for c in r)):
                hdr_n = nxt
    header, data = rows[:hdr_n], rows[hdr_n:]
    width = len(rows[0]) if rows else 0
    names = []      # each column's header labels top to bottom, " / " between: for notes and spans only
    for j in range(width):
        parts = []
        for r in header:
            v = r[j]["text"] if r[j]["text"] is not None else r[j].get("cont", "")
            if v and (not parts or parts[-1] != v):
                parts.append(v)
        names.append(" / ".join(parts))
    cell = lambda c: c["text"] if c["text"] is not None else ""
    head = [[cell(c) for c in r] for r in header] or [[""] * width]   # no header printed: an empty header line
    out_rows = [[cell(c) for c in r] for r in data]
    spans = [(i, j, j + c["span"] - 1) for i, r in enumerate(data) for j, c in enumerate(r) if c["span"] > 1 and c["text"]]
    if "columns" in override:
        t["header_rows"], t["column_names"] = 1, override["columns"]
        return override["columns"], out_rows, spans
    keep = [j for j in range(width) if names[j] or any(r[j] for r in out_rows)]  # spacer columns go
    pos = {j: k for k, j in enumerate(keep)}
    spans = [(i, pos[a], max(pos[j] for j in range(a, b + 1) if j in pos)) for i, a, b in spans if a in pos]
    names = [names[j] for j in keep]
    # row labels and group-label rows start in column 0; a span over columns sharing one header is one column
    spans = [s for s in spans if s[1] > 0 and s[2] > s[1] and len(set(names[s[1]:s[2] + 1])) > 1]
    head = [[r[j] for j in keep] for r in head]
    # the header's later rows lead the grid's rows; data-row spans count from the first of them
    extra = len(head) - 1
    spans = [(i + extra, a, b) for i, a, b in spans]
    t["header_rows"], t["column_names"] = len(head) if header else 0, names
    return head[0], head[1:] + [[r[j] for j in keep] for r in out_rows], spans


def strip_md(v):
    return re.sub(r"\*\*(.*?)\*\*|`(.*?)`", lambda m: m.group(1) or m.group(2), v)


def span_note(cols, rows, spans):
    """One line per data cell printed across several columns, which the flat table keeps in its first column. cols
    are the columns' names (each column's header labels, " / " between)."""
    if not spans:
        return ""
    name = lambda j: cols[j] or f"column {j + 1}"
    label = lambda i: f'row "{strip_md(rows[i][0])}"' if rows[i][0] else f"row {i + 1}"
    items = [f'{label(i)}: "{strip_md(rows[i][a])}" spans {name(a)} through {name(b)}' for i, a, b in spans]
    return "*Merged cells (one printed value covering several columns, kept in the first of them):* " + "; ".join(items) + "."


def render_markdown(t, cols, rows, notes=None, spans=(), names=None):
    esc = lambda v: v.replace("|", "\\|")
    title = f"Table {t['number']}" + (f", part {t['part']}" if t.get("part") else "") if t["number"] else "Table (unnumbered)"
    lines = [f"**{title}.** {t['caption']}".rstrip(), ""]
    lines.append("| " + " | ".join(esc(c) for c in cols) + " |")
    lines.append("|" + "|".join("---" for _ in cols) + "|")
    for r in rows:
        lines.append("| " + " | ".join(esc(v) for v in r) + " |")
    if spans:
        lines += ["", span_note(names or cols, rows, spans)]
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
            "header_rows": t["header_rows"],
            "bold_cells": [[i, j] for i, r in enumerate(rows) for j, v in enumerate(r) if v.startswith("**")],
            "spans": [{"row": i, "first_col": a, "last_col": b} for i, a, b in spans],
            "notes": ov.get("notes")}, indent=1, ensure_ascii=False))
        rendered[t["id"]] = render_markdown(t, cols, rows, ov.get("notes"), spans, t["column_names"])
    (P / "work/tables_rendered.json").write_text(json.dumps(rendered, indent=1, ensure_ascii=False))
    return rendered


if __name__ == "__main__":
    for k, v in main(sys.argv[1]).items():
        print(v, "\n")
