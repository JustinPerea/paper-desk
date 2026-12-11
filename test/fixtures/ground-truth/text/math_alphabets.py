"""Writes math-alphabets.json: the letters a fold must not turn into plain letters, from Unicode's own data.

usage: python3 math_alphabets.py > math-alphabets.json
       python3 math_alphabets.py --fold <set> < strings.json   (each string folded as `fold` below with the set named,
                                                                cells or styles; a JSON list out)
       python3 math_alphabets.py --hats < strings.json         (each string read as `hats` below; a JSON list out)

NFKC turns every mathematical alphanumeric into its plain letter: 𝒟 (MATHEMATICAL SCRIPT CAPITAL D) into D, 𝐳
(MATHEMATICAL BOLD SMALL Z) into z. That is right for math italic, the letter style math sets by default, which prints
the same letter. It is wrong for the script (calligraphic), double-struck and fraktur alphabets, and for bold and
sans-serif letters: \\mathcal{D}, \\mathbb{E}, \\mathfrak{g}, \\mathbf{z} and \\mathsf{CE} print other glyphs from D,
E, g, z and CE, and a paper means another thing by each (2611.33896v1 sets a vector 𝐳 beside the scalars around it).
Two sets are kept. `styles`: the script, double-struck, fraktur, bold and sans-serif letters and digits, each as
printed, with italic read as upright (𝒛, bold italic, reads as 𝐳, as math italic reads as the letter); a display's
letters and Eq. (1)'s symbols keep these. Monospace letters are folded, and the truth builder stops on one in a
display. `cells`: every letter of the math alphabets as itself except plain math italic, for both readers of a table
cell (`normCell` in lib/acceptance.ts and `cellKey` in lib/acceptance-tables.ts): 𝐳 is not z, as ℒ is not L, while
Markdown emphasis around a plain letter is unwrapped before either reads it. Plain math italic is the letter (𝑞 is q,
ℎ is h), and a digit of any face is the digit (𝟎.𝟖𝟓 is 0.85). `cell_folds` lists the characters of the math alphabets
the cells fold, which `cellKey` folds and no others of theirs.

A character is in `styles` when Unicode decomposes it as <font> and its name says SCRIPT, DOUBLE-STRUCK, FRAKTUR,
BLACK-LETTER (the name Letterlike Symbols gives fraktur capitals, as in BLACK-LETTER CAPITAL C, U+212D), BOLD or
SANS-SERIF. The math alphabets are the <font> characters named MATHEMATICAL (with the Arabic ones) or in Letterlike
Symbols (U+2100-U+214F); other <font> characters (wide Hebrew letters, segmented and outlined digits) are no math
alphabet, and the outlined ones are newer than Python 3.12's Unicode. Each kept character maps to the character it
reads as.
"""
import json
import os
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))

STYLES = ("SCRIPT", "DOUBLE-STRUCK", "FRAKTUR", "BLACK-LETTER", "BOLD", "SANS-SERIF")
SETS = ("cells", "styles")


def look(name, what):
    for n in (name, name.replace("MATHEMATICAL ", ""), name.replace("MATHEMATICAL FRAKTUR", "BLACK-LETTER")):
        try:
            return unicodedata.lookup(n)
        except KeyError:
            pass
    sys.exit(f"no {what} for {name}")


def upright(name):
    """The character named `name` without ITALIC (MATHEMATICAL BOLD ITALIC SMALL Z is MATHEMATICAL BOLD SMALL Z)."""
    return look(name.replace(" ITALIC", ""), "upright letter")


def math_alphabet(cp):
    """Whether the code point is a character of the math alphabets (see above)."""
    ch = chr(cp)
    return unicodedata.decomposition(ch).startswith("<font>") and (
        "MATHEMATICAL" in unicodedata.name(ch, "").split() or 0x2100 <= cp <= 0x214F)


def cell_folded(cp):
    """Whether a table cell reads the math-alphabet character as its plain form: plain math italic (MATHEMATICAL ITALIC,
    and PLANCK CONSTANT, the italic h the block leaves out) or a digit of any face."""
    name = unicodedata.name(chr(cp), "")
    return cp == 0x210E or name.startswith("MATHEMATICAL ITALIC ") or "DIGIT" in name.split()


def kept(which):
    out = {}
    for cp in range(0x110000):
        ch = chr(cp)
        if which == "cells":
            if math_alphabet(cp) and not cell_folded(cp):
                out[ch] = ch
            continue
        if not unicodedata.decomposition(ch).startswith("<font>"):
            continue
        name = unicodedata.name(ch, "")
        w = name.split()
        if not any(a in w for a in STYLES):
            continue
        out[ch] = upright(name) if "ITALIC" in w and ("BOLD" in w or "SANS-SERIF" in w) else ch
    return out


def cell_folds():
    return "".join(chr(cp) for cp in range(0x110000) if math_alphabet(cp) and cell_folded(cp))


_STORED = None


def stored(which="styles"):
    """The committed table for the set named, which the readers use (the generator's output, checked against it by a
    test)."""
    global _STORED
    if _STORED is None:
        _STORED = json.load(open(os.path.join(HERE, "math-alphabets.json"), encoding="utf-8"))["kept"]
    return _STORED[which]


def fold(s, which="styles"):
    """NFKC, keeping the letters of the set named (each read as its `kept` letter). Each is held at a private-use code
    point while NFKC runs, so a combining mark after it stays a mark after it; lib/acceptance-alphabets.ts does the
    same."""
    kept = stored(which)
    index = {ch: i for i, ch in enumerate(kept)}
    targets = list(kept.values())
    held = "".join(chr(0xF0000 + index[ch]) if ch in index else ch for ch in s)
    out = unicodedata.normalize("NFKC", held)
    return "".join(targets[ord(ch) - 0xF0000] if 0xF0000 <= ord(ch) < 0xF0000 + len(targets) else ch for ch in out)


def hats(s):
    """A hat is one mark however the text writes it: "ˆz" (U+02C6 before its letter, as the registry's hat form reads and
    as a text layer gives TeX's \\hat), z with a combining circumflex U+0302, and ẑ U+1E91 all read as ẑ (NFC), and
    never as z. A hat over a group ("ˆPr", the registry's widehat form) sits on its first letter. A letter is Unicode
    category L other than a modifier letter (Lm, as ˆ itself is). lib/acceptance-hyphens.ts `hats` reads the same."""
    out, i = [], 0
    while i < len(s):
        c = unicodedata.category(s[i + 1]) if s[i] == "\u02c6" and i + 1 < len(s) else ""
        if c[:1] == "L" and c != "Lm":
            j = i + 2
            while j < len(s) and unicodedata.category(s[j])[0] == "M":
                j += 1
            out.append(s[i + 1:j] + "\u0302")
            i = j
        else:
            out.append(s[i])
            i += 1
    return unicodedata.normalize("NFC", "".join(out))


if __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] == "--fold" and sys.argv[2] in SETS:
    json.dump([fold(x, sys.argv[2]) for x in json.load(sys.stdin)], sys.stdout, ensure_ascii=False)
elif __name__ == "__main__" and sys.argv[1:] == ["--hats"]:
    json.dump([hats(x) for x in json.load(sys.stdin)], sys.stdout, ensure_ascii=False)
elif __name__ == "__main__" and sys.argv[1:] == []:
    json.dump({"unicode": unicodedata.unidata_version, "about": __doc__.split("\n\n")[2].replace("\n", " "),
               "kept": {w: kept(w) for w in SETS}, "cell_folds": cell_folds()}, sys.stdout, ensure_ascii=False, indent=1)
    sys.stdout.write("\n")
elif __name__ == "__main__":
    sys.exit(__doc__)
