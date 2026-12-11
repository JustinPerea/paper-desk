#!/usr/bin/env python3
"""Stage 1c (PDF route): detect scanned/image-only PDFs and inject a searchable OCR text layer.

When a PDF has almost no embedded text (< 25 words/page on average) and at least half of its pages
contain large raster scans (>= 35% of page area), this stage leaves raw/paper.pdf untouched, runs
Tesseract OCR via PyMuPDF (`Pixmap.pdfocr_tobytes`) to produce a searchable PDF at work/ocr.pdf with
matching page geometry and metadata, and writes work/ocr_prepass.json.

On born-digital PDFs with an embedded text layer, this stage is a fast no-op.
usage: ocr_pdf.py <paper_dir> [--force] [--dpi 300] [--lang eng]
"""
import argparse, json, pathlib, re, shutil, sys
import safe_exec
import pymupdf

import pdftext  # noqa: F401  (how glyph boxes are measured, the same in every harness process)


def inspect_pdf(pdf_path):
    """Return scan diagnostics: total pages, words per page, and count of scan-like pages."""
    doc = pymupdf.open(str(pdf_path))
    pages = len(doc)
    total_words = 0
    scan_pages = 0
    image_pages = 0
    page_stats = []
    for pg in doc:
        words = len(re.findall(r"[A-Za-z0-9]{2,}", pg.get_text("text")))
        total_words += words
        area = max(1.0, pg.rect.width * pg.rect.height)
        img_area = 0.0
        for img in pg.get_images(full=True):
            for r in pg.get_image_rects(img[0]):
                img_area += max(0.0, r.width * r.height)
        img_cov = min(1.0, img_area / area)
        if img_cov >= 0.35:
            image_pages += 1
        is_scan = words < 15 and img_cov >= 0.35
        if is_scan:
            scan_pages += 1
        page_stats.append({"words": words, "img_cov": round(img_cov, 3), "is_scan": is_scan})
    doc.close()
    avg_words = total_words / max(1, pages)
    needs_ocr = pages > 0 and avg_words < 25.0 and (scan_pages / pages) >= 0.5
    scanned_with_text = pages > 0 and not needs_ocr and (image_pages / pages) >= 0.5
    return {
        "pages": pages,
        "words": total_words,
        "avg_words_per_page": round(avg_words, 2),
        "scan_pages": scan_pages,
        "image_pages": image_pages,
        "needs_ocr": needs_ocr,
        "scanned_with_embedded_text": scanned_with_text,
    }


def ocr_paper(paper_dir, force=False, dpi=300, lang="eng"):
    P = pathlib.Path(paper_dir)
    pdf = P / "raw/paper.pdf"
    marker = P / "work/ocr_prepass.json"
    if not pdf.exists():
        return {"ran": False, "reason": "no raw/paper.pdf"}
    if marker.exists() and not force:
        info = json.loads(marker.read_text())
        print(f"ocr_pdf: already OCR'd ({info.get('pages_ocred')}/{info.get('pages')} pages, {info.get('words_after')} words)")
        return info

    diag = inspect_pdf(pdf)
    if not diag["needs_ocr"] and not force:
        if diag.get("scanned_with_embedded_text"):
            print(
                f"ocr_pdf: scanned PDF with pre-existing embedded text layer ({diag['words']} words across "
                f"{diag['pages']} pages, {diag['image_pages']}/{diag['pages']} full-image pages); skipped "
                f"(pass --ocr force to re-OCR from scan images)"
            )
        else:
            print(f"ocr_pdf: born-digital text layer present ({diag['words']} words across {diag['pages']} pages); skipped")
        return {"ran": False, **diag}

    tess = safe_exec.which("tesseract")
    if not tess:
        raise SystemExit(
            f"ocr_pdf: {pdf} appears to be a scanned/image-only PDF ({diag['words']} words across {diag['pages']} pages), "
            "but `tesseract` is not installed on PATH. Install tesseract and re-run."
        )

    ocr_pdf = P / "work/ocr.pdf"
    ocr_pdf.parent.mkdir(parents=True, exist_ok=True)
    src = pymupdf.open(str(pdf))
    out = pymupdf.open()
    meta = dict(src.metadata or {})
    pages_ocred = 0
    for i, pg in enumerate(src):
        words = len(re.findall(r"[A-Za-z0-9]{2,}", pg.get_text("text")))
        if words >= 15 and not force:
            out.insert_pdf(src, from_page=i, to_page=i)
            continue
        pix = pg.get_pixmap(dpi=dpi)
        ocr_bytes = pix.pdfocr_tobytes(language=lang)
        ocr_doc = pymupdf.open("pdf", ocr_bytes)
        new_pg = out.new_page(width=pg.rect.width, height=pg.rect.height)
        new_pg.show_pdf_page(new_pg.rect, ocr_doc, 0)
        ocr_doc.close()
        pages_ocred += 1
    out.set_metadata(meta)
    tmp_pdf = P / "work/.ocr_tmp.pdf"
    out.save(str(tmp_pdf), deflate=True)
    out.close()
    src.close()
    tmp_pdf.replace(ocr_pdf)
    # Invalidate stale Docling layout cache from any prior pre-OCR run
    shutil.rmtree(P / "work/docling", ignore_errors=True)

    after = inspect_pdf(ocr_pdf)
    info = {
        "ran": True,
        "engine": "pymupdf+tesseract",
        "dpi": dpi,
        "lang": lang,
        "pages": diag["pages"],
        "pages_ocred": pages_ocred,
        "words_before": diag["words"],
        "words_after": after["words"],
        "ocr_pdf": "work/ocr.pdf",
        "original_scan": "raw/paper.pdf",
    }
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text(json.dumps(info, indent=1) + "\n")
    print(f"ocr_pdf: OCR'd {pages_ocred}/{diag['pages']} scanned page(s) ({diag['words']} -> {after['words']} words)")
    return info


def main(argv=None):
    ap = argparse.ArgumentParser(description="Detect scanned PDFs and inject a searchable Tesseract OCR text layer")
    ap.add_argument("paper_dir", help="Path to paper directory")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--dpi", type=int, default=300)
    ap.add_argument("--lang", default="eng")
    args = ap.parse_args(argv)
    ocr_paper(args.paper_dir, force=args.force, dpi=args.dpi, lang=args.lang)


if __name__ == "__main__":
    main()
