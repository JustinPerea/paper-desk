"""Cases for test/image-text.test.ts: meaning.image_text_verdict, the check of what a raster figure's transcription says
it read off the image, and its OCR passes. Prints JSON. Usage: python3 image_text_cases.py <harness dir> <scratch dir>
<part>, where part is:
- rules: the verdict on given OCR reads (no Tesseract, no image);
- passes: the passes through a stand-in Tesseract on PATH that logs each call and prints a TSV chosen by the image's
  file name and the language, with images made by pymupdf (the harness's own Python);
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


def verdict(lines, reads, greek=None):
    """The verdict on lines when pass p reads reads[p] (a list of texts, all at confidence 90; a missing pass reads
    nothing) and the Greek data reads greek (None: not installed), with the passes asked for and the Greek reads."""
    asked, greek_asked = [], []

    def read(name):
        asked.append(name)
        return {t: 90.0 for t in reads.get(name, [])}

    def read_greek():
        greek_asked.append(1)
        return None if greek is None else {t: 90.0 for t in greek}

    v = meaning.image_text_verdict(lines, read, read_greek)
    return {"ok": v["ok"], "reasons": v["reasons"], "passes": v["passes"], "asked": asked, "greek asked": len(greek_asked),
            "unchecked": v["unchecked"], "words": v["words"], "numbers": v["numbers"]}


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
    out["sigma, read by the Greek data"] = verdict(["sigma"], {}, greek=["σ"])
    out["Sigma, read as a capital"] = verdict(["Sigma"], {}, greek=["Σ"])
    out["sigma, read as a final sigma"] = verdict(["sigma"], {}, greek=["ς"])
    out["sigma, Greek data not installed"] = verdict(["sigma"], {}, greek=None)
    out["tau, where the Greek data reads sigma"] = verdict(["tau"], {}, greek=["σ"])
    out["alpha, where the Greek data reads alpha"] = verdict(["alpha"], {}, greek=["α"])
    out["eta, where the Greek data reads a capital eta (a Latin H)"] = verdict(["eta"], {}, greek=["Η"])
    out["Beta, printed as a word"] = verdict(["Beta version"], {"as_is": ["Beta", "version"]})
    out["no Greek name, so no Greek read"] = verdict(["Cost"], {"as_is": ["Cost"]}, greek=["σ"])
    out["12 short words unread"] = verdict(["a b c d e f g h i j k l"], {})
    out["13 short words unread"] = verdict(["a b c d e f g h i j k l m"], {})
    out["12 short words and a spelled form unread"] = verdict(["a b c d e f g h i j k l above"], {})
    out["no text"] = verdict([], {})
    out["the passes, in order"] = list(meaning.IMAGE_TEXT["passes"])
    out["the listed short words"] = sorted(meaning.IMAGE_TEXT_SHORT)
    out["Greek names no letter vouches for"] = sorted(k for k, v in meaning.GREEK_NAMES.items() if not v)
    out["Read lines"] = meaning._read_lines(
        "Type: <!-- model text -->A chart<!-- end model text -->\n\n"
        "- Read: <!-- model text -->Cost per page<!-- end model text -->\n"
        "- Read: unmarked line\n"
        " - Read: indented, not a Read line\n"
        "**Reading.** <!-- model text -->- Read: inside the reading<!-- end model text -->\n")

if PART == "passes":
    import hashlib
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

    # the as_is image reads "Cost" and noise; turned reads "Value"; each grey pass and upscaled read "7.5"; Greek σ
    tsv("fig", [("96.3", "Cost"), ("42", "Accuracy")])
    tsv("turned", [("91", "Value")])
    for p in ("grey160", "grey96", "grey128", "upscaled"):
        tsv(p, [("88", "7.5")])
    tsv("ell", [("93", "σ")])
    (BIN / "tesseract").write_text(f"""#!/bin/sh
case "$1" in
  --version) printf 'tesseract 5.5.1\\n leptonica-1.86.0\\n'; exit 0 ;;
  --list-langs) printf 'List of available languages in "{DATA}/" (2):\\neng\\nell\\n'; exit 0 ;;
esac
printf '%s\\n' "$*" >> '{CALLS}'
case "$*" in *"-l ell"*) cat '{D}/ell.tsv'; exit 0 ;; esac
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

    def images():
        return [l.split()[0] for l in CALLS.read_text().splitlines()]

    def entries():
        return sorted(p.name for p in CACHE.glob("*.json")) if CACHE.exists() else []

    def reset():
        meaning._RUN_TOKENS.clear()
        meaning.WARNINGS.clear()

    def check(lines):
        return meaning.image_text_verdict(lines, lambda n: meaning._image_tokens(img, n, CACHE),
                                          lambda: meaning._image_tokens(img, "as_is", CACHE, lang="ell"))

    out["identity without the Greek data"] = meaning._ocr_identity(meaning._tesseract())["data"].get("ell.traineddata", "absent")
    # the recall check's read, then the image-text check: as_is costs no second call
    words = meaning._ocr_words(img, CACHE)
    n0 = len(calls())
    v = check(["Cost"])
    out["as_is after the recall check"] = {"words": words, "ok": v["ok"], "calls": len(calls()) - n0, "entries": len(entries())}
    reset()
    v = check(["Cost Value 7.5 sigma"])
    out["Greek data not installed"] = {"ok": v["ok"], "reasons": v["reasons"], "passes": v["passes"],
                                       "warnings": list(meaning.WARNINGS), "calls": calls()[n0:]}
    (DATA / "ell.traineddata").write_bytes(b"ell data")
    out["identity with the Greek data"] = meaning._ocr_identity(meaning._tesseract())["data"]["ell.traineddata"] == hashlib.sha256(b"ell data").hexdigest()
    reset()
    n1 = len(calls())
    v = check(["Cost Value 7.5 sigma"])
    out["a cold cache"] = {"ok": v["ok"], "passes": v["passes"], "calls": calls()[n1:], "entries": len(entries())}
    reset()
    n2 = len(calls())
    v = check(["Cost Value 7.5 sigma"])
    out["a warm cache"] = {"ok": v["ok"], "passes": v["passes"], "calls": len(calls()) - n2}
    reset()
    n3 = len(calls())
    v = check(["Cost Value"])
    out["what stops the chain"] = {"ok": v["ok"], "passes": v["passes"], "calls": len(calls()) - n3}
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
        v = meaning.image_text_verdict(lines, lambda n: meaning._image_tokens(p, n), lambda: meaning._image_tokens(p, "as_is", lang="ell"))
        return {"ok": v["ok"], "reasons": v["reasons"]}

    cost = img("cost", [("Cost 7.5", "helv")])
    latin_a = img("latin_a", [("a", "tiro"), ("= 0.5", "helv")])
    out["Cost 7.5 written as printed"] = check(cost, ["Cost 7.5"])
    out["Cost 7.5 written Cost 75"] = check(cost, ["Cost 75"])
    out["Cost 7.5 written Price 7.5"] = check(cost, ["Price 7.5"])
    out["a Latin a written alpha"] = check(latin_a, ["alpha = 0.5"])
    out["a Latin a written a"] = check(latin_a, ["a = 0.5"])

if PART == "figure":
    STUB = {}
    meaning._paper_vocab = lambda P, man: {"accuracy", "validation"}
    meaning._raster_image = lambda P, man, f, vector=False: D / "img" / P.name / "fig.png"
    meaning._ocr_words = lambda img, cache=None: {"accuracy": 95.0}
    meaning._image_tokens = lambda img, name, cache=None, lang="eng": STUB.get((img.parent.name, name, lang), {})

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
        for (p, lang), texts in reads.items():
            STUB[(name, p, lang)] = {t: 90.0 for t in texts}
        man = {"route": "pdf", "figures": [f], "equations": [], "text_pdf": "raw/paper.pdf"}
        meaning.WARNINGS.clear()
        rep, fails = meaning.check_figure_text(P, P / "out", man)
        return {"fails": fails, "report": [l for l in rep if l.startswith("- Figure")]}

    O, C = meaning._BLOCKS["model_text"]["open"], meaning._BLOCKS["model_text"]["close"]

    def file(read_lines):
        return (f"Type: {O}A bar chart{C}\n\nThe figure has no text layer: its labels were read off the image.\n\n"
                + "".join(f"- Read: {O}{t}{C}\n" for t in read_lines)
                + f"\n**Reading.** {O}Accuracy rises.{C}\n")

    out["image text read"] = paper("p_read", file(["Accuracy 0.9"]), {("as_is", "eng"): ["Accuracy", "0.9"]})
    out["image text with an invented word"] = paper("p_word", file(["Accuracy Validation"]), {("as_is", "eng"): ["Accuracy"]})
    out["image text with an invented number"] = paper("p_number", file(["Accuracy 0.95"]), {("as_is", "eng"): ["Accuracy", "0.9"]})
    out["the refused figure's file removed"] = paper("p_removed", None, {("as_is", "eng"): ["Accuracy"]})
    out["Read lines in a figure with printed lines"] = paper(
        "p_printed", f"**Text printed in the figure**:\n\n- Accuracy\n\n- Read: {O}Validation{C}\n", {}, printed=["Accuracy"])

print(json.dumps(out, ensure_ascii=False))
