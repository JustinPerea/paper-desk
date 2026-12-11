"""Paper text written into Markdown so that a CommonMark + GFM viewer shows the text the paper prints.

escape(text, line_start=False, before=None) returns Markdown for text, a string the paper prints. Placed where a
writer puts paper text, the result makes no HTML, no character reference the paper did not print and, at the start
of a line, no block of its own; a viewer shows the printed characters. Emphasis, strikethrough and links stay out of
its scope: `*a*` still shows as emphasis.

Outside a code span the text itself makes:
- A `<` is never the start of a tag, comment, processing instruction, declaration, CDATA section or `<...>` autolink.
  Before ASCII punctuation it is written `<` with that character escaped (`<\\!`, `<\\?`, `<\\/`), so the output never
  holds `<!` or `<?`; before another `<` it is written as it is, and the next `<` follows these rules. In a run that may hold a literal autolink (below) it is written `<` with the next character
  made inert: an ASCII letter or digit as a numeric reference (`<&#98;`), whitespace and other characters as they
  are, and a `<` that ends the text as `&#60;`, so no character written after the text can make a tag of it.
  Anywhere else it is `\\<`.
- `&` before a reference-shaped run (`&name;`, `&#digits;`, `&#xhex;`) is `\\&`, so the reference shows as printed.
- Every backslash is doubled, so none escapes the character after it or makes a hard line break.
- `-->` is written `--\\>`.
- Backticks: a run that a later run of the same length closes, with no line between them that gets a block escape,
  is blank or starts with `<`, makes a code span as CommonMark pairs them, and the span is copied as written. Every other backtick is escaped. A run that
  starts in a run that may hold a literal autolink is always escaped, since the address may take it.

At the start of each line after a line ending, and of the first line with line_start (text that begins a line after
the writer's own prefix, such as `- ` or `> `):
- Leading spaces and tabs are dropped. A paragraph shows the line without them; four or more would start indented
  code.
- A character that would start a block is escaped: `#` (an ATX heading), `>`, a `-`, `+` or `*` list marker, the
  `.` or `)` after a list number, `|`, `[` (a link reference or footnote definition), a thematic break (`***`,
  `---`, `___`), a setext underline (`===`, `---`), and the first character of a table delimiter row
  (`---|---`, `:-`). Every character of a leading run of three or more backticks or tildes is escaped, so no part of
  it opens a code fence. A code span never pairs across a line that gets one of these escapes, as its content would
  show the backslash, nor across a line that starts with `<`, which may start an HTML block before any span is read
  and must get the `<` rules.
- Line endings stay where they are. A blank line (only spaces and tabs) ends a paragraph and a container's text, and
  so does a line ending first in text that starts a line: a writer gives neither, and puts one line in a heading or a
  table cell.

Text that does not start a line may be a heading's (`## ` before it): a run of `#` that ends its first line after a
blank, or at its start after a blank, has its first `#` escaped, as a heading would drop it as a closing sequence.

A run that may hold a literal autolink is the text since the last ASCII whitespace character (space, tab, line feed,
carriage return, form feed, vertical tab) that holds `://`, `www.`, `mailto:` or `xmpp:` in any case. ASCII whitespace
is where both micromark's GFM autolink (which also stops at other Unicode spaces) and prose_rules' address runs
(_RUN, which does not) stop, so the run contains each of them. A run counts from the start of the text with
line_start; otherwise it continues before (the text a writer has already put on the line), and with before None the
text is taken to continue a run that may hold an autolink.

Rendering limits:
- Inside a literal autolink a viewer shows the address as written, so an escape this function writes there shows:
  a backslash appears doubled, and a reference-shaped run or a backtick shows with a backslash before it. A
  reference-shaped run that ends an address (`http://x.org/&amp;` followed by a space) is left out of the link by
  GFM and shows decoded, written either way.
- The numeric reference after a `<` appears only in a run that may hold an autolink, and splits the word there for a
  tool that reads the Markdown as written (validate.py's strip_md decodes no references).

The figure step's paper text (agent/lib/figure-output.ts, esc) is escaped more widely: there every ASCII punctuation
character a Markdown construct uses is escaped, lines are joined into one, and an address's colon is escaped
(`https\\://`), so no address in a figure's text is a link. Here lines stay lines, emphasis stays out of scope, and an
address the paper prints stays a link.
"""

import re

_BLANK = " \t"
_SPACE = " \t\n\r\f\v"
_PUNCT = frozenset("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~")
_MARKER = re.compile(r"(?i)://|www\.|mailto:|xmpp:")
_TAIL = 6  # one less than the longest marker, mailto:, so a marker split across two writes is still found
_REF = re.compile(r"&(?:#[0-9]{1,7}|#[xX][0-9A-Fa-f]{1,6}|[A-Za-z][A-Za-z0-9]*);")
_LINE_END = re.compile(r"\r\n|\r|\n")
_TICKS = re.compile(r"`+")

# block starts, read on a line's text after its leading blanks (CommonMark 0.31 and GFM's tables)
_FENCE = re.compile(r"`{3,}|~{3,}")
_ORDERED = re.compile(r"[0-9]{1,9}(?=[.)](?:[ \t]|$))")
_ATX = re.compile(r"#{1,6}(?=[ \t]|$)")
_BULLET = re.compile(r"[-+*](?=[ \t]|$)")
_BREAK = re.compile(r"(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$")
_SETEXT = re.compile(r"(?:=+|-+)$")
_DELIMITER = re.compile(r"\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$")


def _block_escapes(s, q, e):
    """The positions in s to escape so that the line whose text (after leading blanks) is s[q:e] starts no block."""
    # the patterns read the line without its trailing blanks, so no two blank runs in a pattern meet at its end
    while e > q and s[e - 1] in _BLANK:
        e -= 1
    if q >= e:
        return []
    if s[q] in ">|[":
        return [q]
    if m := _FENCE.match(s, q, e):
        return list(range(q, m.end()))
    if m := _ORDERED.match(s, q, e):
        return [m.end()]
    if any(p.match(s, q, e) for p in (_ATX, _BULLET, _BREAK, _SETEXT, _DELIMITER)):
        return [q]
    return []


def _last_run(t):
    """The part of t after its last ASCII whitespace character."""
    return t[max(t.rfind(c) for c in _SPACE) + 1:]


def escape(text, line_start=False, before=None):
    """Markdown that a CommonMark + GFM viewer shows as text, the printed characters (module docstring)."""
    s, n = text, len(text)

    # each line start: where its text begins once its blanks are dropped, the escapes that keep it from starting a
    # block, and whether a code span may pair across it
    content, marks, barriers = {}, set(), []
    for p in ([0] if line_start else []) + [m.end() for m in _LINE_END.finditer(s)]:
        q = p
        while q < n and s[q] in _BLANK:
            q += 1
        end = _LINE_END.search(s, q)
        e = end.start() if end else n
        content[p] = q
        found = _block_escapes(s, q, e)
        marks.update(found)
        # a line that may start a block bounds code spans: one that gets an escape, a blank line, and one that starts
        # with < (an HTML block start interrupts a paragraph, and in a code span the < would be copied as written)
        if found or q == e or s[q] == "<":
            barriers.append(q)

    # text that does not start a line may be a heading's: a run of # that ends its first line after a blank (or the
    # text's start, after a blank or nothing known) would be read as the heading's closing sequence and dropped
    if not line_start:
        end = _LINE_END.search(s)
        e = end.start() if end else n
        while e and s[e - 1] in _BLANK:
            e -= 1
        r = e
        while r and s[r - 1] == "#":
            r -= 1
        if r < e and (s[r - 1] in _BLANK if r else before is None or not before or before[-1] in _SPACE):
            marks.add(r)

    # the backtick runs that may close a code span, by length, each list in order
    closers = {}
    for m in _TICKS.finditer(s):
        if m.start() not in marks:
            closers.setdefault(len(m.group()), []).append(m.start())
    taken, barrier = {}, 0

    out = []
    if line_start:
        possible, tail = False, ""
    elif before is None:
        possible, tail = True, ""
    else:
        run = _last_run(before)
        possible, tail = bool(_MARKER.search(run)), run[-_TAIL:]

    def put(chunk):
        nonlocal possible, tail
        out.append(chunk)
        run = _last_run(chunk)
        if len(run) < len(chunk):
            possible, tail = bool(_MARKER.search(run)), run[-_TAIL:]
        else:
            joined = tail + chunk
            possible = possible or bool(_MARKER.search(joined))
            tail = joined[-_TAIL:]

    i = 0
    while i < n:
        if content.get(i, i) != i:
            i = content[i]
            continue
        c = s[i]
        if i in marks:
            put("\\" + c)
            i += 1
        elif c == "`":
            j = _TICKS.match(s, i).end()
            close = None
            if not possible:
                while barrier < len(barriers) and barriers[barrier] <= i:
                    barrier += 1
                limit = barriers[barrier] if barrier < len(barriers) else n
                runs, k = closers.get(j - i, []), taken.get(j - i, 0)
                while k < len(runs) and runs[k] <= i:
                    k += 1
                if k < len(runs) and runs[k] < limit:
                    close = runs[k] + j - i
                    k += 1
                taken[j - i] = k
            if close is None:
                put("\\`" * (j - i))
                i = j
            else:
                put(s[i:close])
                i = close
        elif c == "\\":
            put("\\\\")
            i += 1
        elif c == "&":
            put("\\&" if _REF.match(s, i) else "&")
            i += 1
        elif c == "-" and s.startswith("-->", i):
            put("--\\>")
            i += 3
        elif c == "<":
            nxt = s[i + 1] if i + 1 < n else ""
            if nxt == "<":
                put("<")
                i += 1
            elif nxt in _PUNCT and nxt not in ("", "`"):
                put("<\\" + nxt)
                i += 2
            elif not possible:
                put("\\<")
                i += 1
            elif nxt.isascii() and nxt.isalnum():
                put(f"<&#{ord(nxt)};")
                i += 2
            else:
                put("<" if nxt else "&#60;")
                i += 1
        else:
            put(c)
            i += 1
    return "".join(out)
