import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, postprocess, preprocess } from "micromark";
import { gfm } from "micromark-extension-gfm";
import { esc } from "../agent/lib/figure-output";
import { hasPython, runPython } from "./support/python";

/**
 * prose_rules.hidden_markup against a real CommonMark parser. micromark with GFM marks the raw HTML a viewer passes
 * to the browser: an htmlFlow token is an HTML block, whose lines go through as they stand, and an htmlText token is
 * a comment, processing instruction, declaration, CDATA section or tag inside a line. Every text that holds an HTML
 * block, or raw HTML other than a bare br, sub, sup, b, i, em or strong tag, must fail the rule: over a grid of tag
 * forms, line starts and line ends, over every HTML element name, and over a seeded set of generated tags. The other
 * direction is not tested: the rule fails some texts a viewer shows as written (a tag in a code span, "a<b and c"),
 * which is the safe side.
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

// written out here rather than read from prose_rules.BARE_TAGS, so a name added there fails the element-name test
const BARE = ["br", "sub", "sup", "b", "i", "em", "strong"];
const ALLOWED = new RegExp(`^(?:</(?:${BARE.join("|")})>|<(?:${BARE.join("|")})(?: ?/)?>)$`, "i");
const shown = (text: string) => rawHtml(text).filter(([type, src]) => type === "htmlFlow" || !ALLOWED.test(src));

/** prose_rules.hidden_markup's kinds for each [path, text]. */
function verdicts(cases: [string, string][]): string[][] {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-hidden-markup-"));
  try {
    const file = join(dir, "cases.json");
    writeFileSync(file, JSON.stringify(cases));
    const r = runPython([join(ROOT, "test/support/hidden_markup_verdicts.py"), HARNESS, file]);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as string[][];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The texts a parser passes HTML through for that the rule lets stand. */
function missed(texts: string[]): string[] {
  const kinds = verdicts(texts.map((t) => ["agent/overview.md", t]));
  return texts.filter((t, i) => shown(t).length && !kinds[i]!.length);
}

const PREFIXES = ["", "   ", "> ", ">", "- ", "* ", "+ ", "1. ", "2) ", "[^1]: ", "> - ", "- > ", "x "];
const FORMS = [
  "<div>", "<DIV class=a>", "<x 1>", "<pre>", "<script>", "<video>", "<template>", "<EOS>", "<eos/>", "</s>", "<br/>",
  "<b>", "</strong>", "<sub>2</sub>", "<i a>", "<!-- c -->", "<!-- c", "<?p ?>", "<!X >", "<![CDATA[x]]>",
  // the same with no closer, which a parser still opens an HTML block with at a line start
  "<?php echo 1;", "<!DOCTYPE html", "<![CDATA[ x",
  "<a title=&quot;x>", "<x a=\\>", "\\<EOS>", "\\\\<EOS>", "&lt;EOS&gt;", "`<video>`", "<https://example.org>",
  "<a@b.co>", "<br\n>", "<x\na=1>", "<x\ra=1>", "<x a=b\xa0c>", "<x a=b\u2028c>", "<b title=x\u3000y>", "<b >",
  // GFM reads a www. or http(s):// run as a literal autolink that holds the backslash: the < after it opens a tag
  "See https://x.org/a\\<iframe>z", "See https://x.org/a\\<span title=a b>z", "See www.x.org/p\\<span title=a\u3000b>z",
  "See http://x.org\\<b title=a\x85b>z</b>",
];
// the same with the scheme's colon escaped, which GFM never autolinks: the escape after it stands, and the rule passes
const ESCAPED_SCHEMES = ["http\\://x.org", "https\\://x.org/a/b", "HTTPS\\://x.org", "mailto\\:a\\@b.co", "xmpp\\:a\\@b.co/r",
  "https\\\\://x.org/p"];
FORMS.push(...ESCAPED_SCHEMES.flatMap((a) => [`See ${a}\\<iframe>z`, `See ${a}\\<span title=a b>z now`, `See ${a}\\<b>z`]));
// link and footnote labels with escaped and paired brackets, before a tag that may open an HTML block
const LABELS = ["[^x\\]]: ", "[^a\\]b]: ", "[^a\\[b]: ", "[^x]y]: ", "[x\\]]: ", "[^[x]]: ", "[^1]: [^x\\]]: "];
const LABELLED = ["<br>", "<b>", "<div>", "<span title=a b>y", "<b>\n    \\<span title=a b>y"];
const ENDS = ["\n", "\r", "\r\n"];

test("every text a CommonMark parser passes HTML through for, other than the bare tags allowed, fails the rule", { skip: !hasPython }, () => {
  const texts: string[] = [];
  for (const end of ENDS)
    for (const prefix of PREFIXES) {
      // a tag continued onto the next line of the same container: a parser takes the line's marker off first
      texts.push(`Intro${end}${prefix}Note<b${end}${prefix}title="see the appendix">x</b> holds.${end}${end}end`);
      for (const form of FORMS) {
        texts.push(`Intro 0.9${end}${prefix}${form}3 tail${end}${end}end`);
        texts.push(`${prefix}<div>${end}0.9${form}3${end}${end}end`);
        // a tag alone on a line opens an HTML block even when it is one of the allowed ones, at the start of the text
        // or after a line end of any kind
        texts.push(`${prefix}${form}${end}0.9<x 1>3${end}${end}end`);
        texts.push(`Intro${end}${prefix}${form}${end}more${end}${end}end`);
        // a byte-order mark at the start of the text, which a parser drops before it reads the first line
        texts.push(`\ufeff${prefix}${form}${end}more${end}${end}end`);
      }
    }
  for (const end of ENDS)
    for (const prefix of PREFIXES)
      for (const label of LABELS)
        for (const tag of LABELLED) texts.push(`Intro${end}${end}${prefix}${label}${tag.replace("\n", end)}${end}${end}end`);
  assert.deepEqual(missed(texts), []);
  // the grid reaches HTML blocks, raw HTML inside lines only, only allowed tags, and no raw HTML at all
  const found = texts.map((t) => ({ html: rawHtml(t), shown: shown(t).length > 0 }));
  assert.ok(found.some((f) => f.html.some(([type]) => type === "htmlFlow")));
  assert.ok(found.some((f) => f.shown && f.html.every(([type]) => type === "htmlText")));
  assert.ok(found.some((f) => f.html.length && !f.shown));
  assert.ok(found.some((f) => !f.html.length));
  // HTML blocks that start right after a byte-order mark
  assert.ok(texts.some((t, i) => t.startsWith("\ufeff<") && found[i]!.html.some(([type]) => type === "htmlFlow")));
  // and a tag a parser reads across a block-quote marker, which it leaves out of the tag
  assert.ok(texts.some((t, i) => /<b(?:\r\n|\r|\n)> title/.test(t)
    && found[i]!.html.some(([type, src]) => type === "htmlText" && /^<b\s+title=/.test(src))));
  // a tag after an autolink's backslash, and an HTML block after a label with an escaped bracket
  assert.ok(texts.some((t, i) => /(?:\/\/|www\.)\S*\\</.test(t) && found[i]!.shown));
  assert.ok(texts.some((t, i) => /\[\^?[^\n]*\\[\][][^\n]*\]: </.test(t) && found[i]!.html.some(([type]) => type === "htmlFlow")));
});

// The HTML element names: the WHATWG index of elements (HTML Living Standard, read 2026-12-11), the obsolete
// elements its "Obsolete features" chapter lists (frame, frameset and marquee from their own sections), and math and
// svg, which open foreign content.
const ELEMENTS = [
  "a", "abbr", "address", "area", "article", "aside", "audio", "b", "base", "bdi", "bdo", "blockquote", "body", "br",
  "button", "canvas", "caption", "cite", "code", "col", "colgroup", "data", "datalist", "dd", "del", "details", "dfn",
  "dialog", "div", "dl", "dt", "em", "embed", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3",
  "h4", "h5", "h6", "head", "header", "hgroup", "hr", "html", "i", "iframe", "img", "input", "ins", "kbd", "label",
  "legend", "li", "link", "main", "map", "mark", "menu", "meta", "meter", "nav", "noscript", "object", "ol",
  "optgroup", "option", "output", "p", "picture", "pre", "progress", "q", "rp", "rt", "ruby", "s", "samp", "script",
  "search", "section", "select", "selectedcontent", "slot", "small", "source", "span", "strong", "style", "sub",
  "summary", "sup", "table", "tbody", "td", "template", "textarea", "tfoot", "th", "thead", "time", "title", "tr",
  "track", "u", "ul", "var", "video", "wbr",
  "acronym", "applet", "basefont", "bgsound", "big", "blink", "center", "dir", "font", "isindex", "keygen", "listing",
  "menuitem", "multicol", "nobr", "noembed", "noframes", "plaintext", "rb", "rtc", "spacer", "strike", "tt", "xmp",
  "frame", "frameset", "marquee", "math", "svg",
];

test("every HTML element name other than the allowed ones fails as a bare tag, and the allowed ones pass", { skip: !hasPython }, () => {
  const forms = (n: string) => [`x <${n}>y`, `x </${n}> y`, `x <${n}/> y`, `x <${n} /> y`, `x <${n.toUpperCase()}>y`];
  const cases = ELEMENTS.flatMap((n) => forms(n).map((t) => [n, t] as const));
  const kinds = verdicts(cases.map(([, t]) => ["agent/overview.md", t]));
  const wrong = cases.filter(([n], i) => BARE.includes(n) === kinds[i]!.length > 0).map(([, t]) => t);
  assert.deepEqual(wrong, []);
  // each form is raw HTML to a parser, so the test is about the names
  assert.ok(cases.every(([, t]) => rawHtml(t).some(([type]) => type === "htmlText")));
  assert.equal(new Set(ELEMENTS).size, ELEMENTS.length);
  assert.ok(BARE.every((n) => ELEMENTS.includes(n)));
});

/** A seeded generator (mulberry32), so a failure names a text that the next run makes again. */
function generator(seed: number) {
  let s = seed;
  const rand = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  return { rand, pick };
}

// white space a parser does and does not end an attribute value at: space, tab and line ends end one; the others,
// all Unicode white space, are part of the value
const SPACES = [
  " ", "\t", "\xa0", "\u3000", "\u2028", "\u2029", "\u0085", "\f", "\v", "\x1c", "\x1d", "\x1e", "\x1f", "\u1680",
  "\u2000", "\u200a", "\u202f", "\u205f",
];
const CONTAINERS = ["", "> ", ">", "- ", "1. ", "> - ", "   "];
const NAMES = [...BARE, "B", "Br", "x", "x1", "h-1", "span", "div", "a", "img", "svg", "video", "EOS", "pad"];
const ADDRESSES = ["https://x.org", "https://x.org/a/b", "http://x.org", "http://x.org/p?q=1", "www.x.org", "www.x.org/p",
  ...ESCAPED_SCHEMES];
const GEN_LABELS = ["[^1]: ", "[^x\\]]: ", "[^a\\[b]: ", "[^a\\]b\\[c]: ", "[^x]y]: ", "[a\\]]: ", "[^[x]]: "];

/** count texts: a tag (opening or closing, with up to three attributes, values quoted or not and white space of every
 * kind inside and between them, continued onto the next line or not) inside a line of a container. */
function generated(seed: number, count: number): string[] {
  const { rand, pick } = generator(seed);
  const word = () => {
    let w = pick(["b", "c", "x1", "see", "0.9"]);
    for (let n = Math.floor(rand() * 3); n > 0; n--) w += pick(SPACES) + pick(["b", "the", "appendix", "7"]);
    return w;
  };
  const out: string[] = [];
  for (let k = 0; k < count; k++) {
    const prefix = pick(CONTAINERS);
    const end = pick(ENDS);
    // between attributes: mostly a space or tab, which a parser reads there; else other white space or a line end
    const between = () => {
      const r = rand();
      return r < 0.5 ? pick([" ", "\t"]) : r < 0.75 ? pick(SPACES) : end + (rand() < 0.7 ? prefix : pick(CONTAINERS));
    };
    const close = rand() < 0.2;
    let tag = (close ? "</" : "<") + pick(NAMES);
    for (let n = close ? 0 : Math.floor(rand() * 4); n > 0; n--) {
      const name = pick(["a", "title", "hidden", "data-x", "src", ":x", "_y"]);
      const r = rand();
      const value = r < 0.25 ? "" : `=${r < 0.45 ? `'${word()}'` : r < 0.6 ? `"${word()}"` : word()}`;
      tag += between() + name + value;
    }
    tag += (rand() < 0.3 ? between() : "") + pick([">", ">", "/>", " />", ""]);
    const r = rand();
    // a tag after a literal autolink's backslash, after a label at the line start, or after plain text
    const before = r < 0.15 ? `See ${pick(ADDRESSES)}\\` : r < 0.3 ? pick(GEN_LABELS) : pick(["", "0.9", "Note", "It used 300", "a "]);
    const after = pick(["3 tail", "1 samples.", "x</b> holds.", ""]);
    out.push(`${rand() < 0.3 ? `Intro${end}${end}` : ""}${prefix}${before}${tag}${after}${end}${end}end`);
  }
  return out;
}

test("generated tags: every one a CommonMark parser passes through, other than the bare tags allowed, fails the rule", { skip: !hasPython }, () => {
  const texts = generated(20261211, 4000);
  assert.deepEqual(missed(texts), []);
  const html = texts.map((t) => shown(t));
  // the generator reaches raw HTML often, with values that hold Unicode white space, and across a quote's marker
  assert.ok(html.filter((h) => h.length).length > 1000);
  assert.ok(html.filter((h) => h.some(([type, src]) => type === "htmlText" && /[\xa0\u2028\u3000\x1c-\x1f]/.test(src))).length > 100);
  assert.ok(texts.filter((t, i) => /[\r\n]>/.test(t)
    && html[i]!.some(([type, src]) => type === "htmlText" && /[\r\n]/.test(src))).length > 50);
  // and after an autolink's backslash, and after a label with an escaped or paired bracket
  assert.ok(texts.filter((t, i) => /(?:\/\/|www\.)\S*\\</.test(t) && html[i]!.length).length > 50);
  assert.ok(texts.filter((t, i) => /\[\^?[^\n\]]*(?:\\[\][]|\][^:])[^\n]*\]: /.test(t)
    && html[i]!.some(([type]) => type === "htmlFlow")).length > 20);
});

test("a scheme whose colon is escaped is no address: micromark shows the tag after it as text, and the rule passes it", { skip: !hasPython }, () => {
  const texts: string[] = [];
  for (const prefix of PREFIXES)
    for (const a of ESCAPED_SCHEMES)
      for (const tag of ["iframe>z", "b>z", "EOS> ends", "span>x", "x-1/>y"]) texts.push(`${prefix}See ${a}\\<${tag}`);
  // the figure step writes paper text through esc(): a printed URL right before a tag-like token comes out escaped
  const printed = ["see https://x.org/a<EOS>d", "see http://x.org<iframe>", "mailto:a@b.co<b>", "xmpp:a@b.co/r<EOS>", "HTTPS://x.org/<span/>"];
  texts.push(...printed.map(esc));
  assert.ok(esc(printed[0]!).includes("https\\://x.org/a\\<EOS"));
  assert.deepEqual(texts.filter((t) => shown(t).length), []);
  const kinds = verdicts(texts.map((t) => ["agent/figures/fig1.md", t]));
  assert.deepEqual(texts.filter((_, i) => kinds[i]!.length), []);
  // a token with attributes fails the reading with escapes resolved, with or without an address before it
  assert.deepEqual(verdicts([["agent/figures/fig1.md", esc("see https://x.org/a<b c>d")], ["agent/figures/fig1.md", esc("see a<b c>d")]]),
    [["tag with attributes"], ["tag with attributes"]]);
  // generated cases: an address with its colon escaped changes nothing, for micromark or for the rule, against the same
  // text with a plain word in its place
  const gen = generated(20261211, 4000).filter((t) => ESCAPED_SCHEMES.some((a) => t.includes(`See ${a}\\`)));
  assert.ok(gen.length > 50);
  const plain = gen.map((t) => ESCAPED_SCHEMES.reduce((u, a) => u.replace(`See ${a}\\`, "See word\\"), t));
  assert.deepEqual(gen.map((t) => shown(t)), plain.map((t) => shown(t)));
  assert.deepEqual(verdicts(gen.map((t) => ["agent/overview.md", t])), verdicts(plain.map((t) => ["agent/overview.md", t])));
});

test("the forms a viewer shows as written, and the allowed bare tags, pass; a < before a letter starts a tag", { skip: !hasPython }, () => {
  const pass: [string, string][] = [
    ["agent/overview.md", "Each sequence ends with \\<EOS>, padded with \\<pad>."],
    ["agent/overview.md", "Each sequence ends with &lt;EOS&gt;."],
    ["agent/overview.md", "Row one<br/>row two<br />, H<sub>2</sub>O, x<sup>2</sup>, <b>bold</b> <I>it</I> <em>e</em> <strong>s</strong>."],
    ["agent/overview.md", "<https://example.org/data> holds the code; write to <a@b.co>."],
    ["agent/overview.md", "if a < b and c < d, p<0.05, <b, and a\\<b then"],
    // an escape after a run with no address in it, or after white space, stays an escape
    ["agent/overview.md", "(\\<EOS>) \\<EOS> a@b.co\\<EOS> see https://x.org/a \\<EOS>"],
    ["agent/data/fig3.json", "<EOS>\n\n<pad>"],
    ["agent/claims.json", "<EOS>"],
    // a parser drops a byte-order mark only at the start of the text: a second one there, or one at the start of a
    // later line, is a character of its line, which then starts with no HTML
    ["agent/overview.md", "\ufeff\ufeff<?php\n"],
    ["agent/overview.md", "x\n\ufeff<b>\nx"],
  ];
  assert.deepEqual(verdicts(pass), pass.map(() => []));
  for (const t of ["\ufeff\ufeff<?php\n", "x\n\ufeff<b>\nx"]) assert.ok(rawHtml(t).every(([type]) => type !== "htmlFlow"), t);
  const fail: [string, string][] = [
    ["agent/overview.md", "if a<b and c then"],
    ["agent/overview.md", "x <b >y</b>"],
    // no Markdown parser reads these as tags; a browser's ends a tag name at a form feed, and the rule ends one at
    // every kind of white space
    ["agent/overview.md", "x <b\fhidden>y</b>"],
    ["agent/overview.md", "x <b\xa0title=z>y</b>"],
    ["agent/data/fig3.md", "x <EOS>"],
    ["agent/data/fig3.json", "<x a=1>"],
    // a run that holds an address marker, even where GFM would end the autolink before the backslash
    ["agent/overview.md", "See https://x.org/a\\<EOS> now"],
    ["agent/overview.md", "Write mailto:a@b.co\\<EOS> now"],
    ["agent/overview.md", "Note.\n\n[^x\\]]: <br>"],
  ];
  assert.deepEqual(verdicts(fail), [
    ["tag with attributes"], ["tag with attributes"], ["tag with attributes"], ["tag with attributes"], ["other tag"],
    ["tag with attributes"], ["other tag"], ["other tag"], ["HTML first on a line"],
  ]);
});

test("processing instructions, declarations and CDATA sections are found as the regex did, in one linear pass", { skip: !hasPython }, () => {
  const r = runPython([join(ROOT, "test/support/raw_other_cases.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as {
    differ: string[];
    checked: [number, number];
    times: Record<string, { hidden_markup: [number, number]; views: [number, number]; kinds: string[]; rendered_whole: boolean }>;
  };
  // the same spans as the regex <\?.*?\?>|<![A-Za-z][^>]*>|<!\[CDATA\[.*?\]\]> over generated texts, most of them with one
  assert.deepEqual(out.differ, []);
  assert.ok(out.checked[1] > out.checked[0] / 3);
  // an unclosed opener repeated: 8 times the text costs at most twice 8 times the CPU, and the result is the same
  // as on a short text, an HTML block at the start and nothing cut from what a viewer shows
  for (const [opener, t] of Object.entries(out.times)) {
    for (const [name, [small, big]] of [["hidden_markup", t.hidden_markup], ["views", t.views]] as const)
      assert.ok(big <= 2 * 8 * small + 5, `${name} on ${opener} repeated: ${big.toFixed(1)} ms at 100,000 characters, ${small.toFixed(1)} ms at 12,500`);
    assert.deepEqual(t.kinds, ["HTML first on a line"], opener);
    assert.equal(t.rendered_whole, true, opener);
  }
});
