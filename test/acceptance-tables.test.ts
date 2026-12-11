import { deepEqual, equal, ok } from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { micromark, parse, postprocess, preprocess } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";
import { cellKey, checkTableGrids, gridRows, gridTruthProblem, numberTokens, renderedCell, renderedRow, splitRowRaw, unescapeMarkdown, type TableGridTruth, type TableGridsFile } from "../lib/acceptance-tables.ts";
import { checkBundle, coverageVerdicts, expectedCounts, loadTruth, normCell } from "../lib/acceptance.ts";
import { clip, head } from "../lib/acceptance-clip.ts";
import { hasPython, runPython } from "./support/python.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TRUTH_DIR = join(root, "test", "fixtures", "ground-truth");
const HARNESS = join(root, "agent", "subagents", "extractor", "sandbox", "workspace", "paper_extract", "harness");
const gridsFor = (id: string): TableGridsFile => JSON.parse(readFileSync(join(TRUTH_DIR, "tables", `${id}.json`), "utf8")) as TableGridsFile;

describe("number tokens", () => {
  const cases: Array<[string, string[]]> = [
    ["0.81^{1}", ["0.81", "1"]],
    ["0.811", ["0.811"]],
    ["0.81¹", ["0.81", "1"]],
    ["0.81<sup>1</sup>", ["0.81", "1"]],
    ["F_{1}", ["1"]],
    ["+0.17", ["+0.17"]],
    ["−0.06", ["-0.06"]],
    ["–0.06", ["-0.06"]],
    ["-0.06", ["-0.06"]],
    ["(−0.5)", ["-0.5"]],
    ["[−0.10, +0.03]", ["-0.10", "+0.03"]],
    ["0.24/−0.1", ["0.24", "-0.1"]],
    ["GPT-5.6 Sol", ["5.6"]],
    ["Qwen3.5-35B-A3B", ["3.5", "35", "3"]],
    ["0.20 [0.14, 0.28]", ["0.20", "0.14", "0.28"]],
    ["1,931", ["1,931"]],
    ["1,2", ["1", "2"]],
    ["2:2, SP", ["2", "2"]],
    ["3–5", ["3", "5"]],
    ["H2–H3", ["2", "3"]],
    ["—", []],
    ["𝟎.𝟓", ["0.5"]],
    ["0.5 %", ["0.5"]],
    ["1 244", ["1", "244"]],
    ["10^{3}", ["10", "3"]],
    ["10^3", ["10", "3"]],
    ["Planning^{‡}", []],
    ["0.8​1", ["0.81"]],
  ];
  for (const [s, want] of cases) {
    it(`${JSON.stringify(s)} gives ${JSON.stringify(want)}`, () => deepEqual(numberTokens(s), want));
  }
});

describe("grid rows", () => {
  it("reads cells as they render, keeps script markup and escaped pipes, drops separators and empty rows", () => {
    const rows = gridRows(["| a | b \\| c |", "|---|:--:|", "| 0.81^{1} | **2** |", "|  |  |", "text", "| x |"].join("\n"));
    deepEqual(rows, [["a", "b | c"], ["0.81^{1}", "2"], ["x"]]);
  });
});

describe("truth files for the table grids", () => {
  for (const f of readdirSync(join(TRUTH_DIR, "tables")).filter((n) => n.endsWith(".json"))) {
    it(`${f}: every row has 'columns' cells and the part counts match`, () => {
      const g = JSON.parse(readFileSync(join(TRUTH_DIR, "tables", f), "utf8")) as TableGridsFile;
      const main = JSON.parse(readFileSync(join(TRUTH_DIR, f), "utf8")) as { id: string; tables: { items: Array<{ label: string }> } };
      equal(g.id, main.id);
      deepEqual(g.tables.map((t) => t.label), main.tables.items.map((t) => t.label));
      for (const t of g.tables) {
        for (const [i, r] of t.rows.entries()) equal(r.cells.length, t.columns, `${t.label} row ${i + 1}`);
        ok(Number.isInteger(t.header_lines) && t.header_lines >= t.header_rows, `${t.label} header_lines`);
        const nh = t.rows.filter((r) => r.part === "header").length;
        equal(nh, t.header_rows, `${t.label} header_rows`);
        equal(t.rows.length - nh, t.body_rows, `${t.label} body_rows`);
        ok(t.rows.every((r) => ["header", "body", "group"].includes(r.part)), `${t.label} parts`);
      }
    });
  }
});

describe("no silent passes in the table-grid families", () => {
  it("tables listed but no grid records: every family fails", () => {
    const vs = checkTableGrids("/nonexistent", ["Table 1"], null);
    deepEqual(
      vs.map((v) => [v.family, v.pass]),
      [
        ["table-shape", false],
        ["table-numbers", false],
        ["table-cells", false],
      ],
    );
  });
  it("a table with no grid record fails every family", () => {
    const g = gridsFor("2611.27139v1").tables.slice(1);
    const vs = checkTableGrids("/nonexistent", ["Table 1", "Table 2"], g).filter((v) => v.item === "Table 1");
    equal(vs.length, 3);
    ok(vs.every((v) => !v.pass && /no grid record/.test(v.reason)));
  });
  it("a missing bundle fails every table in every family", () => {
    const g = gridsFor("2611.27139v1").tables;
    const vs = checkTableGrids("/nonexistent", g.map((t) => t.label), g);
    equal(vs.length, g.length * 3);
    ok(vs.every((v) => !v.pass && /index\.json is missing/.test(v.reason)));
  });
});

/** A bundle dir holding one table's grid as written, for single-table cases. */
function oneTable(rows: string[][], num = "1"): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "acceptance-tables-"));
  const md = rows.map((r, i) => `| ${r.join(" | ")} |${i === 0 ? `\n|${r.map(() => "---").join("|")}|` : ""}`).join("\n");
  writeFileSync(join(dir, "table.md"), `${md}\n`);
  writeFileSync(join(dir, "index.json"), JSON.stringify({ objects: [{ kind: "table", number: num, part: "table.md" }] }));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("table-shape, table-numbers and table-cells on single grids", () => {
  const truth = {
    label: "Table 1",
    pages: [1],
    header_rows: 1,
    header_lines: 1,
    body_rows: 2,
    columns: 3,
    rows: [
      { part: "header" as const, cells: ["Model", "Acc", "Cost"] },
      { part: "body" as const, cells: ["GPT-5.6", "0.81^{1}", "−0.12"] },
      { part: "body" as const, cells: ["Ours", "0.90", "+0.05"] },
    ],
  };
  const run = (rows: string[][]) => {
    const b = oneTable(rows);
    try {
      return checkTableGrids(b.dir, ["Table 1"], [truth]);
    } finally {
      b.done();
    }
  };
  const good = [
    ["Model", "Acc", "Cost"],
    ["GPT-5.6", "0.81^{1}", "−0.12"],
    ["Ours", "0.90", "+0.05"],
  ];
  it("passes the grid as printed", () => ok(run(good).every((v) => v.pass)));
  it("passes a Unicode superscript or <sup> for the raised mark, and a hyphen-minus", () => {
    ok(run([good[0]!, ["GPT-5.6", "0.81¹", "-0.12"], good[2]!]).every((v) => v.pass));
    ok(run([good[0]!, ["GPT-5.6", "0.81<sup>1</sup>", "-0.12"], good[2]!]).every((v) => v.pass));
  });
  it("reads a character that prints nothing inside a number as the reader does, and the verifier fails the file that holds it", { skip: !hasPython && "no python3" }, () => {
    // U+00AD (soft hyphen), U+200B (zero-width space), U+200D, U+2060 and the BOM inside printed numbers
    const hidden = ["0.8­1^{1}", "−0.​12", "0.9‍0", "+0.⁠05", "﻿Ours"];
    const plain = ["0.81^{1}", "−0.12", "0.90", "+0.05", "Ours"];
    ok(run([good[0]!, ["GPT-5.6", hidden[0]!, hidden[1]!], [hidden[4]!, hidden[2]!, hidden[3]!]]).every((v) => v.pass));
    // the table family's reader (normCell) and the table-cells key read each as its plain form
    deepEqual(hidden.map(normCell), plain.map(normCell));
    deepEqual(hidden.map(cellKey), plain.map(cellKey));
    const r = runPython([join(root, "test", "support", "acceptance_invisible.py"), HARNESS], { input: JSON.stringify([...hidden, "0.81^{1}"]) });
    equal(r.status, 0, r.stderr);
    deepEqual(JSON.parse(r.stdout), [["U+00AD"], ["U+200B"], ["U+200D"], ["U+2060"], ["U+FEFF"], []]);
  });
  it("fails a footnote mark glued to its number", () => {
    const v = run([good[0]!, ["GPT-5.6", "0.811", "−0.12"], good[2]!]).find((x) => x.family === "table-numbers")!;
    equal(v.pass, false);
    ok(/printed but not in the grid: 0\.81, 1/.test(v.reason), v.reason);
    ok(/in the grid but not printed: 0\.811/.test(v.reason), v.reason);
  });
  it("fails a lost minus sign", () => {
    const v = run([good[0]!, ["GPT-5.6", "0.81^{1}", "0.12"], good[2]!]).find((x) => x.family === "table-numbers")!;
    equal(v.pass, false);
  });
  it("fails a wrapped cell split onto a row of its own", () => {
    const v = run([good[0]!, ["GPT-", "0.81^{1}", "−0.12"], ["5.6", "", ""], good[2]!]).find((x) => x.family === "table-shape")!;
    equal(v.pass, false);
    ok(/4 rows, printed 1 header \+ 2 body/.test(v.reason), v.reason);
  });
  it("fails a dropped row and a dropped column", () => {
    const vs = run([good[0]!, good[1]!]);
    equal(vs.find((x) => x.family === "table-shape")!.pass, false);
    equal(vs.find((x) => x.family === "table-numbers")!.pass, false);
    const vc = run(good.map((r) => r.slice(0, 2)));
    ok(/2 columns, printed 3/.test(vc.find((x) => x.family === "table-shape")!.reason));
  });
  it("a value moved inside a grid of the right shape passes numbers and fails cells, with its coordinates", () => {
    const vs = run([good[0]!, ["GPT-5.6", "0.90", "−0.12"], ["Ours", "0.81^{1}", "+0.05"]]);
    equal(vs.find((x) => x.family === "table-numbers")!.pass, true);
    equal(vs.find((x) => x.family === "table-shape")!.pass, true);
    const v = vs.find((x) => x.family === "table-cells")!;
    equal(v.pass, false);
    ok(/^2 of 9 cells differ: body row 1, column 2: printed "0\.81\^\{1\}", grid "0\.90"; body row 2, column 2/.test(v.reason), v.reason);
  });
  it("fails a cell with other text, and leaves a grid of the wrong shape uncompared", () => {
    const v = run([good[0]!, ["GPT-5.4", "0.81^{1}", "−0.12"], good[2]!]).find((x) => x.family === "table-cells")!;
    ok(!v.pass && /body row 1, column 1: printed "GPT-5\.6", grid "GPT-5\.4"/.test(v.reason), v.reason);
    const w = run([good[0]!, good[1]!]).find((x) => x.family === "table-cells")!;
    ok(!w.pass && /^not compared: the grid has 2 rows of 3 cells, printed 1 header \+ 2 body rows of 3/.test(w.reason), w.reason);
  });
  it("an all-empty row is not a row", () => ok(run([good[0]!, ["", "", ""], good[1]!, good[2]!]).every((v) => v.pass)));
  it("fails a cell that differs only in case", () => {
    const v = run([good[0]!, ["gpt-5.6", "0.81^{1}", "−0.12"], good[2]!]).find((x) => x.family === "table-cells")!;
    ok(!v.pass && /printed "GPT-5\.6", grid "gpt-5\.6"/.test(v.reason), v.reason);
  });
});

describe("a short row is never padded to fit", () => {
  // the printed table leaves the last cell of a body row empty; a grid that drops that cell must not line up with it
  const truth: TableGridTruth = {
    label: "Table 1",
    pages: [1],
    header_rows: 1,
    header_lines: 1,
    body_rows: 2,
    columns: 3,
    rows: [
      { part: "header", cells: ["Model", "Acc", "Note"] },
      { part: "body", cells: ["GPT-5.6", "0.81", ""] },
      { part: "body", cells: ["Ours", "0.90", "best"] },
    ],
  };
  const run = (md: string) => {
    const dir = mkdtempSync(join(tmpdir(), "acceptance-tables-"));
    try {
      writeFileSync(join(dir, "table.md"), md);
      writeFileSync(join(dir, "index.json"), JSON.stringify({ objects: [{ kind: "table", number: "1", part: "table.md" }] }));
      return checkTableGrids(dir, ["Table 1"], [truth]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it("passes the row with its empty cell written", () => ok(run("| Model | Acc | Note |\n|---|---|---|\n| GPT-5.6 | 0.81 |  |\n| Ours | 0.90 | best |\n").every((v) => v.pass)));
  it("fails shape and leaves cells uncompared when the row is one cell short", () => {
    const vs = run("| Model | Acc | Note |\n|---|---|---|\n| GPT-5.6 | 0.81 |\n| Ours | 0.90 | best |\n");
    const shape = vs.find((v) => v.family === "table-shape")!;
    ok(!shape.pass && /rows of unequal width \(3, 2 cells\)/.test(shape.reason), shape.reason);
    const cells = vs.find((v) => v.family === "table-cells")!;
    ok(!cells.pass && /^not compared: the grid has 3 rows of 3\/2 cells/.test(cells.reason), cells.reason);
  });
});

describe("a label that spans columns sits above what it heads", () => {
  const truth: TableGridTruth = {
    label: "Table 1",
    pages: [1],
    header_rows: 2,
    header_lines: 3,
    body_rows: 1,
    columns: 3,
    spans: [{ row: 1, column: 2, columns: 2 }],
    rows: [
      { part: "header", cells: ["", "Quality score", ""] },
      { part: "header", cells: ["Subtask", "Lead", "Worker"] },
      { part: "body", cells: ["Planning", "8.2", "6.4"] },
    ],
  };
  const cells = (rows: string[][]) => {
    const b = oneTable(rows);
    try {
      return checkTableGrids(b.dir, ["Table 1"], [truth]).find((v) => v.family === "table-cells")!;
    } finally {
      b.done();
    }
  };
  it("passes the header as printed, and a spanning label wrapped over two rows above its sub-labels", () => {
    ok(cells([["", "Quality score", ""], ["Subtask", "Lead", "Worker"], ["Planning", "8.2", "6.4"]]).pass);
    ok(cells([["", "Quality", ""], ["", "score", ""], ["Subtask", "Lead", "Worker"], ["Planning", "8.2", "6.4"]]).pass);
    ok(cells([["Subtask", "Quality score", ""], ["", "Lead", "Worker"], ["Planning", "8.2", "6.4"]]).pass, "a label outside every span may sit on either row");
  });
  it("fails the two header rows swapped", () => {
    const v = cells([["Subtask", "Lead", "Worker"], ["", "Quality score", ""], ["Planning", "8.2", "6.4"]]);
    ok(!v.pass && /^1 of 9 cells differ: header, column 2: printed "Quality score Lead", grid "Lead Quality score"$/.test(v.reason), v.reason);
  });
  it("fails swapped rows that every column reads the same top to bottom", () => {
    const t: TableGridTruth = {
      ...truth,
      header_lines: 2,
      spans: [{ row: 1, column: 1, columns: 3 }],
      rows: [{ part: "header", cells: ["Group", "", ""] }, { part: "header", cells: ["", "B", "C"] }, { part: "body", cells: ["x", "1", "2"] }],
    };
    const run = (rows: string[][]) => {
      const b = oneTable(rows);
      try {
        return checkTableGrids(b.dir, ["Table 1"], [t]).find((v) => v.family === "table-cells")!;
      } finally {
        b.done();
      }
    };
    ok(run([["Group", "", ""], ["", "B", "C"], ["x", "1", "2"]]).pass);
    const v = run([["", "B", "C"], ["Group", "", ""], ["x", "1", "2"]]);
    ok(!v.pass && /^2 of 9 cells differ: header, column 2: "B" on grid row 1, not below "Group" \(row 2\), which spans columns 1-3; header, column 3: "C"/.test(v.reason), v.reason);
  });
  it("fails a sub-label that shares its spanning label's cell", () => {
    const v = cells([["", "Quality score Lead", ""], ["Subtask", "", "Worker"], ["Planning", "8.2", "6.4"]]);
    ok(!v.pass && /header, column 2: "Quality score", which spans columns 2-3, shares a grid cell with the label under it/.test(v.reason), v.reason);
  });
  it("fails a sub-label set beside its spanning label", () => {
    const v = cells([["", "Quality score", "Worker"], ["Subtask", "Lead", ""], ["Planning", "8.2", "6.4"]]);
    ok(!v.pass && /column 3: "Worker" on grid row 1/.test(v.reason), v.reason);
  });
});

describe("the header/body boundary is tied to the header's text", () => {
  const truth = {
    label: "Table 1",
    pages: [1],
    header_rows: 1,
    header_lines: 2,
    body_rows: 2,
    columns: 2,
    rows: [
      { part: "header" as const, cells: ["Notes", "Approx. MDE (quality)"] },
      { part: "body" as const, cells: ["Distinct DB per instance", "Extraction"] },
      { part: "body" as const, cells: ["Claim grounding", "Workflow"] },
    ],
  };
  const run = (rows: string[][]) => {
    const b = oneTable(rows);
    try {
      return checkTableGrids(b.dir, ["Table 1"], [truth]).find((v) => v.family === "table-shape")!;
    } finally {
      b.done();
    }
  };
  it("passes a wrapped header label joined or split over its printed lines", () => {
    ok(run([["Notes", "Approx. MDE (quality)"], ["Distinct DB per instance", "Extraction"], ["Claim grounding", "Workflow"]]).pass);
    ok(run([["Notes", "Approx. MDE"], ["", "(quality)"], ["Distinct DB per instance", "Extraction"], ["Claim grounding", "Workflow"]]).pass);
  });
  it("cells: a header split over its lines is compared column by column, top to bottom", () => {
    const cells = (rows: string[][]) => {
      const b = oneTable(rows);
      try {
        return checkTableGrids(b.dir, ["Table 1"], [truth]).find((v) => v.family === "table-cells")!;
      } finally {
        b.done();
      }
    };
    ok(cells([["Notes", "Approx. MDE"], ["", "(quality)"], ["Distinct DB per instance", "Extraction"], ["Claim grounding", "Workflow"]]).pass);
    const v = cells([["Notes", "(quality)"], ["", "Approx. MDE"], ["Distinct DB per instance", "Extraction"], ["Claim grounding", "Workflow"]]);
    ok(!v.pass && /header, column 2: printed "Approx\. MDE \(quality\)", grid "\(quality\) Approx\. MDE"/.test(v.reason), v.reason);
    const w = cells([["", "Approx. MDE"], ["Notes", "(quality)"], ["Distinct DB per instance", "Extraction"], ["Claim grounding", "Workflow"]]);
    ok(w.pass, "a label on the second printed line of its column is still that column's text");
    ok(!cells([["Notes", "Approx. MDE (quality)"], ["Distinct DB per instance", "Extraction"], ["Claim grounding", "Workflow"]].map((r) => [r[1]!, r[0]!])).pass);
  });
  it("cells: a compound broken after its hyphen joins up; a word hyphenated at the wrap does not", () => {
    const t = { ...truth, rows: [{ part: "header" as const, cells: ["Hand-offs", "Approx. integrations"] }, ...truth.rows.slice(1)] };
    const cells = (rows: string[][]) => {
      const b = oneTable(rows);
      try {
        return checkTableGrids(b.dir, ["Table 1"], [t]).find((v) => v.family === "table-cells")!;
      } finally {
        b.done();
      }
    };
    const body = [["Distinct DB per instance", "Extraction"], ["Claim grounding", "Workflow"]];
    ok(cells([["Hand-", "Approx. integrations"], ["offs", ""], ...body]).pass);
    ok(cells([["Hand-offs", "Approx. integrations"], ...body]).pass);
    ok(!cells([["Hand-", "Approx. inte-"], ["offs", "grations"], ...body]).pass);
    ok(!cells([["Hand- offs", "Approx. integrations"], ...body]).pass);
  });
  it("fails an extra header line that hides a dropped body row", () => {
    const v = run([["Notes", "Approx. MDE"], ["", "(quality)"], ["Distinct DB per instance", "Extraction"]]);
    equal(v.pass, false);
    ok(/the top 1 rows read "Notes \| Approx\. MDE"/.test(v.reason), v.reason);
  });
  it("cuts a long header reading by characters, never inside a letter outside the BMP", () => {
    // 2611.33402v1 Tables 2 and 10 print q_𝒲 in the header; a cut at a UTF-16 index left half of 𝒲 in the report
    const long = `${"a".repeat(88)} 𝒲`;
    const v = run([[long, "Approx. MDE"], ["", "(quality)"], ["Distinct DB per instance", "Extraction"]]);
    equal(v.pass, false);
    ok(!/\p{Cs}/u.test(v.reason), v.reason);
    ok(v.reason.includes(`${long}…`), v.reason);
    equal(clip("q_𝒲", 3), "q_𝒲");
    equal(clip("q_𝒲x", 3), "q_𝒲…");
    equal(head("𝒲𝒲𝒲", 2), "𝒲𝒲");
  });
  it("fails a body row taken into the header", () => {
    equal(run([["Notes Distinct DB per instance", "Approx. MDE (quality) Extraction"], ["Claim grounding", "Workflow"]]).pass, false);
  });
});

describe("accents are for table-cells, not table-shape", () => {
  const truth: TableGridTruth = {
    label: "Table 1",
    pages: [1],
    header_rows: 1,
    header_lines: 1,
    body_rows: 1,
    columns: 2,
    rows: [
      { part: "header", cells: ["Subtask", "ḡ"] },
      { part: "body", cells: ["Planning", "0.4"] },
    ],
  };
  it("a header that lost its macron keeps its shape and fails its cells", () => {
    const b = oneTable([["Subtask", "g"], ["Planning", "0.4"]]);
    try {
      const vs = checkTableGrids(b.dir, ["Table 1"], [truth]);
      equal(vs.find((v) => v.family === "table-shape")!.pass, true);
      const v = vs.find((x) => x.family === "table-cells")!;
      ok(!v.pass && /header, column 2: printed "ḡ", grid "g"/.test(v.reason), v.reason);
    } finally {
      b.done();
    }
  });
});

describe("markdown escapes in bundle cells", () => {
  it("undoes a backslash before punctuation and keeps any other backslash", () => {
    equal(unescapeMarkdown("provider\\_calls"), "provider_calls");
    equal(unescapeMarkdown("a\\*b\\#"), "a*b#");
    equal(unescapeMarkdown("Pattern \\ Final"), "Pattern \\ Final");
    equal(unescapeMarkdown("C:\\path"), "C:\\path");
    equal(unescapeMarkdown("a\\\\b"), "a\\b");
  });
  const truth: TableGridTruth = {
    label: "Table 1",
    pages: [1],
    header_rows: 1,
    header_lines: 1,
    body_rows: 1,
    columns: 2,
    rows: [
      { part: "header", cells: ["Pattern \\ Final", "Field"] },
      { part: "body", cells: ["adopted", "provider_calls"] },
    ],
  };
  const cells = (rows: string[][]) => {
    const b = oneTable(rows);
    try {
      return checkTableGrids(b.dir, ["Table 1"], [truth]).find((v) => v.family === "table-cells")!;
    } finally {
      b.done();
    }
  };
  it("an escaped underscore reads as the printed one; a printed backslash must still be there", () => {
    ok(cells([["Pattern \\ Final", "Field"], ["adopted", "provider\\_calls"]]).pass);
    ok(cells([["Pattern \\\\ Final", "Field"], ["adopted", "provider_calls"]]).pass);
    ok(!cells([["Pattern  Final", "Field"], ["adopted", "provider_calls"]]).pass);
    ok(!cells([["Pattern \\ Final", "Field"], ["adopted", "provider\\calls"]]).pass);
  });
});

describe("bundle cells are read as they render", () => {
  it("unwraps paired emphasis and code spans, and keeps lone markers", () => {
    equal(renderedCell("**100**"), "100");
    equal(renderedCell("***Ours***"), "Ours");
    equal(renderedCell("*Ours* and __all__"), "Ours and all");
    equal(renderedCell("`Agent` with a Pydantic `output_type`"), "Agent with a Pydantic output_type");
    equal(renderedCell("419*"), "419*");
    equal(renderedCell("0.12* and 0.31*"), "0.12* and 0.31*");
    equal(renderedCell("q_{ℒ} and q_{𝒲}"), "q_{ℒ} and q_{𝒲}");
    equal(renderedCell("snake_case_name"), "snake_case_name");
    equal(renderedCell("\\*not emphasis\\*"), "*not emphasis*");
    equal(renderedCell("12*/31*"), "12*/31*");
    equal(renderedCell("5.1*–6.2*"), "5.1*–6.2*");
    equal(renderedCell("0.5**/0.6**"), "0.5**/0.6**");
    equal(renderedCell("**0.5**/**0.6**"), "0.5/0.6");
    equal(renderedCell("*a* b *c*"), "a b c");
    equal(renderedCell("𝒲 *a*"), "𝒲 a");
    equal(renderedCell("**q_{𝒲}**"), "q_{𝒲}");
    equal(renderedCell("𝟙*x*"), "𝟙x");
    // micromark 4.0.3 classifies the character beside a star by UTF-16 unit, so an astral symbol counts as a letter and
    // the stars pair; CommonMark 0.31 counts 🜂 as punctuation and keeps them. No bundle cell has one beside a marker.
    equal(renderedCell("a*🜂*b"), "a🜂b");
    equal(renderedCell("🜂*x*🜂"), "🜂x🜂");
  });
  it("table-cells passes a bold or monospace cell and still fails a lost asterisk", () => {
    const truth: TableGridTruth = {
      label: "Table 1",
      pages: [1],
      header_rows: 1,
      header_lines: 1,
      body_rows: 1,
      columns: 2,
      rows: [
        { part: "header", cells: ["Agent with a Pydantic output_type", "Score"] },
        { part: "body", cells: ["Ours", "419*"] },
      ],
    };
    const cells = (rows: string[][]) => {
      const b = oneTable(rows);
      try {
        return checkTableGrids(b.dir, ["Table 1"], [truth]).find((v) => v.family === "table-cells")!;
      } finally {
        b.done();
      }
    };
    ok(cells([["`Agent` with a Pydantic `output_type`", "**Score**"], ["**Ours**", "419*"]]).pass);
    ok(!cells([["Agent with a Pydantic output_type", "Score"], ["Ours", "419"]]).pass);
  });
  it("table-cells reads a math bold letter as itself and bold emphasis around a plain letter as the letter", () => {
    const truth = (cell: string): TableGridTruth => ({
      label: "Table 1",
      pages: [1],
      header_rows: 1,
      header_lines: 1,
      body_rows: 1,
      columns: 2,
      rows: [
        { part: "header", cells: ["Model", "State"] },
        { part: "body", cells: ["Ours", cell] },
      ],
    });
    const cells = (printed: string, grid: string) => {
      const b = oneTable([["Model", "State"], ["Ours", grid]]);
      try {
        return checkTableGrids(b.dir, ["Table 1"], [truth(printed)]).find((v) => v.family === "table-cells")!.pass;
      } finally {
        b.done();
      }
    };
    // \mathbf{z} prints another glyph from z, as \mathcal{L} does from L (normCell reads cells the same way)
    ok(cells("𝐳", "𝐳"));
    ok(!cells("𝐳", "z"));
    ok(!cells("z", "𝐳"));
    ok(cells("z", "**z**"));
    ok(cells("𝑞_{𝐳}", "q_{𝐳}"));
  });
});

describe("cell keys", () => {
  const same = (a: string, b: string) => equal(cellKey(a), cellKey(b), `${a} vs ${b}`);
  const differ = (a: string, b: string) => ok(cellKey(a) !== cellKey(b), `${a} should differ from ${b}`);
  it("reads every markup for a raised or lowered run as one", () => {
    same("0.81^{1}", "0.81¹");
    same("0.81^{1}", "0.81<sup>1</sup>");
    same("x_{2}", "x₂");
    same("x_{2}", "x<sub>2</sub>");
    same("Parallel sampler^{†}", "Parallel sampler ^{ † }");
    same("a^{12}", "a¹²");
    same("a^{12}", "a^{1}^{2}");
  });
  it("keeps a raised run apart from the text around it", () => {
    differ("0.81^{1}", "0.811");
    differ("0.81^{1}", "0.81 1");
    differ("x_{2}", "x^{2}");
    differ("c^{∗}", "c∗");
  });
  it("folds signs, hyphens and spaces, and keeps dashes as printed", () => {
    same("−0.12", "-0.12");
    same("(−0.5)", "(-0.5)");
    same("GPT-5.4-nano", "GPT‑5.4‑nano");
    same("1 000", "1\u2009000");
    same("two  words", " two words ");
    same("ＡＢ", "AB");
    same("ﬁnal", "final");
    same("𝑞_{ℒ}", "q_{ℒ}");
    same("ℎ", "h");
    same("𝟏𝟐", "12");
    differ("–", "-");
    differ("0–100", "0-100");
    differ("+0.05", "0.05");
    differ("Cross-references", "Cross- references");
    differ("integrations", "inte- grations");
  });
  it("keeps compatibility characters that are other symbols, and keeps case", () => {
    differ("q_{ℒ}", "q_{L}");
    differ("q_{𝒲}", "q_{W}");
    differ("ℓ", "l");
    differ("①", "1");
    differ("µs", "μs");
    differ("𝐱", "x");
    differ("ADOPTED", "adopted");
  });
});

describe("grid truth records are checked before use", () => {
  const good = gridsFor("2611.27139v1").tables;
  const labels = good.map((t) => t.label);
  it("accepts the committed records", () => equal(gridTruthProblem(labels, good), null));
  it("refuses missing records, other labels, bad counts and short rows", () => {
    ok(/missing/.test(gridTruthProblem(labels, undefined)!));
    ok(/differ/.test(gridTruthProblem(labels, good.slice(1))!));
    const lines = structuredClone(good);
    lines[0]!.header_lines = lines[0]!.header_rows - 1;
    ok(/header_lines/.test(gridTruthProblem(labels, lines)!));
    const short = structuredClone(good);
    short[0]!.rows[0]!.cells.pop();
    ok(/string cells/.test(gridTruthProblem(labels, short)!));
    const parts = structuredClone(good);
    parts[0]!.rows[0]!.part = "body";
    ok(/wrong part/.test(gridTruthProblem(labels, parts)!));
  });
  it("refuses a span that is not a label with empty cells to its right in an upper header row", () => {
    const withSpan = (s: unknown) => {
      const t = structuredClone(good);
      (t[0] as unknown as { spans: unknown }).spans = s;
      return gridTruthProblem(labels, t);
    };
    equal(withSpan([{ row: 1, column: 2, columns: 3 }]), null);
    ok(/a list/.test(withSpan({ row: 1 })!));
    ok(/at least 2/.test(withSpan([{ row: 1, column: 2, columns: 1 }])!));
    ok(/above the last/.test(withSpan([{ row: 2, column: 2, columns: 3 }])!));
    ok(/past the last column/.test(withSpan([{ row: 1, column: 7, columns: 3 }])!));
    ok(/label there/.test(withSpan([{ row: 1, column: 2, columns: 4 }])!));
    ok(/label there/.test(withSpan([{ row: 1, column: 3, columns: 2 }])!));
  });
  it("a paper with no tables needs no records", () => equal(gridTruthProblem([], undefined), null));
});

describe("coverage counts the table-grid families", () => {
  const truth = loadTruth(join(TRUTH_DIR, "2611.33791v1.json"));
  const FIXTURE = join(root, "test", "fixtures", "bundles", "2611.33791v1-pr38");
  const n = truth.tables?.items?.length ?? 0;
  it("the fixture's truth lists tables", () => ok(n > 0));
  it("calls for one verdict per table in each", () => {
    const want = expectedCounts(truth);
    equal(want["table-shape"], n);
    equal(want["table-numbers"], n);
    equal(want["table-cells"], n);
  });
  for (const family of ["table-shape", "table-numbers", "table-cells"]) {
    it(`a run with no ${family} verdicts fails coverage for ${family}`, () => {
      const vs = checkBundle(FIXTURE, truth).filter((v) => v.family !== "coverage");
      deepEqual(coverageVerdicts(truth, vs), []);
      const cover = coverageVerdicts(truth, vs.filter((v) => v.family !== family));
      deepEqual(
        cover.map((v) => [v.item, v.pass, v.reason]),
        [[family, false, `0 verdicts, the truth calls for ${n}`]],
      );
    });
  }
});

describe("mutant pairs on the PR #38 bundle", () => {
  const FIXTURE = join(root, "test", "fixtures", "bundles", "2611.33791v1-pr38");
  const g = gridsFor("2611.33791v1").tables;
  const run = (edit?: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "acceptance-tables-"));
    try {
      cpSync(FIXTURE, dir, { recursive: true });
      edit?.(dir);
      return checkTableGrids(dir, g.map((t) => t.label), g);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const pick = (vs: ReturnType<typeof run>, family: string, item: string) => vs.find((v) => v.family === family && v.item === item)!;
  const edit = (dir: string, file: string, fn: (t: string) => string) => {
    const p = join(dir, file);
    const before = readFileSync(p, "utf8");
    const after = fn(before);
    if (after === before) throw new Error(`mutation changed nothing in ${file}`);
    writeFileSync(p, after);
  };
  it("Table 9: the split names joined and the printed header restored turns table-shape into a PASS", () => {
    equal(pick(run(), "table-shape", "Table 9").pass, false);
    const t9 = g.find((t) => t.label === "Table 9")!;
    const vs = run((d) =>
      edit(d, "parts/table09.md", (t) => {
        const lines = t.split("\n");
        const out: string[] = [];
        for (const l of lines) {
          // a name's second line ('02', '01') sits on a row of its own: join it to the name in the row above
          const m = /^\| (0\d) \|(?:\s*\|)+$/.exec(l.trim());
          if (m && out.length > 0) out[out.length - 1] = out[out.length - 1]!.replace(/^\| ([^|]*?) \|/, `| $1 ${m[1]} |`);
          else out.push(l);
        }
        // the group labels ('Extraction APIs', 'Coding agents') are run into the column labels: put back the two
        // printed header rows, from the truth
        const header = t9.rows.filter((r) => r.part === "header").map((r) => `| ${r.cells.join(" | ")} |`);
        return [header[0], out[1], ...header.slice(1), ...out.slice(2)].join("\n");
      }),
    );
    const v = pick(vs, "table-shape", "Table 9");
    ok(v.pass, v.reason);
    ok(pick(vs, "table-numbers", "Table 9").pass);
  });
  it("Table 1: the group label moved to the leftmost column of its span and the wrap space removed turns table-cells into a PASS", () => {
    const before = pick(run(), "table-cells", "Table 1");
    ok(!before.pass && /header, column 2: printed "Extraction challenges Long lists", grid "Long lists"/.test(before.reason), before.reason);
    ok(/header, column 4: printed "Cross-references", grid "Extraction challenges Cross- references"/.test(before.reason), before.reason);
    const after = pick(
      run((d) =>
        edit(d, "parts/table01.md", (t) =>
          t
            .replace("|  |  |  | Extraction challenges |  |  | Evaluation |  |", "|  | Extraction challenges |  |  |  |  | Evaluation |  |")
            .replace("| Cross- references |", "| Cross-references |"),
        ),
      ),
      "table-cells",
      "Table 1",
    );
    ok(after.pass, after.reason);
  });
  it("Table 2: two cells of one row swapped fails table-cells only", () => {
    const vs = run((d) => edit(d, "parts/table02.md", (t) => t.replace("| Rules, aggregation | 18 | 22 |", "| Rules, aggregation | 22 | 18 |")));
    equal(pick(vs, "table-shape", "Table 2").pass, true);
    equal(pick(vs, "table-numbers", "Table 2").pass, true);
    const v = pick(vs, "table-cells", "Table 2");
    equal(v.pass, false);
    ok(/^2 of \d+ cells differ: body row 1, column 3: printed "18", grid "22"; body row 1, column 4: printed "22", grid "18"$/.test(v.reason), v.reason);
  });
  it("Table 5: a digit glued to a number turns table-numbers into a FAIL", () => {
    equal(pick(run(), "table-numbers", "Table 5").pass, true);
    const v = pick(run((d) => edit(d, "parts/table05.md", (t) => t.replace("| 72.2 |", "| 72.21 |"))), "table-numbers", "Table 5");
    equal(v.pass, false);
    ok(/printed but not in the grid: 72\.2\b/.test(v.reason) && /in the grid but not printed: 72\.21/.test(v.reason), v.reason);
  });
  it("Table 5: a body row dropped turns shape and numbers into FAILs, and leaves the cells uncompared", () => {
    const vs = run((d) => edit(d, "parts/table05.md", (t) => t.replace(/^\| Codex GPT-6 Luna .*\n/m, "")));
    equal(pick(vs, "table-shape", "Table 5").pass, false);
    equal(pick(vs, "table-numbers", "Table 5").pass, false);
    ok(/^not compared/.test(pick(vs, "table-cells", "Table 5").reason));
  });
});

describe("bundle cells are read as micromark renders them", () => {
  // The reader is micromark; these keep its use in step with a plain rendering: the line as a body row under a header
  // as wide as the reader found the row, each td's text, and each cell read on its own as it reads in the row.
  const md = (doc: string) => micromark(doc, { extensions: [gfm()], htmlExtensions: [gfmHtml()] });
  const text = (h: string) => h.replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
  const bodyRow = (line: string, n: number): string[] => {
    const body = /<tbody>\n<tr>\n([\s\S]*?)<\/tr>/.exec(md(`|${" h |".repeat(n)}\n|${" --- |".repeat(n)}\n${line}\n`))?.[1] ?? "";
    return [...body.matchAll(/<td>([\s\S]*?)<\/td>/g)].map((m) => text(m[1] as string));
  };
  const rawHtml = (s: string) =>
    postprocess(parse({ extensions: [gfm()] }).document().write(preprocess()(s, undefined, true))).some(
      ([kind, token]) => kind === "enter" && (token.type === "htmlText" || token.type === "htmlFlow"),
    );
  /** How the reader's rows differ from the plain rendering; raw HTML is left to its own test. */
  const differences = (lines: string[]): string[] => {
    const out: string[] = [];
    for (const line of lines) {
      if (rawHtml(line)) continue;
      const row = renderedRow(line);
      if (!row) {
        out.push(`${JSON.stringify(line)}: no row`);
        continue;
      }
      const want = bodyRow(line, row.length);
      if (JSON.stringify(row) !== JSON.stringify(want)) out.push(`${JSON.stringify(line)}: read ${JSON.stringify(row)}, rendered ${JSON.stringify(want)}`);
      const cells = splitRowRaw(line);
      if (cells.length === 1 && !line.slice(1, -1).includes("|") && renderedCell(cells[0] as string) !== want[0])
        out.push(`${JSON.stringify(line)}: on its own ${JSON.stringify(renderedCell(cells[0] as string))}, in the row ${JSON.stringify(want[0])}`);
    }
    return out;
  };
  const strings = (tokens: string[], depth: number): string[] => {
    const out: string[] = [];
    const grow = (s: string, k: number) => {
      if (s.trim() !== "") out.push(s);
      if (k > 0) for (const t of tokens) grow(s + t, k - 1);
    };
    grow("", depth);
    return out;
  };

  it("reads every row of the fixture bundles as they render", () => {
    const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : e.name.endsWith(".md") ? [join(d, e.name)] : []));
    const lines = files(join(root, "test", "fixtures", "bundles")).flatMap((f) => readFileSync(f, "utf8").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("|") && !/^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(l)));
    ok(lines.length > 100, `${lines.length} rows`);
    deepEqual(differences(lines), []);
  });

  it("reads the escape and markup cases as they render", () => {
    const cases = [
      // escapes and emphasis, as the tests above write them
      "provider\\_calls", "a\\*b\\#", "Pattern \\ Final", "Pattern \\\\ Final", "C:\\path", "a\\\\b", "provider\\calls", "**100**",
      "***Ours***", "*Ours* and __all__", "`Agent` with a Pydantic `output_type`", "419*", "0.12* and 0.31*", "q_{ℒ} and q_{𝒲}",
      "snake_case_name", "\\*not emphasis\\*", "12*/31*", "5.1*–6.2*", "0.5**/0.6**", "**0.5**/**0.6**", "*a* b *c*", "𝒲 *a*",
      "**q_{𝒲}**", "𝟙*x*", "a*🜂*b", "🜂*x*🜂",
      // the third review's markup cases
      "__z__", "_𝐳_", "**z", "\\*\\*z\\*\\*", "**z**", "*z*", "`z`", "x^{2}", "q_{ℒ}",
    ];
    deepEqual(differences(cases.map((c) => `| ${c} |`)), []);
  });

  const SETS: Array<[string, string[], number, string[]]> = [
    ["emphasis", ["a", "*", "_", " ", "."], 5, ["**a**", "a*a**", "_a_."]],
    ["code spans and escapes", ["a", "`", "\\", "*", " "], 5, ["``a``", "`\\*`", "a\\\\*"]],
    ["strikethrough", ["a", "~", " ", "*"], 6, ["~a~", "~~a~~", "a~a~ *"]],
    ["links and images", ["a", "[a]", "(a)", "[", "]", "(", ")", "!"], 3, ["[a](a)", "![a](a)", "[a](a)(a)"]],
    ["character references", ["&amp;", "&lt;", "&#35;", "&#x23;", "&nbsp;", "&copy;", "&ampx", "&#;", "&", "\\", "a", ";"], 3, ["&amp;", "\\&amp;", "&#x23;a"]],
    ["pipes", ["a", "\\|", "|", "`", "\\"], 4, ["`\\|`", "a|a", "\\\\|"]],
  ];
  for (const [name, tokens, depth, reach] of SETS) {
    it(`reads every string of up to ${depth} pieces of ${name} as it renders`, () => {
      const all = strings(tokens, depth);
      for (const r of reach) ok(all.includes(r), `${name} reaches ${JSON.stringify(r)}`);
      deepEqual(differences(all.map((s) => `| ${s} |`)), []);
    });
  }

  it("hides raw HTML, keeps sup and sub for readCell, and reads br as a space", () => {
    deepEqual(renderedRow("| <EOS> | a<br>b | x<sup>2</sup> | H<sub>2</sub>O | \\<EOS> | &lt;EOS&gt; | <https://a.org> | `<b>` | <b>bold</b> |"), [
      "", "a b", "x<sup>2</sup>", "H<sub>2</sub>O", "<EOS>", "<EOS>", "https://a.org", "<b>", "bold",
    ]);
    equal(cellKey(renderedCell("x<sup>2</sup>")), "x^{2}");
    equal(renderedCell("<EOS> token"), "token");
  });
});
