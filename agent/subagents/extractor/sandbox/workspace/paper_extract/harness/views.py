"""Output stage shared by the TeX route (assemble.py) and the PDF route (assemble_pdf.py).

paper.md (full), paper.slim.md (pointers to parts/*.md), index.json (line/byte ranges, token counts), and the
header built from arXiv metadata. Both routes write the same formats, so validate.py and agents read them the same way.
"""
import json, re, shutil
import safe_exec

try:
    import tiktoken
    _enc = tiktoken.get_encoding("o200k_base")
    count_tokens = lambda s: len(_enc.encode(s))
    TOKENIZER = "o200k_base"
except ImportError:  # rough fallback; index.json records which one was used
    count_tokens = lambda s: round(len(s) / 4)
    TOKENIZER = "chars/4 estimate"


class Views:
    def __init__(self, O, meta, man):
        self.O, self.meta, self.man = O, meta, man
        self.parts = {}  # key -> (full text, slim pointer)

    def part(self, key, text, what, extra=""):
        """Register a block that the slim view replaces with a one-line pointer."""
        text = text.strip("\n")
        pointer = f"> **Slim view:** {what} omitted ({count_tokens(text)} tokens) → `parts/{key}.md`{extra}"
        self.parts[key] = (text, pointer)
        return f"ZZPART{key}ZZ"

    PROVENANCE_NOTE = (
        "> **Extraction note:** Sections labelled \"(written during extraction, not paper text)\", "
        "\"*Explanation added during extraction*\", figure transcriptions, and `> **Extraction note:**` "
        "callouts are extractor-generated aids or measurements, not statements by the paper's authors. "
        "Do not cite extractor-computed values as results reported by the paper."
    )

    def write(self, doc):
        """paper.md (full), paper.slim.md (pointers) and index.json (line/byte ranges, token counts)."""
        O, parts, man, meta = self.O, self.parts, self.man, self.meta
        if self.PROVENANCE_NOTE not in doc:
            # Place directly after the first H1 title line (or at the top) so both full and slim views carry it
            m_h1 = re.match(r"(# [^\n]+\n+)", doc)
            if m_h1:
                doc = doc[:m_h1.end()] + self.PROVENANCE_NOTE + "\n\n" + doc[m_h1.end():]
            else:
                doc = self.PROVENANCE_NOTE + "\n\n" + doc
        rx = re.compile(r"ZZPART(\w+)ZZ")
        full, spans, pos = [], {}, 0
        for m in rx.finditer(doc):
            full.append(doc[pos:m.start()])
            start = sum(map(len, full))
            full.append(parts[m.group(1)][0])
            spans[m.group(1)] = (start, start + len(parts[m.group(1)][0]))
            pos = m.end()
        full = "".join(full) + doc[pos:]
        slim = rx.sub(lambda m: parts[m.group(1)][1], doc)
        (O / "paper.md").write_text(full)
        (O / "paper.slim.md").write_text(slim)
        pdir = O / "parts"
        shutil.rmtree(pdir, ignore_errors=True)
        pdir.mkdir()
        for key, (text, _) in parts.items():
            (pdir / f"{key}.md").write_text(text + "\n")

        def loc(a, b):
            return {"line_start": full.count("\n", 0, a) + 1, "line_end": full.count("\n", 0, max(a, b - 1)) + 1,
                    "byte_start": len(full[:a].encode()), "byte_end": len(full[:b].encode()), "tokens": count_tokens(full[a:b])}

        heads, fence = [], False
        for m in re.finditer(r"(?m)^.*$", full):
            line = m.group(0)
            if line.startswith("```"):
                fence = not fence
            h = re.match(r"(#{1,4}) (.+)", line) if not fence else None
            if h:
                heads.append((m.start(), len(h.group(1)), h.group(2).strip()))
        sections = []
        for k, (a, lvl, title) in enumerate(heads):
            b = next((x[0] for x in heads[k + 1:] if x[1] <= lvl), len(full))
            sections.append({"title": title, "level": lvl, **loc(a, b)})
        objects = []
        eq_ids = {n: e["id"] for e in man["equations"] for n in (e.get("numbers") or ([e["number"]] if e["number"] else []))}
        # figures and tables start at the assembler's own "**Figure N.**" (an agent file may use "**Figure N: …**" inside)
        # numbers as printed: 3, S2, 2a, B.1, A1, 1.4, IV; equations also take \tag names
        num2id = {("Figure", f["number"]): f["id"] for f in man["figures"] if f.get("number")}
        num2id.update({("Table", t["number"]): t["id"] for t in man["tables"] if t.get("number") and not t.get("part")})
        for m in re.finditer(r"(?m)^[ \t]*\*\*(?:(Figure|Table) ([\w.]+?)\.\*\*|Eq\. \(((?:[^()\s]|\([^()\s]*\))+)\)(?:[.:]| to \()"
                             r"|Unnumbered equation \((eq\d+)\))", full):
            kind, n, eid = m.group(1) or "Eq", m.group(2) or m.group(3), m.group(4)
            key = (num2id.get((kind, n)) or {"Figure": f"fig{n}", "Table": f"table{int(n):02d}" if n.isdigit() else f"table_{n}"}.get(kind)) if n else None
            if key in spans:
                end = spans[key][1]
            else:  # equation: its code block plus the explanation paragraphs that follow it
                end = full.find("```", full.find("```", m.end()) + 3) + 3
                while (nxt := re.match(r"\n\n(\*Explanation|- |  )", full[end:])):
                    end = full.find("\n\n", end + 2) if full.find("\n\n", end + 2) > 0 else len(full)
            sec = [s["title"] for s in sections if s["byte_start"] <= len(full[:m.start()].encode()) < s["byte_end"]]
            side = (["equations.json"] if kind == "Eq" else
                    [f"figures/{key}.png", f"figures/{key}.json"] if kind == "Figure" else [f"tables/{key}.csv"])
            objects.append({"kind": {"Eq": "equation"}.get(kind, kind.lower()), "number": n,
                            **({"id": eid or eq_ids.get(n)} if kind == "Eq" else {}),
                            "section": sec[-1] if sec else None, **loc(m.start(), end),
                            "part": f"parts/{key}.md" if key in parts else None,
                            "sidecars": [s for s in side if (O / s).exists()]})
        index = {"paper": meta["title"], "arxiv_id": meta["id"], "tokenizer": TOKENIZER,
                 "files": {"paper.md": {"tokens": count_tokens(full), "lines": full.count("\n"), "bytes": len(full.encode())},
                           "paper.slim.md": {"tokens": count_tokens(slim), "lines": slim.count("\n"), "bytes": len(slim.encode())}},
                 "how_to_use": "Line ranges are 1-based and inclusive in paper.md. Read a section or object by its range, or "
                               "read paper.slim.md and open the parts/*.md file a pointer names. Expanding every pointer in "
                               "paper.slim.md with its part file reproduces paper.md exactly (checked by validate.py).",
                 "sections": sections, "objects": objects,
                 "parts": {k: {"tokens": count_tokens(t)} for k, (t, _) in parts.items()}}
        (O / "index.json").write_text(json.dumps(index, indent=1, ensure_ascii=False) + "\n")
        return full, slim


def venue_lines(pdf):
    """Venue/copyright/date/reference-format lines a class file prints on page 1 (not in the LaTeX source)."""
    import pymupdf
    doc = pymupdf.open(pdf)
    page = doc[0]
    H = page.rect.height
    out = []
    # the body text's size, from page 2 where there is one (page 1's commonest size can be the abstract's): a class sets
    # its margin lines smaller, so a block or line at body size is the paper's own text (2611.27106v1's page-1 paragraph
    # that says "accepted")
    sizes = {}
    for b in doc[1 if len(doc) > 1 else 0].get_text("dict")["blocks"]:
        for l in b.get("lines", []):
            for sp in l["spans"]:
                sizes[round(sp["size"], 1)] = sizes.get(round(sp["size"], 1), 0) + len(sp["text"].strip())
    body = max(sizes, key=sizes.get) if sizes else None
    small = lambda spans: body is None or max((sp["size"] for sp in spans), default=0) < body - 0.5
    VENUE_CUE = re.compile(
        r"\b(Conference|Proceedings|Workshop|Symposium|Preprint|Copyright|Accepted|Published|Under review"
        r"|Creative Commons|ACM ISBN|ISBN|Licensed under)\b|©|doi\.org/10\.\d+",
        re.I,
    )
    for b in page.get_text("dict")["blocks"]:
        blines = [
            (l["bbox"][1], " ".join("".join(s["text"] for s in l["spans"]).split()), l["spans"])
            for l in b.get("lines", [])
        ]
        blines = [(y, t, sp) for y, t, sp in blines if t]
        if not blines:
            continue
        btext = " ".join(t for _, t, _ in blines)
        # acmart prints an "ACM Reference Format:" block on page 1 (typically mid-left column)
        if btext.startswith("ACM Reference Format:"):
            out.extend(t for _, t, _ in blines)
            continue
        # Bottom-margin copyright/venue block: keep all lines in the block when any line has a venue/copyright cue
        if blines[0][0] > 0.75 * H and VENUE_CUE.search(btext) and small([s for _, _, sp in blines for s in sp]):
            out.extend(t for _, t, _ in blines)
            continue
        for y, t, sp in blines:
            if y > 0.75 * H and VENUE_CUE.search(t) and small(sp):
                out.append(t)
            elif y < 0.12 * H and re.fullmatch(
                    r"(?:20\d{2}-\d{1,2}-\d{1,2}|\d{1,2}\s+[A-Z][a-z]+\s+20\d{2}|[A-Z][a-z]+\s+\d{1,2},?\s+20\d{2})", t):
                out.append(t)
    return out


def auto_header(P, meta, man, author_source="the LaTeX source", venue=True):
    """Header from arXiv or PDF metadata when no agent/header.md has been written."""
    pdf_pages = re.search(r"Pages:\s+(\d+)", safe_exec.run(["pdfinfo", str(P / "raw/paper.pdf")],
                                                              capture_output=True, text=True).stdout)
    is_non_arxiv = meta.get("source_type") in ("local_pdf", "url_pdf")
    if is_non_arxiv:
        src_label = meta.get("source_url") or meta.get("source_file") or meta["id"]
        facts = [f"<{src_label}>" if str(src_label).startswith("http") else f"`{src_label}`"]
    else:
        facts = [f"[{meta['id']}](https://arxiv.org/abs/{meta['id']})"]
    if meta.get("published"):
        facts.append(f"submitted {meta['published'][:10]}" + (f", updated {meta['updated'][:10]}"
                                                                if meta.get("updated", "")[:10] != meta["published"][:10] else ""))
    if meta.get("categories"):
        facts.append("; ".join(meta["categories"]) if isinstance(meta["categories"], list) else str(meta["categories"]))
    if pdf_pages:
        facts.append(f"{pdf_pages.group(1)} PDF pages")
    if meta.get("comment"):
        facts.append(f"arXiv comment: \"{meta['comment']}\"")
    if meta.get("license"):
        facts.append(f"licence: <{meta['license']}>")
    tb = man.get("title_block") or {}
    # the title as the paper prints it; arXiv's metadata title is typed separately and can differ from it
    printed = re.sub(r"[∗†‡§¶‖⁰¹²³⁴⁵⁶⁷⁸⁹]+(?=\s|$)", "", tb.get("title") or "").strip()
    key = lambda t: re.sub(r"[\W_]+", "", t.lower())
    title = printed if man.get("route") != "pdf" and printed else meta["title"]
    src_hdr = "**Source:**" if is_non_arxiv else "**arXiv:**"
    lines = [f"# {title}", ""]
    if meta.get("authors") or not is_non_arxiv:
        lines.append(f"**Authors:** {', '.join(meta.get('authors', []))}")
    lines.append(f"{src_hdr} {' · '.join(facts)}")
    if title != meta["title"] and key(title) != key(meta["title"]):
        lines += ["", f"**Title in the arXiv metadata (differs from the printed title):** {meta['title']}"]
    if tb.get("author"):
        lines += ["", f"**Author block as printed (from {author_source}):**", ""] + [f"> {l}  " for l in tb["author"]]
        lines[-1] = lines[-1].rstrip()
    for key, label in (("institute", "Affiliations"), ("correspondingauthor", "Corresponding author(s)"), ("date", "Date line"), ("keywords", "Keywords")):
        if tb.get(key):
            lines += ["", f"**{label} (as printed):** {tb[key]}"]
    v = venue_lines(P / "raw/paper.pdf") if venue else []
    if v:
        lines += ["", "**Printed in the page-1 margin by the class style (taken from the PDF):** " + " ".join(v)]
    if tb.get("thanks"):
        lines += ["", "**Title-block footnotes:**", ""] + [f"- {t}" for t in tb["thanks"]]
    return "\n".join(lines)
