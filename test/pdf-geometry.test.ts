import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * All PDF readers in the harness measure glyph boxes the same way. PyMuPDF's quad corrections make every box as tall
 * as the font size; without them a box runs from the font's ascender to its descender. pymupdf4llm switches them off
 * when it is imported, which only assemble_pdf.py does, so the writer and validate.py (or chart_points.py, run as
 * its own process) measured one PDF with different boxes. pdftext.py now switches them off when it is imported, and
 * every import of pymupdf in the harness has pdftext imported beside it. test/support/pdf-geometry.py reads the
 * harness's source, and with the harness's Python it also imports each module that reads PDFs.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const SCRIPT = join(ROOT, "test/support/pdf-geometry.py");
const PY = process.env.PAPER_EXTRACT_PYTHON;

type Out = {
  readers: string[];
  missing: string[];
  probes: string[];
  switch: boolean;
  others: string[];
  setting?: Record<string, Record<"before" | "after" | "absent", string>>;
};

function run(python?: string): Out {
  const args = python ? [SCRIPT, HARNESS, "--run"] : [SCRIPT, HARNESS];
  const r = runPython(args, python ? { python, timeout: 600_000 } : {});
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
}

test("every import of pymupdf in the harness has pdftext imported beside it, and pdftext switches the corrections off", { skip: !hasPython }, () => {
  const out = run();
  // validate.py and the writer, the chart readers, the OCR step, fetch.py's title and the page-1 venue lines
  for (const m of ["assemble_pdf", "validate", "chart_points", "raster_chart", "crop_read", "ocr_pdf", "fetch", "views"]) {
    assert.ok(out.readers.some((r) => r.startsWith(`${m}:`)), `${m} reads PDFs`);
  }
  assert.deepEqual(out.missing, []);
  assert.equal(out.switch, true);
  assert.deepEqual(out.others, [], "nothing else in the harness sets the quad corrections");
  // cli.py imports pymupdf only to see whether this Python has it
  assert.ok(out.probes.every((p) => p.startsWith("cli:")), out.probes.join(", "));
});

test("each module that reads PDFs leaves the corrections off whether pymupdf4llm is imported before it, after it or not at all", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  const setting = run(PY).setting!;
  for (const m of ["assemble_pdf", "validate", "chart_points", "raster_chart", "crop_read", "ocr_pdf", "meaning", "glyphs", "eqlayout", "pdftext"]) {
    assert.deepEqual(setting[m], { before: "True", after: "True", absent: "True" }, m);
  }
  for (const [m, by] of Object.entries(setting)) assert.deepEqual(by, { before: "True", after: "True", absent: "True" }, m);
});
