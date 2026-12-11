"""What the PDF route reads from the text layer of a table cell, from the vendored harness without a PDF.

Usage: python3 -I -B text-layer.py <harness dir>. Prints JSON:
  small_caps    pdftext.small_caps on words given as (letter, glyph id): the word's text after it
  as_printed    pdftext.as_printed on one line of spans: each span's text, plus whether it read the glyph ids
  script_words  pdftext.script_words on one line of spans: the words, with ^{…} and _{…} marks
  runin         pdftext.runin_title on a paragraph's first line (and next): the bold title run into its text, or null
  place_marks   pdftext.place_marks on one line's characters and a measured ink map: the line's text after it
The page stand-in serves the rawdict text, the text trace and no drawings, as PyMuPDF does.
"""
import json, sys

sys.path.insert(0, sys.argv[1])
import pdftext


class Page:
    def __init__(self, spans, trace=()):
        self.spans, self.trace, self.parent, self.number, self.traced = spans, list(trace), object(), 0, 0

    def get_text(self, kind, **kw):
        assert kind == "rawdict"
        return {"blocks": [{"type": 0, "lines": [{"dir": (1, 0), "spans": [dict(s, chars=[dict(c) for c in s["chars"]])
                                                                           for s in self.spans]}]}]}

    def get_texttrace(self):
        self.traced += 1
        return self.trace

    def get_drawings(self):
        return []


def span(text, font, size, x0, top, bottom, baseline, width=None):
    """A span whose characters share its box; each is width wide (size / 2 by default)."""
    w = width or size / 2
    chars = [{"c": ch, "bbox": (x0 + k * w, top, x0 + (k + 1) * w, bottom), "origin": (x0 + k * w, baseline)}
             for k, ch in enumerate(text)]
    return {"font": font, "size": size, "flags": 0, "bbox": (x0, top, x0 + len(text) * w, bottom),
            "origin": (x0, baseline), "chars": chars}


out = {}

# Glyph ids as offsets from each letter's capital's code. 2611.26897v1's Source Sans has its small caps 1284 above
# (the small-cap I mapped to "i"); in a plain font here the capitals sit 3 above their code and the lower-case
# letters 3 above theirs, which is 35 above their capital's.
SC, CAP, LOWER = 1284, 3, 35
def word(text, offsets, font="SourceSansPro-Regular"):
    return [{"c": ch, "font": font, "gid": ord(ch.upper()) + off} for ch, off in zip(text, offsets)]
cases = {
    "BEHAViOUR": word("BEHAViOUR", [SC] * 9),
    "LiDAR": word("LiDAR", [CAP, LOWER, CAP, CAP, CAP]),            # a real lower-case i, on another offset
    "LLMs": word("LLMs", [CAP, CAP, CAP, LOWER]),
    "GiB": word("GiB", [SC, SC, SC]),                                # two capitals: never taken as small caps
    "mixed fonts": word("BEHAV", [SC] * 5) + word("iOUR", [SC] * 4, font="Other"),
    "unknown glyph": [dict(c, gid=None) if c["c"] == "i" else c for c in word("BEHAViOUR", [SC] * 9)],
}
out["small_caps"] = {k: "".join(c["c"] for c in pdftext.small_caps(v)) for k, v in cases.items()} \
    if hasattr(pdftext, "small_caps") else None

# as_printed: the macron over g (33402 Table 6), the calligraphic L of cmsy (33402 Table 5) next to a roman L, and the
# small-cap I found through the page's text trace (26897 Table 4)
lines = {
    "macron": [span("¯", "CMR10", 10.91, 367.6, 567.6, 578.5, 576.0, 5.4),
               span("g", "CMMI10", 10.91, 367.2, 567.6, 578.5, 576.0, 5.2)],
    "calligraphic": [span("c", "CMMI10", 10.91, 433.0, 480.7, 491.6, 489.0),
                     span("L", "CMSY8", 7.97, 437.3, 484.6, 492.6, 490.6),
                     span(" L", "CMR10", 10.91, 445.0, 480.7, 491.6, 489.0),
                     span("W", "LMMathSymbols7-Regular", 6.97, 460.0, 484.6, 492.6, 490.6)],
    "small caps": [span("for AGENT BEHAViOUR", "SourceSansPro-Regular", 9.96, 335.0, 241.3, 255.5, 251.5)],
}
res = {} if hasattr(pdftext, "as_printed") else None
for name, spans in lines.items() if res is not None else ():
    first = spans[0]      # "for " in the plain block, the rest in the small-cap block
    trace = [{"font": first["font"], "chars": [(ord(c["c"]), ord(c["c"].upper()) + (SC if k >= 4 else LOWER), c["origin"],
                                                c["bbox"]) for k, c in enumerate(first["chars"]) if not c["c"].isspace()]}]
    page = Page(spans, trace)
    d = page.get_text("rawdict")
    pdftext.as_printed(page, d["blocks"][0]["lines"])
    res[name] = {"spans": ["".join(c["c"] for c in s["chars"]) for s in d["blocks"][0]["lines"][0]["spans"]],
                 "traced": page.traced}
out["as_printed"] = res

# script_words: where a smaller span is a superscript or subscript
lines = {
    # 2611.33896v1 Table 1: the symbol font's box reaches below the base's, but its baseline is 0.42 of the base's
    # size higher
    "LoopSpec*": [span("LoopSpec", "LMRoman10-Regular", 7.57, 100.0, 172.5, 180.1, 178.2, 3.75),
                  span("∗", "LMMathSymbols7-Regular", 5.30, 130.5, 171.6, 180.7, 175.0)],
    # a learning rate: the symbol font's minus, then the roman digit, on one raised baseline
    "10^-4": [span("10", "LMRoman10-Regular", 9.96, 100.0, 91.0, 101.0, 98.5),
              span("−", "LMMathSymbols7-Regular", 6.97, 110.0, 87.0, 97.6, 94.9, 6.2),
              span("4", "LMRoman7-Regular", 6.97, 116.2, 89.4, 96.4, 94.9)],
    # tau_c in Palladio: a tall box hides the drop the baseline shows
    "tau_c": [span("τ", "PazoMath-Italic", 9.96, 100.0, 88.0, 101.5, 98.5),
              span("c", "URWPalladioL-Ital", 6.97, 105.0, 91.0, 100.5, 100.0)],
    # a script on a big operator: the box says raised and the cmex glyph's baseline says nothing about height
    "sum^d": [span("P", "CMEX10", 9.96, 100.0, 80.0, 100.0, 80.8, 10.5),
              span("d", "CMMI7", 6.97, 110.6, 79.0, 86.0, 84.0)],
    # 2001.08361 Table 4, as the pipeline measures it (quad corrections off): N_c over N inside a cmex parenthesis. The
    # boxes say nothing, and the parenthesis's baseline is at its top, so it says nothing either: N is no subscript
    "paren N_c": [span("\x14\x00", "CMEX10", 10.0, 380.6, 241.1, 253.5, 241.5, 4.9),
                  span(" N", "CMMI7", 7.0, 390.4, 242.7, 252.9, 247.5, 3.75),
                  span("c", "CMR5", 5.0, 397.9, 249.0, 253.5, 252.5, 3.1)],
    # a base in LM Math Symbols, whose baseline is 0.45 of its box from the top (2611.33896v1's ⊤): the boxes say
    # nothing and its baseline still decides
    "symbol base_j": [span("⊤", "LMMathSymbols10-Regular", 10.0, 100.0, 90.0, 110.0, 99.0, 7.8),
                      span("j", "LMMathItalic7-Italic", 7.0, 107.8, 93.0, 109.0, 101.0, 3.0)],
    # d_model in Helvetica: a shallow drop the boxes catch
    "d_model": [span("d", "HelveticaNeue-Light", 10.0, 100.0, 90.0, 101.0, 98.5, 6.0),
                span("model", "HelveticaNeue-Light", 7.0, 106.1, 93.5, 101.2, 99.2)],
}
# 2611.33402v1 Table 5's head, as its text layer gives it: the bar (CMR10) before c (CMMI10), cmsy's L and W lower
lines["c-bar_L c-bar_W"] = [span("¯", "CMR10", 10.91, 233.2, 99.1, 110.0, 107.6, 5.45),
                            span("c", "CMMI10", 10.91, 233.0, 99.1, 110.0, 107.6, 4.72),
                            span("L", "CMSY8", 7.97, 237.7, 102.9, 110.9, 109.3, 5.83),
                            span("¯", "CMR10", 10.91, 255.0, 99.1, 110.0, 107.6, 5.45),
                            span("c", "CMMI10", 10.91, 254.7, 99.1, 110.0, 107.6, 4.72),
                            span("W", "CMSY8", 7.97, 259.4, 102.9, 110.9, 109.3, 8.41),
                            span(" ", "CMR10", 10.91, 267.8, 100.8, 111.7, 109.3, 7.04),
                            span("¯", "CMR10", 10.91, 346.1, 99.1, 110.0, 107.6, 5.45),
                            span("g", "CMMI10", 10.91, 345.8, 99.1, 110.0, 107.6, 5.2)]
out["script_words"] = {name: [w[4] for w in pdftext.script_words(Page(spans))] for name, spans in lines.items()}


# runin_title: a paragraph's first line (and the next, when the layout reads the title as a line of its own)
def bold(s):
    return dict(s, flags=20)


runin = {
    # 2611.33896v1 p1: "Abstract." in LMSans10-Bold, then the abstract in LMRoman10 on one baseline
    "abstract": [[bold(span("Abstract.", "LMSans10-Bold", 9.9, 80.8, 155.0, 165.0, 162.4, 5.8)),
                  span("Looped language models", "LMRoman10-Regular", 9.9, 133.0, 155.0, 165.0, 162.4)], []],
    # 1512.03385 p2: a \paragraph title, its text in the next layout line on the same baseline; Times bold by name only
    "paragraph": [[span("Residual", "NimbusRomNo9L-Medi", 9.96, 308.9, 216.0, 226.0, 224.1, 4.6),
                   span(" ", "NimbusRomNo9L-Medi", 9.96, 346.0, 216.0, 226.0, 224.1),
                   span("Representations.", "NimbusRomNo9L-Medi", 9.96, 349.4, 216.0, 226.0, 224.1, 4.6)],
                  [span("In image recognition", "NimbusRomNo9L-Regu", 9.96, 427.0, 216.0, 226.0, 224.1)]],
    # no period, a new sentence after it (\paragraph in the article class)
    "no period": [[bold(span("Pre-training data", "CMBX10", 10.0, 72.0, 90.0, 100.0, 98.0)),
                   span("The pre-training procedure", "CMR10", 10.0, 160.0, 90.0, 100.0, 98.0)], []],
    # a heading printed alone on its line: the next line is lower, so it stays a heading
    "heading alone": [[bold(span("1 Introduction", "LMSans10-Bold", 12.0, 72.0, 90.0, 102.0, 100.0))],
                      [span("Large language models", "LMRoman10-Regular", 10.0, 72.0, 110.0, 120.0, 118.0)]],
    # a bold name that starts a sentence: no closing stop, lower case after it
    "bold word": [[bold(span("BERT", "CMBX10", 10.0, 72.0, 90.0, 100.0, 98.0)),
                   span("is a model that", "CMR10", 10.0, 96.0, 90.0, 100.0, 98.0)], []],
    "all bold": [[bold(span("Results.", "CMBX10", 10.0, 72.0, 90.0, 100.0, 98.0)),
                  bold(span("All bold", "CMBX10", 10.0, 120.0, 90.0, 100.0, 98.0))], []],
    "regular start": [[span("Results.", "CMR10", 10.0, 72.0, 90.0, 100.0, 98.0),
                       span("We find", "CMR10", 10.0, 120.0, 90.0, 100.0, 98.0)], []],
    "long": [[bold(span(" ".join(["word"] * 13) + ".", "CMBX10", 10.0, 72.0, 90.0, 100.0, 98.0, 2.0)),
              span("Text", "CMR10", 10.0, 210.0, 90.0, 100.0, 98.0)], []],
}
# the paragraph writer's spans come from text_dict, which gives each span its text
withtext = lambda ss: [dict(s, text="".join(c["c"] for c in s["chars"])) for s in ss]
out["runin"] = {k: pdftext.runin_title(withtext(f), withtext(n)) for k, (f, n) in runin.items()} \
    if hasattr(pdftext, "runin_title") else None


# place_marks: a combining mark the text layer writes after the glyph drawn before it, moved onto the glyph its ink
# lies over. Characters and ink measured on the PDFs (pdftext.mark_ink); each case is (characters as (text, x0, x1),
# the index of the glyph drawn just before the mark, the mark's ink)
def chars(items, y=345.5):
    return [{"c": c, "bbox": (x0, y - 8, x1, y + 3), "origin": (x0, y)} for c, x0, x1 in items]


MACRON, HAT, NOT = "\u0304", "\u0302", "\u0338"
marks = {
    # 2611.26897v1 p6: \bar{\phi} after "mean", the macron's ink over 𝜙
    "mean phi": (chars([("m", 304.0, 311.8), ("e", 311.8, 317.0), ("a", 317.0, 322.5), ("n", 322.5, 328.8),
                        (MACRON, 328.8, 328.8), (" ", 328.8, 331.5), ("𝜙", 331.5, 338.5), (",", 338.5, 341.2)]),
                 3, (334.3, 337.7)),
    # the same in a display: a minus, then the barred 𝜙
    "minus phi": (chars([("−", 245.4, 253.7), (MACRON, 253.7, 253.7), (" ", 253.7, 256.1), ("𝜙", 256.1, 263.0),
                         (")", 263.0, 267.6)]), 0, (258.8, 262.2)),
    # 2611.33896v1 p3: \not before "=", its slash over the "="
    "not equal": (chars([("j", 315.0, 318.3), (NOT, 318.3, 318.3), (" ", 318.3, 323.1), ("=", 323.1, 331.0),
                         (" ", 331.0, 335.0), ("y", 335.0, 340.2)]), 0, (324.5, 329.5)),
    # 2611.26897v1 p21: a hat over "Pr" (TeX's widehat): over two glyphs, so it stays
    "wide hat": (chars([("∶", 243.7, 246.8), (HAT, 246.8, 246.8), (" ", 246.8, 249.8), ("P", 249.8, 256.4),
                        ("r", 256.4, 260.7)]), 0, (250.5, 260.0)),
    # a mark already after its letter stays on it, and is composed
    "in place": (chars([("e", 100.0, 105.0), ("\u0301", 105.0, 105.0), ("t", 105.0, 108.0)]), 0, (100.8, 104.2)),
}
res = {} if hasattr(pdftext, "place_marks") else None
for name, (cs, before, x) in marks.items() if res is not None else ():
    o = cs[before]["origin"]
    ink = {(cs[before + 1]["c"], round(o[0], 2), round(o[1], 2)): x}
    res[name] = "".join(c["c"] for c in pdftext.place_marks(cs, ink))
    res[name + ", no ink"] = "".join(c["c"] for c in pdftext.place_marks(cs, {}))
out["place_marks"] = res

print(json.dumps(out, ensure_ascii=False))
