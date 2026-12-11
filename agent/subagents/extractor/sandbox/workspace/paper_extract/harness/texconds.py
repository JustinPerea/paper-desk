"""TeX conditionals in a paper's own files, decided by TeX (TeX route).

The TeX route reads the source as text, so it sees both branches of `\\ifpreprint ... \\else ... \\fi`. build_tex.py
compiles a marked copy of the build (the probe): next to each conditional on a flag (`\\ifX` with `\\newif\\ifX`, or a
package's flag such as `\\ifpdf`), on `\\ifdefined\\name`, or a constant `\\iftrue`/`\\iffalse`, it puts macro calls
that write into the log the value TeX sees there and TeX's conditional nesting level (e-TeX's \\currentiflevel). The
values go into build/conditionals.json, and prepare_tex.py keeps the branch TeX took.

A marker is a macro call (`\\PDCONDflag{7}{ifX}`), not the test itself: when TeX skips an untaken branch it counts
every token that means a conditional, and a marker holding `\\ifx...\\iftrue` would unbalance the paper's own
`\\if...\\fi`. The markers are \\protected macros, so in a moving argument (a caption, a section title) they are
written to the .aux as they are and run only where the text is typeset.

A conditional at the top level, or in a text argument (a caption, a footnote), gets a marker before it, one at the
start of each branch and one after its \\fi. The levels they report check that TeX paired the test with the same
\\else and \\fi as the scan: the branch markers sit one level deeper than the markers around the conditional. A
conditional in an alignment (a table cell next to `\\hline`), in an optional argument, or in an argument that is not
text (a length, a color, a URL) gets value markers before and after the outermost enclosing construct instead, both
at brace depth 0, and the two must agree. Those markers cannot see a change made inside the construct and undone when
its group ends (a macro that sets the flag locally in a table cell), so such a conditional is decided only when the
paper declares the flag itself and nothing in its sources could change it out of the scan's sight: no setter or
definition inside a macro's body or a hook, and no \\csname or \\setboolean naming it.

Undecidable (left as it is): a marker TeX never ran, markers that disagree, levels that do not match, a name that is
not a true/false flag, a conditional inside a definition's body or a hook (it is evaluated where that is used), one
after a prefix such as \\unless or \\expandafter, a flag set or a name defined between a moved marker and the
conditional, and a primitive test (`\\ifx`, `\\ifnum`, ...).

Offsets are positions in the file's bytes read as latin-1, so every byte is one character whatever the file's
encoding. The scan is linear in the text: every look ahead or back is bounded.
"""
import hashlib
import re

PRIMITIVE_IFS = frozenset(
    "if ifcat ifnum ifdim ifodd ifvmode ifhmode ifmmode ifinner ifvoid ifhbox ifvbox ifx ifeof ifcase ifcsname "
    "iffontchar ifincsname ifpdfprimitive ifprimitive ifabsnum ifabsdim ifpdfabsnum ifpdfabsdim".split())
CONSTANTS = {"iftrue": "T", "iffalse": "F"}
# commands whose brace arguments are code run later (a definition's body, a hook): a conditional there is decided
# where it runs, not where it is written
DEFINERS = frozenset(
    "def gdef edef xdef newcommand renewcommand providecommand DeclareRobustCommand newenvironment renewenvironment "
    "NewDocumentCommand RenewDocumentCommand ProvideDocumentCommand DeclareDocumentCommand NewDocumentEnvironment "
    "RenewDocumentEnvironment ProvideDocumentEnvironment DeclareDocumentEnvironment NewExpandableDocumentCommand "
    "newrobustcmd renewrobustcmd providerobustcmd AtBeginDocument AtEndDocument AtEndPreamble AtBeginEnvironment "
    "AtEndEnvironment BeforeBeginEnvironment AfterEndEnvironment AtBeginDvi AtBeginShipout AddToHook AddToHookNext "
    "appto preto gappto gpreto eappto epreto xappto xpreto apptocmd pretocmd patchcmd xpatchcmd xapptocmd xpretocmd "
    "g@addto@macro addto DeclareOption ExecuteOptions newtheoremstyle".split())
ALIGN_ENVS = frozenset(
    "tabular tabular* tabularx tabulary longtable longtable* array align align* alignat alignat* flalign flalign* "
    "eqnarray eqnarray* gather gather* multline multline* split matrix pmatrix bmatrix Bmatrix vmatrix Vmatrix "
    "smallmatrix cases dcases tblr longtblr talltblr NiceTabular NiceTabular* NiceArray xltabular supertabular "
    "mpsupertabular tabu longtabu".split())
VERBATIM_ENVS = frozenset(
    "verbatim verbatim* Verbatim Verbatim* BVerbatim LVerbatim lstlisting minted comment spverbatim tcblisting "
    "filecontents filecontents*".split())
# words that start with "if" but are macros with braced arguments, never TeX conditionals
NOT_CONDITIONALS = frozenset("iff ifthenelse ifthen".split())
# a command right before a conditional that takes it as a token rather than letting it run where it stands
PREFIXES = frozenset(
    "unless expandafter noexpand string meaning show showthe protect futurelet afterassignment aftergroup".split())
# commands whose brace arguments are typeset text, where a marker can sit right at the conditional
TEXT_ARGS = frozenset(
    "caption section subsection subsubsection paragraph subparagraph chapter part textbf textit emph textsc texttt "
    "textrm textsf textup textsl textmd textnormal underline footnote footnotetext thanks title author date mbox fbox "
    "text uline".split())
DEFINING_COMMANDS = frozenset(
    "newcommand renewcommand providecommand DeclareRobustCommand NewDocumentCommand RenewDocumentCommand "
    "ProvideDocumentCommand DeclareDocumentCommand NewExpandableDocumentCommand newrobustcmd renewrobustcmd "
    "providerobustcmd".split())
# a [ after these is a math delimiter, not an optional argument
MATH_DELIMS = frozenset(
    "left right middle big Big bigg Bigg bigl Bigl biggl Biggl bigr Bigr biggr Biggr bigm Bigm biggm Biggm".split())
SPACE = " \t\r"
MAX_ARGS = 12        # arguments looked at after a construct's last group
MAX_DEPTH = 100      # conditionals nested deeper than this leave the file unresolved
ENV_RE = re.compile(r"[ \t]*\{([^{}\n]*)\}")
DEFINED_RE = re.compile(r"\*?\s*\{?\s*\\([A-Za-z@]+)")
CW_RE = re.compile(r"(\\global\s*)?\\([A-Za-z@]+)([ \t]*(?:\n(?![ \t]*\n)[ \t]*)?)")
MARK_RE = re.compile(r"^PDCOND([0-9a-f]+):(\d+):([TFUOB]):(\d+)$", re.M)


def marker_definitions(nonce):
    """The marker macros. \\PDCONDdef and \\PDCONDflag take the nesting level before their own test opens."""
    out = "\\immediate\\write-1{PDCOND" + nonce + ":#1:#2:\\PDCONDlvl}"
    br = "\\immediate\\write-1{PDCOND" + nonce + ":#1:B:\\the\\currentiflevel}"
    return (
        "\\protected\\def\\PDCONDout#1#2{" + out + "}%\n"
        "\\protected\\def\\PDCONDbr#1{" + br + "}%\n"
        "\\protected\\def\\PDCONDdef#1#2{\\edef\\PDCONDlvl{\\the\\currentiflevel}"
        "\\ifcsname #2\\endcsname\\PDCONDout{#1}{T}\\else\\PDCONDout{#1}{F}\\fi}%\n"
        "\\protected\\def\\PDCONDflag#1#2{\\edef\\PDCONDlvl{\\the\\currentiflevel}"
        "\\ifcsname #2\\endcsname\\PDCONDflagB{#1}{#2}\\else\\PDCONDout{#1}{U}\\fi}%\n"
        "\\def\\PDCONDflagB#1#2{\\begingroup\\expandafter\\let\\expandafter\\PDCONDv\\csname #2\\endcsname"
        "\\PDCONDflagC{#1}\\endgroup}%\n"
        "\\def\\PDCONDflagC#1{\\ifx\\PDCONDv\\iftrue\\PDCONDout{#1}{T}\\else\\PDCONDflagD{#1}\\fi}%\n"
        "\\def\\PDCONDflagD#1{\\ifx\\PDCONDv\\iffalse\\PDCONDout{#1}{F}\\else\\PDCONDout{#1}{O}\\fi}%\n")


def read(path):
    """A file as latin-1 text: one character per byte."""
    return path.read_bytes().decode("latin-1")


def sha256(text):
    return hashlib.sha256(text.encode("latin-1")).hexdigest()


def newifs(texts):
    """The flags a paper declares itself: `\\newif\\ifX` gives "ifX"."""
    return sorted({m.group(1) for t in texts for m in re.finditer(r"\\newif\s*\\(if[A-Za-z@]+)", t)})


def _is_letter(ch):
    return ch.isascii() and ch.isalpha() or ch == "@"


def _escaped(t, i):
    """True when the character at i is escaped by an odd run of backslashes before it."""
    n = 0
    while i - 1 - n >= 0 and t[i - 1 - n] == "\\":
        n += 1
    return n % 2 == 1


def _skip_cw_spaces(t, j):
    """Where TeX's next token starts after a control word ending at j: spaces and one line end are skipped, but an
    empty line (a paragraph break) is kept."""
    n = len(t)
    while j < n and t[j] in SPACE:
        j += 1
    if j < n and t[j] == "\n":
        k = j + 1
        while k < n and t[k] in SPACE:
            k += 1
        return j if k < n and t[k] == "\n" else k
    return j


def _cs_at(t, i):
    """(name, end) of the control sequence starting at the backslash at i: letters and @ make a control word,
    anything else is a one-character control symbol."""
    j = i + 1
    while j < len(t) and _is_letter(t[j]):
        j += 1
    if j == i + 1:
        return t[i + 1:i + 2], min(i + 2, len(t))
    return t[i + 1:j], j


def _token_end(t, j):
    """(end, name) of one token starting at j, spaces before it skipped: name is set for a control sequence."""
    while j < len(t) and t[j] in SPACE + "\n":
        j += 1
    if j >= len(t):
        return j, None
    if t[j] == "\\":
        name, e = _cs_at(t, j)
        return e, name
    return j + 1, None


def _back(t, k):
    """Position after the last token before k: spaces and one line end skipped backwards."""
    while k > 0 and t[k - 1] in SPACE:
        k -= 1
    if k > 0 and t[k - 1] == "\n" and not (k > 1 and t[k - 2] == "\n"):
        k -= 1
        while k > 0 and t[k - 1] in SPACE:
            k -= 1
    return k


def _cw_ending(t, k):
    """(start, name) of the control word ending at k, or None."""
    m = k
    while m > 0 and _is_letter(t[m - 1]):
        m -= 1
    if m < k and m > 0 and t[m - 1] == "\\" and not _escaped(t, m - 1):
        return m - 1, t[m:k]
    return None


def _owner(t, pos, opens_of, bracket_opens):
    """(start, is_definition) of the construct that owns the argument opening at pos: walk back over the arguments
    before it ([..], {..}, #1, *) to the command they belong to. An argument with no command before it owns itself."""
    j, start = pos, pos
    for _ in range(12):
        k = _back(t, j)
        if k == 0:
            return start, False
        c = t[k - 1]
        if c == "}" and (k - 1) in opens_of:
            j = start = opens_of[k - 1]
            continue
        if c == "]" and (k - 1) in bracket_opens:
            j = start = bracket_opens[k - 1]
            continue
        if c == "*":
            j = start = k - 1
            continue
        if c.isdigit() and k > 1 and t[k - 2] == "#":
            j = start = k - 2
            continue
        cw = _cw_ending(t, k)
        if cw is None:
            return start, False
        s, name = cw
        if name in DEFINERS:
            return s, True
        # \def\foo{...}: \foo is the name being defined when a definer comes right before it
        before = _cw_ending(t, _back(t, s))
        if before and before[1] in DEFINERS | {"let", "global"}:
            return before[0], True
        return s, False
    return start, False


def _opens_argument(t, i):
    """True when the [ at i opens an optional argument: it follows a command (not a math delimiter), a *, or another
    argument."""
    k = _back(t, i)
    if k == 0:
        return False
    c = t[k - 1]
    if c in "*}]":
        return True
    cw = _cw_ending(t, k)
    return bool(cw) and cw[1] not in MATH_DELIMS


def _args_end(t, j, close_of):
    """After an argument that closes at j-1: the end of the arguments that follow it ({..} or [..] right after, as the
    scan matched them), so a marker placed there does not split a command from its arguments. None after MAX_ARGS
    of them."""
    n = len(t)
    for _ in range(MAX_ARGS):
        k = j
        while k < n and t[k] in SPACE:
            k += 1
        if k < n and k in close_of:
            j = close_of[k] + 1
            continue
        return j
    return None


def scan(t, flags=()):
    """The conditionals in text t, in order of their start: dicts with start, test_end, else_pos, else_end, fi_pos,
    end (after \\fi and the spaces TeX skips), kind ("def": \\ifdefined\\name; "flag": a \\newif-style flag;
    "const": \\iftrue or \\iffalse; "primitive"), name (the defined name, or the flag's "ifX"), parent (index or
    None), in_def, prefixed, moved (the markers go around an enclosing construct), outer (start, end) of that
    construct, and broken (no matching \\fi). Also returns the settings: (position, name) for every \\Xtrue, \\Xfalse
    and every name a definition sets."""
    flags = set(flags)
    n = len(t)
    conds, open_conds, ctx, settings = [], [], [], []

    def push(entry):
        # running counts down the stack, so "inside a definition" and "inside a construct" cost O(1)
        top = ctx[-1] if ctx else {"defs": 0, "hidden": 0}
        entry["defs"] = top["defs"] + bool(entry["def"])
        entry["hidden"] = top["hidden"] + (entry["kind"] != "brace" or not entry["text"])
        ctx.append(entry)

    opens_of, bracket_opens = {}, {}     # closing brace/bracket position -> its opening
    brace_stack = []
    i = 0
    while i < n:
        c = t[i]
        if c == "%" and not _escaped(t, i):
            e = t.find("\n", i)
            i = n if e < 0 else e + 1
            continue
        if c == "\n":
            j = i + 1
            while j < n and t[j] in SPACE:
                j += 1
            if j < n and t[j] == "\n":
                # an optional argument does not run past a paragraph break: an unclosed [ (an interval, "[0, 1)")
                # was not one
                while ctx and ctx[-1]["kind"] == "bracket":
                    ctx.pop()
            i += 1
            continue
        if c == "{" and not _escaped(t, i):
            start, is_def = _owner(t, i, opens_of, bracket_opens)
            brace_stack.append(i)
            owner = _cs_at(t, start)[0] if t[start] == "\\" else None
            push({"kind": "brace", "start": start, "def": is_def, "close": None,
                  "text": start == i or owner in TEXT_ARGS})
            i += 1
            continue
        if c == "}" and not _escaped(t, i):
            if brace_stack:
                opens_of[i] = brace_stack.pop()
            while ctx and ctx[-1]["kind"] == "bracket":
                ctx.pop()
            if ctx and ctx[-1]["kind"] == "brace":
                ctx.pop()["close"] = i
            i += 1
            continue
        if c == "[" and _opens_argument(t, i):
            start, is_def = _owner(t, i, opens_of, bracket_opens)
            push({"kind": "bracket", "start": start, "def": is_def, "close": None, "text": False, "open": i})
            i += 1
            continue
        if c == "]":
            if ctx and ctx[-1]["kind"] == "bracket":
                b = ctx.pop()
                bracket_opens[i] = b["open"]
                b["close"] = i
            i += 1
            continue
        if c != "\\":
            i += 1
            continue
        name, e = _cs_at(t, i)
        if name == "verb":
            d = e + (1 if e < n and t[e] == "*" else 0)
            if d < n:
                nl = t.find("\n", d + 1)
                close = t.find(t[d], d + 1, n if nl < 0 else nl)
                i = close + 1 if close >= 0 else d + 1
            else:
                i = n
            continue
        if name in ("begin", "end"):
            m = ENV_RE.match(t, e)
            env = m.group(1).strip() if m else ""
            after = m.end() if m else e
            if name == "begin" and env in VERBATIM_ENVS:
                close = t.find("\\end{" + env + "}", after)
                i = n if close < 0 else close + len(env) + 6
                continue
            if env in ALIGN_ENVS:
                if name == "begin":
                    push({"kind": "env", "env": env, "start": i, "def": False, "end": None, "text": False})
                else:
                    for k in range(len(ctx) - 1, max(-1, len(ctx) - 1 - MAX_ARGS), -1):
                        if ctx[k]["kind"] == "env" and ctx[k]["env"] == env:
                            ctx[k]["end"] = after
                            del ctx[k:]
                            break
            i = after
            continue
        in_def = bool(ctx) and ctx[-1]["defs"] > 0
        if name == "newif":
            j, nm = _token_end(t, e)
            if nm:
                base = nm[2:] if nm.startswith("if") else nm
                settings += [(i, nm, in_def), (i, base + "true", in_def), (i, base + "false", in_def)]
            i = j
            continue
        if name == "let":
            j, nm = _token_end(t, e)
            if nm:
                settings.append((i, nm, in_def))
            while j < n and t[j] in SPACE:
                j += 1
            if j < n and t[j] == "=":
                j += 1
            i, _ = _token_end(t, j)
            continue
        if name in ("def", "gdef", "edef", "xdef"):
            _, nm = _token_end(t, e)
            if nm:
                settings.append((i, nm, in_def))
            i = e
            continue
        if name in DEFINING_COMMANDS:
            m = DEFINED_RE.match(t, e)
            if m:
                settings.append((i, m.group(1), in_def))
            i = e
            continue
        if name.endswith("true") or name.endswith("false"):
            settings.append((i, name, in_def))
        if name in ("else", "or", "fi"):
            if name == "else" and open_conds and conds[open_conds[-1]]["else_pos"] is None:
                cd = conds[open_conds[-1]]
                cd["else_pos"], cd["else_end"] = i, _skip_cw_spaces(t, e)
            elif name == "fi" and open_conds:
                cd = conds[open_conds.pop()]
                cd["fi_pos"], cd["end"] = i, _skip_cw_spaces(t, e)
            i = e
            continue
        if not name.startswith("if") or name in NOT_CONDITIONALS:
            i = e
            continue
        cname, test_end = name, _skip_cw_spaces(t, e)
        if name == "ifdefined":
            j, operand = _token_end(t, e)
            if operand and re.fullmatch(r"[A-Za-z@]+", operand):
                kind, cname, test_end = "def", operand, _skip_cw_spaces(t, j)
            else:
                kind, test_end = "primitive", j
        elif name in CONSTANTS:
            kind = "const"
        elif name in ("ifx", "if", "ifcat"):
            j, _ = _token_end(t, e)
            test_end, _ = _token_end(t, j)
            kind = "primitive"
        elif name in ("ifcsname", "ifincsname"):
            k = t.find("\\endcsname", e, e + 4096)
            test_end, kind = (k + 10 if k >= 0 else e), "primitive"
        elif name in PRIMITIVE_IFS:
            kind, test_end = "primitive", e
        elif name in flags:
            kind = "flag"
        elif test_end < n and t[test_end] == "{":   # \ifstrequal{a}{b}{..}{..} and other macros with braced arguments
            i = e
            continue
        else:
            kind = "flag"
        before = _cw_ending(t, _back(t, i))
        moved = bool(ctx) and ctx[-1]["hidden"] > 0
        conds.append({"start": i, "test_end": test_end, "else_pos": None, "else_end": None, "fi_pos": None,
                      "end": None, "kind": kind, "name": cname, "parent": open_conds[-1] if open_conds else None,
                      "depth": len(open_conds), "in_def": in_def,
                      "prefixed": bool(before) and before[1] in PREFIXES, "moved": moved,
                      "_outer": ctx[0] if moved else None})
        open_conds.append(len(conds) - 1)
        i = test_end
    close_of = {o: c for c, o in opens_of.items()}
    close_of.update({o: c for c, o in bracket_opens.items()})
    for cd in conds:
        outer = cd.pop("_outer")
        cd["broken"] = cd["fi_pos"] is None
        if outer and outer["kind"] != "env" and "end" not in outer:
            outer["end"] = None if outer["close"] is None else _args_end(t, outer["close"] + 1, close_of)
        cd["outer"] = (outer["start"], outer["end"]) if outer else None
    return conds, settings


def unmarked(cd):
    """Why a conditional gets no marker, or None."""
    if cd["kind"] == "primitive":
        return f"\\{cd['name']} is a TeX primitive test"
    if cd["in_def"]:
        return "it is inside a definition or a hook and runs where that is used"
    if cd["prefixed"]:
        return "a command before it (such as \\unless or \\expandafter) takes it as a token"
    if cd["broken"]:
        return "it has no matching \\fi"
    if cd["moved"] and (cd["outer"] is None or cd["outer"][1] is None):
        return "the construct around it does not close"
    return None


def _names(cd):
    """The names that change what a conditional tests: a flag's \\ifX, \\Xtrue and \\Xfalse, or the defined name."""
    if cd["kind"] == "flag":
        base = cd["name"][2:]
        return {cd["name"], base + "true", base + "false"}
    return {cd["name"]}


def set_between(cd, settings, a, b):
    """True when something between a and b sets the flag or defines the name the conditional tests."""
    names = _names(cd)
    return any(a <= p < b and nm in names for p, nm, _ in settings)


class Guard:
    """What the paper's own sources (every .tex, .sty, .cls and .bbl it ships) could do out of sight of a moved
    marker: the flags they declare, the names set or defined inside a macro's body or a hook, and the names they
    spell out as letters (in a \\csname, \\@namedef or \\setboolean)."""

    def __init__(self, texts, flags):
        self.texts, self.flags, self.in_defs, self._spelled = list(texts), set(flags), set(), {}
        for t in self.texts:
            self.in_defs |= {nm for _, nm, d in scan(t, flags)[1] if d}

    def spelled(self, name):
        if name not in self._spelled:
            pat = re.compile(r"(?<![\\A-Za-z@])" + re.escape(name) + r"(?![A-Za-z@])")
            self._spelled[name] = any(pat.search(t) for t in self.texts)
        return self._spelled[name]

    def hidden(self, cd):
        """Why a moved conditional's markers could miss a change made inside its construct, or None."""
        if cd["kind"] == "flag" and cd["name"] not in self.flags:
            return "inside a table or an argument, a flag the paper does not declare itself is not decided"
        names = _names(cd)
        if names & self.in_defs:
            return "a macro in the paper sets the flag or defines the name, which markers around a table cannot see"
        if any(self.spelled(nm) for nm in names) or (cd["kind"] == "flag" and self.spelled(cd["name"][2:])):
            return "the paper spells the name out (a \\csname or \\setboolean), which markers around a table cannot see"
        return None


def _why_not(cd, settings, guard):
    why = unmarked(cd)
    if why is None and cd["moved"] and cd["kind"] != "const":
        if set_between(cd, settings, cd["outer"][0], cd["start"]):
            why = "something between its marker and the test sets the flag or defines the name"
        else:
            why = guard.hidden(cd)
    return why


def markers(t, conds, settings, first_idx, guard):
    """(marked text, {idx: (cond index, role)}). A conditional where it stands: a value marker before it ("at"), a
    branch marker at the start of each branch ("then", "else") and one after its \\fi ("end"). One inside a construct:
    value markers before and after that construct ("before", "after"). For \\iftrue and \\iffalse the value markers
    report only the level."""
    inserts, roles, idx = [], {}, first_idx
    for k, cd in enumerate(conds):
        if _why_not(cd, settings, guard):
            continue
        if cd["kind"] == "const":
            value = lambda i: f"\\PDCONDbr{{{i}}}"
        else:
            call = "\\PDCONDdef" if cd["kind"] == "def" else "\\PDCONDflag"
            value = lambda i, call=call: f"{call}{{{i}}}{{{cd['name']}}}"
        if cd["moved"]:
            places = [(cd["outer"][0], "before"), (cd["outer"][1], "after")]
        else:
            places = [(cd["start"], "at"), (cd["test_end"], "then")]
            places += [(cd["else_end"], "else")] if cd["else_pos"] is not None else []
            places.append((cd["end"], "end"))
        for pos, role in places:
            inserts.append((pos, value(idx) if role in ("at", "before", "after") else f"\\PDCONDbr{{{idx}}}"))
            roles[idx] = (k, role)
            idx += 1
    out, last = [], 0
    for pos, s in sorted(inserts, key=lambda x: x[0]):
        out += [t[last:pos], s]
        last = pos
    out.append(t[last:])
    return "".join(out), roles


def add_definitions(t, nonce):
    """The marker macros at the top of the main file, after a first-line format request (%&...) if there is one."""
    defs = marker_definitions(nonce)
    if t.startswith("%&"):
        e = t.find("\n")
        e = len(t) if e < 0 else e + 1
        return t[:e] + defs + t[e:]
    return defs + t


def parse_log(log_text, nonce):
    """{idx: [(value, level)]} from the probe's log."""
    vals = {}
    for m in MARK_RE.finditer(log_text):
        if m.group(1) == nonce:
            vals.setdefault(int(m.group(2)), []).append((m.group(3), int(m.group(4))))
    return vals


def _verdict(cd, got):
    """(value, why) for one marked conditional from what its markers reported: {role: [(value, level)]}."""
    if cd["moved"]:
        before, after = got.get("before", []), got.get("after", [])
        if not before or len(before) != len(after):
            return None, "TeX did not run the markers around its construct as often as each other"
        vals = {v for v, _ in before + after}
        if {lv for _, lv in before} != {lv for _, lv in after} or len({lv for _, lv in before}) != 1:
            return None, "the levels around its construct do not match"
    else:
        at, end = got.get("at", []), got.get("end", [])
        then, els = got.get("then", []), got.get("else", [])
        if not at:
            return None, "TeX never reached it (an untaken branch, or the probe stopped before it)"
        levels = {lv for _, lv in at}
        if len(levels) != 1 or len(end) != len(at) or {lv for _, lv in end} != levels:
            return None, "TeX did not close it where the scan found its \\fi"
        lv = levels.pop()
        if any(blv != lv + 1 for _, blv in then + els):
            return None, "TeX did not pair it with the \\else the scan found"
        vals = {v for v, _ in at}
        if cd["kind"] == "const":
            vals = {CONSTANTS[cd["name"]]}
        if len(vals) == 1 and vals <= {"T", "F"}:
            expect = (len(at), 0) if vals == {"T"} else (0, len(at) if cd["else_pos"] is not None else 0)
            if (len(then), len(els)) != expect:
                return None, "TeX took another branch than its value gives"
    if cd["kind"] == "const":
        return CONSTANTS[cd["name"]], None
    if len(vals) > 1:
        return None, "its markers disagree (" + ", ".join(sorted(vals)) + ")"
    v = vals.pop()
    if v == "U":
        return None, f"\\{cd['name']} is not defined there"
    if v == "O":
        return None, f"\\{cd['name']} is not a true/false flag"
    return v, None


def decide(conds, settings, roles, log_values, guard, probe_failed=None):
    """One entry per conditional: start, end, kind, name, value ("T"/"F" or None) and why (None when decided).
    log_values: parse_log's result. probe_failed: why no marker can be trusted, when the probe did not run cleanly."""
    seen = {}
    for idx, (k, role) in roles.items():
        seen.setdefault(k, {})[role] = log_values.get(idx, [])
    out = []
    for k, cd in enumerate(conds):
        value, why = None, _why_not(cd, settings, guard)
        if why is None:
            value, why = (None, probe_failed) if probe_failed else _verdict(cd, seen.get(k, {}))
        out.append({"start": cd["start"], "end": cd["end"], "kind": cd["kind"], "name": cd["name"],
                    "value": value, "why": why})
    return out


def _join(parts):
    """Concatenate pieces of TeX, with a space where a piece ending in a control word meets a letter (`\\hline` then
    `cell` would read as `\\hlinecell`). TeX skips a space after a control word, so the space changes nothing else."""
    out, prev = [], ""
    for p in parts:
        if not p:
            continue
        if prev and _is_letter(p[0]) and _cw_ending(prev, len(prev)):
            out.append(" ")
        out.append(p)
        prev = p
    return "".join(out)


def drop_setters(t, flags):
    """t without the setters (\\Xtrue, \\Xfalse, a \\global before them) of the given flags: they print nothing,
    and pandoc, which never reads the package that declares a flag, would skip them as unknown. The spaces and the one
    line end TeX skips after them go too."""
    bases = {f[2:] for f in flags if f.startswith("if") and len(f) > 2}
    if not bases:
        return t

    def one(m):
        w = m.group(2)
        base = w[:-4] if w.endswith("true") else w[:-5] if w.endswith("false") else None
        if base in bases and not _escaped(t, m.start(2) - 1):
            return ""
        return m.group(0)

    return CW_RE.sub(one, t)


def resolve(t, flags, decided):
    """t with every decided conditional replaced by the branch TeX took. decided: the entries decide() wrote for this
    file. Returns (text, [(start, name, why)] for the conditionals left in it, primitive tests and definitions'
    bodies included)."""
    conds, _ = scan(t, flags)
    if any(cd["depth"] > MAX_DEPTH for cd in conds):
        return t, [(cd["start"], cd["name"], f"conditionals nested more than {MAX_DEPTH} deep") for cd in conds]
    by_start = {d["start"]: d for d in decided if isinstance(d, dict)}
    kids = {}
    for k, cd in enumerate(conds):
        kids.setdefault(cd["parent"], []).append(k)
    left = []

    def render(a, b, parent):
        out, pos = [], a
        for k in kids.get(parent, []):
            cd = conds[k]
            if cd["start"] < a or cd["start"] >= b:
                continue
            d = by_start.get(cd["start"])
            out.append(t[pos:cd["start"]])
            if cd["broken"]:
                left.append((cd["start"], cd["name"], "it has no matching \\fi"))
                out.append(t[cd["start"]:b])
                return _join(out)
            if d and d.get("value") in ("T", "F") and d.get("end") == cd["end"] and d.get("name") == cd["name"]:
                if d["value"] == "T":
                    lo, hi = cd["test_end"], cd["else_pos"] if cd["else_pos"] is not None else cd["fi_pos"]
                elif cd["else_pos"] is not None:
                    lo, hi = cd["else_end"], cd["fi_pos"]
                else:
                    lo = hi = cd["fi_pos"]
                out.append(render(lo, hi, k))
            else:
                left.append((cd["start"], cd["name"], (d or {}).get("why") or "the probe has no value for it"))
                # the test, then its branches with their own conditionals resolved, \else and \fi kept
                out.append(t[cd["start"]:cd["test_end"]] + render(cd["test_end"], cd["end"], k))
            pos = cd["end"]
        out.append(t[pos:b])
        return _join(out)

    return render(0, len(t), None), left
