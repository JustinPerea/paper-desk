import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The TeX route's tables (latex_tables.py, stage 3) against the conventions the acceptance checks use: a
 * label over several columns sits in the leftmost column of its span with the rest of the span empty, a label over
 * several rows sits in the first row of its span with the cells below empty, and a grouped header is two rows.
 * Where no rule closes a banded header, the header is the rows set like the first; row and cell colours never reach a
 * cell.
 * The tables are written from scratch for these cases; no paper text is copied.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const skip = !hasPython && "no python3 on this machine";

const TABLES: Record<string, string> = {
  // groups over a \cmidrule, column names under it
  grouped: String.raw`\toprule
 & \multicolumn{2}{c}{Speed} & \multicolumn{2}{c}{Cost} \\
\cmidrule(lr){2-3}\cmidrule(lr){4-5}
Tool & Fast & Slow & Low & High \\
\midrule
Alpha & 1.2 & 3.4 & 5 & 6 \\
Beta & 2.2 & 4.4 & 7 & 8 \\
\bottomrule`,
  // column names that are numbers: the \cmidrule under the group still continues the header
  numeric: String.raw`\toprule
 & \multicolumn{3}{c}{Share at $a$ =} \\
\cmidrule(lr){2-4}
Task & .10 & .40 & .75 \\
\midrule
Read & 1 & 2 & 3 \\
Write & 4 & 5 & 6 \\
\bottomrule`,
  // a label set over several rows
  multirow: String.raw`\toprule
Group & Item & Score \\
\midrule
\multirow{3}{*}{North} & a & 1 \\
 & b & 2 \\
 & c & 3 \\
\midrule
\multirow{2}{*}{South} & d & 4 \\
 & e & 5 \\
\bottomrule`,
  // a label row across the table, and a value across two columns
  spanrow: String.raw`\toprule
Run & First & Second \\
\midrule
\multicolumn{3}{l}{Morning} \\
One & 7 & 8 \\
Two & \multicolumn{2}{c}{none} \\
\bottomrule`,
  // a two-row header the parser would read as one row, fixed by the agent's header_rows override
  override: String.raw`\hline
Part & Size \\
name & mm \\
Bolt & 12 \\
Nut & 8 \\
\hline`,
  // the agent's own column names replace the header
  named: String.raw`\toprule
 & \multicolumn{2}{c}{Load} \\
\cmidrule(lr){2-3}
Beam & Min & Max \\
\midrule
Oak & 3 & 9 \\
\bottomrule`,
  // a style with no rule under its banded header row (the band and the header macro expanded, as prepare_tex
  // passes them): the first rule comes four body rows down, and zebra and total rows carry colours of their own
  banded: String.raw`\rowcolor{band}
\smash{\raisebox{0pt}[\height][0pt]{\rmfamily\bfseries Name}} & \smash{\raisebox{0pt}[\height][0pt]{\rmfamily\bfseries Kind}} & \smash{\raisebox{0pt}[\height][0pt]{\rmfamily\bfseries Count}} \\
\rowcolor{zebra}
Alpha & first & 12 \\
Beta & second & 7 \\
\rowcolor{zebra}
Gamma & third & 3 \\
\addlinespace[3pt]\midrule[0.3pt]\addlinespace[2pt]
Delta & fourth & 5 \\
\midrule[0.3pt]
\rowcolor{white}\textbf{All} & & \textbf{27} \\
\arrayrulecolor{ink}\specialrule{0.5pt}{0pt}{0pt}`,
  // a header of names, units and sub-labels, set alike and closed by a rule: three header rows
  units: String.raw`\toprule
Method & Time & Memory \\
 & (s) & (GB) \\
 & mean & peak \\
\midrule
Plain & 4.1 & 2.0 \\
Cached & 1.3 & 2.6 \\
\bottomrule`,
  // a bold group label over plain column names, then a row of shares, all above the rule: three header rows
  labelled: String.raw`\toprule
 & \multicolumn{3}{c}{\textbf{Recall}} \\
\cmidrule(l){2-4}
\textbf{Model} & Short & Medium & Long \\
Share (\%) & 40 & 35 & 25 \\
\midrule
Small & 0.61 & 0.52 & 0.40 \\
Large & 0.74 & 0.66 & 0.58 \\
\bottomrule`,
  // a header block made only of group-label rows, set differently (a bold label, then plain ones): all header
  grouponly: String.raw`\toprule
 & \multicolumn{4}{c}{\textbf{Accuracy}} \\
\cmidrule(lr){2-5}
 & \multicolumn{2}{c}{Short} & \multicolumn{2}{c}{Long} \\
\cmidrule(lr){2-3}\cmidrule(lr){4-5}
Model & \multicolumn{2}{c}{n = 50} & \multicolumn{2}{c}{n = 20} \\
\midrule
Small & 0.6 & 0.5 & 0.4 & 0.3 \\
Large & 0.7 & 0.6 & 0.5 & 0.4 \\
\bottomrule`,
  // spanning section labels below the rule that closes the header: body rows
  bodyspan: String.raw`\toprule
\textbf{Task} & \textbf{Score} & \textbf{Time} \\
\midrule
\multicolumn{3}{l}{Group A} \\
Parse & 91 & 12 \\
Sort & 88 & 9 \\
\multicolumn{3}{l}{Group B} \\
Merge & 79 & 15 \\
\bottomrule`,
  // a banded header with no rule under it and a spanning section label lower down: only rows at the top count
  midspan: String.raw`\rowcolor{band}\textbf{Task} & \textbf{Score} & \textbf{Time} \\
\multicolumn{3}{l}{Group A} \\
Parse & 91 & 12 \\
Sort & 88 & 9 \\
\midrule
Total & 179 & 21 \\`,
  // no \midrule: rules only above and below give no header row; no rules at all, the first row is the header
  toponly: String.raw`\toprule
\textbf{Name} & \textbf{Value} \\
Alpha & 1 \\
Beta & 2 \\
Gamma & 3 \\
\bottomrule`,
  bare: String.raw`\rowcolor{band}\textbf{Name} & \textbf{Value} \\
\rowcolor{zebra}Alpha & 1 \\
Beta & 2 \\
\rowcolor{zebra}Gamma & 3 \\`,
  // a two-row header in bold on a band, zebra body rows, and the first rule above the total row
  zebra: String.raw`\rowcolor{head}\textbf{Region} & \multicolumn{2}{c}{\textbf{Sales}} \\
\rowcolor{head} & \textbf{Q1} & \textbf{Q2} \\
\rowcolor{zebra}North & 10 & 12 \\
South & 8 & 9 \\
\rowcolor{zebra}East & 7 & 11 \\
\midrule
Total & 25 & 32 \\`,
  // bold column names over plain units and sub-labels, closed by a rule: three header rows
  boldunits: String.raw`\toprule
\textbf{Method} & \textbf{Time} & \textbf{Memory} \\
 & (s) & (GB) \\
 & mean & peak \\
\midrule
Plain & 4.1 & 2.0 \\
\bottomrule`,
  // the same names, each in a one-column \multicolumn
  onecolunits: String.raw`\toprule
\multicolumn{1}{c}{\textbf{Method}} & \multicolumn{1}{c}{\textbf{Time}} & \multicolumn{1}{c}{\textbf{Memory}} \\
 & (s) & (GB) \\
 & mean & peak \\
\midrule
Plain & 4.1 & 2.0 \\
\bottomrule`,
  // the names on a band of their own and the units under it unbanded: no numbers above the rule, three header rows
  bandunits: String.raw`\toprule
\rowcolor{band}\textbf{Method} & \textbf{Time} & \textbf{Memory} \\
 & (s) & (GB) \\
 & mean & peak \\
\midrule
Plain & 4.1 & 2.0 \\
\bottomrule`,
  // bold names over plain rows of numbers, all on one colour and closed by a rule: three header rows
  boldshares: String.raw`\toprule
\textbf{Model} & \textbf{Short} & \textbf{Long} \\
Share (\%) & 40 & 60 \\
Count & 120 & 80 \\
\midrule
Small & 0.61 & 0.40 \\
\bottomrule`,
  // a cell's background, a row colour with its overhang arguments, and colours with braces in them
  cellcolour: String.raw`\toprule
Name & Value \\
\midrule
\cellcolor{blue!10}x & \cellcolor[gray]{0.9}1 \\
\rowcolor{red!20}[2pt][2pt] A & 2 \\
\cellcolor{red!{10}}y & \cellcolor{blue!{5}!white}3 \\
\rowcolor{red!{20}} B & 4 \\
\bottomrule`,
  // a coloured names row over numeric labels (years) and sub-labels under empty stub cells, closed by a rule
  years: String.raw`\toprule
\rowcolor{band}\textbf{Method} & \textbf{Score} & \textbf{Score} \\
 & 2023 & 2024 \\
 & mean & mean \\
\midrule
Plain & 4.1 & 2.0 \\
\bottomrule`,
  yearshline: String.raw`\hline
\rowcolor{band}\textbf{Method} & \textbf{Score} & \textbf{Score} \\
 & 2023 & 2024 \\
 & mean & mean \\
\hline
Plain & 4.1 & 2.0 \\
\hline`,
  // a coloured names row over labelled units, a unitless column marked "--"
  dashunits: String.raw`\toprule
\rowcolor{band}\textbf{Method} & \textbf{Time} & \textbf{Memory} & \textbf{Calls} \\
Unit & (s) & (GB) & -- \\
Stat & mean & peak & -- \\
\midrule
Plain & 4.1 & 2.0 & 3 \\
\bottomrule`,
  // a band over labelled rows of percentages, of signed numbers, of numbers with a spread; no rule under the band
  shares: String.raw`\rowcolor{band}\textbf{Kind} & \textbf{Share} \\
One & 63.9\% \\
Two & 31.3\% \\
\midrule
Total & 95.2\% \\`,
  signed: String.raw`\rowcolor{band}\textbf{Kind} & \textbf{Change} \\
One & +0.3 \\
Two & $-$1.2 \\
\midrule
Total & $-$0.9 \\`,
  spread: String.raw`\rowcolor{band}\textbf{Kind} & \textbf{Score} \\
One & 4.1 $\pm$ 0.2 \\
Two & 3.0 $\pm$ 0.1 \\
\midrule
Mean & 3.6 $\pm$ 0.2 \\`,
  // three rows above the first rule: the band and two data rows
  threerows: String.raw`\rowcolor{band}\textbf{Name} & \textbf{Value} \\
Alpha & 1 \\
Beta & 2 \\
\midrule
Total & 3 \\`,
  // a band over a \multirow group labelled in its first row, and over one whose first row has no label
  mrfirst: String.raw`\rowcolor{band}\textbf{Group} & \textbf{Item} & \textbf{Score} \\
\multirow{2}{*}{North} & a & 1 \\
 & b & 2 \\
\midrule
Total & & 3 \\`,
  mrlater: String.raw`\rowcolor{band}\textbf{Group} & \textbf{Item} & \textbf{Score} \\
 & a & 1 \\
\multirow{2}{*}{North} & b & 2 \\
 & c & 3 \\
\midrule
Total & & 6 \\`,
  // known limits: stub labels over numeric labels read as data; a body of text only stays in the header
  stubyears: String.raw`\toprule
\rowcolor{band}\textbf{Model} & \textbf{Acc} & \textbf{Acc} \\
Year & 2023 & 2024 \\
Shots & 5 & 5 \\
\midrule
Small & 0.6 & 0.7 \\
\bottomrule`,
  textonly: String.raw`\rowcolor{band}\textbf{Term} & \textbf{Meaning} \\
Alpha & first letter \\
Beta & second letter \\
Gamma & third letter \\
\midrule
Delta & fourth letter \\`,
};

const dir = mkdtempSync(join(tmpdir(), "tex-tables-"));
after(() => rmSync(dir, { recursive: true, force: true }));

interface TableJson {
  columns: string[];
  rows: string[][];
  header_rows: number;
  spans: Array<{ row: number; first_col: number; last_col: number }>;
}
let rendered: Record<string, string> = {};
/** x, or a failed test naming what is missing: a missing row or cell never reads as an empty one. */
function must<T>(x: T | undefined, what: string): T {
  assert.ok(x !== undefined, `missing: ${what}`);
  return x;
}
const json = (id: string): TableJson => JSON.parse(readFileSync(join(dir, "out/tables", `${id}.json`), "utf8"));

/** The markdown table's rows as the acceptance check reads them: every `|` line but the separator. */
function grid(id: string): string[][] {
  return must(rendered[id], `stage 3's table ${id}`)
    .split("\n")
    .filter((l) => l.startsWith("|") && !/^\|(\s*:?-+:?\s*\|)+$/.test(l))
    .map((l) => l.slice(2, -2).split(" | ").map((c) => c.trim()));
}

test("tables: run stage 3 on a manifest of synthetic tables", { skip }, () => {
  const ids = Object.keys(TABLES);
  const man = {
    tables: ids.map((id, k) => ({ id, number: String(k + 1), label: `tab:${id}`, caption: `Table ${id}.`, page: 1, tabular: TABLES[id] })),
  };
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "work/manifest.json"), JSON.stringify(man));
  writeFileSync(
    join(dir, "agent/table_overrides.json"),
    JSON.stringify({ [String(ids.indexOf("override") + 1)]: { header_rows: 2 }, [String(ids.indexOf("named") + 1)]: { columns: ["Beam", "Load min", "Load max"] } }),
  );
  const r = runPython([join(ROOT, "test/support/run-stage.py"), HARNESS, "latex_tables.py", dir]);
  assert.equal(r.status, 0, r.stderr);
  rendered = JSON.parse(readFileSync(join(dir, "work/tables_rendered.json"), "utf8"));
});

test("tables: a grouped header is two rows, each group label in the leftmost column of its span", { skip }, () => {
  assert.deepEqual(grid("grouped"), [
    ["", "Speed", "", "Cost", ""],
    ["Tool", "Fast", "Slow", "Low", "High"],
    ["Alpha", "1.2", "3.4", "5", "6"],
    ["Beta", "2.2", "4.4", "7", "8"],
  ]);
  const t = json("grouped");
  assert.equal(t.header_rows, 2);
  assert.deepEqual(t.columns, ["", "Speed", "", "Cost", ""]);
  assert.deepEqual(t.rows[0], ["Tool", "Fast", "Slow", "Low", "High"]);
  const csv = readFileSync(join(dir, "out/tables/grouped.csv"), "utf8").trim().split(/\r?\n/);
  assert.deepEqual(csv.slice(0, 2), [",Speed,,Cost,", "Tool,Fast,Slow,Low,High"]);
});

test("tables: a \\cmidrule under a group continues the header even when the column names are numbers", { skip }, () => {
  assert.deepEqual(grid("numeric").slice(0, 3), [
    ["", "Share at a =", "", ""],
    ["Task", ".10", ".40", ".75"],
    ["Read", "1", "2", "3"],
  ]);
  assert.equal(json("numeric").header_rows, 2);
});

test("tables: a label over several rows sits in the first row of its span, the cells below empty", { skip }, () => {
  assert.deepEqual(grid("multirow"), [
    ["Group", "Item", "Score"],
    ["North", "a", "1"],
    ["", "b", "2"],
    ["", "c", "3"],
    ["South", "d", "4"],
    ["", "e", "5"],
  ]);
});

test("tables: a data row's label across the table, and a value across two columns, sit in their first column", { skip }, () => {
  assert.deepEqual(grid("spanrow"), [
    ["Run", "First", "Second"],
    ["Morning", "", ""],
    ["One", "7", "8"],
    ["Two", "none", ""],
  ]);
  assert.deepEqual(json("spanrow").spans, [{ row: 2, first_col: 1, last_col: 2 }]);
  assert.match(must(rendered.spanrow, "stage 3's table spanrow"), /row "Two": "none" spans First through Second/);
});

test("tables: the agent's header_rows and columns overrides still decide the header", { skip }, () => {
  assert.deepEqual(grid("override"), [
    ["Part", "Size"],
    ["name", "mm"],
    ["Bolt", "12"],
    ["Nut", "8"],
  ]);
  assert.equal(json("override").header_rows, 2);
  assert.deepEqual(grid("named"), [
    ["Beam", "Load min", "Load max"],
    ["Oak", "3", "9"],
  ]);
});

test("tables: with no rule under a banded header row, the header is the rows set like the first", { skip }, () => {
  const g = grid("banded");
  assert.equal(g.length, 6);
  assert.deepEqual(must(g[0], "banded's header row").map((c) => /(Name|Kind|Count)$/.test(c)), [true, true, true]);
  assert.deepEqual(g.slice(1), [
    ["Alpha", "first", "12"],
    ["Beta", "second", "7"],
    ["Gamma", "third", "3"],
    ["Delta", "fourth", "5"],
    ["**All**", "", "**27**"],
  ]);
  assert.equal(json("banded").header_rows, 1);
});

test("tables: a header of three rows set alike and closed by a rule keeps its three rows", { skip }, () => {
  assert.deepEqual(grid("units"), [
    ["Method", "Time", "Memory"],
    ["", "(s)", "(GB)"],
    ["", "mean", "peak"],
    ["Plain", "4.1", "2.0"],
    ["Cached", "1.3", "2.6"],
  ]);
  assert.equal(json("units").header_rows, 3);
});

test("tables: a bold group label over plain column names does not end the header", { skip }, () => {
  assert.deepEqual(grid("labelled"), [
    ["", "**Recall**", "", ""],
    ["**Model**", "Short", "Medium", "Long"],
    ["Share (%)", "40", "35", "25"],
    ["Small", "0.61", "0.52", "0.40"],
    ["Large", "0.74", "0.66", "0.58"],
  ]);
  assert.equal(json("labelled").header_rows, 3);
});

test("tables: group-label rows at the top of the header stay header, however each is set", { skip }, () => {
  assert.deepEqual(grid("grouponly"), [
    ["", "**Accuracy**", "", "", ""],
    ["", "Short", "", "Long", ""],
    ["Model", "n = 50", "", "n = 20", ""],
    ["Small", "0.6", "0.5", "0.4", "0.3"],
    ["Large", "0.7", "0.6", "0.5", "0.4"],
  ]);
  assert.equal(json("grouponly").header_rows, 3);
});

test("tables: a spanning row below the header's rule, or lower in a rule-free block, is a body row", { skip }, () => {
  const body = json("bodyspan");
  assert.equal(body.header_rows, 1);
  assert.deepEqual(body.columns, ["Task", "Score", "Time"]);
  assert.deepEqual(body.rows, [["Group A", "", ""], ["Parse", "91", "12"], ["Sort", "88", "9"], ["Group B", "", ""], ["Merge", "79", "15"]]);
  const mid = json("midspan");
  assert.equal(mid.header_rows, 1);
  assert.deepEqual(mid.columns, ["Task", "Score", "Time"]);
  assert.deepEqual(mid.rows, [["Group A", "", ""], ["Parse", "91", "12"], ["Sort", "88", "9"], ["Total", "179", "21"]]);
});

test("tables: with no \\midrule, rules only above and below give no header row and no rules give one", { skip }, () => {
  const top = json("toponly");
  assert.equal(top.header_rows, 0);
  assert.deepEqual(top.columns, ["", ""]);
  assert.deepEqual(top.rows, [["Name", "Value"], ["Alpha", "1"], ["Beta", "2"], ["Gamma", "3"]]);
  const bare = json("bare");
  assert.equal(bare.header_rows, 1);
  assert.deepEqual(bare.columns, ["Name", "Value"]);
  assert.deepEqual(bare.rows, [["Alpha", "1"], ["Beta", "2"], ["Gamma", "3"]]);
});

test("tables: a bold header on a band keeps both its rows, and row colours never reach a cell", { skip }, () => {
  assert.deepEqual(grid("zebra"), [
    ["**Region**", "**Sales**", ""],
    ["", "**Q1**", "**Q2**"],
    ["North", "10", "12"],
    ["South", "8", "9"],
    ["East", "7", "11"],
    ["Total", "25", "32"],
  ]);
  assert.equal(json("zebra").header_rows, 2);
  for (const id of ["banded", "zebra"]) assert.doesNotMatch(grid(id).flat().join(" | "), /rowcolor|arrayrulecolor|zebra|band|head|ink/);
});

test("tables: bold column names over plain units, closed by a rule, keep all three header rows", { skip }, () => {
  const names = [
    ["**Method**", "**Time**", "**Memory**"],
    ["", "(s)", "(GB)"],
    ["", "mean", "peak"],
    ["Plain", "4.1", "2.0"],
  ];
  for (const id of ["boldunits", "onecolunits", "bandunits"]) {
    assert.deepEqual(grid(id), names, id);
    assert.equal(json(id).header_rows, 3, id);
  }
  assert.deepEqual(grid("boldshares"), [
    ["**Model**", "**Short**", "**Long**"],
    ["Share (%)", "40", "60"],
    ["Count", "120", "80"],
    ["Small", "0.61", "0.40"],
  ]);
  assert.equal(json("boldshares").header_rows, 3);
});

test("tables: \\cellcolor, a \\rowcolor's overhang arguments and braces inside a colour never reach a cell", { skip }, () => {
  assert.deepEqual(json("cellcolour").rows, [["x", "1"], ["A", "2"], ["y", "3"], ["B", "4"]]);
});

/** Runs code with the harness on the import path and returns its printed JSON. */
function harnessJson<T>(code: string, input: unknown): T {
  const script = ["import json, sys", `sys.path.insert(0, ${JSON.stringify(HARNESS)})`, "import latex_tables as lt", code].join("\n");
  const r = runPython(["-c", script, JSON.stringify(input)]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as T;
}

test("tables: a colour argument that never closes leaves the text after it, and drops nothing printed", { skip }, () => {
  const rows = [
    String.raw`\cellcolor[a}x ] B`,
    String.raw`\rowcolor{band}[x`,
    String.raw`\cellcolor{red x`,
    String.raw`\cellcolor{a[b}x`,
    String.raw`\rowcolor{gray} [1] Foo`,
  ];
  const got = harnessJson<[string, string | null][]>("print(json.dumps([lt.strip_colours(r) for r in json.loads(sys.argv[1])]))", rows);
  assert.deepEqual(got, [
    ["[a}x ] B", null],
    ["[x", "band"],
    ["{red x", null],
    ["x", null],
    // a known limit (implementation-notes.md): a bracket after \rowcolor's colour is an overhang argument, as colortbl reads it
    [" Foo", "gray"],
  ]);
});

test("tables: colour commands whose arguments never close take time in step with the row's length", { skip }, () => {
  // a row of n unclosed arguments, read at n and 4n: linear reading takes about 4 times as long, a scan per command 16
  const shapes = [String.raw`\cellcolor{`, String.raw`\cellcolor{\\`, String.raw`\rowcolor{`, String.raw`\cellcolor[`, String.raw`\rowcolor{x}[`];
  const code = [
    "import time",
    "def best(r):",
    "    out = []",
    "    for _ in range(5):",
    "        t = time.perf_counter(); lt.strip_colours(r); out.append(time.perf_counter() - t)",
    "    return min(out)",
    "print(json.dumps([best(s * 4000) / max(best(s * 1000), 1e-6) for s in json.loads(sys.argv[1])]))",
  ].join("\n");
  const ratios = harnessJson<number[]>(code, shapes);
  for (const [k, ratio] of ratios.entries()) assert.ok(ratio < 8, `${shapes[k]} ×4000 took ${ratio.toFixed(1)} times as long as ×1000`);
});

test("tables: numeric labels under empty stub cells, or labelled units with a dash, stay in a header a rule closes", { skip }, () => {
  for (const id of ["years", "yearshline"]) {
    assert.deepEqual(
      grid(id),
      [
        ["**Method**", "**Score**", "**Score**"],
        ["", "2023", "2024"],
        ["", "mean", "mean"],
        ["Plain", "4.1", "2.0"],
      ],
      id,
    );
    assert.equal(json(id).header_rows, 3, id);
  }
  assert.equal(json("dashunits").header_rows, 3);
  assert.deepEqual(must(grid("dashunits")[1], "dashunits' second header row"), ["Unit", "(s)", "(GB)", "–"]);
});

test("tables: a band over labelled rows of numbers is a one-row header, whatever the numbers' signs and marks", { skip }, () => {
  const want: Record<string, string[][]> = {
    shares: [["One", "63.9%"], ["Two", "31.3%"], ["Total", "95.2%"]],
    signed: [["One", "+0.3"], ["Two", "-1.2"], ["Total", "-0.9"]],
    spread: [["One", "4.1 ± 0.2"], ["Two", "3.0 ± 0.1"], ["Mean", "3.6 ± 0.2"]],
    threerows: [["Alpha", "1"], ["Beta", "2"], ["Total", "3"]],
    mrfirst: [["North", "a", "1"], ["", "b", "2"], ["Total", "", "3"]],
    mrlater: [["", "a", "1"], ["North", "b", "2"], ["", "c", "3"], ["Total", "", "6"]],
  };
  for (const [id, rows] of Object.entries(want)) {
    const t = json(id);
    assert.equal(t.header_rows, 1, id);
    assert.deepEqual(t.rows, rows, id);
  }
});

test("tables: a number cell holds a digit, and digits with marks, separators, signs, ± and % only", { skip }, () => {
  const yes = ["12", "0.5", ".75", "1,024", "63.9%", "+0.3", "-1.2", "\u22121.2", "4.1 ± 0.2", "1\u20133"];
  const no = ["", "\u2013", "-", "--", "%", "±", "(s)", "mean", "n = 50", "2023a"];
  const code = [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(HARNESS)})`,
    "import latex_tables as lt",
    "print(json.dumps([bool(lt.NUMBER_CELL.fullmatch(c)) for c in json.loads(sys.argv[1])]))",
  ].join("\n");
  const r = runPython(["-c", code, JSON.stringify([...yes, ...no])]);
  assert.equal(r.status, 0, r.stderr);
  const got: boolean[] = JSON.parse(r.stdout);
  assert.deepEqual(got, [...yes.map(() => true), ...no.map(() => false)]);
});

test("tables: known limits of the banded-header rule (implementation-notes.md), pinned", { skip }, () => {
  // printed: three header rows; a stub label over numeric labels reads as a data row
  assert.equal(json("stubyears").header_rows, 1);
  // printed: one header row; with no number above the rule the body stays in the header
  assert.equal(json("textonly").header_rows, 4);
});
