"""Cases for test/image-text.test.ts: meaning.image_text_verdict, the check of what a raster figure's transcription says
it read off the image, and its OCR passes. Prints JSON. Usage: python3 image_text_cases.py <harness dir> <scratch dir>
<part>, where part is:
- rules: the verdict on given OCR reads (no Tesseract, no image);
- passes: the passes through a stand-in Tesseract on PATH that logs each call and prints a TSV chosen by the image's
  file name, with images made by pymupdf (the harness's own Python);
- real: the installed Tesseract on images pymupdf draws (the harness's own Python);
- figure: meaning.check_figure_text on a paper folder built here, OCR stubbed.
"""
import json
import os
import sys
import types
from pathlib import Path

sys.path.insert(0, sys.argv[1])
D, PART = Path(sys.argv[2]), sys.argv[3]
D.mkdir(parents=True, exist_ok=True)
if PART in ("rules", "figure"):
    sys.modules.setdefault("pymupdf", types.ModuleType("pymupdf"))
import meaning  # noqa: E402

out = {}


def verdict(lines, reads):
    """The verdict on lines when pass p reads reads[p] (a list of texts, all at confidence 90; a missing pass reads
    nothing), with the passes asked for."""
    asked = []

    def read(name):
        asked.append(name)
        return {t: 90.0 for t in reads.get(name, [])}

    v = meaning.image_text_verdict(lines, read)
    return {"ok": v["ok"], "reasons": v["reasons"], "passes": v["passes"], "asked": asked,
            "unchecked": v["unchecked"], "words": v["words"], "numbers": v["numbers"]}


def everywhere(*texts):
    """Every pass reads texts."""
    return {p: list(texts) for p in meaning.IMAGE_TEXT["passes"]}


if PART == "rules":
    every = {p: [] for p in meaning.IMAGE_TEXT["passes"]}
    out["all read in the first pass"] = verdict(["Cost per page 0.5"], {"as_is": ["Cost", "per", "page", "0.5"]})
    out["a word read only once turned"] = verdict(["Cost", "Value"], {"as_is": ["Cost"], "turned": ["Value"]})
    out["a word read only upscaled"] = verdict(["Cost", "Value"], {"as_is": ["Cost"], "upscaled": ["Value"]})
    out["a word no pass reads"] = verdict(["Cost Accuracy"], {**every, "as_is": ["Cost"]})
    out["a word read in two parts"] = verdict(["Validation"], {"as_is": ["Valid", "ation"]})
    out["a listed short word unread"] = verdict(["not significant"], {"as_is": ["significant"]})
    out["a listed short word read"] = verdict(["not significant"], {"as_is": ["not", "significant"]})
    out["7.5 read as 75"] = verdict(["Cost 7.5"], {"as_is": ["Cost", "75"]})
    out["75 read as 7.5"] = verdict(["Cost 75"], {"as_is": ["Cost", "7.5"]})
    out["7.5 read"] = verdict(["Cost 7.5"], {"as_is": ["Cost", "7.5"]})
    out["1,000 read as 1.000"] = verdict(["1,000"], {"as_is": ["1.000"]})
    out["10 squared, read as 10 with a superscript 2"] = verdict(["10 squared"], {"as_is": ["10²"]})
    out["102, read as 10 with a superscript 2"] = verdict(["102"], {"as_is": ["10²"]})
    out["Cramer, printed with an accent"] = verdict(["Cramer"], {"as_is": ["Cramér"]})
    out["above, with its symbol read"] = verdict(["above 50"], {"as_is": ["≥50"]})
    out["above, unread"] = verdict(["above 50"], {"as_is": ["50"]})
    # a Greek letter's name is refused, before any pass, whatever OCR would read: its letter, its name as a word, or
    # the Latin letter it looks like
    out["sigma, where every pass reads σ, ς, Σ and the word sigma"] = verdict(["sigma = 2"], everywhere("σ", "ς", "Σ", "sigma", "=", "2"))
    out["Sigma, where every pass reads Σ and Sigma"] = verdict(["Sigma"], everywhere("Σ", "Sigma"))
    out["alpha, where every pass reads a Latin a and α"] = verdict(["alpha = 0.5"], everywhere("a", "α", "=", "0.5"))
    out["eta, where every pass reads n, h and η"] = verdict(["eta"], everywhere("n", "h", "η", "H"))
    out["tau, where every pass reads t and τ"] = verdict(["tau 3"], everywhere("t", "T", "τ", "3"))
    out["Beta, printed as a word"] = verdict(["Beta version"], everywhere("Beta", "version"))
    out["every Greek name, each read as a word"] = {n: verdict([n], everywhere(n))["ok"] for n in sorted(meaning.GREEK_NAMES)}
    # a name is a whole word: a longer word holding one is a word like any other
    out["alphabet and pipeline, read"] = verdict(["alphabet pipeline"], {"as_is": ["alphabet", "pipeline"]})
    out["12 short words unread"] = verdict(["a b c d e f g h i j k l"], {})
    out["13 short words unread"] = verdict(["a b c d e f g h i j k l m"], {})
    out["12 short words and a spelled form unread"] = verdict(["a b c d e f g h i j k l above"], {})
    out["no text"] = verdict([], {})
    out["the passes, in order"] = list(meaning.IMAGE_TEXT["passes"])
    out["the listed short words"] = sorted(meaning.IMAGE_TEXT_SHORT)
    out["the Greek names"] = sorted(meaning.GREEK_NAMES)
    out["Read lines"] = meaning._read_lines(
        "Type: <!-- model text -->A chart<!-- end model text -->\n\n"
        "- Read: <!-- model text -->Cost per page<!-- end model text -->\n"
        "- Read: unmarked line\n"
        " - Read: indented, not a Read line\n"
        "**Reading.** <!-- model text -->- Read: inside the reading<!-- end model text -->\n")

if PART == "passes":
    import pymupdf
    BIN, DATA, CACHE, CALLS = D / "bin", D / "tessdata", D / "paper/cache/ocr", D / "calls"
    for d in (BIN, DATA / "configs"):
        d.mkdir(parents=True)
    os.environ["PATH"] = f"{BIN}:/usr/bin:/bin"
    HEAD = "\t".join(["level", "page_num", "block_num", "par_num", "line_num", "word_num", "left", "top", "width",
                      "height", "conf", "text"])

    def tsv(name, rows):
        (D / f"{name}.tsv").write_text(HEAD + "\n" + "".join(
            "\t".join(["5", "1", "1", "1", "1", str(i), "0", "0", "10", "10", conf, text]) + "\n"
            for i, (conf, text) in enumerate(rows)))

    # the as_is image reads "Cost" and noise; turned reads "Value"; each grey pass and upscaled read "7.5" and σ
    tsv("fig", [("96.3", "Cost"), ("42", "Accuracy")])
    tsv("turned", [("91", "Value")])
    for p in ("grey160", "grey96", "grey128", "upscaled"):
        tsv(p, [("88", "7.5"), ("93", "σ")])
    (BIN / "tesseract").write_text(f"""#!/bin/sh
case "$1" in
  --version) printf 'tesseract 5.5.1\\n leptonica-1.86.0\\n'; exit 0 ;;
  --list-langs) printf 'List of available languages in "{DATA}/" (2):\\neng\\nell\\n'; exit 0 ;;
esac
printf '%s\\n' "$*" >> '{CALLS}'
name=$(basename "$1" .png)
cat "{D}/$name.tsv"
""")
    (BIN / "tesseract").chmod(0o755)
    (DATA / "eng.traineddata").write_bytes(b"eng data")
    (DATA / "configs/tsv").write_text("tessedit_create_tsv 1\n")
    img = D / "img/fig.png"
    img.parent.mkdir()
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 4, 2), False)
    pix.set_rect(pix.irect, (200, 100, 50))
    pix.save(img)

    def calls():
        """Each Tesseract call as the name of the image it read and its language."""
        return [f"{Path(c.split()[0]).name} {c.split()[c.split().index('-l') + 1]}" for c in CALLS.read_text().splitlines()] \
            if CALLS.exists() else []

    def entries_in(cache):
        return sorted(p.name for p in cache.glob("*.json")) if cache.exists() else []

    def images():
        return [l.split()[0] for l in CALLS.read_text().splitlines()]

    def entries():
        return sorted(p.name for p in CACHE.glob("*.json")) if CACHE.exists() else []

    def reset():
        meaning._RUN_TOKENS.clear()
        meaning.WARNINGS.clear()

    def check(lines, cache=CACHE):
        return meaning.image_text_verdict(lines, lambda n: meaning._image_tokens(img, n, cache))

    # Greek data installed beside eng: the identity, and so the cache key, holds only what the check reads with
    (DATA / "ell.traineddata").write_bytes(b"ell data")
    out["the OCR identity's language data"] = sorted(meaning._ocr_identity(meaning._tesseract())["data"])
    # the recall check's read, then the image-text check: as_is costs no second call
    words = meaning._ocr_words(img, CACHE)
    n0 = len(calls())
    v = check(["Cost"])
    out["as_is after the recall check"] = {"words": words, "ok": v["ok"], "calls": len(calls()) - n0, "entries": len(entries())}
    # a Greek name: refused before any pass, so no Tesseract call, though the grey passes read σ
    reset()
    n1 = len(calls())
    v = check(["Cost Value 7.5 sigma"])
    out["a Greek name"] = {"ok": v["ok"], "reasons": v["reasons"], "passes": v["passes"], "calls": calls()[n1:],
                           "warnings": list(meaning.WARNINGS)}
    # an empty cache: one call per pass the chain needs, each pass its own entry
    COLD = D / "paper2/cache/ocr"
    reset()
    n2 = len(calls())
    v = check(["Cost Value 7.5"], COLD)
    out["a cold cache"] = {"ok": v["ok"], "passes": v["passes"], "calls": calls()[n2:], "entries": len(entries_in(COLD))}
    reset()
    n3 = len(calls())
    v = check(["Cost Value 7.5"], COLD)
    out["a warm cache"] = {"ok": v["ok"], "passes": v["passes"], "calls": len(calls()) - n3}
    reset()
    n4 = len(calls())
    v = check(["Cost Value"], COLD)
    out["what stops the chain"] = {"ok": v["ok"], "passes": v["passes"], "calls": len(calls()) - n4}
    # each pass's image as Tesseract got it: the turn and the threshold, read back from the files the stand-in logged
    out["pass images removed"] = not any(Path(p).exists() for p in images() if Path(p).name != "fig.png")

if PART == "real":
    import pymupdf

    def img(name, parts, size=48):
        doc = pymupdf.open()
        page = doc.new_page(width=480, height=140)
        x = 24
        for text, font in parts:
            page.insert_text((x, 90), text, fontsize=size, fontname=font)
            x += pymupdf.get_text_length(text, fontname=font, fontsize=size) + 12
        p = D / f"{name}.png"
        page.get_pixmap(dpi=150).save(p)
        return p

    def check(p, lines):
        v = meaning.image_text_verdict(lines, lambda n: meaning._image_tokens(p, n))
        return {"ok": v["ok"], "reasons": v["reasons"]}

    cost = img("cost", [("Cost 7.5", "helv")])
    latin_a = img("latin_a", [("a", "tiro"), ("= 0.5", "helv")])
    sigma = img("sigma", [("s", "symb"), ("= 2", "helv")])      # Symbol's s is σ: the image prints σ = 2
    out["Cost 7.5 written as printed"] = check(cost, ["Cost 7.5"])
    out["Cost 7.5 written Cost 75"] = check(cost, ["Cost 75"])
    out["Cost 7.5 written Price 7.5"] = check(cost, ["Price 7.5"])
    out["Cost 7.5 with a Greek name added"] = check(cost, ["Cost 7.5", "sigma"])
    out["a Latin a written alpha"] = check(latin_a, ["alpha = 0.5"])
    out["a Latin a written a"] = check(latin_a, ["a = 0.5"])
    out["a printed sigma written sigma"] = check(sigma, ["sigma = 2"])

if PART == "figure":
    STUB = {}
    meaning._paper_vocab = lambda P, man: {"accuracy", "validation"}
    meaning._raster_image = lambda P, man, f, vector=False: D / "img" / P.name / "fig.png"
    meaning._ocr_words = lambda img, cache=None: {"accuracy": 95.0}
    meaning._image_tokens = lambda img, name, cache=None: STUB.get((img.parent.name, name), {})

    def paper(name, transcription, reads, printed=None):
        P = D / name
        for d in ("agent/figures", "work/charts", "out/figures", "raw"):
            (P / d).mkdir(parents=True, exist_ok=True)
        (D / "img" / name).mkdir(parents=True, exist_ok=True)
        f = {"number": 1, "id": "fig1", "sources": ["fig1.png"]}
        if printed:
            (P / "work/charts/fig1.json").write_text(json.dumps({"text_blocks": [{"text": "\n".join(printed)}]}))
        if transcription is not None:
            (P / "agent/figures/fig1.md").write_text(transcription)
        for p, texts in reads.items():
            STUB[(name, p)] = {t: 90.0 for t in texts}
        man = {"route": "pdf", "figures": [f], "equations": [], "text_pdf": "raw/paper.pdf"}
        meaning.WARNINGS.clear()
        rep, fails = meaning.check_figure_text(P, P / "out", man)
        return {"fails": fails, "report": [l for l in rep if l.startswith("- Figure")]}

    O, C = meaning._BLOCKS["model_text"]["open"], meaning._BLOCKS["model_text"]["close"]

    def file(read_lines):
        return (f"Type: {O}A bar chart{C}\n\nThe figure has no text layer: its labels were read off the image.\n\n"
                + "".join(f"- Read: {O}{t}{C}\n" for t in read_lines)
                + f"\n**Reading.** {O}Accuracy rises.{C}\n")

    out["image text read"] = paper("p_read", file(["Accuracy 0.9"]), {"as_is": ["Accuracy", "0.9"]})
    out["image text with an invented word"] = paper("p_word", file(["Accuracy Validation"]), {"as_is": ["Accuracy"]})
    out["image text with an invented number"] = paper("p_number", file(["Accuracy 0.95"]), {"as_is": ["Accuracy", "0.9"]})
    out["image text naming a Greek letter"] = paper("p_greek", file(["Accuracy sigma 0.9"]),
                                                    {p: ["Accuracy", "sigma", "σ", "0.9"] for p in meaning.IMAGE_TEXT["passes"]})
    out["the refused figure's file removed"] = paper("p_removed", None, {"as_is": ["Accuracy"]})
    out["Read lines in a figure with printed lines"] = paper(
        "p_printed", f"**Text printed in the figure**:\n\n- Accuracy\n\n- Read: {O}Validation{C}\n", {}, printed=["Accuracy"])

print(json.dumps(out, ensure_ascii=False))
