import { deepEqual, equal, ok } from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { cellKey, checkTableGrids, gridTruthProblem, numberTokens, rawGrid, type TableGridsFile } from "../lib/acceptance-tables.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TRUTH_DIR = join(root, "test", "fixtures", "ground-truth");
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

describe("raw grid rows", () => {
  it("keeps script markup and escaped pipes, drops separators and empty rows", () => {
    const rows = rawGrid(["| a | b \\| c |", "|---|:--:|", "| 0.81^{1} | **2** |", "|  |  |", "text", "| x |"].join("\n"));
    deepEqual(rows, [["a", "b | c"], ["0.81^{1}", "**2**"], ["x"]]);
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
  it("fails a body row taken into the header", () => {
    equal(run([["Notes Distinct DB per instance", "Approx. MDE (quality) Extraction"], ["Claim grounding", "Workflow"]]).pass, false);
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
    differ("–", "-");
    differ("0–100", "0-100");
    differ("+0.05", "0.05");
    differ("Cross-references", "Cross- references");
    differ("integrations", "inte- grations");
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
  it("a paper with no tables needs no records", () => equal(gridTruthProblem([], undefined), null));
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
