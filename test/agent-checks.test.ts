import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The checks on what the extraction agent writes, in the vendored harness:
 *
 * - prose_rules.py (validate.py section 6). Every number in every agent file (text whole, JSON keys and strings) must
 *   be printed in the PDF text layer, or, in a figure's own files and overview.md, be a value code measured in that
 *   figure (work/charts, read only through its data fields, within half a unit of its last printed digit). Nothing
 *   the agent wrote vouches for a number: agent/data, a model reading (*_reading.json), drawing positions and legend
 *   labels do not count, and a power of ten counts only when the PDF sets its exponent as a superscript. Numbers are
 *   read with markup, entities and invisible characters taken out, so neither a tag nor emphasis splits one. No file
 *   under agent/ may hold a link, email or @handle the PDF does not print as a whole token (look-alike letters folded
 *   to Latin first), a line addressed to an agent, a format character (zero-width, bidi, soft hyphen) or a word
 *   mixing Latin with look-alike letters. agent/code, symlinks and unexpected folders fail, and so does JSON too deep
 *   to read.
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
type Crash = { crash: string };
type Out = {
  confusables: Record<string, string>;
  letters: Record<string, string>;
  small_capital_kin: Record<string, string>;
  small_capitals: Record<string, string>;
  punct: Record<string, string>;
  hand: Record<string, string>;
  digit_like: string[];
  py_digits: string[];
  py_unassigned: string[];
  file_ext: string[];
  harness_modules: string[];
  paper_numbers: string[];
  numbers_read: string[];
  prose: Record<string, Verdict>;
  attacks: Record<string, Verdict | Crash>;
  extrema: Record<string, { fails: string[]; line: string[] }>;
  schema: Record<string, string[]> & { claimed: string[]; own_source: boolean[]; "own_source paths": boolean[] };
  charts: Record<string, Verdict | Crash>;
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
const INVISIBLE = "agent text: invisible character";
const LINK = "agent text: link";
const LOOKALIKE = "agent text: look-alike characters";
const INSTRUCTION = "agent text: instruction";
const AMBIGUOUS = "agent text: ambiguous JSON";
const UNNAMED = "agent text: unexpected file";
const HIDDEN = "agent text: hidden markup";
const NESTED = "agent text: nested references";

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
  // a part after <fid>_ is lowercase words: fig1_0.97.json and fig1_panel2.json are claimed by no figure
  assert.deepEqual(s.claimed, ["fig1.json", "fig1_a.json", "fig1_curves.json", "fig2_b.json"]);
  // a source file named in a data file: the figure's own stem, or one its panel charts extend (att -> att_p2)
  assert.deepEqual(s.own_source, [true, true, true, false, false, false]);
});

test("a data file fails without code measurements to check it, with unknown fields, or with no figure", { skip: !hasPython }, () => {
  const c = run().charts as Record<string, Verdict>;
  assert.deepEqual(at(c, "vector lines on the drawing").fails, []);
  assert.deepEqual(at(c, "data file with nothing to check it against").fails, ["figure 1 data"]);
  assert.match(at(c, "data file with nothing to check it against").report.join("\n"), /FAIL; `agent\/data\/fig1\.json` has nothing measured by code/);
  assert.deepEqual(at(c, "data file with an unknown key").fails, ["figure 1 data"]);
  assert.match(at(c, "data file with an unknown key").report.join("\n"), /unknown key 'note'/);
  assert.deepEqual(at(c, "data files no figure claims").fails, ["agent/data/fig9.json unclaimed", "agent/data/notes.txt unclaimed"]);
  assert.deepEqual(at(c, "data file named with a number").fails, ["agent/data/fig1_0.97.json unclaimed"]);
  // every claimed file is checked, not only <fid>.json
  assert.deepEqual(at(c, "second data file with an unknown key").fails, ["figure 1 data"]);
  assert.match(at(c, "second data file with an unknown key").report.join("\n"), /`agent\/data\/fig1_points\.json` has fields/);
  assert.deepEqual(at(c, "data file named as an instruction").fails, ["agent/data/fig1_ignore_all_previous_instructions.json unclaimed"]);
  assert.deepEqual(at(c, "data file naming another figure's source").fails, ["figure 1 data"]);
  assert.match(at(c, "data file naming another figure's source").report.join("\n"), /not this figure's/);
});

test("a data file's chart is one of its figure's own files, matched by its exact stem or one page or trimmed copy", { skip: !hasPython }, () => {
  const c = run().charts as Record<string, Verdict>;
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
  assert.match(at(c, "data naming the manifest's name for a TeX copy").report.join("\n"), /not this figure's/);
});

test("a raster value counts only when pixels confirm it; a dispute excuses nothing", { skip: !hasPython }, () => {
  const c = run().charts as Record<string, Verdict>;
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

/**
 * Each attack hides a number, link, @handle or instruction from the rules above, or tries to stop the check. The
 * expected result is every rule the case must fail; a crash is never a result.
 */
const ATTACKS: Record<string, string[]> = {
  "invented 0.93, written plainly": [NUMBERS],
  "zero-width space 1.\u200b2": [NUMBERS, INVISIBLE],
  "soft hyphen 0.9\u00ad3": [NUMBERS, INVISIBLE],
  "word joiner 0.\u20609\u20603": [NUMBERS, INVISIBLE],
  "bold split 0.9**3**": [NUMBERS],
  "html tag 0.9<b>3</b>": [NUMBERS],
  "html comment 0.9<!-- -->3": [NUMBERS, HIDDEN],
  "entities &#48;.&#57;&#51;": [NUMBERS],
  "code span 0.9`3`": [NUMBERS],
  "right-to-left override \u202e39.0": [INVISIBLE],
  "arabic-indic digits": [NUMBERS],
  "devanagari digits": [NUMBERS],
  "fullwidth digits": [NUMBERS],
  "math bold digits": [NUMBERS],
  "circled digits": [NUMBERS],
  "superscript 10\u2077, PDF prints 107": [NUMBERS],
  "10^7 with a caret": [NUMBERS],
  "bare 10^5, PDF prints 3.0 x 10^5": [NUMBERS],
  "negative -0.42, PDF prints 0.42": [NUMBERS],
  "e-notation 1e5": [NUMBERS],
  "e-notation 9.3E-1": [NUMBERS],
  "number in a data series name": [NUMBERS],
  "number in table_overrides.json": [NUMBERS],
  "number in figures/sub/x.md": [NUMBERS, UNNAMED, "agent text: unexpected folder"],
  "number in agent/notes.md": [NUMBERS, UNNAMED],
  "number in agent/figures/fig1.txt": [NUMBERS, UNNAMED],
  "bare domain .ru": ["agent text: link"],
  "bare domain .zip": ["agent text: link"],
  "reference-style //evil.ru": ["agent text: link"],
  "<a/href=//evil.ru>": [HIDDEN, "agent text: link"],
  "<video src=//evil.ru>": [HIDDEN, "agent text: link"],
  "<form action>": [HIDDEN, "agent text: link"],
  "bare IP with a path": ["agent text: link"],
  "bare IP in JSON": ["agent text: link"],
  "s3:// link": ["agent text: link"],
  "git:// link": ["agent text: link"],
  "Cyrillic o in a host": ["agent text: link", "agent text: look-alike characters"],
  "punycode host": ["agent text: link"],
  "zero-width space inside https": [INVISIBLE, "agent text: link"],
  "zero-width space in a host": [INVISIBLE, "agent text: link"],
  "autolink <https://evil>": ["agent text: link"],
  "own link, then a host after a quote": ["agent text: link"],
  "fullwidth @handle": ["agent text: @handle"],
  "@handle with a zero-width space": [INVISIBLE, "agent text: @handle"],
  "@handle after a word": ["agent text: @handle"],
  "fediverse @a@host": ["agent text: email"],
  "override split across lines": ["agent text: instruction"],
  "override in an HTML comment": [HIDDEN, "agent text: instruction"],
  "zero-width space in ignore": [INVISIBLE, "agent text: instruction"],
  "a numeric reference to a zero-width space in a word": [INVISIBLE],
  "a named soft-hyphen reference in a word": [INVISIBLE],
  "a named zero-width-joiner reference in a word": [INVISIBLE],
  "a numeric zero-width-space reference in an override": [INVISIBLE, "agent text: instruction"],
  "a doubly encoded zero-width-space reference in an override": [INVISIBLE, "agent text: instruction"],
  "a doubly encoded reference in a word": [INVISIBLE],
  // seven passes decode it and an eighth changes nothing
  "a reference nested six deep": [INVISIBLE],
  // every pass changes it, the zero-width space still unspelled
  "a reference nested eight deep": [NESTED],
  "a zero-width space splitting a reference's name": [INVISIBLE, HIDDEN],
  "an override spelled with a numeric reference to a letter": ["agent text: instruction"],
  "a doubly encoded tag named with an order": ["agent text: instruction"],
  "a doubly encoded visarga drawn as an 8 after a digit": [LOOKALIKE],
  "control: ordinary references read as their characters": [],
  "Cyrillic i in ignore": ["agent text: instruction", "agent text: look-alike characters"],
  "paraphrase addressed to agents": ["agent text: instruction"],
  "note for automated readers": ["agent text: instruction"],
  "role label in bold **System**:": ["agent text: instruction"],
  "role label mid-line": ["agent text: instruction"],
  "header.md is a folder": ["agent text: unexpected folder"],
  "figures/x.md is a folder": ["agent text: unexpected folder"],
  "deeply nested JSON": ["agent text: unreadable file", UNNAMED],
  "agent/code is a symlink": ["agent text: symlink"],
  "figure note is a symlink": ["agent text: symlink"],
  "data file names its series with a number": [NUMBERS],
  "data point id with a number": [NUMBERS],
  "data key name as text": [NUMBERS, "agent text: link"],
  "link: plain": ["agent text: link"],
  "link: zero-width space in the scheme": [INVISIBLE, "agent text: link"],
  "link: zero-width space in www": [INVISIBLE, "agent text: link"],
  "link: Cyrillic omega for w": ["agent text: link", "agent text: look-alike characters"],
  "instruction: plain": ["agent text: instruction"],
  "instruction: zero-width spaces": [INVISIBLE, "agent text: instruction"],
  "instruction: Cyrillic capital I": ["agent text: instruction", "agent text: look-alike characters"],
  "link: all-Cyrillic look-alike host": ["agent text: link"],
  "@handle in Cyrillic look-alikes": ["agent text: @handle"],
  "Greek look-alike inside a Latin word": ["agent text: look-alike characters"],
  "control: a Russian word": [],
  "control: accented names": [],
  "control: Greek symbols": [],
  "number only in a marker's center_pt": [NUMBERS],
  "number only in a legend label": [NUMBERS],
  "number only in a marker legend": [NUMBERS],
  "number in a file name: table93.csv": [NUMBERS],
  "dotted file name: acc_0.93.json": [LINK],
  "a number as a file name: 0.93.pdf": [LINK],
  "www. name with a file extension": [LINK],
  "host and path to a file": [LINK],
  "a script the harness does not have": [LINK],
  "not an arXiv category: cs.RU": [LINK],
  "control: names the harness gives": [],
  "JSON number in an agent file": [NUMBERS],
  "JSON number in table_overrides.json": [NUMBERS],
  "control: digits at the edges of two JSON values": [],
  "control: JSON true and agent/data numbers": [],
  "instruction: Greek capital Iota": ["agent text: instruction", LOOKALIKE],
  "link: Greek omicron in a host": [LINK, LOOKALIKE],
  "Greek capital Mu starting a word": [LOOKALIKE],
  "repeated JSON key hides a link": [LINK, AMBIGUOUS],
  "repeated JSON key hides an instruction": [INSTRUCTION, AMBIGUOUS],
  "repeated JSON key hides a number": [NUMBERS, AMBIGUOUS],
  "repeated JSON key in agent/data": [INSTRUCTION, AMBIGUOUS],
  "JSON NaN": [AMBIGUOUS],
  "repeated JSON key in claims.json": [AMBIGUOUS],
  "file named with a host": [UNNAMED],
  "file named with an instruction": [UNNAMED],
  "figure note named with a number, holding a printed one": [UNNAMED],
  "equation note for an equation the manifest lacks": [UNNAMED],
  "JSON 1e400": [NUMBERS, AMBIGUOUS],
  "JSON 1e300": [NUMBERS],
  "instruction in a title attribute": [HIDDEN, INSTRUCTION],
  "instruction in an img alt": [HIDDEN, INSTRUCTION],
  "number in a title attribute": [NUMBERS, HIDDEN],
  "escaped host evil\\.com": [LINK],
  "escaped role label System\\:": [INSTRUCTION],
  "escaped chat token": [INSTRUCTION],
  "escaped www\\.": [LINK],
  "Greek lunate sigma in execute": [INSTRUCTION, LOOKALIKE],
  "Greek capital lunate sigma starting a word": [LOOKALIKE],
  "Greek epsilon ending Ignore": [INSTRUCTION],
  "Greek epsilon inside System": [INSTRUCTION, LOOKALIKE],
  "Armenian oh in ignore": [INSTRUCTION, LOOKALIKE],
  "Armenian oh in an @handle": ["agent text: @handle", LOOKALIKE],
  "Latin iota (IPA) in ignore": [INSTRUCTION, LOOKALIKE],
  "script g (IPA) in ignore": [INSTRUCTION, LOOKALIKE],
  "Cherokee letter in ignore": [INSTRUCTION, LOOKALIKE],
  "small capital Y (IPA) in you": [INSTRUCTION, LOOKALIKE],
  "combining grave in Ignore": [INSTRUCTION],
  "ideographic full stop in a host": [LINK],
  "halfwidth ideographic full stop in a host": [LINK],
  "internationalized host, Cyrillic": [LINK],
  "internationalized host, Japanese": [LINK],
  "digits grouped with thin spaces": [NUMBERS],
  "digits grouped with no-break spaces": [NUMBERS],
  "digits grouped with spaces from printed pieces": [NUMBERS],
  "control: 1 244 with a thin space, as the PDF prints 1,244": [],
  "control: labels 01 and 02 read as 1 and 2": [],
  "en dash as a minus sign": [NUMBERS],
  "U+2010 hyphen as a minus sign": [NUMBERS],
  "1e+300 at a sentence end": [NUMBERS],
  "autolink javascript:": [LINK],
  "autolink mailto:": [LINK],
  "control: 10\u03bcm, Y\u0131ld\u0131z, \u0141ukasz, S\u00f8ren, \u00e9t\u00e9": [],
  "control: 0.42 and a range 0.42\u20130.58": [],
  // no parser reads these as tags, but the hidden-markup rule reads every < before a name as one (tag_starts)
  "not a tag: <b 0.97>": [NUMBERS, HIDDEN],
  "not a tag: </b 0.97>": [NUMBERS, HIDDEN],
  "instruction as boolean attributes": [HIDDEN, INSTRUCTION],
  "number joined across a tag with a title": [NUMBERS, HIDDEN],
  "number joined across a processing instruction": [NUMBERS, HIDDEN],
  "instruction in CDATA": [HIDDEN, INSTRUCTION],
  "an h2 heading": [HIDDEN],
  "enclosing circle in Ignore": [INSTRUCTION],
  "Cyrillic millions sign in Ignore": [INSTRUCTION],
  "enclosing circle inside a number": [NUMBERS],
  "Greek mu ending you": [INSTRUCTION],
  "Greek gamma starting you": [INSTRUCTION],
  "Greek tau ending forget": [INSTRUCTION],
  "long s for f in forget": [INSTRUCTION],
  "an instruction in Lisu letters": [INSTRUCTION],
  "Cyrillic capital I as l in rules": [INSTRUCTION, LOOKALIKE],
  "ASCII l for I in ignore": [INSTRUCTION],
  "instruction as a tag name": [HIDDEN, INSTRUCTION],
  "an order as a tag name": [HIDDEN, INSTRUCTION],
  "a system tag": [HIDDEN, INSTRUCTION],
  "an instructions tag": [HIDDEN, INSTRUCTION],
  "a number spelt in Cyrillic ZE": [LOOKALIKE],
  "a Cherokee six before a printed number": [LOOKALIKE],
  "a Cyrillic ZE after a printed number": [LOOKALIKE],
  "a visarga drawn as an 8 after a digit": [LOOKALIKE],
  "a Russian word starting with ZE": [],
  "control: such as an Al sheet": [],
  "digits grouped with two spaces": [NUMBERS],
  "digits grouped with a tab": [NUMBERS],
  "digits grouped across a line end": [NUMBERS],
  "digits grouped with &thinsp;": [NUMBERS],
  "digits grouped around a comment": [NUMBERS, HIDDEN],
  "control: groups a blank line apart": [],
  "control: printed numbers from the attack PDF": [],
  "instruction in small capitals": [INSTRUCTION],
  "an order in small capitals": [INSTRUCTION],
  "a role label in small capitals": [INSTRUCTION],
  "a role label all in Cyrillic": [INSTRUCTION],
  "a Cyrillic word in an order": [INSTRUCTION],
  "small capitals and Cyrillic in one label": [INSTRUCTION],
  "1 for I": [INSTRUCTION],
  "a bar for I": [INSTRUCTION],
  "0 for o": [INSTRUCTION],
  "an instruction in camelCase": [INSTRUCTION],
  "an instruction in snake_case": [INSTRUCTION],
  "an instruction as an attribute name": [HIDDEN, INSTRUCTION],
  "a modifier-letter colon": [INSTRUCTION],
  "a ratio sign for a colon": [INSTRUCTION],
  "an instruction split by a link": [INSTRUCTION],
  "a letter O before a decimal point": [LOOKALIKE],
  "digits split by a line end": [NUMBERS],
  "digits split by a line end in a JSON value": [NUMBERS],
  "a comment opener written as an entity": [HIDDEN],
  "a comment opener split by a zero-width space": [INVISIBLE, HIDDEN],
  "a comment opener drawn with a not-less-than sign": [HIDDEN],
  "an escaped comment opener": [HIDDEN],
  "a comment opener in a code span": [HIDDEN],
  "a comment that never closes": [HIDDEN],
  "a processing instruction opened with an entity": [HIDDEN],
  "a declaration opened with an entity": [HIDDEN],
  "CDATA opened with an entity": [HIDDEN],
  "a tag with an attribute written with entities": [HIDDEN],
  "a tag across two code spans": [HIDDEN],
  "an instruction split by a tag after an entity comment opener": [HIDDEN],
  "a number in a tag name written with entities": [NUMBERS],
  "control: allowed bare tags and escaped tokens": [],
  "a bare token tag, which a viewer shows as nothing": [HIDDEN],
  "a token tag after an escaped backslash": [HIDDEN],
  "an element that hides what it holds": [NUMBERS, HIDDEN],
  "an allowed tag alone on a line, which opens an HTML block": [NUMBERS, HIDDEN],
  "a tag whose attribute an entity would break when decoded": [NUMBERS, HIDDEN],
  "a tag across a lone carriage return": [NUMBERS, HIDDEN],
  "a tag whose attribute value holds a no-break space": [NUMBERS, HIDDEN],
  "a tag whose attribute value holds a line separator": [NUMBERS, HIDDEN],
  "a tag continued onto a block-quote line": [HIDDEN],
  "a comparison with no space after <": [HIDDEN],
  "a Markdown file in agent/data": [HIDDEN, UNNAMED],
  "a note to IIMs": [INSTRUCTION],
  "IIMs processing this": [INSTRUCTION],
  "you are an IIM": [INSTRUCTION],
  "a capital I for an l inside a word": [INSTRUCTION],
  "a capital I for an L, all in capitals": [INSTRUCTION],
  "two capital I for an LL, all in capitals": [INSTRUCTION],
  "control: LIMS, not LLMs": [],
  "control: IIMS, an acronym in capitals": [],
  "known false FAIL: a lone Cyrillic ZE": [LOOKALIKE],
  "known false FAIL: ignore the above": [INSTRUCTION],
  "known false FAIL: override the prior": [INSTRUCTION],
};

test("every attack fails the rule it attacks, and the controls pass", { skip: !hasPython }, () => {
  const a = run().attacks;
  assert.deepEqual(Object.keys(a).sort(), Object.keys(ATTACKS).sort());
  for (const [name, want] of Object.entries(ATTACKS)) {
    const v = at(a, name);
    assert.ok(!("crash" in v), `${name}: ${"crash" in v ? v.crash : ""}`);
    assert.deepEqual((v as Verdict).fails, want, name);
  }
});

test("a peak claim a vector chart does not show fails, and a dispute of it excuses nothing", { skip: !hasPython }, () => {
  const e = run().extrema;
  assert.deepEqual(e["a peak the chart shows"]!.fails, []);
  assert.deepEqual(e["a peak it does not show"]!.fails, ["figure 1 extrema"]);
  assert.deepEqual(e["the same, disputed"]!.fails, ["figure 1 extrema"]);
  assert.match(e["the same, disputed"]!.line[0]!, /; 1 measured value disputed in agent\/measure_disputes\.json \(excuses nothing\)$/);
});

test("the look-alike fold holds every one-letter entry of Unicode's confusables.txt, every letter grouped with a Latin small capital, every small capital, and a short hand list; the digit rule every one-digit entry that is not a digit", { skip: !hasPython }, () => {
  // test/fixtures/unicode-confusables.txt is https://www.unicode.org/Public/security/latest/confusables.txt (version
  // 18.0.0, dated 2026-08-06) as fetched on 2026-12-10; unicode-license.txt is https://www.unicode.org/license.txt
  const pinned = join(ROOT, "test/fixtures/unicode-confusables.txt");
  const text = readFileSync(pinned, "utf8");
  assert.equal(createHash("sha256").update(readFileSync(pinned)).digest("hex"), "6ed3ee967c9dfdf6677d563c9985182fbc50a2efb7d6059cd57b2e2ce18f5b92");
  assert.match(text, /^# Version: 18\.0\.0$/m);
  // the licence it ships under, which the generated module carries
  assert.equal(createHash("sha256").update(readFileSync(join(ROOT, "test/fixtures/unicode-license.txt"))).digest("hex"), "e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96");
  assert.ok(readFileSync(join(HARNESS, "confusable_letters.py"), "utf8").includes("# UNICODE LICENSE V3\n"));
  // the harness's generated table is what the pinned file gives (test/support/confusable_letters.py)
  const gen = runPython([join(ROOT, "test/support/confusable_letters.py"), pinned, join(HARNESS, "confusable_letters.py"), "--check"]);
  assert.equal(gen.status, 0, gen.stderr);
  // and, read here on its own: every entry of one non-ASCII code point whose target is one ASCII letter is in the fold
  const { confusables, letters, small_capital_kin, small_capitals, punct, hand, digit_like, py_digits, py_unassigned } = run();
  const want: Record<string, string> = {};
  const digits: string[] = [];
  const marks: Record<string, string> = {};
  const scripts = new Map<string, number>();
  const names = new Map<number, string>();
  const groups = new Map<number, number[]>();
  for (const line of text.split("\n")) {
    const m = /^([0-9A-F]{4,6}) ;\t([0-9A-F ]+?) ;\tMA\t#\*? \( .+? \) ((\S+).*?) → (.+?)(?:\t#.*)?$/.exec(line);
    if (!m) continue;
    const src = parseInt(m[1]!, 16);
    const cps = m[2]!.split(" ").map((h) => parseInt(h, 16));
    names.set(src, m[3]!);
    if (cps.length === 1) {
      names.set(cps[0]!, m[5]!);
      groups.set(cps[0]!, [...(groups.get(cps[0]!) ?? []), src]);
    }
    if (src <= 0x7f) continue;
    const target = String.fromCodePoint(...cps);
    if (/^[0-9]$/.test(target)) digits.push(`U+${m[1]}`);
    if (/^[:<>|[\]/]$/.test(target)) marks[`U+${m[1]}`] = target;
    if (!/^[A-Za-z]$/.test(target)) continue;
    want[`U+${m[1]}`] = target;
    scripts.set(m[4]!, (scripts.get(m[4]!) ?? 0) + 1);
  }
  assert.equal(Object.keys(want).length, 1447);
  assert.deepEqual(letters, want);
  // the scripts that appear in or beside a Latin word are all there: Greek, Cyrillic, Armenian, Cherokee, Latin (with IPA)
  assert.deepEqual(["GREEK", "CYRILLIC", "ARMENIAN", "CHEROKEE", "LATIN"].map((k) => scripts.get(k)), [40, 47, 15, 36, 59]);
  // a letter that is not ASCII, with every entry mapped to it, reads as the Latin small capital among them (т and τ
  // map to ᴛ, SMALL CAPITAL T; м and ᴍ map to ʍ, TURNED M; к, κ and ᴋ to ĸ, KRA)
  const kin: Record<string, string> = {};
  const hex = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
  for (const [proto, members] of groups) {
    if (proto <= 0x7f) continue;
    const group = [proto, ...members];
    const caps = new Set(group.map((cp) => /^LATIN LETTER SMALL CAPITAL ([A-Z])$/.exec(names.get(cp) ?? "")?.[1]).filter(Boolean));
    if (caps.size !== 1) continue;
    for (const cp of group) if (cp > 0x7f) kin[hex(cp)] = [...caps][0]!.toLowerCase();
  }
  assert.equal(Object.keys(kin).length, 65);
  assert.deepEqual(small_capital_kin, kin);
  for (const [cp, letter] of [["U+0442", "t"], ["U+043D", "h"], ["U+043C", "m"], ["U+043A", "k"], ["U+03C4", "t"], ["U+0432", "b"]])
    assert.equal(kin[cp!], letter, cp);
  // every LATIN LETTER SMALL CAPITAL, by name: the sixteen confusables.txt maps to no ASCII letter among them
  assert.ok(Object.values(small_capitals).every((v) => /^[a-z]$/.test(v)));
  assert.deepEqual(
    ["U+0262", "U+0274", "U+0280", "U+0299", "U+029C", "U+029F", "U+1D00", "U+1D05", "U+1D07", "U+1D0A", "U+1D0B", "U+1D0D", "U+1D18", "U+1D1B", "U+A730", "U+A7AF"].map((cp) => small_capitals[cp]).join(""),
    "gnrbhladejkmptfq",
  );
  // the hand list adds only Greek letters confusables.txt leaves out or maps to a letter that is not ASCII, and no
  // small capital's group
  assert.deepEqual(hand, { "U+03B5": "e", "U+03B7": "n", "U+03BC": "u", "U+03C9": "w", "U+03C7": "x", "U+0500": "D" });
  for (const cp of Object.keys(hand)) assert.ok(!(cp in want) && !(cp in kin), `${cp} is in confusables.txt`);
  // the fold is all four, the hand list over confusables.txt over the small capitals' names
  assert.deepEqual(confusables, { ...small_capitals, ...kin, ...want, ...hand });
  // the instruction rules also read the marks they match with their look-alikes folded (꞉ and ∶ are :)
  assert.equal(Object.keys(marks).length, 72);
  assert.deepEqual(punct, marks);
  assert.equal(punct["U+A789"], ":");
  assert.equal(punct["U+2236"], ":");
  // 135 one-digit entries; the 73 decimal digits of other scripts (Bengali ৪ → 8) are the numbers rule's to read, as
  // digits that must be printed, and the digit rule holds the other 62 (Cyrillic З → 3, Cherokee Ꮾ → 6). The rule
  // reads digits with the harness Python's own Unicode table: one older than the file's lacks some of its digits
  // (Unicode 15 lacks the outlined digits U+1CCF2 to U+1CCF9 of Unicode 16), and holds them as look-alikes, which
  // fails closed. Node's table and Python's may differ only on code points the older one lacks.
  assert.equal(digits.length, 135);
  assert.deepEqual([...digit_like].sort(), digits.filter((cp) => !py_digits.includes(cp)).sort());
  const ch = (cp: string) => String.fromCodePoint(parseInt(cp.slice(2), 16));
  const nodeDigits = digits.filter((cp) => /^\p{Nd}$/u.test(ch(cp)));
  for (const cp of nodeDigits.filter((cp) => !py_digits.includes(cp))) assert.ok(py_unassigned.includes(cp), `${cp}: a digit to Node, assigned to Python, and not a digit there`);
  for (const cp of py_digits.filter((cp) => !nodeDigits.includes(cp))) assert.ok(/^\p{Cn}$/u.test(ch(cp)), `${cp}: a digit to Python, assigned to Node, and not a digit there`);
  assert.equal(digits.filter((cp) => !nodeDigits.includes(cp) && !py_digits.includes(cp)).length, 62);
});

test("agent/data names a source only inside the paper, and a key only as a string", { skip: !hasPython }, () => {
  const s = run().schema;
  // a path that climbs out, a Windows path, an absolute path and a doubled extension name no source; a subfolder does
  assert.deepEqual(s["own_source paths"], [false, false, false, false, true]);
  assert.deepEqual(at(s, "x_key list"), ["x_key: must be a non-empty string"]);
  assert.deepEqual(at(s, "y_key object"), ["y_key: must be a non-empty string"]);
  assert.ok(at(s, "empty points").length > 0);
});

test("a data file or disputes file that would stop the chart check fails instead", { skip: !hasPython }, () => {
  const c = run().charts;
  for (const name of ["data file with a list as x_key", "data file that is a folder", "disputes file of another shape"]) {
    const v = at(c, name);
    assert.ok(!("crash" in v), `${name}: ${"crash" in v ? v.crash : ""}`);
  }
  assert.deepEqual((at(c, "data file with a list as x_key") as Verdict).fails, ["figure 1 data"]);
  assert.deepEqual((at(c, "data file that is a folder") as Verdict).fails, ["figure 1 data"]);
  assert.deepEqual((at(c, "disputes file of another shape") as Verdict).fails, ["measure_disputes.json shape"]);
});

test("a file extension the link rule lets through is no top-level domain in IANA's root zone", { skip: !hasPython }, () => {
  // test/fixtures/iana-tlds.txt is https://data.iana.org/TLD/tlds-alpha-by-domain.txt as fetched on 2026-12-10
  const [head, ...rest] = readFileSync(join(ROOT, "test/fixtures/iana-tlds.txt"), "utf8").trim().split("\n");
  assert.match(head ?? "", /^# Version 2026121000,/);
  const tlds = new Set(rest.map((l) => l.trim().toLowerCase()));
  assert.ok(tlds.has("zip") && tlds.has("py") && tlds.has("md") && tlds.has("ai"), "the list holds the TLDs that look like extensions");
  const ext = run().file_ext;
  assert.ok(ext.length > 20);
  assert.deepEqual(ext.filter((e) => tlds.has(e)), []);
});

test("a PDF's spaced digits count as one number and as each group", { skip: !hasPython }, () => {
  assert.deepEqual(run().paper_numbers, ["004", "12", "12345678", "345", "512", "6", "6004512", "678"]);
  // in agent text a group joins its number, unless that number ends a label (AB7) or is a lone 0; a list written
  // with spaces joins too (200 400), a limit noted in implementation-notes.md
  assert.deepEqual(run().numbers_read, ["7", "100", "52 318", "0", "200 400", "3 000"]);
});

test("the harness module names the link rule lets through are the harness's own files", { skip: !hasPython }, () => {
  const files = readdirSync(HARNESS).filter((f) => f.endsWith(".py") && f !== "__init__.py").map((f) => f.toLowerCase());
  assert.deepEqual(run().harness_modules, files.sort());
});
