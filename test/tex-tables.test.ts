import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The TeX route's tables (latex_tables.py, stage 3) against the truth conventions the acceptance checks use: a
 * label over several columns sits in the leftmost column of its span with the rest of the span empty, a label over
 * several rows sits in the first row of its span with the cells below empty, and a grouped header is two rows.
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
const json = (id: string): TableJson => JSON.parse(readFileSync(join(dir, "out/tables", `${id}.json`), "utf8"));

/** The markdown table's rows as the acceptance check reads them: every `|` line but the separator. */
function grid(id: string): string[][] {
  return rendered[id]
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
  assert.match(rendered.spanrow, /row "Two": "none" spans First through Second/);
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
