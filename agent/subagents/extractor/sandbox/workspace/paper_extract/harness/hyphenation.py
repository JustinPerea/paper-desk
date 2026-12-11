"""Joining a paragraph's printed lines (PDF route): line-end hyphens, and line breaks inside URLs.

A word broken at a line end prints as "con-" + "stitutes"; a compound broken at its own hyphen prints the same way
("multi-" + "hop"). decide() tells the two apart from how the document writes the word elsewhere on its lines, then
from an English word list: data/en_US.txt, the SCOWL size-60 American list (data/README.md says where it comes from).
A URL broken across lines ("https:" + "//arxiv.org/…", "…/abs/2602." + "12394") goes on without a space.

Every place assemble_pdf.py joins lines uses join_lines() here, with one Evidence built from the whole document.
"""
import pathlib
import re
import unicodedata
from collections import Counter

WORD = r"[^\W_]+"          # letters and digits, any script


def _token_start(text):
    """Where the last whitespace-delimited token of text starts."""
    i = len(text)
    while i and not text[i - 1].isspace():
        i -= 1
    return i


def hyphen_end(text):
    """(last token without its hyphen, the word before the hyphen) when text ends in a word and a hyphen ("a re-"
    gives ("re", "re"), "(co-" gives ("(co", "co")), else None. A walk back from the end: a regex search for the same
    backtracks on a long run of letters with no space, and an untrusted PDF can print one."""
    if not text.endswith("-"):
        return None
    k = j = len(text) - 1
    while j and text[j - 1].isalnum():        # [^\W_]: a letter or digit in any script
        j -= 1
    if j == k:
        return None
    return text[_token_start(text):k], text[j:k]
_DATA = pathlib.Path(__file__).resolve().parent / "data" / "en_US.txt"

# Prefixes that make hyphenated compounds (co-adaptation, non-recombining): a known word in its own right for the
# "both halves are words" test, though the list has no entry for most of them.
PREFIX = frozenset({"anti", "auto", "bi", "co", "counter", "cross", "de", "extra", "hyper", "infra", "inter", "intra",
                    "macro", "meta", "micro", "mid", "mini", "mono", "multi", "neo", "non", "over", "poly", "post",
                    "pre", "pro", "proto", "pseudo", "quasi", "re", "self", "semi", "sub", "super", "supra", "trans",
                    "tri", "ultra", "under"})
_lexicon = None


def lexicon():
    """(every word in the list, case folded; the words the list gives in lower case only). Entries with an
    apostrophe (possessives, contractions) are left out."""
    global _lexicon
    if _lexicon is None:
        words = [unicodedata.normalize("NFC", w) for w in _DATA.read_text(encoding="utf-8").split() if "'" not in w]
        _lexicon = (frozenset(w.lower() for w in words), frozenset(w for w in words if w.islower()))
    return _lexicon


def _in_word_list(w):
    """w (lower case) is in the word list, or is the British spelling of a listed word that doubles a final l before
    -ed, -ing or -er ("modelled", "labelling": the list is US English)."""
    if w in lexicon()[0]:
        return True
    m = re.fullmatch(r"(.*[aeiou]l)l(ed|ing|ers?)", w)
    return bool(m) and m.group(1) + m.group(2) in lexicon()[0]


class Evidence:
    """How the document writes words inside its lines: closed words ("constitutes") and the pairs of hyphenated
    compounds ("multi-hop" counts the pair multi-hop and the words multi and hop). A line's first and last tokens
    around a line-end hyphen are fragments and are not counted."""

    def __init__(self):
        self.words, self.pairs = Counter(), Counter()

    def add_block(self, lines):
        """The lines of one text block, in reading order."""
        lines = [ln.strip() for ln in lines if ln and ln.strip()]
        for k, t in enumerate(lines):
            if re.search(r"\w-$", t):
                t = t[:_token_start(t)]
            if k and re.search(r"\w-$", lines[k - 1]):
                t = re.sub(r"^\S+", "", t)
            for w in re.findall(rf"{WORD}(?:-{WORD})*", t):
                parts = w.lower().split("-")
                self.pairs.update(f"{a}-{b}" for a, b in zip(parts, parts[1:]))
                self.words.update(parts)


def _known(x, ev):
    """A word in its own right: in the word list (lower-case entries, so not a name), a compound-making prefix, a word
    the document prints, or an inflection of a listed word (graining, from grain)."""
    common = lexicon()[1]
    x = x.lower()
    if x in common or x in PREFIX or ev.words[x] > 0:
        return True
    for suf in ("ings", "ing", "ed", "es", "s"):
        base = x[:-len(suf)]
        if x.endswith(suf) and len(base) >= 3 and (base in common or base + "e" in common
                                                   or (len(base) > 3 and base[-1] == base[-2] and base[:-1] in common)):
            return True
    return False


def decide(tok, a, b, ev):
    """Whether "a-" ending a line and "b" starting the next are one word broken by hyphenation (True) or a compound
    whose hyphen stays (False). tok is the whole last token of the line, ending in a-. Returns (join, reason)."""
    if re.search(r"://|^\W*www\.|doi[:./]|@|\.[a-z]{2,}/|^\W*/", tok, re.I):
        return False, "URL or path"
    joined, hyphenated = ev.words[(a + b).lower()], ev.pairs[f"{a}-{b}".lower()]
    if joined > hyphenated:
        return True, "the document prints it joined"      # LoCoV1, Floodgates
    if hyphenated:
        return False, "the document prints it hyphenated"
    if re.search(r"\d", a + b):
        # "IC-" + "DAR2019" is ICDAR2019 when the document prints ICDAR; GLM-5.3, MATH-500, LIGO-P150914 stay
        letters = re.match(r"[^\W\d_]+", b)
        if letters and ev.words[(a + letters.group(0)).lower()] > ev.pairs[f"{a}-{letters.group(0)}".lower()]:
            return True, "the document prints its letters joined"
        return False, "digit"
    if b[:1].isupper() and re.search(r"[a-z]", a):
        return False, "capital after the hyphen"     # Flood-Gates, but SCO-TUS joins
    if _in_word_list((a + b).lower()):
        return True, "in the word list joined"
    if _known(a, ev) and _known(b, ev):
        return False, "both halves are words"       # multi-hop, failure-mode, coarse-graining
    return True, "a word broken by hyphenation"


_URL = re.compile(r"(?:https?://|www\.|doi\.org/|arxiv\.org/)", re.I)


def url_continues(text, line, ev=None):
    """Whether a line break after text falls inside a URL, so the next line goes on with no space. ev: the document's
    Evidence, for a URL that ends a line in a digit and a next line that starts with a letter."""
    tok = text.rsplit(None, 1)[-1] if text.strip() else ""
    if re.search(r"(?:^|[(<\[{])https?:$", tok, re.I):
        return line.startswith("/")                   # "https:" + "//arxiv.org/abs/…"
    if not _URL.search(tok) or not line:
        return False
    last = tok[-1]
    if last in "_=?&#%~":
        return True
    if last == ".":
        # a dot inside the host name ("https://platform.claude." + "com/…") or ending the last path segment
        # ("…/abs/2602." + "12394") continues the URL; after a path segment that already holds a dot
        # ("…/abs/2310.06770.") it ends the sentence
        if not re.match(r"[a-z0-9/]", line):
            return False
        rest = re.split(r"://", tok.rstrip("."), maxsplit=1)[-1]
        return "/" not in rest or "." not in rest.rsplit("/", 1)[-1]
    if last.isdigit():
        # a digit, or a dot or slash closed up to what follows or ending the line, goes on ("…/abs/2602.1" + "2394",
        # "…/2017" + ".05.166"), and so does an arXiv version after an identifier, new style or old
        # ("…/abs/2310.06770" or "…/abs/hep-th/9901001" + "v2"), which is printed once. A word can start a new one
        # ("…/v2" + "for details", "…/10.1016/j.rser.2017.05.166" + "Get"), so it goes on only when the document
        # prints the two joined elsewhere ("…/repo2" + "vec")
        if re.match(r"\d|[./](?:\S|$)", line):
            return True
        if re.search(r"(?:\d{4}\.\d{4,5}|/\d{7})$", tok) and re.match(r"v\d+(?:$|[\s.,;:)\]}>])", line):
            return True
        j = len(tok)
        while j and tok[j - 1].isalnum():     # the last word of the token, walked back as in hyphen_end
            j -= 1
        b = re.match(WORD, line)
        return ev is not None and b is not None and ev.words[(tok[j:] + b.group(0)).lower()] > 0
    return False


def join_lines(lines, ev):
    """One paragraph from its printed lines."""
    text = ""
    for ln in lines:
        if not text:
            text = ln
            continue
        m, n = hyphen_end(text), re.match(WORD, ln)
        if m and n:
            join, _ = decide(m[0], m[1], n.group(0), ev)
            text = (text[:-1] if join else text) + ln
        elif text.endswith(("-", "/", "\u2013", "\u2014")) and len(text) > 1 and not text[-2].isspace() \
                or url_continues(text, ln, ev):
            # closed up to the character before it, a hyphen that stays, a slash, a range or a dash goes on with no
            # space ("Informed/" + "tuned", "10–" + "12", "word—" + "next"); set after a space ("chair /", "word –")
            # it is spaced and keeps the space
            text += ln
        else:
            text += " " + ln
    return text
