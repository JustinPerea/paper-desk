"""Convert LaTeX math (and small bits of LaTeX text) into readable Unicode plain text.

Designed for inline math and table cells. Output keeps `_`/`^` for sub/superscripts,
dropping braces when the argument is a single token, e.g. `y_v^(b)`, `y_{i,q}`.
"""
import re, unicodedata

SYMBOLS = {
    "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ε", "varepsilon": "ε",
    "zeta": "ζ", "eta": "η", "theta": "θ", "kappa": "κ", "lambda": "λ", "mu": "μ", "nu": "ν",
    "xi": "ξ", "pi": "π", "rho": "ρ", "sigma": "σ", "tau": "τ", "phi": "φ", "chi": "χ",
    "psi": "ψ", "omega": "ω", "Gamma": "Γ", "Delta": "Δ", "Theta": "Θ", "Lambda": "Λ",
    "Pi": "Π", "Sigma": "Σ", "Phi": "Φ", "Psi": "Ψ", "Omega": "Ω", "ell": "ℓ",
    "ldots": "…", "dots": "…", "cdots": "⋯", "cdot": "·", "times": "×", "in": "∈",
    "notin": "∉", "subseteq": "⊆", "subset": "⊂", "cup": "∪", "cap": "∩", "leq": "≤",
    "le": "≤", "geq": "≥", "ge": "≥", "neq": "≠", "approx": "≈", "sim": "~", "infty": "∞", "emptyset": "∅", "varnothing": "∅", "dag": "†", "dagger": "†", "ddag": "‡", "ddagger": "‡",
    "rightarrow": "→", "to": "→", "leftarrow": "←", "Rightarrow": "⇒", "mapsto": "↦",
    "sum": "Σ", "prod": "Π", "dagger": "†", "star": "⋆", "top": "⊤", "bullet": "•", "pm": "±",
    "log": "log", "exp": "exp", "max": "max", "min": "min", "arg": "arg", "lim": "lim",
    "quad": "   ", "qquad": "    ", ",": " ", ";": " ", ":": " ", "!": "", " ": " ",
    "{": "{", "}": "}", "%": "%", "_": "_", "&": "&", "#": "#", "$": "$",
    "left": "", "right": "", "bigl": "", "bigr": "", "Bigl": "", "Bigr": "", "big": "",
    "Big": "", "bigg": "", "Bigg": "", "biggl": "", "biggr": "", "Biggl": "", "Biggr": "",
    "nonumber": "", "displaystyle": "", "lbrace": "{", "rbrace": "}",
    "mid": "|", "vert": "|", "prime": "′", "partial": "∂", "nabla": "∇", "forall": "∀",
    "exists": "∃", "neg": "¬", "land": "∧", "lor": "∨", "propto": "∝",
    "succ": "≻", "prec": "≺", "succeq": "⪰", "preceq": "⪯",
    "langle": "⟨", "rangle": "⟩", "colon": ":", "|": "‖", "Vert": "‖", "lVert": "‖", "rVert": "‖",
    "lvert": "|", "rvert": "|",
    "ast": "∗", "circ": "∘", "odot": "⊙", "gg": "≫", "ll": "≪", "gtrsim": "≳", "lesssim": "≲", "simeq": "≃",
    "equiv": "≡", "implies": "⟹", "int": "∫", "iint": "∬", "oint": "∮", "ln": "ln", "hdots": "…",
    "vdots": "⋮", "ddots": "⋱", "iddots": "⋰", "adots": "⋰",
    "varphi": "φ", "vartheta": "ϑ", "varpi": "ϖ", "varrho": "ϱ", "varsigma": "ς", "varkappa": "ϰ",
    "iota": "ι", "upsilon": "υ", "omicron": "ο", "Xi": "Ξ", "Upsilon": "Υ",
    "lfloor": "⌊", "rfloor": "⌋", "lceil": "⌈", "rceil": "⌉",
    "uparrow": "↑", "downarrow": "↓", "Uparrow": "⇑", "Downarrow": "⇓", "updownarrow": "↕",
    "longrightarrow": "⟶", "longleftarrow": "⟵", "Longrightarrow": "⟹", "Longleftarrow": "⟸",
    "Leftarrow": "⇐", "leftrightarrow": "↔", "Leftrightarrow": "⇔", "longleftrightarrow": "⟷",
    "iff": "⟺", "hookrightarrow": "↪", "nearrow": "↗", "searrow": "↘", "rightleftharpoons": "⇌",
    "longmapsto": "⟼", "gets": "←",
    "setminus": "∖", "backslash": "\\", "wedge": "∧", "vee": "∨", "oplus": "⊕", "otimes": "⊗", "ominus": "⊖",
    "perp": "⊥", "bot": "⊥", "parallel": "∥", "angle": "∠", "hbar": "ℏ", "Re": "ℜ", "Im": "ℑ", "aleph": "ℵ",
    "supset": "⊃", "supseteq": "⊇", "subsetneq": "⊊", "ni": "∋", "cong": "≅", "ne": "≠", "leqslant": "⩽",
    "geqslant": "⩾", "lnot": "¬", "triangle": "△", "square": "□", "Box": "□", "diamond": "⋄", "bigcup": "⋃",
    "bigcap": "⋂", "bigoplus": "⨁", "bigotimes": "⨂", "coprod": "∐",
    "bigodot": "⨀", "biguplus": "⨄", "bigsqcup": "⨆", "bigwedge": "⋀", "bigvee": "⋁", "amalg": "⨿", "wp": "℘", "imath": "ı",
    "jmath": "ȷ", "flat": "♭", "sharp": "♯", "natural": "♮", "models": "⊨", "vdash": "⊢", "dashv": "⊣",
    "asymp": "≍", "doteq": "≐", "lessgtr": "≶", "nless": "≮", "ngtr": "≯", "nleq": "≰", "ngeq": "≱",
    "approxeq": "≊", "sqsubseteq": "⊑", "sqsupseteq": "⊒", "lhd": "⊲", "rhd": "⊳", "unlhd": "⊴", "unrhd": "⊵",
    "therefore": "∴", "because": "∵", "checkmark": "✓", "S": "§", "P": "¶", "copyright": "©", "pounds": "£",
    "textbackslash": "\\", "textasciitilde": "~", "textless": "<", "textgreater": ">", "textbar": "|",
}
FUNC_NAMES = {"log", "ln", "exp", "max", "min", "arg", "lim", "sin", "cos", "tan", "cot", "sec", "csc", "sinh",
              "cosh", "tanh", "coth", "arcsin", "arccos", "arctan", "det", "dim", "ker", "deg", "gcd", "inf", "sup",
              "Pr", "hom", "lg", "liminf", "limsup"}
SYMBOLS.update({f: f for f in FUNC_NAMES})
SYMBOLS.update({"liminf": "lim inf", "limsup": "lim sup"})
# Text commands that print one character: LaTeX's own maps from Unicode input to text commands (ts1enc.dfu, t1enc.dfu,
# omsenc.dfu and ot1enc.dfu in TeX Live's latex/base), read the other way. Where a map gives one command several code
# points, the command's own character is taken (the en and em dashes, the angle brackets). A test checks the table
# against those files where TeX is installed. The ASCII ones are not in them, and \textcompwordmark prints nothing.
TEXT_SYMBOLS = {"textacutedbl": "˝", "textasciiacute": "´", "textasciibreve": "˘", "textasciicaron": "ˇ",
    "textasciidieresis": "¨", "textasciimacron": "¯", "textasteriskcentered": "⁎", "textbaht": "฿",
    "textbardbl": "‖", "textbigcircle": "◯", "textblank": "␢", "textbrokenbar": "¦", "textbullet": "•",
    "textcelsius": "℃", "textcent": "¢", "textcircledP": "℗", "textcolonmonetary": "₡",
    "textcopyright": "©", "textcurrency": "¤", "textdagger": "†", "textdaggerdbl": "‡", "textdegree": "°",
    "textdiscount": "⁒", "textdiv": "÷", "textdong": "₫", "textdownarrow": "↓", "textemdash": "—", "textendash": "–",
    "textestimated": "℮", "texteuro": "€", "textexclamdown": "¡", "textflorin": "ƒ", "textfractionsolidus": "⁄",
    "textinterrobang": "‽", "textlangle": "⟨", "textleftarrow": "←", "textlira": "₤", "textlnot": "¬",
    "textmho": "℧", "textmu": "µ", "textmusicalnote": "♪", "textnaira": "₦", "textnumero": "№", "textohm": "Ω",
    "textonehalf": "½", "textonequarter": "¼", "textonesuperior": "¹", "textopenbullet": "◦", "textordfeminine": "ª",
    "textordmasculine": "º", "textparagraph": "¶", "textperiodcentered": "·", "textpertenthousand": "‱",
    "textperthousand": "‰", "textpeso": "₱", "textpm": "±", "textquestiondown": "¿", "textquotedblleft": "“",
    "textquotedblright": "”", "textquoteleft": "‘", "textquoteright": "’", "textrangle": "⟩", "textrecipe": "℞",
    "textreferencemark": "※", "textregistered": "®", "textrightarrow": "→", "textsection": "§",
    "textservicemark": "℠", "textsterling": "£", "textthreequarters": "¾", "textthreesuperior": "³",
    "texttimes": "×", "texttrademark": "™", "texttwosuperior": "²", "textuparrow": "↑", "textvisiblespace": "␣",
    "textwon": "₩", "textyen": "¥"}
TEXT_SYMBOLS.update({"textellipsis": "…", "textasciicircum": "^", "textasciigrave": "`", "textunderscore": "_",
                     "textbraceleft": "{", "textbraceright": "}", "textdollar": "$", "textquotesingle": "'",
                     "textquotedbl": '"', "textcompwordmark": ""})
SYMBOLS.update(TEXT_SYMBOLS)
SYMBOLS.update({"enspace": " ", "enskip": " ", "thinspace": " "})
FRAKTUR = {c: chr(0x1D504 + i) for i, c in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ")}
FRAKTUR.update({"C": "ℭ", "H": "ℌ", "I": "ℑ", "R": "ℜ", "Z": "ℨ"})
FRAKTUR.update({c: chr(0x1D51E + i) for i, c in enumerate("abcdefghijklmnopqrstuvwxyz")})
STRIKE = {"cancel", "bcancel", "xcancel", "sout", "cancelto"}
# Commands tex_to_text and cell_to_text had no rule for, each written into the text as its name: name -> {"count",
# "examples"}. Each TeX stage writes what it collected into work/tex_leaks.json (record_leaks).
LEAKS = {}


def _leak(name, s, i):
    e = LEAKS.setdefault(name, {"count": 0, "examples": []})
    e["count"] += 1
    if len(e["examples"]) < 3:
        e["examples"].append(re.sub(r"\s+", " ", s[max(0, i - 40):i + 40]))


def skipped_by_pandoc(log_file):
    """{name: {"count", "examples"}} for what pandoc's JSON log (--log) says it skipped: a command it does not know,
    with the arguments it consumed, or an environment's \\begin and \\end. The name is the command or environment."""
    import json, pathlib
    found = {}
    f = pathlib.Path(log_file)
    for e in json.loads(f.read_text()) if f.exists() else []:
        if e.get("type") != "SkippedContent":
            continue
        text = e.get("contents", "")
        m = re.match(r"\\(?:(begin|end)\{([^}]*)\}|([A-Za-z@]+|.))", text)
        name = (f"{m.group(1)}{{{m.group(2)}}}" if m.group(1) else m.group(3)) if m else text[:20]
        d = found.setdefault(name, {"count": 0, "examples": []})
        d["count"] += 1
        if len(d["examples"]) < 3:
            d["examples"].append(f"line {e.get('line')}: {text[:80]}")
    return found


def record_leaks(paper, stage, extra=None):
    """Writes this stage's leaks (LEAKS, plus extra: {name: {"count", "examples"}}) into <paper>/work/tex_leaks.json,
    keeping the other stages' entries, and clears LEAKS."""
    import json, pathlib
    f = pathlib.Path(paper) / "work/tex_leaks.json"
    data = json.loads(f.read_text()) if f.exists() else {}
    found = {k: dict(v) for k, v in LEAKS.items()}
    for k, v in (extra or {}).items():
        e = found.setdefault(k, {"count": 0, "examples": []})
        e["count"] += v["count"]
        e["examples"] = (e["examples"] + v["examples"])[:3]
    data[stage] = dict(sorted(found.items(), key=lambda kv: -kv[1]["count"]))
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(data, indent=1, ensure_ascii=False))
    LEAKS.clear()
STYLE_PASSTHRU = {"mathrm", "text", "textrm", "operatorname", "mathit", "textit", "mathsf",
                  "texttt", "textnormal", "mbox", "emph", "textsf", "boldsymbol", "bm", "textsc", "textup",
                  "hbox", "mathnormal", "textmd", "ensuremath"}
BOLD = {"mathbf", "textbf"}
SCRIPT = {c: s for c, s in zip("ABCDEFGHIJKLMNOPQRSTUVWXYZ",
          "𝒜ℬ𝒞𝒟ℰℱ𝒢ℋℐ𝒥𝒦ℒℳ𝒩𝒪𝒫𝒬ℛ𝒮𝒯𝒰𝒱𝒲𝒳𝒴𝒵")}
BB = {c: s for c, s in zip("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "𝔸𝔹ℂ𝔻𝔼𝔽𝔾ℍ𝕀𝕁𝕂𝕃𝕄ℕ𝕆ℙℚℝ𝕊𝕋𝕌𝕍𝕎𝕏𝕐ℤ")}
BOLD_MAP = {c: chr(0x1D41A + i) for i, c in enumerate("abcdefghijklmnopqrstuvwxyz")}
BOLD_MAP.update({c: chr(0x1D400 + i) for i, c in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ")})
ACCENT = {"bar": "\u0304", "overline": "\u0305", "hat": "\u0302", "widehat": "\u0302",
          "tilde": "\u0303", "widetilde": "\u0303", "vec": "\u20d7", "dot": "\u0307"}


TEXT_ACCENTS = {'"': "\u0308", "'": "\u0301", "`": "\u0300", "^": "\u0302", "~": "\u0303", "=": "\u0304",
                ".": "\u0307", "c": "\u0327", "v": "\u030c", "H": "\u030b", "u": "\u0306", "r": "\u030a",
                "k": "\u0328"}
TEXT_LETTERS = {"i": "ı", "j": "ȷ", "o": "ø", "O": "Ø", "l": "ł", "L": "Ł", "ss": "ß", "ae": "æ", "AE": "Æ",
                "oe": "œ", "OE": "Œ", "aa": "å", "AA": "Å"}
DROP_NOARG = {"small", "tiny", "scriptsize", "footnotesize", "normalsize", "large", "Large", "LARGE", "huge", "Huge",
              "xspace", "selectfont", "bf", "it", "rm", "tt", "sc", "sf", "em", "centering", "raggedright",
              "raggedleft", "arraybackslash", "hfill", "vfill", "noindent", "par", "relax", "protect", "null",
              "strut", "cal", "smallskip", "medskip", "bigskip", "newline", "linebreak", "allowbreak", "nobreak", "unboldmath",
              "limits", "nolimits", "scriptstyle", "textstyle", "scriptscriptstyle",
              # font switches and \leavevmode print nothing themselves
              "rmfamily", "sffamily", "ttfamily", "bfseries", "mdseries", "itshape", "slshape", "upshape", "scshape",
              "normalfont", "leavevmode"}
# Commands that print nothing, with the shape of their arguments, all dropped: o is an optional [...], m a required
# argument. Each shape is the command's own (colortbl's \rowcolor and \columncolor take two optional overhangs after
# the colour), so what LaTeX reads as an argument is never left as text.
DROP_ARGS = {"tag": "m", "vspace": "m", "hspace": "m", "vskip": "", "label": "m", "fontsize": "mm", "phantom": "m",
             "hphantom": "m", "vphantom": "m", "rule": "omm", "color": "om", "pagecolor": "om", "cellcolor": "om",
             "rowcolor": "omoo", "columncolor": "omoo", "arrayrulecolor": "om"}
# Commands that change only how their last argument looks (a line under it, a box around it, a rotation, a lift or a
# colour behind it): that argument prints, and the arguments before it, shaped as in DROP_ARGS, are dropped.
STYLE_KEEP = {"underline": "", "uline": "", "fbox": "", "smash": "o", "raisebox": "moo", "rotatebox": "om",
              "scalebox": "mo", "resizebox": "mm", "parbox": "ooom", "makebox": "oo", "framebox": "oo",
              "colorbox": "om", "fcolorbox": "omm"}


def find_group(s, i):
    """Given s[i] == '{', return (content, index_after_closing_brace)."""
    assert s[i] == "{", (s[i:i + 30])
    depth, j = 0, i
    while j < len(s):
        c = s[j]
        if c == "\\":
            j += 2
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return s[i + 1:j], j + 1
        j += 1
    raise ValueError("unbalanced braces near: " + s[i:i + 60])


def brace_ends(s):
    """For every '{' in s, the index just after its closing '}', or -1 when it never closes. One pass, reading s as
    find_group does (a backslash takes the next character with it). A caller that looks up many groups in one string
    uses this instead of find_group, which scans to the end of s for each group that never closes."""
    ends, stack, j, n = {}, [], 0, len(s)
    while j < n:
        c = s[j]
        if c == "\\":
            j += 2
            continue
        if c == "{":
            stack.append(j)
        elif c == "}" and stack:
            ends[stack.pop()] = j + 1
        j += 1
    for k in stack:
        ends[k] = -1
    return ends


def _skip_ws(s, i):
    while i < len(s) and s[i] in " \t\n":
        i += 1
    return i


# numprint's styles (numprint.sty), each a thousands separator and a decimal sign. The package sets "default" when it
# loads; with autolanguage and no babel it sets "english" at \begin{document}.
NUMPRINT_STYLES = {"default": ("\\,", ","), "german": ("\\,", ","), "english": (",", "."), "portuguese": (".", ","),
                   "dutch": ("\\,", ","), "french": ("~", ",")}
NUMPRINT_SEPS = {",", ".", "{,}", "{.}", "\\,", "~", "'", ""}
NUMPRINT_SETTING = re.compile(r"\\npstyle([a-z]+)\b|\\np(thousandsep|decimalsign)\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}"
                              r"|\\npfourdigit(no)?sep\b")
NUMPRINT_RX = re.compile(r"\\numprint\s*\{\s*(-?)(\d+)(?:[.,](\d{1,3}))?\s*\}")


def numprint_style(preamble, body):
    """How \\numprint prints in this paper, {"sep", "dec", "four"}, from numprint's options and the settings the
    preamble makes, in order. None when numprint is not loaded, or when this can't tell: the language follows babel
    (autolanguage), a setting is made in the body, or a separator is one this does not know."""
    m = re.search(r"\\(?:usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{[^}]*\bnumprint\b[^}]*\}", preamble)
    if not m or NUMPRINT_SETTING.search(body):
        return None
    opts = {o.strip() for o in (m.group(1) or "").split(",")}
    babel = re.search(r"\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:babel|polyglossia)\b", preamble)
    if "autolanguage" in opts and babel:
        return None
    (sep, dec), four = NUMPRINT_STYLES["default"], not ("nosepfour" in opts and "sepfour" not in opts)
    for s in NUMPRINT_SETTING.finditer(preamble, m.end()):
        if s.group(1):
            if s.group(1) not in NUMPRINT_STYLES:
                return None
            sep, dec = NUMPRINT_STYLES[s.group(1)]
        elif s.group(2):
            v = s.group(3).strip()
            if v not in NUMPRINT_SEPS:
                return None
            v = v.strip("{}")
            sep, dec = (v, dec) if s.group(2) == "thousandsep" else (sep, v)
        else:
            four = not s.group(4)
    if "autolanguage" in opts:
        sep, dec = NUMPRINT_STYLES["english"]
    return {"sep": sep, "dec": dec, "four": four}


def expand_numprint(text, style):
    """Writes each \\numprint{N} as numprint prints it in this style: the whole part in groups of three when it has
    five or more digits, or four with sepfour (the default); a minus as U+2212. A fraction longer than three digits, a
    unit, a plus sign or an exponent is left as it is (numprint groups those in ways this does not follow), and so is
    every \\numprint when the style is None."""
    if style is None:
        return text

    def one(m):
        sign, whole, frac = m.groups()
        if len(whole) > 4 or (len(whole) == 4 and style["four"]):
            head = len(whole) % 3 or 3
            whole = whole[:head] + "".join(style["sep"] + whole[k:k + 3] for k in range(head, len(whole), 3))
        return ("\u2212" if sign else "") + whole + (style["dec"] + frac if frac else "")
    return NUMPRINT_RX.sub(one, text)


def _read_opt(s, i):
    """Read an optional [...] argument at i, after spaces, as LaTeX does: a ] inside braces does not end it. Returns
    (raw, next_index), or (None, i) when no [ is there or it never closes."""
    j = _skip_ws(s, i)
    if j >= len(s) or s[j] != "[":
        return None, i
    depth, k = 0, j + 1
    while k < len(s):
        c = s[k]
        if c == "\\":
            k += 2
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth < 0:
                return None, i
        elif c == "]" and depth == 0:
            return s[j + 1:k], k + 1
        k += 1
    return None, i


def _skip_args(s, i, shape):
    """Skip a command's arguments by their shape (o an optional [...], m a required one). Returns the index after."""
    for k in shape:
        i = (_read_opt if k == "o" else _read_arg)(s, i)[1]
    return i


def _read_arg(s, i):
    """Read one macro argument: a {group} or a single token. Returns (raw, next_index)."""
    i = _skip_ws(s, i)
    if i >= len(s):
        return "", i
    if s[i] == "{":
        return find_group(s, i)
    if s[i] == "\\":
        m = re.match(r"\\([A-Za-z]+|.)", s[i:])
        return m.group(0), i + len(m.group(0))
    return s[i], i + 1


def _wrap_script(text):
    t = text.strip()
    if re.fullmatch(r"-?[\w′★⋆†∗*]", t) or re.fullmatch(r"-?\d+", t) or re.fullmatch(r"\w", t):
        return t
    if t.startswith("(") and t.endswith(")") and t.count("(") == 1:
        return t
    if len(t) == 1:
        return t
    return "{" + t + "}"


def tex_to_text(s):
    s = re.sub(r"\\penalty-?\d+\s*", "", s)
    s = re.sub(r"\\\\\*?\s*\[[^\]]*\]", r"\\\\", s)   # \\[2mm], \\*[2mm]: drop the spacing argument of a line break
    s = re.sub(r"\\\\\*", r"\\\\", s)
    out, i = [], 0
    while i < len(s):
        c = s[i]
        if c == "\\":
            m = re.match(r"\\([A-Za-z]+|.)", s[i:], re.S)
            if not m:  # lone trailing backslash
                i += 1
                continue
            name = m.group(1)
            i += len(m.group(0))
            if name in ("frac", "dfrac", "tfrac", "cfrac", "sfrac", "nicefrac"):
                a, i = _read_arg(s, i)
                b, i = _read_arg(s, i)
                ta, tb = tex_to_text(a).strip(), tex_to_text(b).strip()
                pa = ta if re.fullmatch(r"[\w.]+", ta) else f"({ta})"
                atomic = re.fullmatch(r"[\w.]+", tb) or (tb.startswith("√(") and tb.endswith(")") and tb.count("(") == tb.count(")") and tb.find(")") == len(tb) - 1 - (tb.count(")") - 1))
                pb = tb if atomic else f"({tb})"
                # an operator name takes the whole fraction as its argument: \log\frac{a}{b} is log(a/b), not log a / b
                out.append(f"({pa}/{pb})" if out and out[-1] in FUNC_NAMES else f"{pa}/{pb}")
            elif name in ("underset", "overset", "stackrel"):     # \underset{a}{b}: b with a set below (printed like b_a)
                a, i = _read_arg(s, i)
                b, i = _read_arg(s, i)
                out.append(tex_to_text(b).strip() + ("_" if name == "underset" else "^") + _wrap_script(tex_to_text(a).strip()))
            elif name == "sqrt":
                while i < len(s) and s[i] in " \t":
                    i += 1
                root = None
                if i < len(s) and s[i] == "[":
                    end_opt = s.find("]", i)
                    if end_opt != -1:
                        root = tex_to_text(s[i + 1:end_opt]).strip()
                        i = end_opt + 1
                a, i = _read_arg(s, i)
                body = tex_to_text(a).strip()
                if root == "3":
                    out.append(f"∛({body})")
                elif root == "4":
                    out.append(f"∜({body})")
                elif root:
                    out.append(f"^{_wrap_script(root)}√({body})")
                else:
                    out.append(f"√({body})")
            elif name in ("mathcal", "mathscr"):
                a, i = _read_arg(s, i)
                out.append("".join(SCRIPT.get(ch, ch) for ch in tex_to_text(a)))
            elif name == "mathbb":
                a, i = _read_arg(s, i)
                out.append("".join(BB.get(ch, ch) for ch in tex_to_text(a)))
            elif name in BOLD:
                a, i = _read_arg(s, i)
                out.append("".join(BOLD_MAP.get(ch, ch) for ch in tex_to_text(a)))
            elif name in ACCENT:
                a, i = _read_arg(s, i)
                t = tex_to_text(a)
                # a single letter with scripts (\widehat{Y_t}) takes the accent on its base: Ŷ_t
                # (an already accented letter, \tilde{\bar\beta}, is one letter too: its marks stay with it)
                one = re.fullmatch(r"\w[\u0300-\u036f\u20d0-\u20ff]*(?:[_^](?:\{[^{}]*\}|\w)(?:[_^](?:\{[^{}]*\}|\w))?)?", t)
                k = len(re.match(r"\w[\u0300-\u036f\u20d0-\u20ff]*", t).group(0)) if one else 0
                out.append(t[:k] + ACCENT[name] + t[k:] if one else f"{name}({t})")
            elif name in STYLE_PASSTHRU:
                a, i = _read_arg(s, i)
                out.append(tex_to_text(a))
            elif name in STYLE_KEEP:
                a, i = _read_arg(s, _skip_args(s, i + s.startswith("*", i), STYLE_KEEP[name]))
                out.append(tex_to_text(a))
            elif name == "mathfrak":
                a, i = _read_arg(s, i)
                out.append("".join(FRAKTUR.get(ch, ch) for ch in tex_to_text(a)))
            elif name in STRIKE:                       # a struck-through term: kept, and marked as struck
                if name == "cancelto":
                    to, i = _read_arg(s, i)
                a, i = _read_arg(s, i)
                if out and re.search(r"\w$", out[-1]):
                    out.append(" ")
                out.append(f"cancel({tex_to_text(a).strip()})" + (f"→{tex_to_text(to).strip()}" if name == "cancelto" else ""))
            elif name == "substack":                   # \substack{a\\ b}: stacked limits, one row each
                a, i = _read_arg(s, i)
                out.append(tex_to_text(a).strip())
            elif name in ("multicolumn", "multirow"):  # \multicolumn{n}{spec}{X}, \multirow[v]{n}[b]{w}[f]{X}: X
                for _ in range(2):
                    j = _skip_ws(s, i)
                    while j < len(s) and s[j] == "[":
                        j = _skip_ws(s, s.index("]", j) + 1)
                    _, i = _read_arg(s, j)
                j = _skip_ws(s, i)
                while j < len(s) and s[j] == "[":
                    j = _skip_ws(s, s.index("]", j) + 1)
                a, i = _read_arg(s, j)
                out.append(tex_to_text(a))
            elif name in ("underbrace", "overbrace"):
                a, i = _read_arg(s, i)
                body = tex_to_text(a).strip()
                j = _skip_ws(s, i)
                if j < len(s) and s[j] == ("_" if name == "underbrace" else "^"):
                    lab, i = _read_arg(s, j + 1)
                    if re.fullmatch(r"\\[A-Za-z]+", lab) and lab[1:] in STYLE_PASSTHRU:
                        arg, i = _read_arg(s, i)
                        lab = lab + "{" + arg + "}"
                    where = "below" if name == "underbrace" else "above"
                    out.append(f"({body}) [braced {where}: {tex_to_text(lab).strip()}]")
                else:
                    out.append(f"({body})")
            elif name == "begin" or name == "end":
                env, i = _read_arg(s, i)
                if name == "begin" and env.rstrip("*") in ("array", "tabular", "subarray"):
                    while i < len(s) and s[i] == "[":
                        i = s.index("]", i) + 1
                    _, i = _read_arg(s, i)  # column spec
            elif name in DROP_NOARG:
                pass
            elif name in DROP_ARGS:
                i = _skip_args(s, i + s.startswith("*", i), DROP_ARGS[name])   # \hspace*{...}
            elif name in ("\\", "tabularnewline"):
                out.append("; ")
            elif name in SYMBOLS:
                if name in FUNC_NAMES and out and re.search(r"\w$", out[-1]):
                    out.append(" ")
                out.append(SYMBOLS[name])
                if name in FUNC_NAMES and i < len(s) and s[i] not in "_^({[\\":
                    out.append(" ")
            else:
                # no rule: the name is kept as a word of its own, never glued to its neighbours ("lfloor xrfloor")
                if re.fullmatch(r"[A-Za-z]+", name):
                    _leak(name, s, i)
                    if out and re.search(r"\w$", out[-1]):
                        out.append(" ")
                    out.append(name)
                    if i < len(s) and (s[i].isalnum() or s[i] == "{"):
                        out.append(" ")
                else:
                    out.append(name)
        elif c == "$":  # math shift inside \text{...} within math
            i += 1
        elif c in "^_":
            a, i = _read_arg(s, i + 1)
            if re.fullmatch(r"\\[A-Za-z]+", a) and a[1:] in STYLE_PASSTHRU | BOLD | {"mathcal", "mathbb", "mathscr"}:
                arg, i = _read_arg(s, i)  # x_\text{ref}: the style command takes the next group
                a = a + "{" + arg + "}"
            t = tex_to_text(a).strip()
            out.append(t if c == "^" and t in ("†", "★", "⋆", "∗", "*", "′") else c + _wrap_script(t))
        elif c == "{":
            a, i = find_group(s, i)
            out.append(tex_to_text(a))
        elif c == "}":
            i += 1
        elif c == "~":
            out.append(" ")
            i += 1
        elif c == "&":
            out.append(" ")
            i += 1
        else:
            out.append(c)
            i += 1
    text = "".join(out)
    # a line break in the source is a space; only a row break ("; ") may keep the line break after it
    text = re.sub(r"(?<![;\s])[ \t]*\n\s*", " ", text)
    text = re.sub(r"[ \t]{2,}", lambda m: m.group(0) if len(m.group(0)) >= 3 else " ", text)
    return text


_DIM = r"(?:[-+]?\s*(?:\d+\.?\d*|\.\d+)\s*(?:true\s*)?(?:pt|mm|cm|in|ex|em|bp|pc|dd|cc|sp|mu|fil{1,3})|[-+]?\s*\\[A-Za-z@]+)"
# \hskip, \vskip, \mskip or \kern with its glue: <dimen> [plus <dimen>] [minus <dimen>] (\@plus, \@minus in a .sty)
GLUE_RX = re.compile(r"\\(hskip|vskip|mskip|kern)(?![A-Za-z@])\s*" + _DIM +
                     r"(?:\s*(?:plus|\\@plus)\s*" + _DIM + r")?(?:\s*(?:minus|\\@minus)\s*" + _DIM + r")?")


def cell_to_text(s, bold_markdown=True):
    """Convert a LaTeX text-mode snippet (table cell, caption) to plain text with inline math converted."""
    s = re.sub(r"\\penalty-?\d+\s*|\\footnotemark(?:\[[^\]]*\])?", "", s)
    # glue prints as space: \hskip .11em plus .33em minus -.07em left its words in 2611.33402v1's references
    s = GLUE_RX.sub(lambda m: "" if m.group(1) == "kern" else " ", s)
    # a line break's * and [extra space] print nothing (\\[2pt] in 2611.33896v1's abstract)
    s = re.sub(r"(?<!\\)((?:\\\\)+)\*?(?:\s*\[\s*[-+]?(?:\d+\.?\d*|\.\d+)\s*(?:pt|mm|cm|in|ex|em|bp|pc|dd|cc|sp)\s*\])?",
               r"\1", s)
    res, i = [], 0
    while i < len(s):
        if s[i] == "$":
            # Only an odd run of preceding backslashes escapes $ (\$); \\$ is a line break followed by math mode
            bs = 0
            while i - 1 - bs >= 0 and s[i - 1 - bs] == "\\":
                bs += 1
            if bs % 2 == 0:
                is_disp = s.startswith("$$", i)
                delim = "$$" if is_disp else "$"
                j = i + len(delim)
                while j < len(s):
                    if s.startswith(delim, j):
                        jbs = 0
                        while j - 1 - jbs >= 0 and s[j - 1 - jbs] == "\\":
                            jbs += 1
                        if jbs % 2 == 0:
                            break
                    j += 1
                if j < len(s):
                    res.append(tex_to_text(s[i + len(delim):j]))
                    i = j + len(delim)
                    continue
        if s.startswith("---", i):
            res.append("—"); i += 3; continue
        if s.startswith("--", i):
            res.append("–"); i += 2; continue
        if s.startswith("``", i) or s.startswith("''", i):
            res.append('"'); i += 2; continue
        if s.startswith("\\boldmath", i):  # bold for the rest of the cell
            inner = cell_to_text(s[i + 9:], bold_markdown)
            res.append(f"**{inner}**" if bold_markdown and inner.strip() else inner)
            break
        if s.startswith("\\textbf", i):
            a, i = _read_arg(s, i + 7)
            inner = cell_to_text(a, bold_markdown)
            res.append(f"**{inner}**" if bold_markdown and inner.strip() else inner)
            continue
        if s.startswith("\\texttt", i) or s.startswith("\\nolinkurl", i):
            n = 7 if s.startswith("\\texttt", i) else 10
            a, i = _read_arg(s, i + n)
            inner = cell_to_text(a, bold_markdown).replace("\\_", "_")
            res.append(f"`{inner}`" if bold_markdown else inner)
            continue
        if s.startswith("\\url", i):
            a, i = _read_arg(s, i + 4)
            res.append(a)
            continue
        if s.startswith("\\footnote", i) and not s.startswith("\\footnotesize", i) and not s.startswith("\\footnotemark", i):
            j = i + len("\\footnote")
            while j < len(s) and s[j] == "[":
                j = s.index("]", j) + 1
            a, i = _read_arg(s, j)
            res.append(f" [footnote: {cell_to_text(a, bold_markdown)}]")
            continue
        if s.startswith("\\(", i) and "\\)" in s[i + 2:]:
            j = s.index("\\)", i + 2)
            res.append(tex_to_text(s[i + 2:j]))
            i = j + 2
            continue
        acc = re.match(r"\\([\"'`^~=.]|[cvHurk](?![A-Za-z]))\s*", s[i:])
        if acc:
            a, i = _read_arg(s, i + len(acc.group(0)))
            base = cell_to_text(a, bold_markdown) or " "
            res.append(unicodedata.normalize("NFC", base[0] + TEXT_ACCENTS[acc.group(1)] + base[1:]))
            continue
        let = re.match(r"\\(ss|ae|AE|oe|OE|aa|AA|[ijoOlL])(?![A-Za-z])\s*", s[i:])
        if let:
            res.append(TEXT_LETTERS[let.group(1)])
            i += len(let.group(0))
            continue
        cmd = re.match(r"\\([A-Za-z]+)(?:\*|\b)\s*", s[i:])
        cname = cmd.group(1) if cmd else None
        if cmd and cname in DROP_ARGS:
            i = _skip_args(s, i + len(cmd.group(0)), DROP_ARGS[cname])
            continue
        if cmd and cname in STYLE_KEEP:
            a, i = _read_arg(s, _skip_args(s, i + len(cmd.group(0)), STYLE_KEEP[cname]))
            res.append(cell_to_text(a, bold_markdown))
            continue
        if cmd and cname in DROP_NOARG:
            i += len(cmd.group(0))
            continue
        if s[i] == "\\":
            m = re.match(r"\\([A-Za-z]+|.)", s[i:], re.S)
            if not m:  # lone trailing backslash
                i += 1
                continue
            name = m.group(1)
            i += len(m.group(0))
            if name in ("_", "%", "&", "#", "$", "{", "}"):
                res.append(name)
            elif name in ("raggedright", "centering", "arraybackslash", "small", "footnotesize",
                          "scriptsize", "normalsize", "hfill", "noindent", "par", "relax"):
                pass
            elif name == "textcolor":
                while i < len(s) and s[i] in " \t":
                    i += 1
                if i < len(s) and s[i] == "[":
                    end_opt = s.find("]", i)
                    if end_opt != -1:
                        i = end_opt + 1
                _, i = _read_arg(s, i)
                a, i = _read_arg(s, i)
                res.append(cell_to_text(a, bold_markdown))
            elif name in ("emph", "textit", "textsc", "textrm", "textsf", "textsl", "textup", "textmd", "textnormal",
                          "mbox", "shortstack", "makecell"):
                if name in ("shortstack", "makecell"):
                    while i < len(s) and s[i] in " \t":
                        i += 1
                    if i < len(s) and s[i] == "[":
                        end_opt = s.find("]", i)
                        if end_opt != -1:
                            i = end_opt + 1
                a, i = _read_arg(s, i)
                res.append(cell_to_text(a, bold_markdown))
            elif name == "\\":
                res.append(" ")
            elif name in SYMBOLS:
                res.append(SYMBOLS[name])
                if name.isalpha():  # TeX skips the spaces after a control word: \textdegree C prints °C
                    i = re.match(r"[ \t]*(?:\n(?![ \t]*\n)[ \t]*)?", s[i:]).end() + i
            else:
                _leak(name, s, i)
                res.append(name)
            continue
        if s[i] in "{}":
            i += 1
            continue
        res.append(" " if s[i] in "~\n" else s[i])
        i += 1
    return re.sub(r"\s+", " ", "".join(res)).strip()


if __name__ == "__main__":
    tests = [
        r"\bar{\ell}_v^{(b)} = \alpha\bigl(1-y_v^{(b)}\bigr) + (1-\alpha)\,\bar{\ell}_v^{(b-1)}",
        r"r_v = \bar{\ell}_v + \lambda_s\log(1+\Delta_v) + \frac{\lambda_n}{\sqrt{n_v+1}} + \lambda_u u_v",
        r"\mathcal{O}_b = \bigl((h_j,\mathbf{y}_j,\mathbf{e}_j,\kappa_j)\bigr)_{j=0}^{b}",
        r"y_{i,q}(h)=J(q,a^{h}_{i,q},g_{i,q})\in[0,1]", r"[-47{,}073, -35{,}389]", r"p<10^{-4}",
        r"\mathcal{D}_{b+1}\subseteq\mathcal{D}", r"8\times", r"t_v^{\mathrm{sel}}",
        r"\bigg[\underbrace{\sigma(x)}_\text{higher weight} - \overbrace{a+b}^{f(r)}\bigg]",
    ]
    for t in tests:
        print(t, "  =>  ", tex_to_text(t))
    print(cell_to_text(r"L6$^\star$ & \myMethod{}$^{\dagger}$ $<0.1$K $+313/-15$ $cp\theta$ \textbf{0.916} --"))


def find_main(src):
    """Name of the top-level .tex file in an arXiv source directory."""
    import json, pathlib
    src = pathlib.Path(src).resolve()
    readme = src / "00README.json"
    if readme.exists():
        for s in json.loads(readme.read_text()).get("sources", []):
            fn = s.get("filename") or ""
            if s.get("usage", "toplevel") == "toplevel" and fn.endswith(".tex"):
                cand = (src / fn).resolve()
                if cand.is_relative_to(src) and cand.is_file():
                    return cand.relative_to(src).as_posix()
    tops = [f for f in sorted(src.glob("*.tex"))
            if f.resolve().is_relative_to(src)
            and re.search(r"^[^%\n]*\\documentclass", f.read_text(errors="ignore"), re.M)
            and "\\begin{document}" in f.read_text(errors="ignore")]
    return (tops[0] if tops else sorted(src.glob("*.tex"))[0]).name
