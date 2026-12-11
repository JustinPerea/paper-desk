"""Reads the extractor's blocks.json the way lib/acceptance-registry.ts does, in Python, and runs the conformance cases.

It shows that the registry's syntax loads in Python with the same meaning: the extractor's writers are Python, and a
writer can then check what it writes against the same templates acceptance reads. Started by
test/acceptance-registry.test.ts through runPython.

Usage: blocks_conformance.py <blocks.json> <cases.json, or - for standard input>
Prints one JSON object:
  load      "ok", or the reason the registry doesn't load
  base      null if the fixture's "base" registry loads, else the reason it doesn't
  rejects   for each registry in the fixture's "rejects", the reason it doesn't load, or null if it loads
  cases     for each case: {"slots": [[name, type, value], ...] or null, "known": bool} for a case naming a "matcher",
            else {"heads": [the ids of every form whose head matches its text]}
  inline    for each inline case, the text with the registry's inline notation read
  types     for each type case, whether the whole value matches the slot type's pattern
  slot_types  the slot types this reader knows (acceptance's SLOT_TYPES), in order
  unicode   Python's Unicode version, every code point is_word_char takes and every code point its version assigns,
            as [first, last] ranges
  timing    for each timing case, the CPU seconds one call takes on each of its texts, in order (the fastest of five
            rounds); null for every text after one call took over a second, or, when the case gives the texts'
            sizes, after one took more than twice what linear growth from the text before allows (plus 0.25 ms), so
            a blow-up stops at the first step that shows it
"""
import json
import re
import sys
import time
import unicodedata

TOP_KEYS = {"format", "about", "syntax", "inline", "slot_types", "model_text", "blocks"}
# the slot types acceptance has a check for (lib/acceptance-registry.ts SLOT_TYPES, which the test holds equal)
SLOT_TYPES = [
    "text", "figure-text", "int", "plot-value", "version", "equation-id", "figure-source-id", "page", "page-list", "pages",
    "arxiv-id", "submitted", "updated", "categories", "licence", "arxiv-comment", "authors", "arxiv-title", "source-file",
    "bundle-path", "bundle-paths", "figure-number", "figure-label", "figure-page", "figure-phrase", "plot-header",
    "table-number", "table-label", "table-page", "cell", "column", "column-number", "equation-number", "cite-label",
]
FORM_KEYS = {"id", "template", "slots", "prints", "then", "scope", "writers", "writer_change", "note"}
PART_KEYS = {"list", "template", "slots", "optional", "repeat", "fence", "pipe_table", "header", "cells"}


class RegistryError(Exception):
    pass


def unknown_keys(o, allowed, where):
    for k in o:
        if k not in allowed:
            raise RegistryError(f'{where}: unknown key "{k}"')


def lookaheads_optional(p):
    """The pattern with each lookahead read as always true, as lib/acceptance-registry.ts lookaheadsOptional reads it."""
    out, open_, in_class, i = [], [], False, 0
    while i < len(p):
        c = p[i]
        if c == "\\":
            out.append(p[i:i + 2])
            i += 2
            continue
        if in_class:
            in_class = c != "]"
            out.append(c)
        elif c == "[":
            in_class = True
            out.append(c)
            if p[i + 1:i + 2] == "^":
                out.append("^")
                i += 1
        elif c == "(":
            look = p.startswith("(?=", i) or p.startswith("(?!", i)
            open_.append(look)
            if look:
                out.append("(?:" + p[i:i + 3])
                i += 3
                continue
            out.append(c)
        elif c == ")":
            out.append(")|)" if open_.pop() else ")")
        else:
            out.append(c)
        i += 1
    return "".join(out)


def subset_problem(p):
    """Why a pattern is outside the subset JavaScript (u flag) and Python read alike, or None."""
    in_class = False
    i = 0
    while i < len(p):
        c = p[i]
        if c == "\\":
            n = p[i + 1] if i + 1 < len(p) else ""
            if n and n in "bBwWdDsS":
                return f"\\{n} (write the class out, or [\\s\\S] for any character)"
            if n and n in "pPk":
                return f"\\{n}"
            if n and n in "123456789":
                return "a backreference"
            i += 2
            continue
        if in_class:
            if c == "]":
                in_class = False
            i += 1
            continue
        if c == "[":
            if p.startswith("[\\s\\S]", i):
                i += 6
                continue
            in_class = True
            if i + 1 < len(p) and p[i + 1] == "^":
                i += 1
            if i + 1 < len(p) and p[i + 1] == "]":
                return "a class that starts with ] (empty in JavaScript, a literal ] in Python)"
            i += 1
            continue
        if c == ".":
            return '"." outside a class'
        if c in "^$":
            return f'"{c}" outside a class'
        if c == "(" and p.startswith("(?<", i) and p[i + 3 : i + 4] not in ("=", "!"):
            return "a named group"
        if c == "(" and (p.startswith("(?<=", i) or p.startswith("(?<!", i)):
            return "a lookbehind"
        if c == "(" and p.startswith("(?P", i):
            return "a named group"
        i += 1
    return None


def parse_template(t, where):
    """The template's pieces: ("lit", text), ("slot", name) or ("opt", pieces)."""
    out, lit, i = [], "", 0

    def flush():
        nonlocal lit
        if lit:
            out.append(("lit", lit))
        lit = ""

    while i < len(t):
        if t.startswith("{{", i):
            lit += "{"
            i += 2
        elif t.startswith("}}", i):
            lit += "}"
            i += 2
        elif t.startswith("{[", i):
            depth, j = 1, i + 2
            while depth > 0:
                if j >= len(t):
                    raise RegistryError(f'{where}: "{{[" without "]}}"')
                if t.startswith("{{", j) or t.startswith("}}", j):
                    j += 2
                elif t.startswith("{[", j):
                    depth += 1
                    j += 2
                elif t.startswith("]}", j):
                    depth -= 1
                    j += 2
                else:
                    j += 1
            flush()
            out.append(("opt", parse_template(t[i + 2 : j - 2], where)))
            i = j
        elif t[i] == "{":
            j = t.find("}", i)
            name = "" if j < 0 else t[i + 1 : j]
            if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", name):
                raise RegistryError(f'{where}: bad slot at "{t[i:i + 20]}"')
            flush()
            out.append(("slot", name))
            i = j + 1
        elif t[i] == "}" or t.startswith("]}", i):
            raise RegistryError(f'{where}: unmatched "{t[i]}" at {i}')
        else:
            lit += t[i]
            i += 1
    flush()
    return out


class Matcher:
    def __init__(self, source, groups):
        self.source = source
        self.re = re.compile(source)
        self.groups = groups


class Compiler:
    def __init__(self, slots, types, where):
        self.slots, self.types, self.where = slots, types, where
        self.groups, self.used = [], set()

    def template(self, t, capture):
        return self.pieces(parse_template(t, self.where), capture)

    def pieces(self, ps, capture):
        out = []
        for kind, v in ps:
            if kind == "lit":
                out.append(re.escape(v))
            elif kind == "opt":
                out.append(f"(?:{self.pieces(v, capture)})?")
            else:
                out.append(self.slot(v, capture))
        return "".join(out)

    def slot(self, name, capture):
        d = self.slots.get(name)
        if d is None:
            raise RegistryError(f"{self.where}: slot {{{name}}} is not in slots")
        self.used.add(name)
        if isinstance(d, str):
            p = self.types.get(d)
            if p is None:
                raise RegistryError(f'{self.where}: slot {{{name}}} has type "{d}", which slot_types doesn\'t declare')
            if not capture:
                return f"(?:{p})"
            self.groups.append({"name": name, "type": d})
            return f"({p})"
        if isinstance(d, dict) and isinstance(d.get("enum"), list):
            alts = d["enum"]
            if not alts or not all(isinstance(a, str) for a in alts):
                raise RegistryError(f"{self.where}: {{{name}}} enum must list strings")
            return "(?:" + "|".join(f"(?:{self.template(a, capture)})" for a in alts) + ")"
        if isinstance(d, dict) and "list" in d:
            sep = d.get("separator")
            if not isinstance(sep, str) or sep == "":
                raise RegistryError(f"{self.where}: {{{name}}} list needs a separator")
            unknown_keys(d, {"list", "separator"}, f"{self.where}: {{{name}}}")
            item_slots = dict(self.slots)
            item_slots[f"{name}__item"] = d["list"]
            inner = Compiler(item_slots, self.types, self.where)
            plain = inner.template(f"{{{name}__item}}", False)
            cap = Compiler(item_slots, self.types, self.where)
            cap_source = cap.template(f"{{{name}__item}}", True)
            for u in inner.used | cap.used:
                if u != f"{name}__item":
                    self.used.add(u)
            body = f"(?:{plain})(?:{re.escape(sep)}(?:{plain}))*"
            if not capture:
                return f"(?:{body})"
            self.groups.append({"name": name, "list": {
                "item": Matcher(cap_source, cap.groups),
                "start": re.compile(f"(?:{plain})(?={re.escape(sep)}|\\Z)"),
                "rest": re.compile(body),
                "separator": sep}})
            return f"({body})"
        raise RegistryError(f"{self.where}: {{{name}}} is neither a type, an enum nor a list")


def compile_one(t, slots, types, where):
    if not isinstance(t, str):
        raise RegistryError(f"{where}: template is not a string")
    if slots is not None and not isinstance(slots, dict):
        raise RegistryError(f"{where}: slots is not an object")
    s = slots or {}
    c = Compiler(s, types, where)
    source = c.template(t, True)
    for k in s:
        if k not in c.used:
            raise RegistryError(f'{where}: slot "{k}" is declared and never used')
    return Matcher(source, c.groups)


def compile_part(p, types, where, address, out):
    if not isinstance(p, dict):
        raise RegistryError(f"{where}: not an object")
    unknown_keys(p, PART_KEYS, where)
    if "optional" in p and not isinstance(p["optional"], bool):
        raise RegistryError(f"{where}: optional is not a boolean")
    kinds = [k for k in ("list", "template", "repeat", "fence", "pipe_table") if k in p]
    if len(kinds) != 1:
        raise RegistryError(f"{where}: a then part needs exactly one of list, template, repeat, fence and pipe_table")
    if "slots" in p and "list" not in p and "template" not in p:
        raise RegistryError(f"{where}: slots without a template")
    if ("header" in p or "cells" in p) and "pipe_table" not in p:
        raise RegistryError(f"{where}: header or cells without pipe_table")
    if isinstance(p.get("list"), str):
        out[address] = compile_one(p["list"], p.get("slots"), types, f"{where} list")
    elif isinstance(p.get("template"), str):
        out[address] = compile_one(p["template"], p.get("slots"), types, f"{where} template")
    elif isinstance(p.get("repeat"), list):
        if not p["repeat"]:
            raise RegistryError(f"{where}: empty repeat")
        for i, q in enumerate(p["repeat"]):
            compile_part(q, types, f"{where} repeat[{i}]", f"{address}/repeat/{i}", out)
    elif isinstance(p.get("fence"), str):
        pass
    elif p.get("pipe_table") is True:
        if "cells" not in p:
            raise RegistryError(f"{where}: pipe_table needs cells")
        for t in (p.get("header", "text"), p["cells"]):
            if not isinstance(t, str) or t not in types:
                raise RegistryError(f'{where}: pipe_table slot type "{t}" is not declared')
    else:
        raise RegistryError(f"{where}: a then part needs list, template, repeat, fence or pipe_table")


def compile_registry(raw):
    """(matchers by address, inline forms), or RegistryError."""
    if not isinstance(raw, dict):
        raise RegistryError("the registry is not an object")
    unknown_keys(raw, TOP_KEYS, "registry")
    if raw.get("format") != 1 or isinstance(raw.get("format"), bool):
        raise RegistryError("registry: format must be 1")
    for k in ("about", "syntax", "inline", "slot_types", "blocks"):
        if k not in raw:
            raise RegistryError(f'registry: "{k}" is missing')
    if not isinstance(raw["slot_types"], dict):
        raise RegistryError("registry: slot_types is not an object")
    types = {}
    for name, t in raw["slot_types"].items():
        if name not in SLOT_TYPES:
            raise RegistryError(f'slot type "{name}": acceptance has no check for it')
        if not isinstance(t, dict) or not isinstance(t.get("pattern"), str) or not isinstance(t.get("check"), str):
            raise RegistryError(f'slot type "{name}": needs a pattern and a check')
        unknown_keys(t, {"pattern", "check"}, f'slot type "{name}"')
        outside = subset_problem(t["pattern"])
        if outside:
            raise RegistryError(f'slot type "{name}": {outside} is outside the subset JavaScript and Python read alike')
        try:
            rx = re.compile(t["pattern"])
        except re.error as e:
            raise RegistryError(f'slot type "{name}": pattern doesn\'t compile ({e})')
        if rx.groups:
            raise RegistryError(f'slot type "{name}": pattern has a capturing group')
        types[name] = t["pattern"]
    inl = raw["inline"]
    if not isinstance(inl, dict) or not isinstance(inl.get("forms"), list):
        raise RegistryError("registry: inline.forms is missing")
    unknown_keys(inl, {"about", "forms"}, "inline")
    inline = []
    for i, f in enumerate(inl["forms"]):
        if not isinstance(f, dict) or not all(isinstance(f.get(k), str) for k in ("id", "form", "reads", "means")):
            raise RegistryError(f"inline form {i}: needs id, form, reads and means")
        unknown_keys(f, {"id", "form", "reads", "means", "starts_word"}, f'inline form "{f["id"]}"')
        if "starts_word" in f and not isinstance(f["starts_word"], bool):
            raise RegistryError(f'inline form "{f["id"]}": starts_word is not a boolean')
        outside = subset_problem(f["form"])
        if outside:
            raise RegistryError(f'inline form "{f["id"]}": {outside} is outside the subset JavaScript and Python read alike')
        try:
            rx = re.compile(f["form"])
        except re.error as e:
            raise RegistryError(f'inline form "{f["id"]}": doesn\'t compile ({e})')
        if re.compile(lookaheads_optional(f["form"])).fullmatch(""):
            raise RegistryError(f'inline form "{f["id"]}": can match the empty string')
        for m in re.finditer(r"\{([0-9]+)\}", f["reads"]):
            if int(m.group(1)) < 1 or int(m.group(1)) > rx.groups:
                raise RegistryError(f'inline form "{f["id"]}": reads {{{m.group(1)}}}, the form has {rx.groups} groups')
        inline.append((rx, f["reads"], f.get("starts_word") is True))
    if "model_text" in raw:
        m = raw["model_text"]
        if not isinstance(m, dict) or not isinstance(m.get("open"), str) or not isinstance(m.get("close"), str) \
                or not m["open"] or not m["close"] or m["open"] == m["close"]:
            raise RegistryError("model_text: needs two different, non-empty strings open and close")
        unknown_keys(m, {"open", "close", "about"}, "model_text")
    if not isinstance(raw["blocks"], list) or not raw["blocks"]:
        raise RegistryError("registry: blocks is not a list")
    seen, matchers, heads = set(), {}, []
    for i, b in enumerate(raw["blocks"]):
        if not isinstance(b, dict) or not isinstance(b.get("id"), str):
            raise RegistryError(f"block {i}: needs an id")
        unknown_keys(b, FORM_KEYS, f'block "{b["id"]}"')
        if b["id"] in seen:
            raise RegistryError(f'block "{b["id"]}": id used twice')
        seen.add(b["id"])
        if "scope" in b and b["scope"] not in ("figure", "table", "unnumbered"):
            raise RegistryError(f'block "{b["id"]}": scope "{b["scope"]}"')
        if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", b["id"]):
            raise RegistryError(f'block "{b["id"]}": an id is lower-case words joined by "-"')
        head = compile_one(b.get("template"), b.get("slots", {}), types, f'block "{b["id"]}"')
        matchers[b["id"]] = head
        heads.append(b["id"])
        if "then" in b and not isinstance(b["then"], list):
            raise RegistryError(f'block "{b["id"]}": then is not a list')
        for k, p in enumerate(b.get("then", [])):
            compile_part(p, types, f'block "{b["id"]}" then[{k}]', f'{b["id"]}/then/{k}', matchers)
        if "prints" in b:
            if not isinstance(b["prints"], str):
                raise RegistryError(f'block "{b["id"]}": prints is not a string')
            ps = parse_template(b["prints"], f'block "{b["id"]}" prints')
            if any(k == "opt" for k, _ in ps):
                raise RegistryError(f'block "{b["id"]}": prints has an optional part')
            for k, n in ps:
                if k == "slot" and not isinstance((b.get("slots") or {}).get(n), str):
                    raise RegistryError(f'block "{b["id"]}": prints names {{{n}}}, which is not a typed slot of the form')
        for scope, t in (("figure", "figure-number"), ("table", "table-number")):
            if b.get("scope") == scope and not any(g.get("type") == t for g in head.groups):
                raise RegistryError(f'block "{b["id"]}": a {scope} scope needs a {t} slot')
    return matchers, heads, inline, types


def read_slots(m, text):
    hit = m.re.fullmatch(text)
    if not hit:
        return None
    out, first = [], {}
    for i, g in enumerate(m.groups):
        v = hit.group(i + 1)
        if v is None:
            continue
        if "list" in g:
            items = split_list(g["list"], v)
            if items is None:
                return None
            for piece in items:
                out.extend(read_slots(g["list"]["item"], piece))
            continue
        if g["name"] in first:
            if first[g["name"]] != v:
                return None
            continue
        first[g["name"]] = v
        out.append([g["name"], g["type"], v])
    return out


def split_list(lst, v):
    """A list value cut into its items, as lib/acceptance-registry.ts splitList cuts it: a greedy pass first, then
    each cut testing its tail only if the greedy pass leaves a piece that isn't an item. Each separator is tested
    first by whether an item begins after it, read in place (no lookbehind is admitted, so it reads as in the tail).
    Linear in the value's length only for items that meet the two conditions splitList's comment states."""
    out = cut_list(lst, v, False)
    return out if out is not None else cut_list(lst, v, True)


def cut_list(lst, v, check_tail):
    out, sep, frm = [], lst["separator"], 0
    while True:
        cut, at = -1, v.find(sep, frm)
        while at >= 0:
            nxt = at + len(sep)
            if lst["start"].match(v, nxt) and read_slots(lst["item"], v[frm:at]) is not None and \
                    (not check_tail or lst["rest"].fullmatch(v, nxt)):
                cut = at
                break
            at = v.find(sep, at + 1)
        if cut < 0:
            if read_slots(lst["item"], v[frm:]) is None:
                return None
            out.append(v[frm:])
            return out
        out.append(v[frm:cut])
        frm = cut + len(sep)


def is_word_char(ch):
    """A word character, for an inline form's starts_word: a letter, mark or number (Unicode general categories L, M
    and N) or "_", as lib/acceptance-registry.ts isWordChar reads them."""
    return ch == "_" or unicodedata.category(ch)[0] in "LMN"


def fold_inline(inline, s):
    for rx, reads, starts_word in inline:
        sub = lambda m, reads=reads: re.sub(r"\{([0-9]+)\}", lambda k: m.group(int(k.group(1))) or "", reads)
        if not starts_word:
            s = rx.sub(sub, s)
            continue
        # leftmost matches from each position, as sub would take them, skipping one that follows a word character
        out, at, pos = [], 0, 0
        while True:
            m = rx.search(s, pos)
            if m is None:
                break
            if m.start() > 0 and is_word_char(s[m.start() - 1]):
                pos = m.start() + 1
                continue
            out += [s[at:m.start()], sub(m)]
            at = pos = m.end()
        s = "".join(out) + s[at:]
    return s


def code_ranges(test):
    out, start = [], None
    for c in range(0x110000 + 1):
        w = c <= 0x10FFFF and test(chr(c))
        if w and start is None:
            start = c
        elif not w and start is not None:
            out.append([start, c - 1])
            start = None
    return out


def cpu_per_call(f, min_s=0.005, rounds=5):
    f()
    t0 = time.process_time()
    f()
    one = time.process_time() - t0
    if one > 1.0:
        return one
    reps = max(1, min(10000, int(min_s / max(one, 1e-6)) + 1))
    best = one if reps == 1 else float("inf")
    for _ in range(rounds):
        t0 = time.process_time()
        for _ in range(reps):
            f()
        best = min(best, (time.process_time() - t0) / reps)
    return best


def time_case(c, matchers, inline):
    """CPU seconds per call for each of a timing case's texts: a matcher read or the inline fold."""
    if c["kind"] == "inline":
        call = lambda t: fold_inline(inline, t)
    else:
        m = matchers[c["matcher"]]
        call = lambda t: read_slots(m, t)
    out, blown, sizes = [], False, c.get("sizes")
    for i, t in enumerate(c["texts"]):
        if blown:
            out.append(None)
            continue
        s = cpu_per_call(lambda: call(t))
        out.append(s)
        blown = s > 1.0 or (sizes is not None and i > 0 and s > 2 * sizes[i] / sizes[i - 1] * out[i - 1] + 0.00025)
    return out


def main():
    raw = json.load(open(sys.argv[1], encoding="utf-8"))
    fx = json.load(sys.stdin if sys.argv[2] == "-" else open(sys.argv[2], encoding="utf-8"))
    out = {"rejects": [], "slot_types": SLOT_TYPES}
    if fx.get("unicode"):
        out["unicode"] = {"version": unicodedata.unidata_version, "word": code_ranges(is_word_char),
                          "assigned": code_ranges(lambda ch: unicodedata.category(ch) != "Cn")}
    if "base" in fx:
        try:
            compile_registry(fx["base"])
            out["base"] = None
        except RegistryError as e:
            out["base"] = str(e)
    for r in fx.get("rejects", []):
        try:
            compile_registry(r["registry"])
            out["rejects"].append(None)
        except RegistryError as e:
            out["rejects"].append(str(e))
    try:
        matchers, heads, inline, types = compile_registry(raw)
    except RegistryError as e:
        out["load"] = str(e)
        print(json.dumps(out, ensure_ascii=False))
        return
    out["load"] = "ok"
    out["matchers"] = sorted(matchers)
    out["cases"] = []
    for c in fx["cases"]:
        if "matcher" in c:
            m = matchers.get(c["matcher"])
            out["cases"].append({"slots": None if m is None else read_slots(m, c["text"]), "known": m is not None})
        else:
            out["cases"].append({"heads": [h for h in heads if read_slots(matchers[h], c["text"]) is not None]})
    out["inline"] = [fold_inline(inline, c["text"]) for c in fx.get("inline", [])]
    out["timing"] = [time_case(c, matchers, inline) for c in fx.get("timing", [])]
    out["types"] = [re.fullmatch(types[c["type"]], c["value"]) is not None for c in fx.get("types", [])]
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
