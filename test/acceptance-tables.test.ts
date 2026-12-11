import { deepEqual, equal, ok } from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkTableGrids, gridTruthProblem, numberTokens, rawGrid, type TableGridsFile } from "../lib/acceptance-tables.ts";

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
  it("tables listed but no grid records: both families fail", () => {
    const vs = checkTableGrids("/nonexistent", ["Table 1"], null);
    deepEqual(
      vs.map((v) => [v.family, v.pass]),
      [
        ["table-shape", false],
        ["table-numbers", false],
      ],
    );
  });
  it("a table with no grid record fails both families", () => {
    const g = gridsFor("2611.27139v1").tables.slice(1);
    const vs = checkTableGrids("/nonexistent", ["Table 1", "Table 2"], g).filter((v) => v.item === "Table 1");
    equal(vs.length, 2);
    ok(vs.every((v) => !v.pass && /no grid record/.test(v.reason)));
  });
  it("a missing bundle fails every table in both families", () => {
    const g = gridsFor("2611.27139v1").tables;
    const vs = checkTableGrids("/nonexistent", g.map((t) => t.label), g);
    equal(vs.length, g.length * 2);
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

describe("table-shape and table-numbers on single grids", () => {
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
  it("fails two numbers swapped between tables' worth of cells only when the multiset changes", () => {
    // a swap inside the grid keeps the multiset: table-numbers is a multiset check, by design
    const v = run([good[0]!, ["GPT-5.6", "0.90", "−0.12"], ["Ours", "0.81^{1}", "+0.05"]]).find((x) => x.family === "table-numbers")!;
    equal(v.pass, true);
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
  it("fails an extra header line that hides a dropped body row", () => {
    const v = run([["Notes", "Approx. MDE"], ["", "(quality)"], ["Distinct DB per instance", "Extraction"]]);
    equal(v.pass, false);
    ok(/the top 1 rows read "Notes \| Approx\. MDE"/.test(v.reason), v.reason);
  });
  it("fails a body row taken into the header", () => {
    equal(run([["Notes Distinct DB per instance", "Approx. MDE (quality) Extraction"], ["Claim grounding", "Workflow"]]).pass, false);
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
  it("Table 5: a digit glued to a number turns table-numbers into a FAIL", () => {
    equal(pick(run(), "table-numbers", "Table 5").pass, true);
    const v = pick(run((d) => edit(d, "parts/table05.md", (t) => t.replace("| 72.2 |", "| 72.21 |"))), "table-numbers", "Table 5");
    equal(v.pass, false);
    ok(/printed but not in the grid: 72\.2\b/.test(v.reason) && /in the grid but not printed: 72\.21/.test(v.reason), v.reason);
  });
  it("Table 5: a body row dropped turns both families into FAILs", () => {
    const vs = run((d) => edit(d, "parts/table05.md", (t) => t.replace(/^\| Codex GPT-6 Luna .*\n/m, "")));
    equal(pick(vs, "table-shape", "Table 5").pass, false);
    equal(pick(vs, "table-numbers", "Table 5").pass, false);
  });
});
