import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { micromark, parse, postprocess, preprocess } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";
import { hasPython, runPython } from "./support/python";

/**
 * harness/md_escape.py against a real CommonMark + GFM parser (micromark). Paper text escaped and put where a writer
 * puts it must give, in micromark's reading: no block, HTML, definition or footnote that the same place with a plain
 * word gives none of; no HTML element other than a link, code, emphasis, strikethrough or line break; and the printed
 * characters as the text (emphasis and strikethrough marks, backticks and white space aside, as they are out of
 * scope or move only spacing). prose_rules' raw-text scans find nothing in the document outside code spans. The cases
 * are a list of hostile strings and a seeded set of generated ones, in each place.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const skip = !hasPython && "no python3 on this machine";

function harness<T>(mode: string, items: unknown[]): T[] {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-md-escape-"));
  try {
    const file = join(dir, "items.json");
    writeFileSync(file, JSON.stringify(items));
    const r = runPython([join(ROOT, "test/support/md_escape_run.py"), HARNESS, mode, file]);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as T[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
type Case = [text: string, lineStart: boolean, before: string | null];
/** A text built as head + the unit repeated + tail, for the timing test. */
type Shape = [unit: string, lineStart: boolean, before: string | null, head?: string, tail?: string];
const escapeAll = (cases: Case[]) => harness<string>("escape", cases);

const html = (doc: string) => micromark(doc, { extensions: [gfm()], htmlExtensions: [gfmHtml()], allowDangerousHtml: true });
const events = (doc: string) => postprocess(parse({ extensions: [gfm()] }).document().write(preprocess()(doc, undefined, true)));

// the tokens of a block, raw HTML, a definition, a footnote or a <...> autolink
const STRUCTURE = new Set([
  "paragraph", "atxHeading", "setextHeading", "blockQuote", "listOrdered", "listUnordered", "listItemPrefix",
  "taskListCheck", "codeFenced", "codeIndented", "htmlFlow", "htmlText", "thematicBreak", "table", "definition",
  "gfmFootnoteDefinition", "gfmFootnoteCall", "autolink",
]);
const structure = (doc: string) =>
  events(doc).filter(([kind, t]) => kind === "enter" && STRUCTURE.has(t.type)).map(([, t]) => t.type).sort();
/** [start, end] of each token of a type, by offset in doc, with its source. */
const tokens = (doc: string, type: string) =>
  events(doc).filter(([kind, t]) => kind === "enter" && t.type === type)
    .map(([, t, ctx]) => ({ start: t.start.offset, end: t.end.offset, source: ctx.sliceSerialize(t) }));
const tags = (out: string) => new Set([...out.matchAll(/<\/?([a-z][a-z0-9]*)\b/gi)].map((m) => m[1]!.toLowerCase()));
const ALLOWED_TAGS = new Set(["a", "code", "em", "strong", "del", "br"]);
/** The characters a reader sees in micromark's HTML, less white space and the marks out of scope. */
const seen = (out: string) =>
  out.replace(/<[^>]*>/g, "")
    .replace(/&(?:lt|gt|amp|quot|#(\d+)|#x([0-9a-f]+));/gi, (m, d, x) =>
      d ? String.fromCodePoint(+d) : x ? String.fromCodePoint(parseInt(x, 16)) : ({ "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"' } as Record<string, string>)[m.toLowerCase()]!)
    .replace(/[\s*_~`]/g, "");
const printed = (text: string) => text.replace(/[\s*_~`]/g, "");

/**
 * Where writers put paper text: the document with QQA for the text, line_start, the text before it on its line, and
 * whether the place holds one line only (a heading ends at its line end).
 */
const PLACES: [name: string, doc: string, lineStart: boolean, before: string | null, oneLine?: boolean][] = [
  ["document start", "QQA", true, null],
  ["after a paragraph line", "Intro text.\nQQA", true, null],
  ["list item", "- QQA", true, null],
  ["nested list item", "- outer\n  - QQA", true, null],
  ["ordered list item", "1. QQA", true, null],
  ["block quote", "> QQA", true, null],
  ["author block", "> [^1]: QQA\n\nNote x[^1].", true, null],
  ["bold label", "**Name:** QQA", false, "**Name:** "],
  ["mid-line", "see QQA now", false, "see "],
  ["after an address", "see http://x.org/QQA now", false, "see http://x.org/"],
  ["heading", "## QQA", false, "## ", true],
];

const SPACES = ["\u00a0", "\u1680", "\u2003", "\u200a", "\u2028", "\u202f", "\u205f", "\u3000", "\ufeff", "\v", "\f"];
const PROBES = [
  // HTML: each block type's opener (CommonMark 0.31, 1 to 7), inline forms and autolinks
  "<script>alert(1)</script>", "<pre>x", "<style>", "<textarea>", "<!-- c -->", "<!-- x", "-->", "--!>", "<?php x ?>",
  "<?", "<!DOCTYPE html>", "<!x", "<![CDATA[ x ]]>", "<div>", "<table>", "</div>", "<custom-tag a>", "<b>", "</b>",
  "<img src=x onerror=y>", '<a href="x">y</a>', "<http://x.y>", "<a@b.co>", "<1@x.org>", "a<b", "p<0.05", "x <!-- y",
  "<", "<<b>>", "\\<b>", "\\\\<b>", "<\\b>", "<BUILD_PLAN>", "<BUILD-PLAN>", "</BUILD-PLAN>", "<`x`>",
  // after an address, and the characters that do and don't end one
  "http://x.org/<b>", "HTTP://x.org/<b>", "https://x.org/<script>", "www.x.org<b>", "WWW.x.org</b>", "(http://x.org/<b>",
  "*http://x.org/<b>", "_http://x.org/<b>", "~http://x.org/<b>", "xhttp://x.org/<b>", "ftp://x.org/<b>", "a@b.co<b>",
  "mailto:a@b.co<b>", "xmpp:a@b.co/r<b>", "http://x.org/<", "http://x.org/<!-- c -->", "http://x.org/<?x?>",
  "http://x.org/\\<b>", "http://x.org/a&amp;b", "http://x.org/&amp; now", "http://x.org/a)<b>", "http://x.org/a.<b>",
  ...SPACES.flatMap((sp) => [`http://x.org/${sp}<b>`, `a${sp}http://x.org/<b>`, `www.x.org${sp}<i>`]),
  // backticks and addresses
  "http://x.org/`<b>` now", "`a http://x.org/` <b>", "`x`http://x.org/<b>", "`http://x.org/<b>`", "`a` <b> `c`",
  "``a`b``", "`<b>`", "``<!-- x -->``", "`a\n# b`", "``a\n- b``", "`a\nb` <i>",
  // a code span across a line that starts with < (an HTML block start ends the paragraph before spans are read)
  "`a\n<script>x</script>`", "`a\n  <div>\nb`", "``a\n<!-- x\n``", "`a\n</p> b`", "`a\n<?x`", "`a\n<!X`",
  // references
  "&amp;", "&#60;", "&#x3c;", "&#X3C;", "&copy;", "&foo;", "& amp;", "&#;", "AT&T", "a&b=c", "&amp", "&#9999999;",
  // line starts
  "# x", "#", "###### x", "####### x", "#5", "#hashtag", "- x", "-", "--", "---", "- - -", "+ x", "+", "+5", "-59",
  "* x", "***", "* * *", "___", "> x", ">", ">>", "1. x", "1) x", "1.", "12)", "1234567890. x", "1.5B", "2020.", "=",
  "===", "== x", "| a | b |", "a | b\n---|---", "a\n:-", "a\n|:-|", "a\n -|-", "[x]: https://e.x", "[^1]: note",
  "[x]", "[ ] x", "[x] y", "```", "```js\nx\n```", "~~~", "~~~~x", "``x", "    four", "\tx", "a\n    b", "a\n===",
  "a\n---", "a\n> b", "a\n- b", "a\n1. b", "a\n2) b", "a\n# b", "a\n<div>", "a\n<!-- c", "a\n```\nb",
  // backslashes
  "\\", "a\\", "C:\\temp", "\\*", "\\\\", "\\\nx", "a\\\nb", "\\`", "\\&amp;",
  "→ arrow", "Δ δ × ½ １００ ①", "a  b", "!", "\"q\"", "'q'", "(x)", "{x}", "?",
];

/** A seeded generator, so a failure names a string that reruns the same way. */
function strings(n: number, seed: number): string[] {
  let x = seed >>> 0;
  const next = () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0), x / 2 ** 32);
  // no [ or ] alone: links and footnote calls are inline structure, out of md_escape's scope ([x]: has no definition here)
  const ascii = Array.from({ length: 0x7f - 0x20 }, (_, k) => String.fromCharCode(0x20 + k)).join("").replace(/[[\]]/g, "");
  const pool = [...ascii, ...ascii.replace(/[A-Za-z0-9]/g, ""), " ", " ", "\t", "\n", "\n", "\r\n", "\r", ...SPACES,
    "→", "δ", "１", "http://", "https://", "HTTP://", "www.", "WWW.", "mailto:", "xmpp:", "ftp://", "x.org/", "@",
    "<!--", "-->", "<?", "<!D", "<![CDATA[", "<b>", "</b>", "<script>", "<img src=x>", "<http://x.y>", "&amp;",
    "&#60;", "&#x3c;", "&lt;", "[x]: ", "1.", "1)", "# ", "- ", "+ ", "* ", "> ", "|", "---", "===", "___",
    "***", "```", "~~~", "    ", "\\", "`", "``"];
  return Array.from({ length: n }, () => {
    const len = 1 + Math.floor(next() * 10);
    let s = Array.from({ length: len }, () => pool[Math.floor(next() * pool.length)]!).join("");
    // a blank line ends a paragraph and a container's text, and so does a line ending first in text that starts a
    // line: no writer gives paper text either
    s = s.replace(/^(?:[ \t]*(?:\r\n|\r|\n))+/, "");
    while (/(?:\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)/.test(s)) s = s.replace(/(?:\r\n|\r|\n)[ \t]*(?=\r\n|\r|\n)/g, "");
    return s;
  });
}

test("escaped paper text makes no block, HTML or definition, shows the printed characters, and trips no scan, in every place a writer puts it", { skip }, () => {
  const texts = [...PROBES, ...strings(1500, 20261211)].filter((s) => s.trim());
  const fits = (oneLine: boolean | undefined) => texts.filter((t) => !oneLine || !/[\r\n]/.test(t));
  const cases = PLACES.flatMap(([, , lineStart, before, oneLine]) => fits(oneLine).map((t): Case => [t, lineStart, before]));
  const outs = escapeAll(cases);
  const bad: string[] = [];
  const docs: string[] = [], who: string[] = [];
  let k = 0;
  for (const [name, place, , , oneLine] of PLACES) {
    const plainDoc = place;
    const plainStructure = structure(plainDoc), plainHtml = html(plainDoc), plainTags = tags(plainHtml);
    for (const t of fits(oneLine)) {
      const out = outs[k++]!;
      const doc = place.replace("QQA", () => out);
      const label = `${name}: ${JSON.stringify(t)} -> ${JSON.stringify(out)}`;
      const got = html(doc);
      const extra = [...tags(got)].filter((g) => !plainTags.has(g) && !ALLOWED_TAGS.has(g));
      if (extra.length) bad.push(`${label}: elements ${extra}`);
      if (JSON.stringify(structure(doc)) !== JSON.stringify(plainStructure)) bad.push(`${label}: structure ${structure(doc)}`);
      // inside a literal autolink an escape shows, and so does &#60; for a < that ends the text there (rendering
      // limits, named in md_escape's docstring)
      const limit = tokens(doc, "literalAutolink").some((a) => a.source.includes("\\") || a.source.includes("&#60"));
      if (!limit && seen(got) !== seen(plainHtml).replace("QQA", () => printed(t))) bad.push(`${label}: shows ${JSON.stringify(got)}`);
      // the scans read code spans as text; printed HTML in a code span is the code span's (tested below)
      let blanked = doc;
      for (const c of tokens(doc, "codeText")) blanked = blanked.slice(0, c.start) + " ".repeat(c.end - c.start) + blanked.slice(c.end);
      docs.push(blanked);
      who.push(label);
    }
  }
  const found = harness<string[]>("scan", docs);
  found.forEach((f, i) => f.length && bad.push(`${who[i]}: scans find ${f}`));
  assert.deepEqual(bad.slice(0, 12), [], `${bad.length} failures`);
});

test("escape writes each rule's form", { skip }, () => {
  const table: [Case, string][] = [
    [["a <b> c", false, " "], "a \\<b> c"],
    [["<!-- x -->", true, null], "<\\!-- x --\\>"],
    [["<?php ?>", true, null], "<\\?php ?>"],
    [["a </b>", true, null], "a <\\/b>"],
    [["http://x.org/<b>", false, " "], "http://x.org/<&#98;>"],
    [["http://x.org/< b", false, " "], "http://x.org/< b"],
    [["http://x.org/<", false, " "], "http://x.org/&#60;"],
    [["<b>", false, null], "<&#98;>"],
    [["<b>", false, "see "], "\\<b>"],
    [["<b>", false, "see http://x.org/"], "<&#98;>"],
    [["x\u00a0www.y.org<b>", false, " "], "x\u00a0www.y.org<&#98;>"],
    [["A &amp; B & C &#60; &#x3C; &foo", true, null], "A \\&amp; B & C \\&#60; \\&#x3C; &foo"],
    [["C:\\temp\\", true, null], "C:\\\\temp\\\\"],
    [["x --> y", true, null], "x --\\> y"],
    [["`<b>` and <b>", true, null], "`<b>` and \\<b>"],
    [["http://x.org/`<b>` now", false, " "], "http://x.org/\\`<&#98;>\\` now"],
    [["`a http://x.org/` b", true, null], "`a http://x.org/` b"],
    [["`a\n# b`", true, null], "\\`a\n\\# b\\`"],
    [["`a\n<script>x</script>`", true, null], "\\`a\n\\<script>x<\\/script>\\`"],
    [["`a\n  <div>\nb`", false, "see "], "\\`a\n\\<div>\nb\\`"],
    [["`a\nb <i>`", true, null], "`a\nb <i>`"],
    [[":-   ", true, null], "\\:-   "],
    [["``a``b`", true, null], "``a``b\\`"],
    [["  # x\n  1. y\n2) z\n> q", true, null], "\\# x\n1\\. y\n2\\) z\n\\> q"],
    [["[x]: y\n[^1]: n\n| a |", true, null], "\\[x]: y\n\\[^1]: n\n\\| a |"],
    [["```js\n~~~\n    code", true, null], "\\`\\`\\`js\n\\~\\~\\~\ncode"],
    [["---|---\n:-\n===\n- - -\n___\n* x\n+ y", true, null], "\\---|---\n\\:-\n\\===\n\\- - -\n\\___\n\\* x\n\\+ y"],
    [["# x", false, "see "], "# x"],
    [["Part #", false, "## "], "Part \\#"],
    [["#", false, "## "], "\\#"],
    [["C# ##", false, null], "C# \\##"],
    [["C#", false, "## "], "C#"],
    [["a\n# x", false, "see "], "a\n\\# x"],
    [["-59, 1.5B, 2020. #5 #hashtag", true, null], "-59, 1.5B, 2020. #5 #hashtag"],
  ];
  const outs = escapeAll(table.map(([c]) => c));
  assert.deepEqual(outs, table.map(([, want]) => want));
});

test("an address's & query separators and other text with nothing to escape come out as written", { skip }, () => {
  // the shapes of the addresses printed in the papers measured (every & a separator, none a reference)
  const texts = [
    "http://host.example.org:8080/board/display.php?challengeid=11&compid=4",
    "https://data.example.org/explore/dataset/a-b/information/?disjunctive.lan_code&disjunctive.lan_name",
    "https://stats.example.kr/board.es?act=view&bid=11773&list_no=430941&mid=a20108100000",
    "https://www.video.example/watch?v=-Ab0cdEFgh&t=2640s",
    "GPT-6.1 at -59, 1.5B, 2020. Done", "Claude Code Opus 5.5", "",
  ];
  assert.deepEqual(escapeAll(texts.map((t): Case => [t, true, null])), texts);
  for (const t of texts.slice(0, 4)) assert.equal(html(`see ${t} now`), `<p>see <a href="${t.replace(/&/g, "&amp;")}">${t.replace(/&/g, "&amp;")}</a> now</p>`);
});

test("a line that opens an HTML block, printed with a fence two lines below, renders as text over a code block", { skip }, () => {
  const lines = ["<BUILD_PLAN>", "<BUILD-PLAN>", "<!-- plan", "<script>", "<div class=a>"];
  const outs = escapeAll(lines.map((t): Case => [t, true, null]));
  lines.forEach((line, k) => {
    // a writer's fence two lines below
    assert.equal(html(`${outs[k]}\n\n\`\`\`\ncode\n\`\`\``), `<p>${line.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>\n<pre><code>code\n</code></pre>`);
  });
  // and the same fence printed in the paper, escaped with it
  const [whole] = escapeAll([["<BUILD-PLAN>\n\n```\ncode\n```", true, null]]);
  assert.equal(html(whole!), "<p>&lt;BUILD-PLAN&gt;</p>\n<p>```\ncode\n```</p>");
});

test("known limits: escapes inside a literal autolink show, and a reference that ends one shows decoded", { skip }, () => {
  const [inside, ending, tick] = escapeAll([["http://x.org/a\\b", false, " "], ["http://x.org/&amp;", false, " "], ["http://x.org/a`b", false, " "]]);
  assert.equal(html(`see ${inside} now`), '<p>see <a href="http://x.org/a%5C%5Cb">http://x.org/a\\\\b</a> now</p>');
  assert.equal(html(`see ${ending} now`), '<p>see <a href="http://x.org/%5C">http://x.org/\\</a>&amp; now</p>');
  assert.equal(html(`see ${tick} now`), '<p>see <a href="http://x.org/a%5C%60b">http://x.org/a\\`b</a> now</p>');
});

test("a printed comment, processing instruction or tag inside a code span stays in the span as written", { skip }, () => {
  const texts = ["`<!-- x -->`", "``<?php ?>``", "`<b>`", "`a` and `<i>`"];
  const outs = escapeAll(texts.map((t): Case => [t, true, null]));
  assert.deepEqual(outs, texts);
  for (const o of outs) assert.deepEqual(tokens(o, "htmlText"), []);
  // prose_rules reads the span as text (an accepted cost for paper text printed as code)
  assert.ok(harness<string[]>("scan", [outs[0]!])[0]!.length > 0);
});

test("escape's time grows in step with the text's length on hostile shapes", { skip }, () => {
  // n and 4n repeats: about 4 times as long when linear, 16 when quadratic
  const shapes: Shape[] = [["`a", true, null], ["``a`", true, null], ["<a", false, null], ["http://x<a", false, " "],
    ["\n# x", true, null], ["&amp;", true, null], ["`\n# ", true, null], ["`x\n", true, null], ["-|", true, null],
    ["\\", true, null], ["mailto:", false, " "], ["`a\n<", true, null],
    // one line whose blanks a block pattern could split two ways before the x fails it
    [" ", true, null, ":-", "x"], ["| - ", true, null, ":- ", "x"]];
  const ratios = harness<number>("time", shapes);
  ratios.forEach((r, k) => assert.ok(r < 8, `${JSON.stringify(shapes[k]![0])}: 4x the text took ${r.toFixed(1)} times as long`));
});
