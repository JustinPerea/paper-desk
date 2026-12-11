import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, postprocess, preprocess } from "micromark";
import { gfm } from "micromark-extension-gfm";
import { BLOCKS } from "../agent/lib/blocks";
import { hasPython, runPython } from "./support/python";

/**
 * The figure step writes text a model wrote into agent/figures/<id>.md, each run of it on a line of its own: one of
 * blocks.json's model_text prefixes, the open string, the text and the close string. Those two strings are HTML
 * comments, which the hidden-markup rule fails anywhere else. They stand only in a figure transcription, only in that
 * exact line form; and in paper.md only inside the transcription's own copy, which validate.py finds itself: once, as
 * whole lines, at its figure. index.json's range for the figure may only agree with it. A marker that stands is read
 * as a stand-in that keeps its < and >, so what text opened before it still ends there, as in a viewer. Every other
 * comment, processing instruction, declaration and CDATA section in paper.md fails, unclosed or in code too.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const { open: OPEN, close: CLOSE } = BLOCKS.model_text;

let cached: any;
function run() {
  if (cached) return cached;
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-model-text-"));
  try {
    const r = runPython([join(ROOT, "test/support/model_text_cases.py"), HARNESS, dir]);
    assert.equal(r.status, 0, r.stderr);
    cached = JSON.parse(r.stdout);
    return cached;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a figure transcription may hold model text markers only as a whole line: a declared prefix, open, text, close", { skip: !hasPython }, () => {
  const f = run()["figure file"] as Record<string, string[]>;
  for (const ok of ["type", "read", "reading", "all three, with other lines", "empty text", "a bare tag inside"])
    assert.deepEqual(f[ok], [], ok);
  for (const bad of ["text before the prefix", "a space before the prefix", "text after close", "a space after close",
    "another prefix", "open inside", "close inside", "comment open inside", "comment close inside",
    "two blocks on a line", "carriage return", "markers spelled otherwise", "open only", "close only"])
    assert.deepEqual(f[bad], ["comment"], bad);
  assert.deepEqual(f["no prefix"], ["HTML first on a line", "comment"]);
  // the text between the markers is read by every other rule
  assert.deepEqual(f["a tag with attributes inside"], ["other tag", "tag with attributes"]);
  // nor may it open what a marker's < or > could end: such a line is no model text line, so its markers are comments
  assert.deepEqual(f["a declaration opener inside"], ["comment"]);
  assert.deepEqual(f["a processing instruction opener inside"], ["comment"]);
  // what the text opened before a model text line ends at its marker's >, as in a viewer
  assert.deepEqual(f["a declaration ended by the open marker"], ["declaration"]);
  assert.deepEqual(f["a comment ended by a marker"], ["comment"]);
});

test("the markers stand in no file but a figure transcription", { skip: !hasPython }, () => {
  const p = run()["other paths"] as Record<string, string[]>;
  assert.deepEqual(Object.keys(p).length, 7);
  for (const [path, kinds] of Object.entries(p)) assert.deepEqual(kinds, ["comment"], path);
});

test("declared_pair_spans gives the two marker strings and nothing between them", { skip: !hasPython }, () => {
  const r = run();
  assert.deepEqual(r.lengths, [OPEN.length, CLOSE.length]);
  const a = "Type: ".length;
  const b = a + OPEN.length + "abc".length;
  assert.deepEqual(r.spans, [[a, a + OPEN.length], [b, b + CLOSE.length]]);
  // each read as a stand-in of its length that keeps its < and >
  assert.equal(r["stand-ins"], `Type: <${" ".repeat(OPEN.length - 2)}>abc<${" ".repeat(CLOSE.length - 2)}>`);
});

type Blocks = { problems: [string, string][]; index: [string, number][]; spans: number; hidden: string[] };
const at = (problems: [string, string][], spans: number, comments: number, index: [string, number][] = []) =>
  ({ problems, index, spans, hidden: Array(comments).fill("comment") });

test("in paper.md the markers stand only inside a transcription's own copy: once, as whole lines, at its figure, where index.json agrees", { skip: !hasPython }, () => {
  const b = run().blocks as Record<string, Blocks>;
  assert.deepEqual(b, {
    // fig1 has two model text lines and unnumbered1 two: eight marker strings stand
    "in place": at([], 8, 0),
    "in place, index.json agrees": at([], 8, 0),
    "no index.json": at([], 8, 0),
    // a range index.json gives only narrows: one that differs from the copy validate.py found fails, and the copy's
    // markers then count as comments
    "index.json widens the range": at([["fig1", "index.json gives it another range"]], 4, 4),
    "index.json moves the start": at([["fig1", "index.json gives it another range"]], 4, 4),
    "not copied": at([["fig1", "not in paper.md whole"]], 4, 0),
    "copied in part": at([["fig1", "not in paper.md whole"]], 4, 2),
    "copied twice": at([["fig1", "in paper.md more than once"]], 4, 8),
    // a copy is whole lines of paper.md: text on its first or last line makes it none
    "text before the copy's first line": at([["fig1", "not in paper.md whole"]], 4, 4),
    "text after the copy's last line": at([["fig1", "not in paper.md whole"]], 4, 4),
    "at another figure": at([["fig1", "not at its figure"]], 4, 4),
    "before its heading": at([["fig1", "not at its figure"]], 4, 4),
    "after a section heading": at([["fig1", "not at its figure"]], 4, 4),
    "at another unnumbered figure": at([["unnumbered1", "not at its figure"]], 4, 4),
    // a marker line outside every copy is a comment, whatever its form
    "a marker line elsewhere in paper.md": at([], 8, 2),
    // the report never quotes a file name the agent chose
    "a file that names no figure": at([["a file under agent/figures that names no figure", "not in paper.md whole"]], 8, 0),
    "a file without model text, not copied": at([], 8, 0),
    // two figures at one place, or two copies sharing lines, are named problems: neither keeps a marker, and the
    // spans are never doubled (a doubled span once raised an exception and left no report)
    "two figures numbered 1": at([["fig1", "at a place another figure has too"], ["fig2", "at a place another figure has too"]], 0, 8),
    "two unnumbered figures on one image line": at([["unnumbered1", "at a place another figure has too"], ["unnumbered3", "at a place another figure has too"]], 0, 8),
    "two copies sharing lines": at([["fig1", "a copy another figure's copy shares lines with"], ["figS1", "a copy another figure's copy shares lines with"]], 0, 8),
    "under a second heading for its number": at([["fig1", "not at its figure"]], 4, 4),
    "under a second heading naming its image": at([["unnumbered1", "not at its figure"]], 4, 4),
    // inside a copy, only lines in the exact form stand
    "a line in the copy not in marker form": at([], 8, 2),
  });
});

test("finding each figure's place costs paper.md's length plus the figures, not their product", { skip: !hasPython }, () => {
  // 500 unnumbered headings and 12 transcribed figures with no place, then 2,000 and 48: every heading is tried for
  // every figure. Four times the input costs at most eight times the CPU. The first version, which read the rest of
  // paper.md for each heading it tried, took 49 times as long on the larger input, and 3.3 s at 4,000 by 100
  const { ms: [small, big], problems } = run().scaling as { ms: [number, number]; problems: number[] };
  assert.deepEqual(problems, [12, 48]);
  assert.ok(big <= 8 * small + 5, `${big.toFixed(1)} ms at 2,000 headings and 48 figures, ${small.toFixed(1)} ms at 500 and 12`);
});

test("index.json's figure objects each pair with a figure by number and an exact part, and no other object takes a transcribed figure's part", { skip: !hasPython }, () => {
  const i = run().index as Record<string, Pick<Blocks, "problems" | "index">>;
  const only = (why: string): Pick<Blocks, "problems" | "index"> => ({ problems: [], index: [[why, 1]] });
  assert.deepEqual(i, {
    "a part in another form": only("an object whose part is not parts/<name>.md"),
    // paired by its number, so its range still counts, and the copy keeps no marker
    "a part in another form, for a transcribed figure": {
      problems: [["fig1", "index.json gives it another range"]], index: [["an object whose part is not parts/<name>.md", 1]] },
    "a figure object that pairs with no figure": only("a figure object that pairs with no figure"),
    "a figure object with no number": only("a figure object that pairs with no figure"),
    "a figure object whose part is another figure's": only("a figure object whose part is another figure's"),
    "another kind with a transcribed figure's part": only("an object of another kind giving a transcribed figure's part"),
    "another kind with another part": { problems: [], index: [] },
    "an object that is not an object": only("an object that is not a JSON object"),
    "no list of objects": { problems: [], index: [["index.json", "no list of objects"]] },
  });
});

test("validate.py's scan of paper.md fails every comment, processing instruction, declaration and CDATA section, unclosed or in code too", { skip: !hasPython }, () => {
  const p = run()["paper scan"] as Record<string, string[]>;
  for (const k of ["an unclosed comment opener before the copy", "an unclosed comment opener after the title",
    "an unclosed comment opener in a caption", "a comment in a fenced block", "a comment in a code span",
    "a comment between backticks across paragraphs", "an escaped comment"])
    assert.deepEqual(p[k], ["comment"], k);
  // a declaration that a marker's > ends is one, as in a viewer
  assert.deepEqual(p["a declaration ended by a marker's >"], ["declaration"]);
  assert.deepEqual(p["closed ones"], ["processing instruction", "declaration", "CDATA section"]);
  assert.deepEqual(p["an unclosed processing instruction"], ["unclosed processing instruction"]);
  assert.deepEqual(p["an unclosed declaration"], ["unclosed declaration"]);
  assert.deepEqual(p["an unclosed CDATA section"], ["unclosed CDATA section"]);
});

test("800 transcribed figures over 200,000 lines of paper.md are checked in a few seconds", { skip: !hasPython }, () => {
  const t = run().time;
  assert.deepEqual({ ...t, seconds: 0 }, { lines: 200000, figures: 800, problems: [], index: [], spans: 3200, hidden: [], seconds: 0 });
  assert.ok(t.seconds < 5, `${t.seconds} s`);
});

/** The raw HTML micromark with GFM finds in text: [token type, start offset, end offset, source]. */
function rawHtml(text: string): [string, number, number, string][] {
  const events = postprocess(parse({ extensions: [gfm()] }).document().write(preprocess()(text, undefined, true)));
  const out: [string, number, number, string][] = [];
  for (const [kind, token, context] of events)
    if (kind === "enter" && (token.type === "htmlFlow" || token.type === "htmlText"))
      out.push([token.type, token.start.offset, token.end.offset, context.sliceSerialize(token)]);
  return out;
}

const BARE = /^(?:<\/(?:br|sub|sup|b|i|em|strong)>|<(?:br|sub|sup|b|i|em|strong)(?: ?\/)?>)$/i;

/**
 * Against a CommonMark parser: model text lines among text that opens or closes raw HTML around them, and text in
 * them that does. Whatever micromark passes to the browser, other than a marker the rule lets stand (at its own place)
 * and the bare tags allowed, must fail hidden_markup for the transcription; and any comment, processing instruction,
 * declaration or CDATA section it finds, inline or as a block, other than such a marker, must fail validate.py's scan
 * of paper.md for the same text as a copy (tags are not that scan's to find).
 */
test("against micromark, whatever model text markers leave hidden around them fails both the agent-file rule and the paper.md scan", { skip: !hasPython }, () => {
  const BEFORE = ["", "Some text <!DOCTYPE hidden", "Some text <!-- hidden", "Some text <?x hidden", "Some text <![CDATA[ hidden",
    "<!DOCTYPE hidden", "<!-- hidden", "<?x hidden", "<![CDATA[ hidden", 'x <span title="', "x <a href=x", "x `code", "<pre>",
    "<div>", "> quote", "- item"];
  const INNER = ["A chart", "visible <!DOCTYPE hidden words", "a <?x", "a ?> b", "a ]]> b", "a > b", 'a " b', "a ` b", "a \\",
    "a <!", "x --", "a <", "a <span", '"> tail', "a <b>b</b>"];
  const AFTER = ["", "more ?>", "more ]]>", "more -->", 'more ">', "end `", "</pre>", "</div>", "more >"];
  const [TYPE, READ] = BLOCKS.model_text.prefixes;
  const line = (pre: string, t: string) => `${pre}${OPEN}${t}${CLOSE}`;
  const texts: string[] = [];
  for (const b of BEFORE)
    for (const i of INNER)
      for (const a of AFTER) {
        texts.push(`${b}\n${line(TYPE!, i)}\n${a}\n`);
        texts.push(`${b}\n\n${line(TYPE!, i)}\n\n${a}\n`);
        texts.push(`${b}\n${line(TYPE!, i)}\n${line(READ!, "Value")}\n${a}\n`);
      }
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-model-text-oracle-"));
  let got: { spans: [number, number][]; agent: string[]; paper: string[] }[];
  try {
    writeFileSync(join(dir, "cases.json"), JSON.stringify(texts));
    const r = runPython([join(ROOT, "test/support/model_text_oracle.py"), HARNESS, join(dir, "cases.json")]);
    assert.equal(r.status, 0, r.stderr);
    got = JSON.parse(r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const missedAgent: string[] = [], missedPaper: string[] = [];
  let excusedAndOther = 0, clean = 0;
  texts.forEach((t, k) => {
    const g = got[k]!;
    const stands = new Set(g.spans.map(([a, b]) => `${a}:${b}`));
    const html = rawHtml(t).filter(([type, a, b, src]) => !(type === "htmlText" && (stands.has(`${a}:${b}`) || BARE.test(src))));
    if (html.length && !g.agent.length) missedAgent.push(t);
    if (html.some(([, , , src]) => /^\s*<[!?]/.test(src)) && !g.paper.length) missedPaper.push(t);
    if (stands.size && html.length && g.agent.length) excusedAndOther++;
    if (stands.size && !html.length && !g.agent.length && !g.paper.length) clean++;
  });
  assert.deepEqual(missedAgent, []);
  assert.deepEqual(missedPaper, []);
  // the grid reaches markers that stand beside other hidden HTML, which fails, and markers that stand alone, which pass
  assert.ok(excusedAndOther > 50, String(excusedAndOther));
  assert.ok(clean > 50, String(clean));
});

/**
 * The real harness on its synthetic chart PDF (one unnumbered figure), as test/agent-text-route.test.ts runs it: a
 * transcription with model text passes end to end. The run still fails a marker line outside the copy (from
 * overview.md, which section 6 fails too); a transcription line whose text opens a declaration, or a declaration
 * before a model text line that its marker's > ends; and, in paper.md and index.json as validate.py reads them, a
 * second copy, a comment opener left unclosed before the copy, after the title or in the figure's image line, a
 * comment between backticks paragraphs apart, and a figure object that pairs with no figure.
 */
const PY = process.env.PAPER_EXTRACT_PYTHON;
test("a transcription with model text passes the real harness; markup hidden around it, in it or elsewhere in paper.md fails", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-model-text-route-"));
  try {
    const ID = "2611.00001";
    mkdirSync(join(dir, "in"));
    mkdirSync(join(dir, "home"));
    copyFileSync(join(HARNESS, "tests/chart_panels/synth.pdf"), join(dir, "in", `${ID}.pdf`));
    const env: Record<string, string> = {
      PATH: process.env.PAPER_EXTRACT_PATH ?? `${dirname(PY!)}:/usr/bin:/bin`,
      HOME: join(dir, "home"),
      TMPDIR: join(dir, "home"),
      LANG: "en_US.UTF-8",
      ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
    };
    const harness = (input: string) => {
      const code = 'import sys; sys.path.insert(0, sys.argv[1]); sys.argv = ["paper-extract", "run", sys.argv[2], "--route", "pdf", "--out", sys.argv[3]]; from harness.cli import main; sys.exit(main())';
      return runPython(["-c", code, dirname(HARNESS), input, join(dir, "out")], { python: PY!, env, timeout: 300_000 });
    };
    // validate.py alone, as the run's last stage starts it (cli.py): its folder first on the path
    const validate = () => runPython(["-c", 'import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name="__main__")',
      HARNESS, join(HARNESS, "validate.py"), paper], { python: PY!, env, timeout: 300_000 });
    const paper = join(dir, "out", ID);
    const report = () => readFileSync(join(paper, "out/validation_report.md"), "utf8");
    const first = harness(join(dir, "in", `${ID}.pdf`));
    assert.equal(first.status, 0, first.stdout + first.stderr);

    // every line the figure prints, as the assembler lists them under it, then model text in each declared form
    const md = readFileSync(join(paper, "out/paper.md"), "utf8").split("\n");
    const k = md.findIndex((l) => l.startsWith("**Figure (unnumbered).**"));
    const printed: string[] = [];
    for (let i = k + 1; i < md.length && !md[i]!.startsWith("**"); i++) if (md[i]!.startsWith("- ")) printed.push(md[i]!);
    assert.ok(printed.length > 10);
    const [TYPE, READ, READING] = BLOCKS.model_text.prefixes;
    const line = (pre: string, t: string) => `${pre}${OPEN}${t}${CLOSE}`;
    mkdirSync(join(paper, "agent/figures"), { recursive: true });
    writeFileSync(join(paper, "agent/figures/unnumbered1.md"), [line(TYPE!, "Three panels of bars and markers"), "",
      "**Text printed in the figure**, line by line as the PDF's text layer holds it:", "", ...printed, "",
      line(READ!, "score"), "", line(READING!, "The bars differ by panel."), ""].join("\n"));
    const pass = harness(paper);
    assert.equal(pass.status, 0, pass.stdout + pass.stderr);
    assert.match(report(), /\*\*Verdict: PASS\*\*/);
    assert.match(report(), /^- figure transcriptions with model text, each copied once into paper\.md at its own figure: OK$/m);
    assert.match(report(), /^- index\.json's figure objects, each paired with a figure by its number and part: OK$/m);
    assert.match(report(), /^- leftover hidden html: 0 \[\]$/m);
    const good = readFileSync(join(paper, "out/paper.md"), "utf8");
    const index = readFileSync(join(paper, "out/index.json"), "utf8");
    const transcription = readFileSync(join(paper, "agent/figures/unnumbered1.md"), "utf8");
    assert.equal(good.split(OPEN).length - 1, 3);

    // a marker line in overview.md: section 6 fails it, and its copy in paper.md is a comment like any other
    writeFileSync(join(paper, "agent/overview.md"), `**Paper in one paragraph.** Bars.\n\n${line(TYPE!, "Bars")}\n`);
    assert.notEqual(harness(paper).status, 0);
    assert.match(report(), /^- leftover hidden html: 2 \['comment'\]$/m);
    assert.match(report(), /^- figure transcriptions with model text, each copied once into paper\.md at its own figure: OK$/m);
    assert.match(report(), /- FAIL; HTML a viewer hides in agent files .*`agent\/overview\.md` \(comment\)/);
    rmSync(join(paper, "agent/overview.md"));

    // a transcription line whose text opens a declaration is no model text line: its markers are comments in both files,
    // and the declaration runs to the next marker's >
    writeFileSync(join(paper, "agent/figures/unnumbered1.md"),
      transcription.replace(line(READ!, "score"), line(READ!, "visible <!DOCTYPE hidden words")));
    assert.notEqual(harness(paper).status, 0);
    assert.match(report(), /- FAIL; HTML a viewer hides in agent files .*`agent\/figures\/unnumbered1\.md` \(comment, declaration\)/);
    assert.match(report(), /^- leftover hidden html: 3 \['comment', 'declaration'\]$/m);
    // a declaration opened before a model text line ends at its marker's >, in the file and in its copy
    writeFileSync(join(paper, "agent/figures/unnumbered1.md"),
      transcription.replace(line(READ!, "score"), "Some text <!DOCTYPE hidden\n" + line(READ!, "score")));
    assert.notEqual(harness(paper).status, 0);
    assert.match(report(), /- FAIL; HTML a viewer hides in agent files .*`agent\/figures\/unnumbered1\.md` \(declaration\)/);
    assert.match(report(), /^- leftover hidden html: 1 \['declaration'\]$/m);
    writeFileSync(join(paper, "agent/figures/unnumbered1.md"), transcription);
    const back = harness(paper);
    assert.equal(back.status, 0, back.stdout + back.stderr);
    assert.equal(readFileSync(join(paper, "out/paper.md"), "utf8"), good);

    // paper.md and index.json as validate.py reads them, changed after the run
    const copy = transcription.trim();
    const failsWith = (md: string, hidden: RegExp, blocks = "OK") => {
      writeFileSync(join(paper, "out/paper.md"), md);
      assert.notEqual(validate().status, 0);
      assert.match(report(), hidden);
      assert.ok(report().includes(`- figure transcriptions with model text, each copied once into paper.md at its own figure: ${blocks}\n`), blocks);
    };
    // a second copy: neither copy's markers stand, three lines in each, two markers a line
    failsWith(good + "\n" + copy + "\n", /^- leftover hidden html: 12 \['comment'\]$/m, "FAIL (unnumbered1: in paper.md more than once)");
    // a comment opener left unclosed, which a viewer would end at a marker's -->: before the copy, after the title, and
    // in the line that names the figure's image
    failsWith(good.replace(copy, "<!--\n\n" + copy), /^- leftover hidden html: 1 \['comment'\]$/m);
    failsWith(good.replace(/^(# .*)$/m, "$1\n\n<!--"), /^- leftover hidden html: 1 \['comment'\]$/m);
    failsWith(good.replace(/^(\*Image: `figures\/unnumbered1\.png`.*)$/m, "$1 Caption tail <!-- hidden inline"),
      /^- leftover hidden html: 1 \['comment'\]$/m);
    // a comment between backticks paragraphs apart, which a viewer shows as nothing
    failsWith(good + "\nIntro ```\n\n<!-- hidden -->\n\nmore ```\n", /^- leftover hidden html: 1 \['comment'\]$/m);

    // index.json: a figure object views.py never writes (no number), from the figure's heading to the end of paper.md
    writeFileSync(join(paper, "out/paper.md"), good);
    const clean = validate();
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.match(report(), /\*\*Verdict: PASS\*\*/);
    const idx = JSON.parse(index);
    const start = good.indexOf("**Figure (unnumbered).**");
    idx.objects.push({ kind: "figure", number: null, section: null, part: "./parts/unnumbered1.md", sidecars: [],
      line_start: good.slice(0, start).split("\n").length, line_end: good.split("\n").length, tokens: 1,
      byte_start: Buffer.byteLength(good.slice(0, start)), byte_end: Buffer.byteLength(good) });
    writeFileSync(join(paper, "out/index.json"), JSON.stringify(idx));
    assert.notEqual(validate().status, 0);
    assert.match(report(), /^- index\.json's figure objects, each paired with a figure by its number and part: FAIL \(a figure object that pairs with no figure: 1; an object whose part is not parts\/<name>\.md: 1\)$/m);
    // the failure is its own, whatever else (section 3b's ranges) fails with it
    assert.match(report(), /^\*\*Verdict: FAIL\*\* \(failures: (?:[^)\n]*, )?index\.json figure objects(?:, [^)\n]*)?\)$/m);

    // two figures at one place, as the manifest and paper.md give them: two numbered 1, or two unnumbered figures
    // named on one image line, each with the same transcription. validate.py writes its report and names both
    writeFileSync(join(paper, "out/index.json"), index);
    const manifest = readFileSync(join(paper, "work/manifest.json"), "utf8");
    const man = JSON.parse(manifest);
    const u1 = man.figures.find((f: { id: string }) => f.id === "unnumbered1");
    const twoAtOnePlace = (figures: object[], md: string, second: string, blocks: string) => {
      writeFileSync(join(paper, "work/manifest.json"), JSON.stringify({ ...man, figures }));
      writeFileSync(join(paper, "out/paper.md"), md);
      writeFileSync(join(paper, `agent/figures/${second}.md`), transcription);
      rmSync(join(paper, "out/validation_report.md"));
      const r = validate();
      assert.notEqual(r.status, 0);
      assert.ok(!/Traceback/.test(r.stderr), r.stderr);
      assert.match(report(), /^\*\*Verdict: FAIL\*\* \(failures: (?:[^)\n]*, )?model text blocks(?:, [^)\n]*)?\)$/m);
      assert.ok(report().includes(`- figure transcriptions with model text, each copied once into paper.md at its own figure: FAIL (${blocks})\n`), report());
      rmSync(join(paper, `agent/figures/${second}.md`));
    };
    twoAtOnePlace([...man.figures, { ...u1, id: "unnumbered2" }],
      good.replace("`figures/unnumbered1.png`", "`figures/unnumbered1.png` `figures/unnumbered2.png`"), "unnumbered2",
      "unnumbered1: at a place another figure has too; unnumbered2: at a place another figure has too");
    twoAtOnePlace([...man.figures.map((f: { id: string }) => (f.id === "unnumbered1" ? { ...f, number: "1" } : f)), { ...u1, id: "fig2", number: "1" }],
      good.replace("**Figure (unnumbered).**", "**Figure 1.**"), "fig2",
      "fig2: at a place another figure has too; unnumbered1: at a place another figure has too");
    writeFileSync(join(paper, "work/manifest.json"), manifest);
    writeFileSync(join(paper, "out/paper.md"), good);
    const restored = validate();
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
