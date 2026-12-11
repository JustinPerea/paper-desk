"""Writes math-alphabets.json: the letters a fold must not turn into plain letters, from Unicode's own data.

usage: python3 math_alphabets.py > math-alphabets.json
       python3 math_alphabets.py --fold < strings.json     (each string folded as `fold` below; a JSON list out)

NFKC turns every mathematical alphanumeric into its plain letter: 𝒟 (MATHEMATICAL SCRIPT CAPITAL D) into D. That is
right for math italic, the letter style math sets by default, which prints the same letter. It is wrong for the
script (calligraphic), double-struck and fraktur alphabets: \\mathcal{D}, \\mathbb{E} and \\mathfrak{g} print other
glyphs from D, E and g, and a paper means another thing by each. The folds in lib/acceptance-display.ts (a display's
letters), lib/acceptance.ts (Eq. (1)'s symbols) and build.py (the truth's display letters) keep these.

A character is kept when Unicode decomposes it as <font> and its name says SCRIPT, DOUBLE-STRUCK, FRAKTUR or
BLACK-LETTER (the name Letterlike Symbols gives fraktur capitals, as in BLACK-LETTER CAPITAL C, U+212D). Bold and plain
are one alphabet here: a bold script or bold fraktur letter reads as its plain script or fraktur letter, the way the
folds read a bold letter as the letter. `kept` maps each kept character to the one it reads as.
"""
import json
import os
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))

ALPHABETS = ("SCRIPT", "DOUBLE-STRUCK", "FRAKTUR", "BLACK-LETTER")


def unbold(name):
    """The character named `name` without BOLD, in the Mathematical Alphanumeric block or, for the letters it leaves
    out, in Letterlike Symbols (MATHEMATICAL SCRIPT CAPITAL B is SCRIPT CAPITAL B, U+212C)."""
    plain = name.replace("BOLD ", "")
    for n in (plain, plain.replace("MATHEMATICAL ", ""), plain.replace("MATHEMATICAL FRAKTUR", "BLACK-LETTER")):
        try:
            return unicodedata.lookup(n)
        except KeyError:
            pass
    sys.exit(f"no plain-weight letter for {name}")


def kept():
    out = {}
    for cp in range(0x110000):
        ch = chr(cp)
        if not unicodedata.decomposition(ch).startswith("<font>"):
            continue
        name = unicodedata.name(ch, "")
        if not any(a in name.split() for a in ALPHABETS):
            continue
        out[ch] = unbold(name) if "BOLD" in name.split() else ch
    return out


_STORED = None


def stored():
    """The committed table, which the readers use (the generator's output, checked against it by a test)."""
    global _STORED
    if _STORED is None:
        _STORED = json.load(open(os.path.join(HERE, "math-alphabets.json"), encoding="utf-8"))["kept"]
    return _STORED


def fold(s):
    """NFKC, keeping the kept letters (each read as its `kept` letter). Each is held at a private-use code point while
    NFKC runs, so a combining mark after it stays a mark after it; lib/acceptance-alphabets.ts does the same."""
    kept = stored()
    index = {ch: i for i, ch in enumerate(kept)}
    targets = list(kept.values())
    held = "".join(chr(0xF0000 + index[ch]) if ch in index else ch for ch in s)
    out = unicodedata.normalize("NFKC", held)
    return "".join(targets[ord(ch) - 0xF0000] if 0xF0000 <= ord(ch) < 0xF0000 + len(targets) else ch for ch in out)


if __name__ == "__main__" and sys.argv[1:] == ["--fold"]:
    json.dump([fold(x) for x in json.load(sys.stdin)], sys.stdout, ensure_ascii=False)
elif __name__ == "__main__":
    json.dump({"unicode": unicodedata.unidata_version, "about": __doc__.split("\n\n")[2].replace("\n", " "), "kept": kept()},
              sys.stdout, ensure_ascii=False, indent=1)
    sys.stdout.write("\n")
