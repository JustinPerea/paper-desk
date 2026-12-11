/**
 * What the model returns for one figure, how code checks it, and the agent files code writes from it.
 *
 * The model never types a value or a printed string the input already holds. It names markers, lines and bars by
 * choosing printed lines (ids from the input), builds a diagram's boxes and arrows from printed lines, and writes a
 * short type and a reading. Code writes agent/figures/<id>.md (the values, the printed text, and the sentences the
 * harness's checks look for) and agent/data/<id>_*.json (markers and line vertices as measured), and nothing the
 * model wrote reaches a value.
 *
 * Rules the files must meet, from the harness (meaning.py, prose_rules.py):
 * - every printed line of the figure appears verbatim in the transcription; a figure with no text layer says its
 *   labels were "read off the image";
 * - a points file names its panel, every marker it claims has a table row starting with its id that prints both
 *   values, and every marker of a claimed style is claimed;
 * - every number in agent text is printed in the PDF or measured in the figure. Code's own sentences hold no number,
 *   and internal ids (p0m1, t12) never reach a file;
 * - agent/data names: <id>_points.json, <id>_<panel letter>_points.json, <id>_lines.json.
 *
 * Rules on the model's answer, so that it can't form structure or speak for code:
 * - the only entry point is answerFigure: it reads the raw text with a strict JSON reader, checks it against the
 *   schema and the input, and only then renders;
 * - every free string the model writes (type, reading, image_text) uses only MODEL_ALPHABET, on one line, and is
 *   written into the figure file after a fixed prefix, between BLOCKS.model_text's open and close strings;
 * - every id it uses was made by code (or, for its own box ids, matches BOX_ID), and code checks each one;
 * - refusal messages name things by field and position and never repeat the model's or the paper's text.
 *
 * No Node built-ins.
 */
import { z } from "zod";
import { BLOCKS } from "./blocks";
import { type ChartJson, type ChartPanel, lineVertices } from "./chart-math";
import type { ChartInput, FigureInput, LineInput, PanelInput } from "./figure-input";
import { parseStrictJson } from "./strict-json";

export const FIGURE_KINDS = ["chart", "diagram", "table", "image"] as const;

/** Ids code made: printed lines (t3, c2t3) and measured items (p0m4, p0l2, p0b1, c2p0m4). */
const TEXT_ID = /^(?:c\d{1,2})?t\d{1,4}$/;
const REF_ID = /^(?:c\d{1,2})?p\d{1,3}[mlb]\d{1,4}$/;
/** The model's own ids for a diagram's boxes (b1, pa); they only say which box sits in which, and are never written. */
export const BOX_ID = /^[a-z][a-z0-9]{0,15}$/;

const textIds = (max: number) => z.array(z.string().regex(TEXT_ID)).max(max);

export const figureOutputSchema = z
  .object({
    id: z.string().max(40).describe("The figure's id, as in the input."),
    kind: z
      .enum(FIGURE_KINDS)
      .describe("chart: values plotted on axes; diagram: boxes, arrows, flows; table: a table drawn as a figure; image: a photo, screenshot or example output."),
    type: z.string().min(1).max(300).describe("One sentence on what the figure is, for a reader who cannot see it."),
    names: z
      .array(
        z
          .object({
            ref: z.string().regex(REF_ID).describe("A marker, line or bar id from the input."),
            text_ids: textIds(4).min(1).describe("The printed line(s) that name it, consecutive, in order."),
          })
          .strict(),
      )
      .max(600)
      .describe("For each marker, line or bar a printed label names: which label. Leave out what no printed label names."),
    boxes: z
      .array(
        z
          .object({
            id: z.string().regex(BOX_ID).describe("Your id for the box, such as b1."),
            text_ids: textIds(60).describe("The printed lines inside the box, in the order the input lists them."),
            inside: z.string().regex(BOX_ID).nullable().describe("The id of the box this one is drawn inside, or null."),
          })
          .strict(),
      )
      .max(400)
      .describe("A diagram's boxes (or groups, stages, panels), each with the printed lines it holds."),
    arrows: z
      .array(
        z
          .object({
            from: z.string().regex(BOX_ID),
            to: z.string().regex(BOX_ID),
            text_ids: textIds(10).describe("Printed lines labelling the arrow, if any."),
          })
          .strict(),
      )
      .max(400)
      .describe("A diagram's arrows or links, between box ids."),
    image_text: z
      .array(z.string().max(300))
      .max(200)
      .describe("Only when the input has no printed lines: the words you can read in the image, as printed."),
    reading: z
      .string()
      .min(1)
      .max(1500)
      .describe("Two to five plain sentences on what the figure shows. Any number must be copied from the input."),
  })
  .strict();

export type FigureOutput = z.infer<typeof figureOutputSchema>;

// ---------------------------------------------------------------------------------------------------------------------
// Lookups over an input

interface Ref {
  chart: ChartInput;
  chartIndex: number;
  panel: PanelInput;
  kind: "marker" | "line" | "bar";
}

function refsOf(input: FigureInput): Map<string, Ref> {
  const out = new Map<string, Ref>();
  input.charts.forEach((chart, chartIndex) => {
    for (const panel of chart.panels) {
      for (const m of panel.markers) out.set(m.id, { chart, chartIndex, panel, kind: "marker" });
      for (const l of panel.lines) out.set(l.id, { chart, chartIndex, panel, kind: "line" });
      for (const b of panel.bars) out.set(b.id, { chart, chartIndex, panel, kind: "bar" });
    }
  });
  return out;
}

function textOf(input: FigureInput): Map<string, { text: string; chart: number; index: number }> {
  const out = new Map<string, { text: string; chart: number; index: number }>();
  input.charts.forEach((c, chart) => c.text.forEach((t, index) => out.set(t.id, { text: t.text, chart, index })));
  return out;
}

/**
 * Printed lines joined into one string, with a space, or with "; " where a line ending in a digit meets a line starting
 * with one: #47's numbers rule reads digit groups set apart by spaces on one line as one number ("100 200" is 100200),
 * which the PDF, printing the two on separate lines, does not witness.
 */
const joined = (ids: string[], text: Map<string, { text: string }>) =>
  ids
    .map((id) => text.get(id)?.text.trim() ?? "")
    .filter(Boolean)
    .reduce((acc, t) => (acc === "" ? t : `${acc}${/\d$/.test(acc.normalize("NFKC")) && /^\d/.test(t.normalize("NFKC")) ? "; " : " "}${t}`), "");

// ---------------------------------------------------------------------------------------------------------------------
// Numbers

const NUMBER_WORD = /[\p{L}\p{N}][\p{L}\p{N}.,_\-−]*/gu;

const canon = (s: string) => s.replace(/−/g, "-").replace(/,(?=\d{3}\b)/g, "").replace(/[.,]$/, "");

/**
 * The words of `text` that hold a digit, each with its sign. A minus (-, −, –) before a word is its sign unless the
 * character before the minus is a letter, a digit, a closing bracket or a period: the rule acceptance's numberTokens
 * uses (lib/acceptance-tables.ts). So "-59", "(−0.5)" and "=-59" are negative, while "GPT-5.6" and "5-10" are one word
 * with no sign. A plus sign changes no value and is dropped.
 */
function signedWords(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(NUMBER_WORD)) {
    const at = m.index ?? 0;
    const signed = at > 0 && /[-−–]/.test(text[at - 1]!) && (at === 1 || !/[\p{L}\p{N})\].}]/u.test(text[at - 2]!));
    out.push((signed ? "-" : "") + canon(m[0]));
  }
  return out;
}

/** Values code measured or read from the axes for this figure, in data units. */
export function measuredValues(input: FigureInput): number[] {
  const out: number[] = [];
  const push = (v: unknown) => typeof v === "number" && Number.isFinite(v) && out.push(v);
  for (const c of input.charts) {
    for (const p of c.panels) {
      for (const ax of [p.x, p.y]) ax?.ticks.forEach(push);
      for (const m of p.markers) (push(m.x), push(m.y));
      for (const l of p.lines) {
        l.vertices?.forEach((v) => v && (push(v[0]), push(v[1])));
        l.values?.forEach(push);
        for (const s of l.at_ticks ?? []) {
          push(s.x);
          if (s.at === "vertex" || s.at === "flat") push(s.y);
          if (s.at === "step") (push(s.y_from), push(s.y_to));
          if (s.at === "between") (push(s.from[0]), push(s.from[1]), push(s.to[0]), push(s.to[1]));
        }
      }
      for (const b of p.bars) (push(b.value), push(b.baseline), push(b.x));
    }
  }
  return out;
}

/** The paper text the input carries: caption, mentions, printed lines, titles, axis and legend labels. */
export function printedText(input: FigureInput): string[] {
  const out = [input.caption, ...input.mentions];
  for (const c of input.charts) {
    out.push(...c.text.map((t) => t.text));
    for (const p of c.panels) out.push(p.title ?? "", p.x?.label ?? "", p.y?.label ?? "", ...p.legend.map((e) => e.label));
  }
  return out.filter(Boolean);
}

/**
 * Numbers in `text` that the input does not witness: a word holding digits and letters (GPT-6.1) must be printed as a
 * word, and a plain number must be printed or lie strictly within half a unit of its last digit of a measured value.
 * Stricter than prose_rules.py, which also accepts numbers printed anywhere in the PDF (the model is shown only this
 * input) and a value exactly half a unit away (88 for a bar measured at 87.5, which rounds either way).
 */
export function unwitnessedNumbers(text: string, input: FigureInput): string[] {
  const words = new Set(printedText(input).flatMap((t) => signedWords(t).map((w) => w.toLowerCase())));
  const values = measuredValues(input);
  const out: string[] = [];
  for (const w of signedWords(text)) {
    if (!/\d/.test(w)) continue;
    if (words.has(w.toLowerCase())) continue;
    // a measured value vouches only for a number written plainly; three or more digits led by a zero (059) are a
    // number only as written, as #47's numbers rule reads them
    const plain = /^-?0\d{2}/.test(w) ? null : w.match(/^-?\d+(?:\.(\d+))?$/);
    if (plain) {
      const half = 0.5 * 10 ** -(plain[1]?.length ?? 0);
      if (values.some((v) => Math.abs(v - Number(w)) < half - 1e-9)) continue;
    }
    out.push(w);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Checks

const INTERNAL_ID = /\b(?:c\d+)?(?:p\d+[mlb]\d+|t\d+)\b/g;
/**
 * The model's text never forms a link. The alphabet keeps out markup links, autolink brackets, emails and handles;
 * what is left is a scheme (https://, s3://) or www., which GFM turns into a link and which is refused whatever the
 * input prints. A protocol-relative //host, a DOI or a path holds a slash (see SLASH).
 */
const SCHEME_LINK = /:\/\/|\bwww\./i;
/** A dotted name ending in two or more letters (example.com), the last shape of #47's LINK. It passes when printed. */
const HOST = /\b[a-z0-9_][a-z0-9_-]*(?:\.[a-z0-9_-]+)*\.[a-z]{2,}(?![a-z0-9_-])/gi;
/**
 * A word holding / or \\: a path (work/charts, ../src, /tmp/x), a fraction or a unit (km/h). It passes only when the
 * input prints that exact word, case included, read between spaces without the quotes, brackets and end punctuation
 * around it.
 */
const SLASH = /[/\\]/;
const bareWords = (t: string) =>
  t.split(/\s+/).map((w) => w.replace(/^["'(]+/, "").replace(/["'),.;:]+$/, "")).filter(Boolean);
/**
 * Number forms that #47's numbers rule reads differently from unwitnessedNumbers: digit groups set apart by spaces
 * only ("100 200", "10 000", one number there) and a decimal that starts with its point (".5", 0.5 there).
 */
const SPACED_DIGITS = /(?<![\p{L}\p{N}_])[1-9]\d{0,2}(?:[ \t]+\d{3})+(?!\d)/u;
const LEADING_POINT = /(?<![\p{L}\p{N}_.])\.\d/u;
/** A word as #47's prose_rules.words() reads one: letters, digits, _ . - / and :. */
const WORD = /[\p{L}\p{N}_.\-/:]+/gu;
const wordKey = (w: string) => w.replace(/^[.\-/:]+|[.\-/:]+$/g, "").toLowerCase();
/** Box nesting deeper than this is refused. */
export const MAX_BOX_DEPTH = 8;

/**
 * The characters the model's own text (type, reading, image_text) may use: ASCII letters and digits, the space, and
 * . , ; : ' " ( ) - + = % / and ×. None of them opens Markdown or HTML structure on its own, and no line break is in
 * the set, so the text stays on the line code put it on. Non-ASCII letters wait for the harness's shared allowlist.
 */
export const MODEL_ALPHABET = /^[A-Za-z0-9 .,;:'"()\-+=%/×]*$/;

/** Problems with one free string of the model's, named by its field; the string itself is never repeated. */
function freeTextProblems(field: string, value: string, input: FigureInput): string[] {
  const out: string[] = [];
  const chars = [...value];
  const bad = chars.findIndex((c) => !MODEL_ALPHABET.test(c));
  if (/[\n\r\u2028\u2029]/.test(value)) out.push(`${field}: holds a line break`);
  else if (bad >= 0) out.push(`${field}: character ${bad + 1} is not one of the allowed characters`);
  if (!/[A-Za-z0-9]/.test(value)) out.push(`${field}: has no letter or digit`);
  if (SPACED_DIGITS.test(value)) out.push(`${field}: has digits set apart by spaces only, which read as one number; separate them with a word or a comma`);
  if (LEADING_POINT.test(value)) out.push(`${field}: has a decimal starting with its point; write the 0 before it`);
  const words = signedWords(value).filter((w) => /\d/.test(w));
  const unwitnessed = new Set(unwitnessedNumbers(value, input));
  const at = words.flatMap((w, k) => (unwitnessed.has(w) ? [k + 1] : []));
  if (at.length) out.push(`${field}: number${at.length > 1 ? "s" : ""} ${at.join(", ")} of the numbers in it ${at.length > 1 ? "are" : "is"} not in the input`);
  // an id- or host-shaped word passes only when the whole match lies inside one word the input prints (a model name
  // such as flan-t5, a site the caption names), words read as #47's words(): letters, digits, _ . - / and :, trimmed
  // of . - / and :, lowered. A match that runs past its word (a scheme with a +) is refused.
  const printed = new Set(printedText(input).flatMap((t) => [...t.matchAll(WORD)].map((m) => wordKey(m[0]))));
  const valueWords = [...value.matchAll(WORD)];
  const unprinted = (rx: RegExp) => [...value.matchAll(rx)].some((m) => {
    const at = m.index ?? 0, end = at + m[0].length;
    const w = valueWords.find((x) => (x.index ?? 0) <= at && end <= (x.index ?? 0) + x[0].length);
    return !w || !printed.has(wordKey(w[0]));
  });
  if (unprinted(INTERNAL_ID)) out.push(`${field}: refers to an input id; describe the thing instead`);
  if (SCHEME_LINK.test(value) || unprinted(HOST)) out.push(`${field}: holds a link or web address`);
  const exact = new Set(printedText(input).flatMap(bareWords));
  if (bareWords(value).some((w) => SLASH.test(w) && !exact.has(w))) {
    out.push(`${field}: holds a word with a slash that the input does not print; write a path, fraction or unit in words`);
  }
  return out;
}

/**
 * Problems with the model's output for this input; empty when code can write the agent files from it. Each problem
 * names a field and a position ("name 3", "box 2"), never the model's or the paper's text, so a retry prompt can carry
 * it as it is.
 */
export function checkFigureOutput(input: FigureInput, out: FigureOutput): string[] {
  const problems: string[] = [];
  const refs = refsOf(input);
  const text = textOf(input);
  if (out.id !== input.id) problems.push("id: is not this figure's id");

  // kind against content: a chart's items are named, a diagram's boxes and arrows built
  if (out.names.length && out.kind !== "chart") problems.push("names: only a chart names markers, lines or bars");
  if ((out.boxes.length || out.arrows.length) && out.kind !== "diagram") problems.push("boxes and arrows: only a diagram has them");
  if (out.names.length && refs.size === 0) problems.push("names: this figure has no measured marker, line or bar");

  const given = new Map<string, { k: number; name: string }>();
  out.names.forEach((n, k) => {
    const at = `name ${k + 1}`;
    const r = refs.get(n.ref);
    if (!r) return void problems.push(`${at}: its ref is not a marker, line or bar of this figure`);
    const first = given.get(n.ref);
    if (first) problems.push(`${at}: names the same item as name ${first.k + 1}`);
    const lines = n.text_ids.map((id) => text.get(id));
    if (lines.some((l) => !l)) return void problems.push(`${at}: uses a printed-line id that is not in the input`);
    if (!lines.every((l, i) => l!.chart === r.chartIndex && (i === 0 || l!.index === lines[i - 1]!.index + 1))) {
      problems.push(`${at}: its printed lines must be consecutive lines of its own chart`);
    }
    if (!first) given.set(n.ref, { k, name: joined(n.text_ids, text) });
  });
  // in a panel no two markers, no two lines, and no two bars at one place may share a name, where the model gave one
  for (const chart of input.charts) {
    for (const p of chart.panels) {
      const clash = (items: { id: string; key: string | null }[], what: string) => {
        const seen = new Map<string, string>();
        for (const it of items) {
          if (it.key === null) continue;
          const prev = seen.get(it.key);
          if (prev === undefined) seen.set(it.key, it.id);
          else if (given.has(it.id) || given.has(prev)) {
            problems.push(`name ${(given.get(it.id) ?? given.get(prev))!.k + 1}: gives a ${what} the same name as another ${what} in its panel`);
          }
        }
      };
      const nameOf = (id: string, code: string | null) => given.get(id)?.name ?? code;
      clash(p.markers.map((m) => ({ id: m.id, key: nameOf(m.id, null) })), "marker");
      clash(p.lines.map((l) => ({ id: l.id, key: nameOf(l.id, l.name) })), "line");
      clash(p.bars.map((b) => {
        const n = nameOf(b.id, b.series);
        return { id: b.id, key: n === null ? null : `${b.x ?? b.category ?? ""}\u0000${n}` };
      }), "bar");
    }
  }

  const boxAt = new Map<string, number>();
  out.boxes.forEach((b, k) => {
    if (boxAt.has(b.id)) problems.push(`box ${k + 1}: its id is the id of box ${boxAt.get(b.id)! + 1}`);
    else boxAt.set(b.id, k);
  });
  // each printed line goes in at most one box or arrow, from one chart, in printed order
  const owner = new Map<string, string>();
  const place = (ids: string[], at: string) => {
    const lines = ids.map((id) => text.get(id));
    if (lines.some((l) => !l)) return void problems.push(`${at}: uses a printed-line id that is not in the input`);
    if (lines.some((l) => l!.chart !== lines[0]!.chart)) problems.push(`${at}: its printed lines come from more than one chart`);
    else if (lines.some((l, i) => i > 0 && l!.index <= lines[i - 1]!.index)) problems.push(`${at}: its printed lines are not in printed order`);
    for (const id of ids) {
      const o = owner.get(id);
      if (o) problems.push(`${at}: uses a printed line that ${o} already uses`);
      else owner.set(id, at);
    }
  };
  out.boxes.forEach((b, k) => {
    place(b.text_ids, `box ${k + 1}`);
    if (b.inside !== null && !boxAt.has(b.inside)) problems.push(`box ${k + 1}: is inside an id that is not a box`);
  });
  for (const [k, b] of out.boxes.entries()) {
    // no box may end up inside itself
    const seen = new Set<string>();
    let cur: string | null = b.id;
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      cur = out.boxes.find((x) => x.id === cur)?.inside ?? null;
    }
    if (cur !== null) {
      problems.push(`box ${k + 1}: is inside itself`);
      break;
    }
    if (seen.size > MAX_BOX_DEPTH) problems.push(`box ${k + 1}: is nested more than ${MAX_BOX_DEPTH} boxes deep`);
  }
  out.arrows.forEach((a, k) => {
    if (!boxAt.has(a.from) || !boxAt.has(a.to)) problems.push(`arrow ${k + 1}: joins an id that is not a box`);
    place(a.text_ids, `arrow ${k + 1}`);
  });

  if (out.image_text.length && text.size) problems.push("image_text: only for a figure with no printed lines");
  problems.push(...freeTextProblems("type", out.type, input), ...freeTextProblems("reading", out.reading, input));
  out.image_text.forEach((t, k) => problems.push(...freeTextProblems(`image_text line ${k + 1}`, t, input)));
  return problems;
}

/** Longest raw answer read; the schema's own bounds are far below it. */
export const MAX_ANSWER_CHARS = 1_000_000;

const SCHEMA_KEYS = new Set(["id", "kind", "type", "names", "ref", "text_ids", "boxes", "inside", "arrows", "from", "to", "image_text", "reading"]);
const ISSUE_WORDS: Record<string, string> = {
  invalid_type: "has the wrong type",
  too_big: "is too long or has too many items",
  too_small: "is too short or has too few items",
  invalid_value: "is not one of the allowed values",
  unrecognized_keys: "has a field the schema doesn't have",
  invalid_format: "doesn't have the required form",
};

/**
 * A schema problem as field path and kind of problem; zod's own message can repeat the value or an unknown key's name.
 * A path step that is not one of the schema's keys is written "a field", so no key the model chose is repeated.
 */
export function issueMessage(issue: { code: string; path: PropertyKey[] }): string {
  const path = issue.path.map((k) => (typeof k === "number" ? `item ${k + 1}` : SCHEMA_KEYS.has(String(k)) ? String(k) : "a field")).join(", ");
  return `${path || "the answer"}: ${ISSUE_WORDS[issue.code] ?? "is not allowed"}`;
}

export type Parsed = { ok: true; output: FigureOutput } | { ok: false; problems: string[] };

/** The model's raw answer read strictly (strict-json.ts) and checked against the schema. */
export function parseFigureOutput(raw: string): Parsed {
  const j = parseStrictJson(raw, MAX_ANSWER_CHARS);
  if (!j.ok) return { ok: false, problems: [`the answer is not JSON this step reads: ${j.error}`] };
  const r = figureOutputSchema.safeParse(j.value);
  if (!r.success) return { ok: false, problems: r.error.issues.map(issueMessage) };
  return { ok: true, output: r.data };
}

export type FigureAnswer = { ok: true; output: FigureOutput; files: AgentFile[] } | { ok: false; problems: string[] };

/**
 * The only way to the agent files: the model's raw answer is read (parseFigureOutput), checked against this input
 * (checkFigureOutput), and only then rendered; the rendered figure file is checked once more for its blocks.
 */
export function answerFigure(input: FigureInput, raw: string, charts: Record<string, ChartJson>): FigureAnswer {
  // with no printed line and no crop the model saw only the caption, and nothing it says about the figure can be
  // checked against it (piece 3 makes no call for such a figure)
  if (!input.image && input.charts.every((c) => c.text.length === 0)) {
    return { ok: false, problems: ["this figure has no printed lines and no image, so no answer is taken for it"] };
  }
  const parsed = parseFigureOutput(raw);
  if (!parsed.ok) return parsed;
  const problems = checkFigureOutput(input, parsed.output);
  if (problems.length) return { ok: false, problems };
  return renderFigure(input, parsed.output, charts);
}

// ---------------------------------------------------------------------------------------------------------------------
// Rendering

export interface AgentFile {
  /** Path under agent/ (figures/<id>.md, data/<id>_points.json, ...). */
  path: string;
  content: string;
}

const letter = (i: number) => String.fromCharCode(97 + (i % 26));
/**
 * Paper text as Markdown that renders as exactly that text, with no structure of its own, wherever code places it: a
 * list item, a bold label, a table cell, an arrow line. Each character that can open inline structure is
 * backslash-escaped wherever it is: \ (an escape), ` (code), * and _ (emphasis, rules), [ and ] (links,
 * definitions, footnotes, task items), < and > (HTML, autolinks, quotes, comment ends), ~ (strikethrough, fences),
 * & (entities), | (table cells), @ (email autolinks); so are the "http:", "https:" and "www." of a GFM autolink. At
 * the start, a heading's #, a list's -, + or "1." and a rule's --- are escaped too. Spaces at either end are trimmed.
 * A CommonMark and GFM parser (test/figure-markdown.test.ts) checks that the text renders as itself in each place.
 * That parser needs neither ] nor > escaped mid-line; both are escaped all the same, since a bundle is also read by
 * GitHub's renderer, other viewers and agents, and the readers here (plainView, meaning.py's figure-text check)
 * undo every backslash escape of ASCII punctuation.
 */
export function esc(text: string): string {
  // a line break would end a table row or start a block; code's paper text is cleaned to one line before it gets here
  let s = text.replace(/[\r\n]+/g, " ").trim().replace(/[\\`*_[\]<>~&|@]/g, "\\$&").replace(/(https?)(?=:)/gi, "$1\\").replace(/(www)(?=\.)/gi, "$1\\");
  s = s.replace(/^(\d{1,9})([.)])(?=[ \t]|$)/, "$1\\$2");
  if (/^(?:#{1,6}(?:[ \t]|$)|[-+](?:[ \t]|$)|-[- \t]*$)/.test(s)) s = `\\${s}`;
  return s;
}
const quote = (s: string) => `"${esc(s)}"`;
const COMMENT_MARK = /<!--|--!?>/;
/** What #47's prose_rules drops as invisible: format characters, a few blank letters and the variation selectors. */
const INVISIBLE = /[\p{Cf}\u034f\u115f\u1160\u3164\uffa0\u2800\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
/**
 * HTML references as Python's html.unescape reads them, for what can form a comment marker: numeric ones; the names
 * whose value is < > ! or a combining mark, or holds < or > once combining marks are dropped; the names whose value is
 * invisible, which the plain view removes; the names whose value starts another reference or an escape (& # ; \\); and
 * the longer names starting lt or gt, which it reads whole (&ltimes; is one character) where lt, gt, amp and shy also
 * stand with no semicolon and as the start of an unknown name (&ltx is <x). Every other name decodes to a character
 * that can't join a marker, and is left as written, which reads the same. test/figure-output.test.ts compares this
 * with html.unescape for every HTML5 name, in each place one could form a marker.
 */
const LT_GT_LONGER = "gtcc|gtcir|gtdot|gtlPar|gtquest|gtrapprox|gtrarr|gtrdot|gtreqless|gtreqqless|gtrless|gtrsim|ltcc|ltcir|ltdot|lthree|ltimes|ltlarr|ltquest|ltrPar|ltri|ltrie|ltrif";
const NAMED: Record<string, string> = {
  lt: "<", LT: "<", gt: ">", GT: ">", excl: "!", NotGreater: "\u226f", NotLess: "\u226e", ngt: "\u226f", ngtr: "\u226f",
  nless: "\u226e", nlt: "\u226e", nvgt: ">\u20d2", nvlt: "<\u20d2", DotDot: "\u20dc", DownBreve: "\u0311", TripleDot: "\u20db",
  tdot: "\u20db",
  amp: "&", AMP: "&", num: "#", semi: ";", bsol: "\\",
  shy: "\u00ad", ZeroWidthSpace: "\u200b", NegativeVeryThinSpace: "\u200b", NegativeThinSpace: "\u200b", NegativeMediumSpace: "\u200b",
  NegativeThickSpace: "\u200b", zwnj: "\u200c", zwj: "\u200d", lrm: "\u200e", rlm: "\u200f", NoBreak: "\u2060", af: "\u2061",
  ApplyFunction: "\u2061", it: "\u2062", InvisibleTimes: "\u2062", ic: "\u2063", InvisibleComma: "\u2063",
};
/** The names among NAMED that html.unescape also reads with no semicolon. */
const BARE = ["lt", "LT", "gt", "GT", "amp", "AMP", "shy"];
const REF = new RegExp(`&(?:#([0-9]+);?|#[xX]([0-9a-fA-F]+);?|(${LT_GT_LONGER}|${Object.keys(NAMED).filter((k) => !BARE.includes(k)).join("|")});|(${BARE.join("|")});?)`, "g");
/** A numeric reference as html.unescape decodes it (its _invalid_charrefs and _invalid_codepoints). */
function numericRef(n: number): string {
  if (n === 0) return "\ufffd";
  if (n === 0x0d) return "\r";
  if (n >= 0x80 && n <= 0x9f) return "\ufffd"; // Windows-1252 there: none is < > ! - or a combining mark
  if ((n >= 0xd800 && n <= 0xdfff) || n > 0x10ffff) return "\ufffd";
  if ((n >= 0x1 && n <= 0x8) || n === 0xb || (n >= 0xe && n <= 0x1f) || n === 0x7f || (n >= 0xfdd0 && n <= 0xfdef) || (n & 0xfffe) === 0xfffe) return "";
  return String.fromCodePoint(n);
}
const unmarked = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "");
/**
 * A diagram's boxes, nested as drawn, and its arrows, as Markdown lines, each box and arrow given by its printed
 * lines. Nothing writes these into the bundle: the boxes and arrows are the model's reading of the drawing, checked
 * only for form (checkFigureOutput), and they stay out until a check of the drawing itself (measured arrows and
 * outlines, re-checked by meaning.py) can vouch for them. Only the tests call this, to keep its escaping checked
 * for that day; a test fails if any other file names it.
 */
export function renderFigureStructure(input: FigureInput, out: FigureOutput): string[] {
  const text = textOf(input);
  const md: string[] = [];
  if (!out.boxes.length) return md;
  md.push("**Structure.** Boxes, with the text printed in each, nested as drawn:", "");
  const kids = (parent: string | null, depth: number) => {
    for (const b of out.boxes.filter((x) => x.inside === parent)) {
      const t = joined(b.text_ids, text);
      md.push(`${"  ".repeat(depth)}- ${t ? esc(t) : "(a box with no printed text)"}`);
      kids(b.id, depth + 1);
    }
  };
  kids(null, 0);
  md.push("");
  if (out.arrows.length) {
    const label = (id: string) => esc(joined(out.boxes.find((b) => b.id === id)!.text_ids, text)) || "an unlabelled box";
    md.push("**Arrows.**", "");
    for (const a of out.arrows) {
      const t = joined(a.text_ids, text);
      md.push(`- ${label(a.from)} → ${label(a.to)}${t ? ` (labelled ${quote(t)})` : ""}`);
    }
    md.push("");
  }
  return md;
}

/** CommonMark's backslash escapes: a backslash before an ASCII punctuation character stands for that character. */
const MD_ESCAPE = /\\([!-\/:-@[-`{-~])/g;
/** Text with every backslash escape resolved, as a Markdown reader shows it. */
export const unescapeMd = (t: string) => t.replace(MD_ESCAPE, "$1");
/** The passes of reference decoding #47's prose rules read (prose_rules.DECODE_PASSES). */
const DECODE_PASSES = 8;
/**
 * Text as #47's prose rules read it before they look for comments (prose_rules._plain), in its order: invisible
 * characters removed, HTML references decoded and the invisible characters they spell removed, again until nothing
 * changes (prose_rules.decoded), then Markdown backslash escapes resolved and combining marks dropped. null when every
 * one of DECODE_PASSES passes changed the text, which #47 fails as references nested too deep.
 */
export function plainView(t: string): string | null {
  const pass = (s: string) =>
    s.replace(INVISIBLE, "").replace(REF, (_m, dec?: string, hex?: string, name?: string, bare?: string) => {
      if (bare) return NAMED[bare]!;
      if (name) return NAMED[name] ?? "\ufffd";
      return numericRef(parseInt((dec ?? hex)!, dec ? 10 : 16));
    }).replace(INVISIBLE, "");
  for (let k = 0; k < DECODE_PASSES; k++) {
    const u = pass(t);
    if (u === t) return unmarked(unescapeMd(t));
    t = u;
  }
  return null;
}
/** Text the model wrote, between the declared block's open and close strings (harness/blocks.json). */
const modelText = (s: string) => `${BLOCKS.model_text.open}${s.trim()}${BLOCKS.model_text.close}`;

function axisLine(p: PanelInput): string | null {
  const ax = (name: string, a: PanelInput["x"]) =>
    a && `${name}: ${a.label ? quote(a.label) : "no title"}, ticks ${a.ticks.join(", ")}${a.scale === "log10" ? ", log scale" : ""}`;
  const parts = [ax("x", p.x), ax("y", p.y)].filter(Boolean);
  if (!parts.length) return null;
  if (p.x_categorical && !p.x) parts.unshift("x: categories");
  return `**Axes and ticks.** ${parts.join("; ")}.`;
}

function panelHeading(p: PanelInput, multi: boolean): string | null {
  if (!multi) return null;
  return `**${p.title ? esc(p.title) : `Panel ${letter(p.panel)}`}.**`;
}

/**
 * Which named markers (raw indices into the panel's markers) a points file can claim, as meaning.py's _check_points
 * judges one: each published point claims the drawn marker nearest to it (the first, on a tie), and every marker in
 * the tick range drawn in a claimed style (shape, size, fill) must be claimed. A point whose nearest marker is another
 * one (2611.33402's Figure 2 draws Oracle on the oracle curve's last open circle) is left out, and so is every marker
 * of a style that has an unnamed marker.
 */
export function claimable(panel: ChartPanel, named: Set<number>): number[] {
  const all = (panel.markers ?? []).map((m, k) => ({ m, k })).filter(({ m }) => m.center_pt);
  const style = (m: (typeof all)[number]["m"]) => `${m.shape}|${Math.round(m.size_pt ?? 0)}|${(m.fill ?? []).map((v) => v.toFixed(2)).join(",")}`;
  const ticks = (ax: ChartPanel["x_axis"]) => (ax?.ticks ?? []).map((t) => t.pos).sort((a, b) => a - b);
  const xs = ticks(panel.x_axis), ys = ticks(panel.y_axis);
  const inRange = (c: [number, number]) =>
    xs.length > 0 && ys.length > 0 && c[0] >= xs[0]! - 40 && c[0] <= xs.at(-1)! + 40 && c[1] >= ys[0]! - 40 && c[1] <= ys.at(-1)! + 40;
  const nearest = (c: [number, number]) => {
    let best = -1, bd = Infinity;
    for (const { m, k } of all) {
      const d = Math.hypot(m.center_pt![0] - c[0], m.center_pt![1] - c[1]);
      if (d < bd) (best = k), (bd = d);
    }
    return best;
  };
  let keep = all.filter(({ k }) => named.has(k)).filter(({ m, k }) => nearest(m.center_pt!) === k);
  for (;;) {
    const kept = new Set(keep.map(({ k }) => k));
    const styles = new Set(keep.map(({ m }) => style(m)));
    const open = new Set(all.filter(({ m, k }) => !kept.has(k) && styles.has(style(m)) && inRange(m.center_pt!)).map(({ m }) => style(m)));
    if (!open.size) return keep.map(({ k }) => k);
    keep = keep.filter(({ m }) => !open.has(style(m)));
  }
}

/** Every vertex of a line as drawn, from the chart file the input was built from (the input lists long lines at ticks). */
function allVertices(raw: Record<string, ChartJson>, chart: ChartInput, p: PanelInput, l: LineInput): [number, number][] {
  const panel = raw[chart.source]?.panels?.[p.panel];
  const k = Number(l.id.match(/l(\d+)$/)![1]) - 1;
  const line = panel?.lines?.[k];
  if (!panel || !line || !panel.x_axis || !panel.y_axis) return [];
  return lineVertices(line, panel.x_axis, panel.y_axis).filter((v): v is [number, number] => v !== null);
}

/**
 * The agent files for one figure: agent/figures/<id>.md and its agent/data files, from the input, the checked output
 * and the chart files the input was built from (by stem). Reached only through answerFigure, after the checks.
 */
function renderFigure(input: FigureInput, out: FigureOutput, raw: Record<string, ChartJson>): FigureAnswer {
  const text = textOf(input);
  const nameOf = new Map(out.names.map((n) => [n.ref, joined(n.text_ids, text)]));
  let blocks = 1;
  const md: string[] = [`Type: ${modelText(out.type)}`, ""];
  const files: AgentFile[] = [];
  const measured = input.charts.some((c) => c.panels.length);
  const pointCandidates: { panel: number; rawPanel: ChartPanel; markers: PanelInput["markers"] }[] = [];
  const rowOf = new Map<string, string>();
  const linePanels: Record<string, unknown>[] = [];

  input.charts.forEach((chart, ci) => {
    const multi = chart.panels.length > 1 || input.charts.length > 1;
    for (const p of chart.panels) {
      const head = panelHeading(p, multi);
      if (head) md.push(head, "");
      // the note is for the model (it names the fit's ticks); the file says it without numbers
      if (p.note) md.push("No values were measured in this panel.", "");
      const axes = axisLine(p);
      if (axes) md.push(axes, "");
      if (p.legend.length) md.push(`**Legend.** ${p.legend.map((e) => `${quote(e.label)} (${esc(e.shape.replace(/_/g, " "))})`).join(", ")}.`, "");

      const namedMarkers = p.markers.filter((m) => nameOf.has(m.id));
      if (p.markers.length && !namedMarkers.length) md.push("The panel's markers carry no printed label of their own.", "");
      if (namedMarkers.length) {
        const group = p.markers.some((m) => m.legend);
        const xh = p.x?.label ?? "x", yh = p.y?.label ?? "y";
        md.push(`| Name |${group ? " Group |" : ""}${p.x ? ` ${esc(xh)} |` : ""} ${esc(yh)} |`);
        md.push(`|---|${group ? "---|" : ""}${p.x ? "---:|" : ""}---:|`);
        // meaning.py finds a point's row as the first whose first cell is its id or starts with the id and a space, so
        // a name goes above any longer name it starts ("LlamaExtract Agentic" above "LlamaExtract Agentic Plus")
        const named: typeof namedMarkers = [];
        for (const m of namedMarkers) {
          const n = nameOf.get(m.id)!;
          const at = named.findIndex((o) => nameOf.get(o.id)!.startsWith(`${n} `));
          if (at < 0) named.push(m);
          else named.splice(at, 0, m);
        }
        for (const m of named) {
          const row = `| ${esc(nameOf.get(m.id)!)} |${group ? ` ${m.legend ? esc(m.legend) : ""} |` : ""}${p.x ? ` ${m.x} |` : ""} ${m.y} |`;
          md.push(row);
          rowOf.set(m.id, row);
        }
        md.push("");
        if (named.length < p.markers.length) md.push("Some markers carry no printed label and are not listed.", "");
        // points files are settled once the whole file is written (see pointsFor)
        const rawPanel = raw[chart.source]?.panels?.[p.panel];
        if (ci === 0 && p.x && rawPanel) pointCandidates.push({ panel: p.panel, rawPanel, markers: named });
      }

      const series: Record<string, unknown>[] = [];
      const ticked = p.lines.filter((l) => l.at_ticks);
      for (const l of p.lines.filter((l) => !l.at_ticks)) {
        const name = nameOf.get(l.id) ?? l.name;
        const label = name ? `**${esc(name)}**` : "An unlabelled line";
        const style = l.dashed ? " (dashed)" : "";
        if (l.vertices) {
          md.push(`${label}${style}, vertices as drawn: ${l.vertices.filter(Boolean).map((v) => `(${v![0]}, ${v![1]})`).join(", ")}.`, "");
          if (p.x) series.push({ ...(name ? { name } : {}), points: allVertices(raw, chart, p, l) });
        } else if (l.values) {
          md.push(`${label}${style}, values from left to right: ${l.values.map((v) => (v === null ? "none" : v)).join(", ")}.`, "");
        }
      }
      if (ticked.length) {
        const named = ticked.filter((l) => nameOf.get(l.id) ?? l.name);
        const xs = ticked[0]!.at_ticks!.map((s) => s.x);
        const show = (l: (typeof ticked)[number], i: number) => {
          const s = l.at_ticks![i]!;
          if (s.at === "vertex" || s.at === "flat") return String(s.y);
          if (s.at === "step") return `${s.y_from} then ${s.y_to}`;
          if (s.at === "between") return `between (${s.from[0]}, ${s.from[1]}) and (${s.to[0]}, ${s.to[1]})`;
          return "";
        };
        if (named.length) {
          md.push(`Lines read at each x tick, from the vertices drawn there (a step drawn at a tick gives the level before, then after):`, "");
          md.push(`| ${esc(p.x?.label ?? "x")} | ${named.map((l) => esc(nameOf.get(l.id) ?? l.name!)).join(" | ")} |`);
          md.push(`|---:|${named.map(() => "---:|").join("")}`);
          xs.forEach((x, i) => md.push(`| ${x} | ${named.map((l) => show(l, i)).join(" | ")} |`));
          md.push("");
        }
        if (named.length < ticked.length) md.push("The panel also draws lines that no printed label names; their vertices are in the data file.", "");
        for (const l of ticked) {
          const name = nameOf.get(l.id) ?? l.name;
          if (p.x) series.push({ ...(name ? { name } : {}), points: allVertices(raw, chart, p, l) });
        }
      }
      if (p.lines.some((l) => l.on_edge.length)) {
        md.push("Where a line meets the plot's frame (clipped_vertices in the chart data), the value there is the axis limit, as drawn.", "");
      }
      if (series.length && ci === 0) linePanels.push({ panel: p.panel, series });

      if (p.bars.length) {
        md.push(`| ${p.x ? esc(p.x.label ?? "x") : "Category"} | Series | ${esc(p.y?.label ?? "Value")} |`, "|---|---|---:|");
        for (const b of p.bars) md.push(`| ${b.x ?? (b.category ? esc(b.category) : "")} | ${esc(nameOf.get(b.id) ?? b.series ?? "")} | ${b.value} |`);
        md.push("");
      }
    }
  });

  // a diagram's boxes and arrows are checked above but not written into the file

  // every printed line (meaning.py), each in this list whether or not a box or arrow also holds it; escaped, so
  // meaning.py finds a line with escaped characters by its letters and digits in order
  const printed = input.charts.flatMap((c) => c.text.map((t) => t.text));
  if (printed.length) md.push("**Text printed in the figure**, line by line as the PDF's text layer holds it:", "", ...printed.map((t) => `- ${esc(t)}`), "");
  if (!text.size && input.image) {
    md.push("The figure has no text layer: its labels were read off the image.", "");
    if (out.image_text.length) md.push(...out.image_text.map((t) => `- Read: ${modelText(t)}`), "");
    blocks += out.image_text.length;
  }
  if (measured) {
    md.push("Values are positions in the drawing read through each axis fit by code, at the fewest decimals that keep each within a twentieth of a point of where it is drawn. Names were matched to markers and lines by reading the image.", "");
  }
  md.push(`**Reading.** ${modelText(out.reading)}`, "");
  blocks += 1;
  const content = md.join("\n");
  // the file's blocks are exactly the ones written here: open and close alternate, once each per block, so no printed
  // line, label or caption the file repeats can open or close one
  const { open, close } = BLOCKS.model_text;
  const marks = [...content.matchAll(new RegExp(`${escapeRe(open)}|${escapeRe(close)}`, "g"))].map((m) => m[0]);
  if (marks.length !== 2 * blocks || marks.some((m, k) => m !== (k % 2 === 0 ? open : close))) {
    return { ok: false, problems: ["the figure's printed text holds a block's open or close string, so no file is written"] };
  }
  // outside the declared strings the file holds no HTML comment marker, so no printed line can open or close a comment:
  // not as written, and not in the plain view #47's prose rules read
  const outside = content.split(open).join("\n").split(close).join("\n");
  const plain = plainView(outside);
  if (plain === null) {
    return { ok: false, problems: ["the figure's text holds HTML references nested too deep to read, so no file is written"] };
  }
  if (COMMENT_MARK.test(outside) || COMMENT_MARK.test(plain)) {
    return { ok: false, problems: ["the figure's text holds an HTML comment marker, so no file is written"] };
  }
  files.push({ path: `figures/${input.id}.md`, content });

  // the points meaning.py can check without failing: claimable by style and position, and each found at its own row
  const rows = content.split("\n").filter((l) => l.startsWith("|"));
  // a row's first cell as a reader sees it, as meaning.py's points_cell reads it: split at unescaped pipes, emphasis
  // asterisks at its ends dropped (an escaped one kept), escapes resolved; compared with the name as printed
  const first = (r: string) => unescapeMd(r.split(/(?<!\\)\|/)[1]!.trim().replace(/(?<!\\)\*+$/, "").replace(/^\*+/, ""));
  const index = (id: string) => Number(id.match(/m(\d+)$/)![1]) - 1;
  const pointsFiles: { panel: number; points: Record<string, unknown>[] }[] = [];
  for (const c of pointCandidates) {
    const named = new Set(c.markers.map((m) => index(m.id)));
    for (;;) {
      const ok = new Set(claimable(c.rawPanel, named));
      const pts = c.markers.filter((m) => ok.has(index(m.id)));
      const lost = pts.filter((m) => {
        const id = nameOf.get(m.id)!;
        return rows.find((r) => first(r) === id || first(r).startsWith(`${id} `)) !== rowOf.get(m.id);
      });
      if (lost.length) {
        lost.forEach((m) => named.delete(index(m.id)));
        continue;
      }
      if (pts.length) pointsFiles.push({ panel: c.panel, points: pts.map((m) => ({ id: nameOf.get(m.id)!, x: m.x, y: m.y })) });
      break;
    }
  }

  const single = pointsFiles.length === 1;
  for (const pf of pointsFiles) {
    const path = single ? `data/${input.id}_points.json` : `data/${input.id}_${letter(pf.panel)}_points.json`;
    files.push({ path, content: JSON.stringify({ panel: pf.panel, x_key: "x", y_key: "y", points: pf.points }, null, 1) + "\n" });
  }
  if (linePanels.length) files.push({ path: `data/${input.id}_lines.json`, content: JSON.stringify({ panels: linePanels }, null, 1) + "\n" });
  return { ok: true, output: out, files };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
