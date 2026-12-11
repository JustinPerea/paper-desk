import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * Text a figure or a code listing prints, kept out of the body's paragraphs and headings
 * (harness/assemble_pdf.py): a block set in a fixed-width font is a code fence (fixed_width_block, code_block), and a
 * captioned figure takes the labels and text the layout model gave as separate blocks (claim_figure_text).
 * test/support/figure-text-cases.py runs them on the blocks below.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const skip = !hasPython && "no python3 on this machine";

type Box = [number, number, number, number];
type Span = [string, string, number] | [string, string, number, Box];
type Block = { cls: string; rect: Box; spans: Span[]; lines?: string[]; caption?: boolean };
type Claim = { region: Box; caption: Box; prose?: Box[]; objs?: Box[]; clips?: Box[]; words?: [string, Box][]; blocks: Block[] };
type TextBlock = { bbox: Box; lines: { bbox: Box; spans: [string, number][] }[] };
type Prose = { width: number; size: number; blocks: TextBlock[]; points: [number, number][] };
type Request = { mono?: [string, number, string][][][]; mono_below?: [string, number, string][]; mono_doc?: [string, number, string][]; crop?: { region: Box; claimed: [Box, string[]][]; has_text: boolean }[]; fence?: string[][]; claims?: Claim[]; prose?: Prose[] };
type Result = { mono: boolean[]; crop: [Box, string[]][]; fence: string[]; claims: { claimed: [string, string][]; cut: string[] }[]; prose: boolean[][] };

function run(req: Request): Result {
  const r = runPython([join(ROOT, "test/support/figure-text-cases.py"), HARNESS], { input: JSON.stringify(req) });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Result;
}

/** A line's characters in one font, each letter's advance as a share of the font size. */
type Ch = [string, number, string];
const chars = (text: string, width: (c: string) => number, font: string): Ch[] => [...text].map((c) => [c, width(c), font]);
const FIXED = () => 0.525;
const PROPORTIONAL = (c: string) =>
  (({ i: 0.28, l: 0.28, j: 0.31, t: 0.39, f: 0.31, r: 0.39, I: 0.36, m: 0.83, w: 0.72, M: 0.92, W: 1.03 }) as Record<string, number>)[c] ?? 0.5;
const tt = (text: string, font = "LMMono10-Regular") => chars(text, FIXED, font);
const rm = (text: string) => chars(text, PROPORTIONAL, "LMRoman10-Regular");

test("a block is code when each of its lines is set in a fixed-width font, measured on the document's letters", { skip }, () => {
  // Advances measured on 2611.27106v1 page 25: LMMono10 gives the narrow and wide letters one width (1.00), the
  // paper's LMRoman10 paragraphs 0.33 to 0.63. Each font is classified once, on every narrow and wide letter the
  // document prints in it; a block is code when each of its lines with 8 or more letters has 90% of them in a
  // fixed-width font, an address's letters left out. Mutants caught: deciding a font's pitch at 0.75 (the in-between
  // font); no minimum count of a font's letters (the font that prints two narrow letters); measuring a font on the
  // block's page only (the listing whose font prints its narrow letters on page 2); judging short lines (the listing
  // with x = f(y) in the math font); no line judged counting as code (id: tl); taking a line at half its letters
  // fixed-width (the identifier in a sentence); counting an address's letters (the URL line and the email line); counting signs as letters (the listing
  // line whose operators are set in the math font);
  // pooling the letters of the block's lines (the listing with a sentence in it); counting a font left unclassified
  // as fixed-width; reading the page's characters off the block's lines (the paragraph line printed under each block,
  // counted in the listing's line).
  const out = run({
    mono_below: rm("The runner writes each completed row before the next call, mostly with new ids."),
    mono_doc: tt("make bench MODE=warm --all --pilot --wait", "Inconsolata"),
    mono: [
      [tt("# Resume uses the same id and validates compatible metadata:")],
      [rm("The runner writes each completed row before the next call.")],
      [rm("Method Win 10.1 11.0 10.0 100.1 0.10 1.01 11.10 10.01")],
      [tt("id: tl")],
      [chars("run with --resume to continue it", (c) => (c === "m" || c === "w" ? 0.6 : 0.48), "Between")],
      [tt("for row in completed_rows:"), tt("    pass"), chars("x = f(y)", PROPORTIONAL, "CMMI10")],
      [[...rm("calls "), ...tt("propose_rule_change_with_memo")]],
      [rm("Ada Byron"), tt("ada.lovelace@analytical-engine-society.example.org"), tt("babbage@analytical-engine-society.example.org")],
      [tt("cd bench && python -m venv venv", "Inconsolata")],
      [tt("swim wing", "Sparse")],
      [tt("see https://www.example.org/explore/regions")],
      [tt("ada.lovelace@mathematical-engine-works.example.org")],
      [
        [...tt("total_loss "), ...chars("=", PROPORTIONAL, "CMSY10"), ...tt(" alpha "), ...chars("*", PROPORTIONAL, "CMSY10"),
          ...tt(" beta "), ...chars("+", PROPORTIONAL, "CMSY10"), ...tt(" gamma")],
      ],
      [
        tt("def accept_candidate(task, native_result, schema):"),
        tt("candidate = native_result.candidate"),
        tt("accepted = check_schema_types(candidate)"),
        tt("return validate_output(candidate, schema)"),
        rm("then it returns"),
      ],
    ],
  });
  assert.deepEqual(out.mono, [true, false, false, false, false, true, false, false, true, false, false, false, true, false]);
});

/**
 * The same rule on a PDF PyMuPDF writes, read as the PDF route reads the text layer (test/support/listing-chars.py).
 * It needs the harness's Python environment: PAPER_EXTRACT_PYTHON names its interpreter (CI sets it).
 */
const EXTRACT_PY = process.env.PAPER_EXTRACT_PYTHON;
test("a listing in Courier is code, and a paragraph in Helvetica or invisible Courier is not, read from a real PDF's characters", { skip: !EXTRACT_PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  // pdftext.text_dict keeps no characters on its spans, so the rule reads them from the page's rawdict (page_chars).
  // The third line is Courier drawn invisibly (render mode 3), as a scan's OCR layer is: it prints nothing, so its font
  // says nothing about the page. Mutants caught: reading the characters off the spans line_spans gives (the listing is
  // not code); reading invisible text (the third line is code).
  const r = runPython([join(ROOT, "test/support/listing-chars.py"), HARNESS], { python: EXTRACT_PY });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { mono: boolean[]; text: string[] };
  assert.deepEqual(out.mono, [true, false, false]);
  // only the listing rule leaves invisible text out: the route still reads it as the page's text (a scan's OCR layer
  // is its only text)
  assert.deepEqual(out.text, ["make bench MODE=warm --all --pilot --wait",
    "The runner writes each completed row before the next call, with new ids.", "make check MODE=cold --all --wait --resume"]);
});

test("a code block keeps its lines, and its fence is longer than any backticks inside", { skip }, () => {
  const out = run({ fence: [["# Resume uses the same id:", "make check --all \\"], ["print('```')"]] });
  assert.deepEqual(out.fence, ["```\n# Resume uses the same id:\nmake check --all \\\n```", "````\nprint('```')\n````"]);
});

const BODY = "TeXGyrePagella-Regular";
const HEAD = "TeXGyrePagella-Bold";
const SANS = "SourceSansPro-Regular";
/** Body paragraphs and a numbered heading, so the paper's body and heading styles are known. */
const PAPER: Block[] = [
  { cls: "text", rect: [62.4, 705, 532.9, 730], spans: [["These counts describe adaptive testing on the full benchmark. ".repeat(3), BODY, 10.9]] },
  { cls: "section-header", rect: [62.4, 740, 261.1, 750.8], spans: [["4.3. Accuracy of failure-mode induction", HEAD, 12]] },
];

test("a figure takes the labels and text it prints, inside its region, between it and its caption and above it", { skip }, () => {
  // 2611.26897v1 Figure 4 is drawn as paths (no picture block); the layout model gave its title and labels as blocks
  // and the title as a section-header. 2611.33791v1 page 5 prints "ExtractBench Pro" between Figure 3 and its
  // caption; pages 13 to 22 print an example card's title and question above its picture. 2611.26897v1 Figure 9
  // prints its panel labels just above its panels. Mutants caught: without the region rule Figure 4 keeps its text in
  // the body; without the label rule above, the card and panel labels stay; without the chain, the card title (above
  // the question) stays; without the rule below, "ExtractBench Pro" stays.
  const out = run({
    claims: [
      {
        region: [62.6, 302.7, 517.9, 381.6],
        caption: [62.4, 389.8, 519.5, 421.1],
        blocks: [
          ...PAPER,
          { cls: "section-header", rect: [62.6, 305.8, 257.7, 315.5], spans: [["Pairs that share at least one induced group", "SourceSansPro-Semibold", 9]] },
          { cls: "text", rect: [62.6, 319.6, 173.0, 327.8], spans: [["Share of configuration pairs, %", SANS, 7]] },
          { cls: "text", rect: [62.6, 337.1, 517.9, 380.2], spans: [["Related pairs", SANS, 7], ["Unrelated pairs", SANS, 7]] },
        ],
      },
      {
        region: [302, 63, 546, 201],
        caption: [311, 234.6, 540, 277.4],
        blocks: [
          ...PAPER,
          { cls: "section-header", rect: [324.3, 206.1, 416.2, 214.3], spans: [["ExtractBench Pro", "NimbusSanL-Bold", 11]] },
        ],
      },
      {
        region: [74, 155, 538, 652],
        caption: [72, 676.2, 540, 697.1],
        blocks: [
          ...PAPER,
          { cls: "section-header", rect: [74.3, 112.7, 255.7, 126.6], spans: [["holdings[14].value", "CourierNewPSMT", 16.8]] },
          { cls: "text", rect: [74.3, 137.2, 449.4, 147.2], spans: [["What is the recorded value of AVELING POWER S A?", "Arial-ItalicMT", 10.8]] },
        ],
      },
      {
        region: [61, 206, 537, 444],
        caption: [62.4, 453.7, 518.3, 499.8],
        prose: [[62, 88.1, 534.7, 180.4]],
        blocks: [
          ...PAPER,
          { cls: "text", rect: [62, 88.1, 534.7, 180.4], spans: [["The similarity margin controls how broadly failures are grouped.", BODY, 10.9]] },
          { cls: "section-header", rect: [62.6, 193.0, 138.7, 202.6], spans: [["(a) Group counts", "SourceSansPro-Semibold", 8.5]] },
          { cls: "section-header", rect: [308.4, 192.9, 429.0, 202.7], spans: [["(b) Description agreement", "SourceSansPro-Semibold", 8.5]] },
        ],
      },
    ],
  });
  assert.deepEqual(out.claims, [
    { claimed: [["Pairs that share at least one induced group", "inside"], ["Share of configuration pairs, %", "inside"], ["Related pairs Unrelated pairs", "inside"]], cut: [] },
    { claimed: [["ExtractBench Pro", "below"]], cut: [] },
    { claimed: [["What is the recorded value of AVELING POWER S A?", "above"], ["holdings[14].value", "above"]], cut: [] },
    { claimed: [["(a) Group counts", "above"], ["(b) Description agreement", "above"]], cut: [] },
  ]);
});

test("a paragraph running through a figure and its caption keeps only its own lines", { skip }, () => {
  // 2611.33896v1 page 1: one layout box holds the paragraph beside Figure 1, the chart's legend and the caption's
  // lines, so "pro-" and "duce" had the legend between them. The paragraph's own lines are in a body paragraph of
  // the text layer (prose); the legend is not. Mutants caught: no cut leaves the legend and the caption line in the
  // paragraph; cutting only in the figure's region leaves the caption line.
  const LM = "LMRoman10-Regular";
  const out = run({
    claims: [{
      region: [330.1, 354.2, 546.8, 478.4],
      caption: [330.1, 481.6, 548.4, 544.6],
      prose: [[64.8, 355.7, 320, 545], [64.8, 546, 547.1, 580.3]],
      blocks: [
        ...PAPER,
        {
          cls: "text",
          rect: [64.8, 355.7, 547.1, 580.3],
          spans: [
            ["Autoregressive (AR) transformer language models pro-", LM, 9.9, [64.8, 356, 318, 366]],
            ["Floodgates (Ours) Fastest prior method", "LMSans10-Regular", 6, [340, 358, 500, 366]],
            ["duce text one token after another.", LM, 9.9, [64.8, 367, 318, 377]],
            ["Figure 1 Floodgates is up to 7.5× faster than au-", LM, 9.9, [330.1, 482, 548, 492]],
            ["In each layer, the hidden state is updated.", LM, 9.9, [64.8, 550, 547, 560]],
          ],
        },
      ],
    }],
  });
  assert.deepEqual(out.claims, [{
    claimed: [],
    cut: ["Autoregressive (AR) transformer language models produce text one token after another. In each layer, the hidden state is updated."],
  }]);
});

test("body text, headings, captions and far or wide blocks stay out of a figure", { skip }, () => {
  // Must not fire, one case per figure:
  // - a paragraph whose lines run into the figure's region but sit in a body paragraph of the text layer: not cut
  //   (mutant: no prose test on the cut), and a block inside the region that is one (mutant: no prose test inside);
  // - "Acknowledgements" in the paper's heading style 8 pt above the figure, and inside another figure's region
  //   (mutant: no heading-style test);
  // - a one-line sentence in the body's style 6 pt above it (mutant: no body-style test for labels);
  // - a label 14 pt above it (mutant: no 12 pt bound);
  // - a label above it in the other column (mutant: no column test);
  // - a label of three lines (mutant: no two-line bound);
  // - a label under the caption (mutant: no caption bound below);
  // - a table's caption inside the region (mutant: captions read).
  const above = (spans: Span[], rect: Box, lines?: string[]): Claim => ({
    region: [302, 155, 546, 400],
    caption: [302, 410, 546, 430],
    blocks: [...PAPER, { cls: "text", rect, spans, ...(lines ? { lines } : {}) }],
  });
  const out = run({
    claims: [
      {
        region: [302, 155, 546, 400],
        caption: [302, 410, 546, 430],
        prose: [[72, 300, 546, 380]],
        blocks: [
          ...PAPER,
          {
            cls: "text",
            rect: [72, 300, 546, 340],
            spans: [
              ["A paragraph across the page that runs into the figure's box.", BODY, 10.9, [72, 300, 546, 310]],
              ["Its second line is inside the box.", BODY, 10.9, [310, 312, 540, 322]],
              ["Its third is not.", BODY, 10.9, [72, 325, 290, 335]],
            ],
          },
          { cls: "text", rect: [310, 345, 540, 378], spans: [["A short paragraph that sits inside the figure's box.", BODY, 10.9], ["It is body text all the same.", BODY, 10.9]] },
        ],
      },
      { ...above([["Acknowledgements", HEAD, 12]], [302, 135, 420, 147]), blocks: [...PAPER, { cls: "section-header", rect: [302, 135, 420, 147], spans: [["Acknowledgements", HEAD, 12]] }] },
      { ...above([], [0, 0, 0, 0]), blocks: [...PAPER, { cls: "section-header", rect: [310, 200, 420, 212], spans: [["Acknowledgements", HEAD, 12]] }] },
      above([["We show the results below.", BODY, 10.9]], [302, 138, 450, 149]),
      above([["Panel title", SANS, 8]], [302, 131, 400, 141]),
      above([["Panel title", SANS, 8]], [72, 146, 200, 153]),
      above([["One", SANS, 8], ["Two", SANS, 8], ["Three", SANS, 8]], [302, 120, 400, 150]),
      above([["Source: our data", SANS, 8]], [302, 432, 400, 440]),
      {
        region: [302, 155, 546, 400],
        caption: [302, 410, 546, 430],
        blocks: [...PAPER, { cls: "text", rect: [310, 300, 540, 320], spans: [["Table 2. Results.", SANS, 8]], caption: true }],
      },
    ],
  });
  assert.deepEqual(out.claims, [
    { claimed: [], cut: [] }, { claimed: [], cut: [] }, { claimed: [], cut: [] }, { claimed: [], cut: [] },
    { claimed: [], cut: [] }, { claimed: [], cut: [] }, { claimed: [], cut: [] }, { claimed: [], cut: [] },
    { claimed: [], cut: [] },
  ]);
});

test("a body paragraph is its lines, not its box", { skip }, () => {
  // assemble_pdf.prose_line_boxes, as validate.py reads paragraphs: 2611.33896v1 page 1's paragraph beside Figure 1
  // runs full width under it, so its box covers the legend "Floodgates (Ours)", which is on no line of it. Mutants
  // caught: the block's box in place of its lines takes the legend; no two-line, width or size test takes the
  // one-line block, the narrow one and the caption-size one.
  const L = (y: number, x1: number, size = 10.1): { bbox: Box; spans: [string, number][] } => ({ bbox: [65.2, y, x1, y + 10], spans: [["words on a line", size]] });
  const out = run({
    prose: [{
      width: 612,
      size: 10.1,
      blocks: [
        { bbox: [64.8, 355.3, 547.1, 580.6], lines: [L(355.3, 312), L(367.3, 310.4), L(560, 547.1)] },
        { bbox: [65.2, 600, 547, 610], lines: [L(600, 547)] },
        { bbox: [65.2, 620, 150, 650], lines: [L(620, 150), L(632, 150)] },
        { bbox: [65.2, 660, 547, 690], lines: [L(660, 547, 8), L(672, 547, 8)] },
      ],
      points: [[100, 360], [464, 365], [300, 565], [300, 605], [100, 625], [300, 665]],
    }],
  });
  assert.deepEqual(out.prose, [[true, false, true, false, false, false]]);
});

test("a figure whose objects are part of an included graphic takes the graphic's other text", { skip }, () => {
  // 2611.33791v1 page 15: the example card is one included graphic (its box 73,104 to 539,507); the layout model
  // found two pictures in it from x 85.1, and the card's title and question above them start at 74.3, 14.8 pt above
  // the "Page 22" label. A larger box around the card, which also fits, holds a label outside it: the smallest box
  // that fits is the graphic. The crop grown over the three claimed blocks takes in only their own words. Mutants caught: without the graphic's box the title and question stay in the body; the
  // largest fitting box takes the outside label.
  const out = run({
    claims: [{
      region: [85.1, 174.6, 526.9, 485],
      caption: [72, 518.7, 540, 539.6],
      objs: [[85.1, 174.6, 526.9, 262.9], [92, 268, 450, 485]],
      clips: [[60, 60, 560, 510], [73, 104, 539, 507], [10, 0, 46, 569]],
      blocks: [
        ...PAPER,
        { cls: "section-header", rect: [74.3, 112.7, 285.9, 126.6], spans: [["bookings[17].category", "CourierNewPSMT", 16.8]] },
        { cls: "text", rect: [74.3, 137.2, 295.7, 147.4], spans: [["Category of Keelson Title & Escrow’s booking.", "Arial-ItalicMT", 10.8]] },
        { cls: "text", rect: [85.1, 162.2, 110.1, 168.4], spans: [["Page 22", "ArialMT", 6.7]] },
        { cls: "text", rect: [62, 70, 140, 80], spans: [["Outside label", "ArialMT", 8]] },
      ],
      words: [
        ["bookings[17].category", [74.3, 112.7, 285.9, 126.6]],
        ...["Category", "of", "Keelson", "Title", "&", "Escrow’s", "booking."].map((w, k): [string, Box] => [w, [74.3 + 30 * k, 137.2, 100 + 30 * k, 147.4]]),
        ["Page", [85.1, 162.2, 100, 168.4]],
        ["22", [101, 162.2, 110.1, 168.4]],
        ["inside", [200, 300, 230, 310]],
      ],
    }],
  });
  assert.deepEqual(out.claims, [{
    claimed: [["bookings[17].category", "clip"], ["Category of Keelson Title & Escrow’s booking.", "clip"], ["Page 22", "clip"]],
    cut: [],
  }]);
});

test("a graphic's box is not taken when it holds body text, the caption or another float, or is far larger", { skip }, () => {
  // Must not fire, one case each: the box holds a line of a body paragraph (mutant: no prose keep-out); it holds the
  // figure's caption (mutant: no caption keep-out); it is 2.15 times the region's area (mutant: no area bound); it
  // holds half the region (mutant: no 90% test); the block in it is in the body's style (mutant: no style test); the
  // figure has no objects, its region drawn (mutant: no objects test); it holds another table (mutant: no keep-out
  // for other floats); the block sits on a body line that starts left of the box, so the line's centre is outside it
  // (mutant: no prose test on the block).
  const card = (over: Partial<Claim>, title: Block = { cls: "section-header", rect: [74.3, 112.7, 285.9, 126.6], spans: [["bookings[17].category", "CourierNewPSMT", 16.8]] }): Claim => ({
    region: [85.1, 174.6, 526.9, 485],
    caption: [72, 518.7, 540, 539.6],
    objs: [[85.1, 174.6, 526.9, 485]],
    clips: [[73, 104, 539, 507]],
    blocks: [...PAPER, title],
    ...over,
  });
  const out = run({
    claims: [
      card({ prose: [[74, 490, 539, 500]] }),
      card({ clips: [[73, 104, 539, 545]] }),
      card({ clips: [[5, 20, 607, 510]] }),
      card({ clips: [[73, 104, 539, 330]] }),
      card({}, { cls: "text", rect: [74.3, 112.7, 285.9, 126.6], spans: [["A sentence of body text.", BODY, 10.9]] }),
      card({ objs: [] }),
      card({ blocks: [...PAPER, { cls: "section-header", rect: [74.3, 112.7, 285.9, 126.6], spans: [["bookings[17].category", "CourierNewPSMT", 16.8]] }, { cls: "table", rect: [80, 488, 300, 505], spans: [] }] }),
      card({ prose: [[20, 110, 120, 120]] }, { cls: "text", rect: [74.3, 110, 118, 120], spans: [["a word", "CourierNewPSMT", 10]] }),
    ],
  });
  assert.deepEqual(out.claims, Array.from({ length: 8 }, () => ({ claimed: [], cut: [] })));
});

test("a claim whose growth of the crop would take in other words is refused", { skip }, () => {
  // assemble_pdf.crop_growth: the crop is what the figure's source text reads, and validate.py credits figure text
  // from it, so the crop grown over the claimed blocks may take in only their own words.
  // 1. A label above the figure: the crop grown up to it spans the figure's width and takes in a word printed beside
  //    the label. The label is refused; a label inside the figure, which grows nothing, is kept.
  // 2. Two blocks in the graphic's box, one above left of the figure and one below right: the crop grown over both
  //    takes in a word at the top right that neither growth reaches alone. Both are refused.
  // Mutants caught: no check (1, 2); the claimed blocks' own words not allowed (the card test); every claim refused
  // when one reaches a word (1); a word only the union reaches accepted (2); a claim's reach read from its own box
  // instead of the crop grown over it (1).
  const label = (text: string, rect: Box): Block => ({ cls: "text", rect, spans: [[text, "ArialMT", 8]] });
  const out = run({
    claims: [
      {
        region: [100, 200, 300, 400],
        caption: [100, 420, 300, 440],
        blocks: [...PAPER, label("(a) Panel", [100, 185, 150, 195]), label("Inside label", [150, 300, 200, 310])],
        words: [["(a)", [100, 185, 115, 195]], ["Panel", [117, 185, 150, 195]], ["word", [250, 186, 290, 194]], ["Inside", [150, 300, 175, 310]], ["label", [176, 300, 200, 310]]],
      },
      {
        region: [100, 200, 300, 400],
        caption: [80, 440, 320, 450],
        objs: [[100, 200, 300, 400]],
        clips: [[80, 180, 320, 430]],
        blocks: [...PAPER, { cls: "text", rect: [82, 182, 98, 192], spans: [["TL", "CourierNewPSMT", 8]] }, { cls: "text", rect: [302, 418, 318, 428], spans: [["BR", "CourierNewPSMT", 8]] }],
        words: [["TL", [82, 182, 98, 192]], ["BR", [302, 418, 318, 428]], ["TR", [305, 183, 318, 191]]],
      },
    ],
  });
  assert.deepEqual(out.claims, [
    { claimed: [["(a) Panel", "refused"], ["Inside label", "inside"]], cut: [] },
    { claimed: [["TL", "refused"], ["BR", "refused"]], cut: [] },
  ]);
});

/** meaning.check_figure_text on figures whose crop files print these lines (test/support/figure_text_check.py). */
function figureCheck(figures: { lines: string[]; transcription: string }[]): string[] {
  const p = runPython([join(ROOT, "test/support/figure_text_check.py"), HARNESS], { input: JSON.stringify({ figures }) });
  assert.equal(p.status, 0, p.stderr);
  return (JSON.parse(p.stdout) as { report: string[] }).report;
}

test("a figure whose crop prints no text keeps its crop: its claimed labels are listed beside it, and its text is still read off the image", { skip }, () => {
  // assemble_pdf.crop_with_claims. 2611.32084 Figure 4 prints "(a) (b)" above a figure whose own labels are outlines:
  // its crop holds no text-layer words, so the verifier reads its text off the image (OCR). A crop grown over the
  // labels would hold two text lines, and the verifier would compare those instead. 2001.08361 Figure 2's crop prints
  // its axes, so it grows over the panel titles above it. Mutants caught: growing every crop (the first figure takes
  // in the labels); growing none (the second keeps its old top); listing nothing beside the crop (the labels vanish).
  const out = run({
    crop: [
      { region: [51, 93.2, 544.1, 305.1], claimed: [[[51, 83.2, 317.1, 91.1], ["(a) (b)"]]], has_text: false },
      { region: [94, 99, 520, 241.3], claimed: [[[138.3, 73.3, 281.1, 92.7], ["Larger models require fewer samples"]]], has_text: true },
    ],
  });
  assert.deepEqual(out.crop, [
    [[51, 93.2, 544.1, 305.1], ["(a) (b)"]],
    [[94, 73.3, 520, 241.3], []],
  ]);
  // what the verifier does with each crop file: no text lines, the OCR path; the labels in it, the printed-lines path
  const report = figureCheck([
    { lines: [], transcription: "**Reading.** Two panels, (a) and (b); labels read off the image." },
    { lines: ["(a) (b)"], transcription: "**Text printed in the figure**:\n\n- (a) (b)\n" },
  ]);
  const line = (n: number) => report.find((l) => l.startsWith(`- Figure ${n}:`)) ?? "";
  assert.match(line(1), /vector figure with no text layer/);
  assert.match(line(2), /1 printed lines/);
});
