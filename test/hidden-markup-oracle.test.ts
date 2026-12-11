import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, postprocess, preprocess } from "micromark";
import { gfm } from "micromark-extension-gfm";
import { hasPython, runPython } from "./support/python";

/**
 * prose_rules.hidden_markup against a real CommonMark parser. micromark with GFM marks the raw HTML a viewer passes
 * to the browser: an htmlFlow token is an HTML block, whose lines go through as they stand, and an htmlText token is
 * a comment, processing instruction, declaration, CDATA section or tag inside a line. Over a grid of tag forms, line
 * starts and line ends, every text that holds an HTML block, or raw HTML other than a bare br, sub, sup, b, i, em or
 * strong tag, must fail the rule. The other direction is not tested: the rule fails some texts a viewer shows as
 * written (a tag in a code span, an e-mail autolink first on a line), which is the safe side.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

/** The raw HTML micromark finds in text, as [token type, source]. */
function rawHtml(text: string): [string, string][] {
  const events = postprocess(parse({ extensions: [gfm()] }).document().write(preprocess()(text, undefined, true)));
  const out: [string, string][] = [];
  for (const [kind, token, context] of events)
    if (kind === "enter" && (token.type === "htmlFlow" || token.type === "htmlText"))
      out.push([token.type, context.sliceSerialize(token)]);
  return out;
}

const ALLOWED = /^<\/?(?:br|sub|sup|b|i|em|strong)[ \t]*(?:\r\n|\r|\n)?[ \t]*\/?>$/i;
const shown = (text: string) => rawHtml(text).filter(([type, src]) => type === "htmlFlow" || !ALLOWED.test(src));

const PREFIXES = ["", "   ", "> ", ">", "- ", "* ", "+ ", "1. ", "2) ", "[^1]: ", "> - ", "- > ", "x "];
const FORMS = [
  "<div>", "<DIV class=a>", "<x 1>", "<pre>", "<script>", "<video>", "<template>", "<EOS>", "<eos/>", "</s>", "<br/>",
  "<b>", "</strong>", "<sub>2</sub>", "<i a>", "<!-- c -->", "<!-- c", "<?p ?>", "<!X >", "<![CDATA[x]]>",
  "<a title=&quot;x>", "<x a=\\>", "\\<EOS>", "\\\\<EOS>", "&lt;EOS&gt;", "`<video>`", "<https://example.org>",
  "<a@b.co>", "<br\n>", "<x\na=1>", "<x\ra=1>",
];
const ENDS = ["\n", "\r", "\r\n"];

test("every text a CommonMark parser passes HTML through for, other than the bare tags allowed, fails the rule", { skip: !hasPython }, () => {
  const texts: string[] = [];
  for (const end of ENDS)
    for (const prefix of PREFIXES)
      for (const form of FORMS) {
        texts.push(`Intro 0.9${end}${prefix}${form}3 tail${end}${end}end`);
        texts.push(`${prefix}<div>${end}0.9${form}3${end}${end}end`);
        // a tag alone on a line opens an HTML block even when it is one of the allowed ones
        texts.push(`${prefix}${form}${end}0.9<x 1>3${end}${end}end`);
      }
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-hidden-markup-"));
  try {
    const file = join(dir, "cases.json");
    writeFileSync(file, JSON.stringify(texts.map((t) => ["agent/overview.md", t])));
    const r = runPython([join(ROOT, "test/support/hidden_markup_verdicts.py"), HARNESS, file]);
    assert.equal(r.status, 0, r.stderr);
    const kinds = JSON.parse(r.stdout) as string[][];
    const missed = texts.filter((t, i) => shown(t).length && !kinds[i]!.length);
    assert.deepEqual(missed, []);
    // the grid reaches HTML blocks, raw HTML inside lines only, only allowed tags, and no raw HTML at all
    const found = texts.map((t) => ({ html: rawHtml(t), shown: shown(t).length > 0 }));
    assert.ok(found.some((f) => f.html.some(([type]) => type === "htmlFlow")));
    assert.ok(found.some((f) => f.shown && f.html.every(([type]) => type === "htmlText")));
    assert.ok(found.some((f) => f.html.length && !f.shown));
    assert.ok(found.some((f) => !f.html.length));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the forms a viewer shows as written, and the allowed bare tags, pass", { skip: !hasPython }, () => {
  const pass: [string, string][] = [
    ["agent/overview.md", "Each sequence ends with \\<EOS>, padded with \\<pad>."],
    ["agent/overview.md", "Each sequence ends with &lt;EOS&gt;."],
    ["agent/overview.md", "Row one<br/>row two, H<sub>2</sub>O, x<sup>2</sup>, <b>bold</b> <i>it</i> <em>e</em> <strong>s</strong>."],
    ["agent/overview.md", "<https://example.org/data> holds the code."],
    ["agent/overview.md", "if a<b and c <d then"],
    ["agent/data/fig3.json", "<EOS>\n\n<pad>"],
    ["agent/claims.json", "<EOS>"],
  ];
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-hidden-markup-"));
  try {
    const file = join(dir, "cases.json");
    writeFileSync(file, JSON.stringify(pass));
    const r = runPython([join(ROOT, "test/support/hidden_markup_verdicts.py"), HARNESS, file]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), pass.map(() => []));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
