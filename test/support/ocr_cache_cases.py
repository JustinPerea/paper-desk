"""Cases for test/ocr-cache.test.ts: when meaning._ocr_words reads its cache and when it runs Tesseract again.
Prints JSON. Usage: python3 ocr_cache_cases.py <harness dir> <scratch dir>

Tesseract is a stand-in shell script on PATH: it prints a version and a language folder (both written into the script,
so a new version is a new file, as an upgrade is), logs each OCR call's arguments and the OMP_THREAD_LIMIT it gets, and
prints a fixed TSV. The language folder holds stand-in eng.traineddata and configs/tsv. The caller's own
OMP_THREAD_LIMIT is 8, so the log shows the harness setting it.
"""
import copy
import json
import os
import sys
import types
from pathlib import Path

sys.path.insert(0, sys.argv[1])
# meaning.py imports pymupdf for renders and overlays; _ocr_words uses neither
_TOOLS = types.SimpleNamespace(unset_quad_corrections=lambda on=None: True)   # pdftext switches it at import
sys.modules.setdefault("pymupdf", types.SimpleNamespace(TOOLS=_TOOLS))
import meaning  # noqa: E402

D = Path(sys.argv[2])
BIN, DATA, CACHE = D / "bin", D / "tessdata", D / "paper/cache/ocr"
CALLS = D / "calls"
for d in (BIN, DATA / "configs"):
    d.mkdir(parents=True)
os.environ["PATH"] = f"{BIN}:/usr/bin:/bin"
os.environ["OMP_THREAD_LIMIT"] = "8"
TSV = "\t".join(["level", "page_num", "block_num", "par_num", "line_num", "word_num", "left", "top", "width", "height",
                 "conf", "text"]) + "\n" + "".join(
    "\t".join(["5", "1", "1", "1", "1", str(i), "0", "0", "10", "10", conf, text]) + "\n"
    for i, (conf, text) in enumerate([("96.3", "Accuracy"), ("91.04", "Validation"), ("42", "noise"), ("88", "ab")]))
(D / "tsv").write_text(TSV)


def tesseract(version="tesseract 5.5.1\n leptonica-1.86.0", langs=None, version_rc=0):
    """Writes the stand-in as a new file (a new inode, as an upgrade gives)."""
    langs = f'List of available languages in "{DATA}/" (2):\\neng\\nosd' if langs is None else langs
    tmp = BIN / "tesseract.new"
    tmp.write_text(f"""#!/bin/sh
case "$1" in
  --version) printf '%s\\n' '{version}'; exit {version_rc} ;;
  --list-langs) printf '{langs}\\n'; exit 0 ;;
esac
printf '%s | OMP_THREAD_LIMIT=%s\\n' "$*" "$OMP_THREAD_LIMIT" >> '{CALLS}'
cat '{D / "tsv"}'
""")
    tmp.chmod(0o755)
    os.replace(tmp, BIN / "tesseract")


def calls():
    return CALLS.read_text().splitlines() if CALLS.exists() else []


def entries():
    return sorted(p.name for p in CACHE.glob("*.json")) if CACHE.exists() else []


WROTE = []


def run(img, cache=CACHE):
    before, had = len(calls()), entries()
    words = meaning._ocr_words(img, cache)
    WROTE[:] = sorted(set(entries()) - set(had))
    return {"words": words, "ran": len(calls()) > before, "new entries": len(WROTE), "entries": len(entries()),
            "tmp": sorted(p.name for p in CACHE.glob("*.tmp")) if CACHE.exists() else []}


img1, img2 = D / "fig1.png", D / "fig2.png"
img1.write_bytes(b"\x89PNG one")
img2.write_bytes(b"\x89PNG two")
(DATA / "eng.traineddata").write_bytes(b"eng data")
(DATA / "configs/tsv").write_text("tessedit_create_tsv 1\n")
tesseract()
out = {}
out["first run"] = run(img1)
out["the command line"] = calls()[-1].replace(str(img1.resolve()), "<image>")
first_entry = entries()[0]
out["the same image again"] = run(img1)
out["the entry"] = json.loads((CACHE / first_entry).read_text())
out["another image"] = run(img2)
out["no cache folder"] = run(img1, None)
(DATA / "eng.traineddata").write_bytes(b"eng data, newer")
out["changed eng.traineddata"] = run(img1)
(DATA / "configs/tsv").write_text("tessedit_create_tsv 1\ntessedit_pageseg_mode 11\n")
out["changed configs/tsv"] = run(img1)
tesseract(version="tesseract 5.5.2\n leptonica-1.86.0")
out["a new Tesseract"] = run(img1)
tesseract(version="tesseract 5.5.1\n leptonica-1.87.0")
out["a new Leptonica"] = run(img1)
current = CACHE / WROTE[0]
saved = copy.deepcopy(meaning.OCR_SETTINGS)
meaning.OCR_SETTINGS["min_conf"] = 40
out["changed settings"] = run(img1)
meaning.OCR_SETTINGS.clear()
meaning.OCR_SETTINGS.update(copy.deepcopy(saved))
meaning.OCR_SETTINGS["env"]["OMP_THREAD_LIMIT"] = "2"
out["a changed thread limit"] = run(img1)
out["the thread limit Tesseract got"] = calls()[-1].split(" | ")[-1]
meaning.OCR_SETTINGS.clear()
meaning.OCR_SETTINGS.update(copy.deepcopy(saved))
out["the settings restored"] = run(img1)
# img1's entry under the current key: spoil it, then give it other shapes
current.write_text('{"accuracy": 96.3,')
out["an unreadable entry"] = run(img1)
out["an unreadable entry, rewritten"] = json.loads(current.read_text())
for name, bad in (("a list", "[1, 2]"), ("a string confidence", '{"accuracy": "96.3"}'),
                  ("a true confidence", '{"accuracy": true}'), ("NaN", '{"accuracy": NaN}')):
    current.write_text(bad)
    out[f"an entry holding {name}"] = run(img1)
tesseract(langs="")
out["no language folder listed"] = run(img1)
tesseract()
(DATA / "eng.traineddata").unlink()
out["no eng.traineddata"] = run(img1)
(DATA / "eng.traineddata").write_bytes(b"eng data, newer")
tesseract(version_rc=1)
out["--version fails"] = run(img1)
tesseract()
out["all parts known again"] = run(img1)
# a write that fails after its .tmp file exists, and a cache folder that can't be written: the words still count
img3 = D / "fig3.png"
img3.write_bytes(b"\x89PNG three")
real_replace = meaning.os.replace


def failing_replace(src, dst, **kw):
    raise OSError("no space left on device")


meaning.os.replace = failing_replace
try:
    out["a write that fails"] = run(img3)
finally:
    meaning.os.replace = real_replace
CACHE.chmod(0o555)
try:
    out["a cache folder that can't be written"] = run(img3)
finally:
    CACHE.chmod(0o755)
out["the same image, writable again"] = run(img3)
# Entries and folders the validator did not write itself: each is a miss, Tesseract runs again, and nothing is
# written through them. The planted words would pass every other check of an entry.
e3, planted = WROTE[0], '{"planted": 99.0}'


def entry_state(p):
    return {"symlink": p.is_symlink(), "mode": oct(p.lstat().st_mode & 0o777), "words": json.loads(p.read_text())}


outside = D / "outside.json"
outside.write_text(planted)
(CACHE / e3).unlink()
(CACHE / e3).symlink_to(outside)
out["a symlinked entry"] = run(img3)
out["the symlink's target after it"] = json.loads(outside.read_text())
out["the entry after it"] = entry_state(CACHE / e3)
(CACHE / e3).write_text(planted)
(CACHE / e3).chmod(0o664)
out["a group-writable entry"] = run(img3)
out["the group-writable entry after it"] = entry_state(CACHE / e3)
(CACHE / e3).unlink()
os.mkfifo(CACHE / e3)
out["a FIFO entry"] = run(img3)


def other_folder(cache, folder):
    """img3 through a cache folder other than CACHE; folder holds one planted entry under img3's name."""
    before = len(calls())
    words = meaning._ocr_words(img3, cache)
    return {"words": words, "ran": len(calls()) > before,
            "folder as planted": sorted(p.name for p in folder.iterdir()) == [e3] and (folder / e3).read_text() == planted}


elsewhere = D / "elsewhere"
elsewhere.mkdir()
(elsewhere / e3).write_text(planted)
(D / "paper2/cache").mkdir(parents=True)
(D / "paper2/cache/ocr").symlink_to(elsewhere)
out["a symlinked cache folder"] = other_folder(D / "paper2/cache/ocr", elsewhere)
shared = D / "paper3/cache/ocr"
shared.mkdir(parents=True)
(shared / e3).write_text(planted)
shared.chmod(0o775)
out["a group-writable cache folder"] = other_folder(shared, shared)
before = len(calls())
words = meaning._ocr_words(img3, D / "paper4/cache/ocr")
out["a new cache folder"] = {"words": words, "ran": len(calls()) > before,
                             "mode": oct((D / "paper4/cache/ocr").stat().st_mode & 0o777),
                             "entries": len(list((D / "paper4/cache/ocr").glob("*.json")))}
print(json.dumps(out))
