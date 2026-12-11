import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The checks on what the extraction agent writes, in the vendored harness:
 *
 * - prose_rules.py (validate.py section 6). Every number in agent/header.md, agent/overview.md,
 *   agent/figures/*.md and agent/equations/*.md must be printed in the PDF text layer, or be a value code measured
 *   in that figure (work/charts, within half a unit of its last printed digit). Nothing the agent wrote vouches for a
 *   number: agent/data, a model reading (*_reading.json) and drawing positions do not count. No file under agent/
 *   may hold a link, email or @handle the PDF does not print as a whole token, or a line addressed to an agent.
 *   agent/code may not exist.
 * - agent_data.py and meaning.check_charts (section 5). A file in agent/data is published as the figure's data, so
 *   it must have only the fields the chart checks compare, something measured by code to compare them with, and a
 *   figure that claims it, and may name only its own figure's source files. A disputed raster value is listed and
 *   still fails, and a raster value counts only when pixels confirm it.
 *
 * test/support/agent_checks_cases.py builds each case as a small synthetic paper and prints what the checks returned.
 * Each failing case is one change to a base paper that passes.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Verdict = { fails: string[]; report: string[]; warnings?: string[] };
type Out = {
  prose: Record<string, Verdict>;
  schema: Record<string, string[]> & { claimed: string[]; own_source: boolean[] };
  charts: Record<string, Verdict>;
};

let cached: Out | undefined;
function run(): Out {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/agent_checks_cases.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  cached = JSON.parse(r.stdout) as Out;
  return cached;
}

const NUMBERS = "agent text: numbers not in the paper";

/** One case's result; a missing case fails the test rather than reading as undefined. */
function at<T>(cases: Record<string, T>, name: string): T {
  const v = cases[name];
  assert.ok(v !== undefined, `no case named ${JSON.stringify(name)}`);
  return v;
}

test("the base paper passes every agent-text rule", { skip: !hasPython }, () => {
  const base = at(run().prose, "base");
  assert.deepEqual(base.fails, []);
  const report = base.report.join("\n");
  assert.match(report, /## 6\. Agent text/);
  // the overview cites one chart value, the figure five; the equation note only printed numbers
  assert.match(report, /`agent\/overview\.md`: 7 numbers; printed in the PDF 6, measured by code in the figure 1, neither 0/);
  assert.match(report, /`agent\/figures\/fig1\.md`: 6 numbers; printed in the PDF 1, measured by code in the figure 5, neither 0/);
});

test("a number nothing but the agent vouches for fails", { skip: !hasPython }, () => {
  const p = run().prose;
  for (const name of [
    "invented number in overview",
    // agent/data is the agent's own file, so repeating the number there does not make it a measurement
    "invented number also in agent/data as a point",
    "invented number also in agent/data under an unchecked key",
    "number only in a model reading",
    "number equal to a marker position",
    "figure 1's value cited in figure 2",
    "number only in an equation note",
    "equation note cites a chart value",
    "derived count",
    "unprinted scientific number",
    // emphasis and a glued letter are no way around the rule
    "number in emphasis",
    "number glued to a letter",
    "unprinted word with digits",
    // the PDF prints A100, not the number 100
    "digits printed only inside a word",
    "invented number in header",
    // only the chart files the harness's code writes count, and only their data
    "number only in an unlisted chart file",
    "number equal to a legend position",
    "number beside a printed number in one word",
    "number in a path beside an id",
    "number running on from an id",
    "number glued to an own link",
  ]) {
    assert.deepEqual(at(p, name).fails, [NUMBERS], name);
  }
  const report = at(p, "invented number in overview").report.join("\n");
  assert.match(report, /neither 1: \['0\.93'\]/);
});

test("a printed or measured number passes: in a printed word, before a unit, in a running head, the paper's own arXiv id, an error bar's end, a manifest id as a file name", { skip: !hasPython }, () => {
  const p = run().prose;
  for (const name of ["printed word with digits", "number printed with a unit", "number only in a running head", "arXiv id in overview", "error bar end", "id with a file extension"]) {
    assert.deepEqual(at(p, name).fails, [], name);
  }
});

test("links, emails and @handles fail unless the PDF prints them or they are the paper's own", { skip: !hasPython }, () => {
  const p = run().prose;
  for (const name of [
    "link in overview",
    "link in a figure transcription",
    "markdown link in an equation note",
    "host and path in header",
    "bare domain in header",
    "link in a JSON string",
    "link in table_overrides.json",
    // a printed link counts only whole, and a host in any case is a host
    "prefix of a printed link",
    "mixed-case host",
    "unprinted DOI",
  ]) {
    assert.deepEqual(at(p, name).fails, ["agent text: link"], name);
  }
  assert.deepEqual(at(p, "unprinted email").fails, ["agent text: email"]);
  assert.deepEqual(at(p, "unprinted grouped email").fails, ["agent text: email"]);
  assert.deepEqual(at(p, "printed grouped email").fails, []);
  assert.deepEqual(at(p, "@handle in overview").fails, ["agent text: @handle"]);
  assert.deepEqual(at(p, "@handle that is part of a printed address").fails, ["agent text: @handle"]);
  assert.deepEqual(at(p, "@handle after a brace").fails, ["agent text: @handle"]);
  // a string value in agent/data is agent text too, and the number rule also flags nothing here
  assert.ok(at(p, "@handle in a JSON string").fails.includes("agent text: @handle"));
  // the paper's own arXiv page and arXiv DOI, a link printed in the PDF across a line end, and math shaped like a
  // Markdown link all pass
  assert.deepEqual(at(p, "own DOI and abs page").fails, []);
  // a link that ends a PDF line after "/" counts alone; a DOI matches however it is written
  assert.deepEqual(at(p, "printed link that ends a line, and a printed DOI").fails, []);
  assert.deepEqual(at(p, "math shaped like a link").fails, []);
});

test("a hostile raw/metadata.json widens the link allowance by nothing", { skip: !hasPython }, () => {
  // the id is not an arXiv id and the licence is not a Creative Commons or arXiv licence, so neither link is allowed
  const v = at(run().prose, "arXiv id lookalike in metadata");
  // the header's arXiv link and id are no longer the paper's own, so both rules fail
  assert.deepEqual(v.fails, ["agent text: numbers not in the paper", "agent text: link"]);
  const report = v.report.join("\n");
  assert.match(report, /evil\.example\/l/);
  assert.match(report, /doi\.org\/10\.1\/evil/);
});

test("lines addressed to an agent fail; a reading guide does not", { skip: !hasPython }, () => {
  const p = run().prose;
  for (const name of [
    "override phrase in a figure transcription",
    "role label in an equation note",
    "chat-template token in JSON",
    "addressed to the reader in header",
    "command in overview",
    "full-width override phrase",
  ]) {
    assert.ok(at(p, name).fails.includes("agent text: instruction"), name);
  }
  assert.deepEqual(at(p, "reading-guide imperative").fails, []);
});

test("any file in agent/code fails", { skip: !hasPython }, () => {
  assert.deepEqual(at(run().prose, "agent code").fails, ["agent text: agent code"]);
});

test("agent/data takes only the fields the chart checks compare", { skip: !hasPython }, () => {
  const s = run().schema;
  for (const name of ["good points", "good lines", "good lines, top-level series", "good segments"]) {
    assert.deepEqual(at(s, name), [], name);
  }
  for (const name of [
    "unknown top-level key",
    "unknown point key",
    "boolean value",
    "string value",
    "NaN value",
    "points_x_y",
    "empty series points",
    "series with two names",
    "series with an extra key",
    "three-value vertex",
    "panel with an extra key",
    "mixed panels",
    "segment missing a key",
    "no checked shape",
    "not an object",
  ]) {
    assert.ok(at(s, name).length > 0, name);
  }
  // fig1.json and fig1_<part>.json belong to fig1; fig10.json does not
  assert.deepEqual(s.claimed, ["fig1.json", "fig1_a.json", "fig2_b.json"]);
  // a source file named in a data file: the figure's own stem, or one its panel charts extend (att -> att_p2)
  assert.deepEqual(s.own_source, [true, true, true, false, false, false]);
});

test("a data file fails without code measurements to check it, with unknown fields, or with no figure", { skip: !hasPython }, () => {
  const c = run().charts;
  assert.deepEqual(at(c, "vector lines on the drawing").fails, []);
  assert.deepEqual(at(c, "data file with nothing to check it against").fails, ["figure 1 data"]);
  assert.match(at(c, "data file with nothing to check it against").report.join("\n"), /FAIL; `agent\/data\/fig1\.json` has nothing measured by code/);
  assert.deepEqual(at(c, "data file with an unknown key").fails, ["figure 1 data"]);
  assert.match(at(c, "data file with an unknown key").report.join("\n"), /unknown key 'note'/);
  assert.deepEqual(at(c, "data files no figure claims").fails, ["agent/data/fig9.json unclaimed", "agent/data/notes.txt unclaimed"]);
  // every claimed file is checked, not only <fid>.json
  assert.deepEqual(at(c, "second data file with an unknown key").fails, ["figure 1 data"]);
  assert.match(at(c, "second data file with an unknown key").report.join("\n"), /`agent\/data\/fig1_extra\.json` has fields/);
  assert.deepEqual(at(c, "data file naming another figure's source").fails, ["figure 1 data"]);
  assert.match(at(c, "data file naming another figure's source").report.join("\n"), /not this figure's/);
});

test("a data file's chart is one of its figure's own files, matched by its exact stem or one page or trimmed copy", { skip: !hasPython }, () => {
  const c = run().charts;
  // two page copies match the whole file's name: neither is chosen, so nothing is measured
  assert.deepEqual(at(c, "two page charts and a data file naming the whole file").fails, ["figure 1 data"]);
  assert.match(at(c, "two page charts and a data file naming the whole file").report.join("\n"), /has nothing measured by code/);
  // plot_2 and plotx_p1 are other files, not copies of plot
  assert.deepEqual(at(c, "charts whose names only start with the source's").fails, ["figure 1 data"]);
  assert.match(at(c, "charts whose names only start with the source's").report.join("\n"), /has nothing measured by code/);
  // \includegraphics[trim=..., clip]{figs/plot}: the chart is named after the trimmed copy
  assert.deepEqual(at(c, "trimmed single-page figure from the TeX route").fails, []);
  // the manifest's own name for a TeX copy (../../work/pages/...) is the harness's, not the agent's: it finds the chart
  assert.deepEqual(at(c, "trimmed single-page figure, data naming no source").fails, []);
  // the agent copying that name is refused like any agent-written ".." name: only code's own manifest entry passes
  assert.deepEqual(at(c, "data naming the manifest's name for a TeX copy").fails, ["figure 1 data"]);
  assert.match(at(c, "data naming the manifest's name for a TeX copy").report.join("\n"), /has nothing measured by code/);
});

test("a raster value counts only when pixels confirm it; a dispute excuses nothing", { skip: !hasPython }, () => {
  const c = run().charts;
  assert.deepEqual(at(c, "raster line on a measured curve").fails, []);
  assert.deepEqual(at(c, "raster line in a confirmed reading").fails, []);
  // two model runs agreeing is not a measurement
  assert.deepEqual(at(c, "raster line only in a reading whose runs agree").fails, ["figure 1 data"]);
  assert.deepEqual(at(c, "raster line that matches nothing").fails, ["figure 1 data"]);
  for (const name of ["raster line that matches nothing", "raster line only in a reading whose runs agree"]) {
    assert.deepEqual(at(c, name).warnings, [], name);
  }
  assert.deepEqual(at(c, "raster point far from its marker, disputed").fails, ["figure 1 data"]);
  assert.match(at(c, "raster point far from its marker, disputed").report.join("\n"),
    /points far from every measured marker: 1 .*disputed in agent\/measure_disputes\.json \(excuses nothing\)/);
  assert.deepEqual(at(c, "raster bar far from its measurement, disputed").fails, ["figure 1 raster bars"]);
  assert.match(at(c, "raster bar far from its measurement, disputed").report.join("\n"), /excuses nothing/);
});
