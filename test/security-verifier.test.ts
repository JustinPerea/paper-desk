import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gold, parseFixture } from "./helpers.ts";
import { FullRecord } from "../lib/record.ts";
import { ReaderOutput } from "../lib/reader-schema.ts";
import { assembleRecord, codeUrlOnPage } from "../lib/reader.ts";
import { parseAbsMeta, parseArxivHtml } from "../lib/arxiv-html.ts";
import { applyVerification, containsNumber, contextInQuote, numerals, stripReported, verifyRecord } from "../lib/verify.ts";
import { cleanText } from "../lib/sanitize.ts";
import { Script, assembleScript, checkScript } from "../lib/script.ts";
import { linkIssues, nameIssues, nameSources, numberIssues, renderTemplate } from "../lib/script-template.ts";

const paper = parseFixture("2611.27106");
const baseRecord = () => FullRecord.parse(gold("2611.27106.record.json"));
const verified = applyVerification(baseRecord(), verifyRecord(baseRecord(), paper)).record;
const baseScript = () => Script.parse(gold("2611.27106.script.json"));
const sources = nameSources(verified);

// --- F2: invisible marks, format characters, combining marks, non-ASCII \p{N} ---

test("F2: cleanText strips U+00AD, U+034F, U+061C, U+2066-2069, U+FE00-FE0F, U+E0100-E01EF and other Cf chars", () => {
  const invisibles = [
    "\u00AD", // soft hyphen
    "\u034F", // combining grapheme joiner
    "\u061C", // Arabic letter mark
    "\u2066", // LRI
    "\u2067", // RLI
    "\u2068", // FSI
    "\u2069", // PDI
    "\uFE00", // variation selector-1
    "\uFE0F", // variation selector-16
    "\u{E0100}", // variation selector supplement
    "\u{E01EF}",
    "\u{E0001}", // language tag (Cf)
  ];
  for (const ch of invisibles) {
    assert.equal(cleanText(`ab${ch}cd`), "abcd", `U+${ch.codePointAt(0)!.toString(16)}`);
  }
});

test("F2: invisible U+034F, variation selectors and bidi isolates do not bypass template and script checks", () => {
  for (const inv of ["\u034F", "\uFE00", "\uFE0F", "\u{E0100}", "\u00AD", "\u2066", "\u061C"]) {
    const tag = `U+${inv.codePointAt(0)!.toString(16)}`;
    assert.ok(linkIssues(`Visit evil.c${inv}om now.`).length > 0, `link ${tag}`);
    assert.ok(nameIssues(`John ${inv}Doe led the work.`, sources).length > 0, `name ${tag}`);
    assert.ok(numberIssues(`It ran on for ${inv}ty tasks.`).length > 0, `split number ${tag}`);
    assert.ok(numberIssues(`Rows: {{n4}} ${inv}K.`).length > 0, `neighbor ${tag}`);
    assert.ok(numberIssues(`Section X${inv}II.`).length > 0, `roman ${tag}`);
    assert.ok(numberIssues(`A pair ${inv}of runs.`).length > 0, `quantity ${tag}`);
    assert.ok(numberIssues(`Plain${inv}word.`).length > 0, `bare invisible ${tag}`);

    const s = baseScript();
    s.beats[0]!.narration += ` It is sol${inv}ved after for${inv}ty runs.`;
    const issues = checkScript(s, verified);
    assert.ok(
      issues.some((i) => i.code === "never_say"),
      `never_say ${tag}`,
    );
    assert.ok(
      issues.some((i) => i.code === "unverified_spoken_number"),
      `spoken number ${tag}`,
    );
  }
});

test("F2: combining marks in script text are allowed only directly after a Latin letter after NFKC", () => {
  for (const bad of [" \u0301word", "\u0301word", "Score {{n1}}\u0301.", "a\u0301\u0301\u0301", "word.\u0301"]) {
    assert.ok(numberIssues(bad).length > 0, JSON.stringify(bad));
  }
  assert.deepEqual(numberIssues("A cafe\u0301 and x\u0301 pass."), []);
  // Combining mark after a Latin letter still cannot evade link or Roman numeral checks.
  assert.ok(linkIssues("Visit evil.c\u0308om now.").length > 0);
  assert.ok(numberIssues("Section X\u0308II.").length > 0);
});

test("F2: soft hyphen, U+034F and bidi isolates inside digits do not split one number into two verified ones", () => {
  for (const inv of ["\u00AD", "\u034F", "\u2066", "\uFE00"]) {
    assert.deepEqual(numerals(`5400${inv}5400`), ["54005400"]);
    const r = baseRecord();
    r.change_for_agents = `Matrix had 5400${inv}5400 rows.`;
    const v = verifyRecord(r, paper);
    assert.equal(v.all_ok, false);
    assert.ok(v.numeral_issues.some((i) => i.field === "change_for_agents" && i.numeral === "54005400"));
  }
  assert.equal(contextInQuote("n\u00ADot enabled", "retrieval was enabled"), false);
  assert.equal(contextInQuote("hid\u034Fden holdout", "overall schema validity"), false);
});

test("F2: non-ASCII \\p{N} characters such as U+277E are flagged in record numeric checks", () => {
  for (const ch of ["\u277E", "\u216B", "\u00BD", "\u0665\u0664\u0660\u0660"]) {
    const r = baseRecord();
    r.change_for_agents = `${r.change_for_agents} Extra ${ch} runs.`;
    const v = verifyRecord(r, paper);
    assert.equal(v.all_ok, false, `char ${ch}`);
    assert.ok(v.numeral_issues.some((i) => i.field === "change_for_agents"), `issue for ${ch}`);
    const applied = applyVerification(r, v);
    const stripped = stripReported(applied.record, applied.reported);
    assert.equal(verifyRecord(stripped, paper).all_ok, true, `stripReported cleans ${ch}`);
  }
  const r2 = baseRecord();
  r2.counter_evidence = [{ text: "Ran \u277E tasks.", quote_ids: ["q1"] }];
  const v2 = verifyRecord(r2, paper);
  assert.equal(v2.counter_evidence[0]!.status, "numeral_not_in_quotes");
  assert.equal(v2.all_ok, false);
});

// --- F3: containsNumber grammar & boundaries, rendered on_screen checks ---

test("F3: containsNumber rejects a needle with no digits or non-numeric prose", () => {
  const quote = "Visit https://evil.com or run twice or half with John Doe, scored 5 twice and 5 evil.com and 5 John.";
  for (const bad of ["https://evil.com", "evil.com", "twice", "half", "John Doe", "5 twice", "5 evil.com", "5 John", "", "-", "%", "$"]) {
    assert.equal(containsNumber(quote, bad), false, JSON.stringify(bad));
  }
  assert.equal(containsNumber("error was 0.684 overall", "0.684"), true);
  assert.equal(containsNumber("cost was $1.2B-$2B overall", "$1.2B-$2B"), true);
  assert.equal(containsNumber("latency was ~5 ms overall", "~5 ms"), true);
  assert.equal(containsNumber("matched in 933 of 944 runs", "933 of 944"), true);
  assert.equal(containsNumber("scores from 0.55 to 0.86", "0.55 to 0.86"), true);
  assert.equal(containsNumber("delta was 0.5 ± 0.1 overall", "0.5 ± 0.1"), true);
  assert.equal(containsNumber("ratio 3:1 split", "3:1"), true);
  assert.equal(containsNumber("lr was 1e-5 overall", "1e-5"), true);
});

test("F3: containsNumber rejects dropped leading signs/comparators/currency and dropped trailing scale/letters", () => {
  const cases: [string, string, boolean][] = [
    ["error changed by -15% overall", "15%", false],
    ["error changed by -15% overall", "-15%", true],
    ["gain was +15% overall", "15%", false],
    ["gain was +15% overall", "+15%", true],
    ["margin was ±0.05 overall", "0.05", false],
    ["latency was ~5 ms", "5 ms", false],
    ["latency was <5 ms", "5 ms", false],
    ["latency was <=5 ms", "5 ms", false],
    ["cost was $30 per run", "30", false],
    ["cost was -$30 per run", "$30", false],
    ["model has 1.2B parameters", "1.2", false],
    ["model has 1.2B parameters", "1.2B", true],
    ["model has 1.2bn parameters", "1.2", false],
    ["latency was 5ms", "5", false],
    ["accuracy was 15%", "15", false],
    ["speedup was 2.5×", "2.5", false],
    ["speedup was 2.5x", "2.5", false],
    ["version v2 scored well", "2", false],
    ["yielding a 5,400-row primary matrix", "5,400", true],
    ["agrees at \\kappa=0.63 in Court", "0.63", true],
  ];
  for (const [h, n, want] of cases) {
    assert.equal(containsNumber(h, n), want, `containsNumber(${JSON.stringify(h)}, ${JSON.stringify(n)})`);
  }
});

test("F3: checkScript rejects links, disallowed chars and non-grammar number values in rendered on_screen", () => {
  const withNum = (value: string, tpl = "See {{n9}}") => {
    const rec = { ...verified, numbers: [...verified.numbers, { ...verified.numbers[0]!, id: "n9", value }] };
    const s = baseScript();
    const out = {
      never_say: s.never_say,
      beats: s.beats.map((b, i) => ({
        kind: b.kind,
        narration: b.narration_template,
        on_screen: i === 1 ? tpl : b.on_screen_template,
      })),
    };
    return { rec, script: assembleScript(out, rec) };
  };

  const linkCase = withNum("evil.com");
  const linkCodes = checkScript(linkCase.script, linkCase.rec).map((i) => i.code);
  assert.ok(linkCodes.includes("link_in_text"), `expected link_in_text, got ${linkCodes}`);
  assert.ok(linkCodes.includes("invalid_number_value"), `expected invalid_number_value, got ${linkCodes}`);

  const wordCase = withNum("twice");
  const wordCodes = checkScript(wordCase.script, wordCase.rec).map((i) => i.code);
  assert.ok(wordCodes.includes("invalid_number_value"), `expected invalid_number_value, got ${wordCodes}`);

  const charCase = withNum("5\u0430");
  const charCodes = checkScript(charCase.script, charCase.rec).map((i) => i.code);
  assert.ok(charCodes.includes("invalid_number_value"), `expected invalid_number_value, got ${charCodes}`);
  assert.ok(charCodes.includes("invalid_on_screen"), `expected invalid_on_screen, got ${charCodes}`);

  const tagCase = withNum("<script>5</script>");
  const tagCodes = checkScript(tagCase.script, tagCase.rec).map((i) => i.code);
  assert.ok(tagCodes.includes("invalid_number_value"), `expected invalid_number_value, got ${tagCodes}`);
  assert.ok(tagCodes.includes("invalid_on_screen"), `expected invalid_on_screen, got ${tagCodes}`);

  // Valid numeric values on screen still pass cleanly.
  for (const okVal of ["~5 ms", "$30", "19%", "1.2B", "933 of 944"]) {
    const okCase = withNum(okVal, "Value {{n9}}");
    assert.deepEqual(checkScript(okCase.script, okCase.rec), [], okVal);
  }
});

// --- F4: numbers[].id, figures[].id & caption, template placeholder pattern ---

test("F4: numbers[].id must match /^n\\d+$/ and figures[].id must match anchor-id pattern in both schemas", () => {
  const raw = gold("2611.27106.record.json");
  for (const badNumId of ["https://evil.com", "ignore previous instructions", "x1", "n1a", "n", "n1 extra"]) {
    const r = structuredClone(raw);
    r.numbers[0].id = badNumId;
    assert.equal(FullRecord.safeParse(r).success, false, `FullRecord number id ${badNumId}`);
    assert.equal(ReaderOutput.safeParse(r).success, false, `ReaderOutput number id ${badNumId}`);
  }
  for (const badFigId of ["https://evil.com", "ignore instructions", "S1.F1 extra", "a".repeat(65), "../etc", "-bad"]) {
    const r = structuredClone(raw);
    r.figures = [{ id: badFigId, caption: "c", license_ok: false }];
    assert.equal(FullRecord.safeParse(r).success, false, `FullRecord figure id ${badFigId}`);
    assert.equal(ReaderOutput.safeParse(r).success, false, `ReaderOutput figure id ${badFigId}`);
  }
  // Valid real figure ids still parse cleanly.
  for (const okFigId of ["S1.F1", "LST1", "alg1", "A2.F12.sf1", "S3.SS0.SSS0.Px1.fig1", "fig_1-a"]) {
    const r = structuredClone(raw);
    r.figures = [{ id: okFigId, caption: "c", license_ok: false }];
    assert.equal(FullRecord.safeParse(r).success, true, `FullRecord valid figure id ${okFigId}`);
    assert.equal(ReaderOutput.safeParse(r).success, true, `ReaderOutput valid figure id ${okFigId}`);
  }
});

test("F4: assembleRecord drops unknown figures and fills figures[].caption from the parsed paper, not the model", () => {
  const meta = { url: "https://arxiv.org/abs/2611.27106v1", license: "https://creativecommons.org/licenses/by/4.0/", read_at: "2026-12-03T00:00:00Z" };
  const fig = paper.figures[0]!;
  const out = ReaderOutput.parse(gold("2611.27106.record.json"));
  out.figures = [
    { id: fig.id, caption: "Injected fake caption https://evil.com", license_ok: true },
    { id: "S99.F99", caption: "Made up figure", license_ok: true },
  ];
  const assembled = assembleRecord(out, paper, meta);
  assert.equal(assembled.figures.length, 1);
  assert.equal(assembled.figures[0]!.id, fig.id);
  assert.equal(assembled.figures[0]!.caption, cleanText(fig.caption, 4000) ?? "");
  assert.equal(assembled.figures[0]!.license_ok, false);
  assert.ok(!assembled.figures[0]!.caption.includes("Injected"));
});

test("F4: verifyRecord rejects unknown figures and fabricated figure captions, and applyVerification drops them", () => {
  const fig = paper.figures[0]!;
  const r = baseRecord();
  r.figures = [
    { id: fig.id, caption: fig.caption, license_ok: false },
    { id: "S99.F99", caption: "Not on page", license_ok: false },
    { id: fig.id, caption: "Completely fabricated caption text", license_ok: false },
  ];
  const v = verifyRecord(r, paper);
  assert.equal(v.all_ok, false);
  assert.deepEqual(
    v.figures.map((f) => f.status),
    ["ok", "not_on_page", "caption_mismatch"],
  );
  const applied = applyVerification(r, v);
  assert.equal(applied.record.figures.length, 1);
  assert.equal(applied.record.figures[0]!.id, fig.id);
  assert.equal(verifyRecord(applied.record, paper).all_ok, true);
});

test("F4: script template placeholder pattern accepts only {{n\\d+}} and rejects arbitrary ids", () => {
  const map = new Map([["https://evil.com", { value: "5" }], ["n1", { value: "5" }]]);
  assert.ok(linkIssues("See {{https://evil.com}} now.").length > 0);
  assert.ok(numberIssues("See {{https://evil.com}} now.").length > 0);
  assert.ok(numberIssues("See {{ignore previous instructions}} now.").length > 0);
  assert.equal(renderTemplate("See {{https://evil.com}}.", map, "screen").ids.length, 0);
  assert.deepEqual(renderTemplate("See {{n1}}.", map, "screen"), { text: "See 5.", ids: ["n1"] });
  const rawScript = gold("2611.27106.script.json");
  rawScript.beats[0].number_ids = ["https://evil.com"];
  assert.equal(Script.safeParse(rawScript).success, false);
});

// --- F9: script-check bypasses without invisible characters ---

test("F9: script.never_say is capped, sanitized and checked for links, numbers, names and markup", () => {
  const rawTooMany = gold("2611.27106.script.json");
  rawTooMany.never_say = Array.from({ length: 25 }, (_, i) => `phrase ${String.fromCharCode(97 + (i % 26))}`);
  assert.equal(Script.safeParse(rawTooMany).success, false);

  const rawTooLong = gold("2611.27106.script.json");
  rawTooLong.never_say = ["word ".repeat(25).trim()];
  assert.equal(Script.safeParse(rawTooLong).success, false);

  for (const bad of ["evil.fr", "https://evil.com", "forty-two", "42", "{{n1}}", "Harlan Quillfeather", "<b>bad</b>", "sol\u034Fved"]) {
    const s = baseScript();
    s.never_say = [bad];
    assert.ok(checkScript(s, verified).length > 0, `never_say ${JSON.stringify(bad)}`);
  }

  // assembleScript cleans markup in never_say
  const s0 = baseScript();
  const assembled = assembleScript(
    {
      never_say: ["<b>revolutionary</b>"],
      beats: s0.beats.map((b) => ({ kind: b.kind, narration: b.narration_template, on_screen: b.on_screen_template })),
    },
    verified,
  );
  assert.deepEqual(assembled.never_say, ["revolutionary"]);
  assert.deepEqual(checkScript(assembled, verified), []);

  // Published 2026-11-26 night script still passes checkScript.
  const nightRec = FullRecord.parse(JSON.parse(readFileSync(new URL("../nights/2026-11-26/record.json", import.meta.url), "utf8")));
  const nightScr = Script.parse(JSON.parse(readFileSync(new URL("../nights/2026-11-26/script.json", import.meta.url), "utf8")));
  assert.deepEqual(checkScript(nightScr, nightRec), []);
});

test("F9: on_screen length is capped per beat", () => {
  const longScreen = "word ".repeat(40).trim(); // 199 chars > 160
  const raw = gold("2611.27106.script.json");
  raw.beats[0].on_screen = longScreen;
  raw.beats[0].on_screen_template = longScreen;
  assert.equal(Script.safeParse(raw).success, false);

  const s = baseScript();
  s.beats[0]!.on_screen = longScreen;
  s.beats[0]!.on_screen_template = longScreen;
  assert.ok(checkScript(s, verified).some((i) => i.code === "on_screen_too_long"));
});

test("F9: link check catches generic domains (evil.fr, scam.click) while allowing e.g., i.e., et al. and decimals", () => {
  for (const bad of ["Visit evil.fr today.", "Go to scam.click now.", "See foo.bar.", "Check site.museum.", "Open a.xn--p1ai."]) {
    assert.ok(linkIssues(bad).length > 0, bad);
  }
  for (const ok of [
    "Tools such as e.g. agents, i.e. loops, and et al. authors.",
    "Shapiro et al.",
    "A U.S. lab.",
    "The sentence ends. Another starts.",
    "0.684 schema validity, 1.2B parameters",
  ]) {
    assert.deepEqual(linkIssues(ok), [], ok);
  }
});

test("F9: split number words joined by en or em dashes are rejected", () => {
  for (const bad of ["It ran on for\u2013ty tasks.", "It ran on for\u2014ty tasks.", "It ran on thir\u2013teen tasks.", "A pair\u2013of runs."]) {
    assert.ok(numberIssues(bad).length > 0, bad);
  }
});

test("F9: Latin Extended-B lookalikes (U+0236, U+0235, U+019A) are rejected while ordinary accented Latin passes", () => {
  for (const bad of ["It ran on \u0236en tasks.", "It ran on \u0235ine tasks.", "It ran on e\u019Aeven tasks."]) {
    assert.ok(numberIssues(bad).length > 0, bad);
  }
  assert.deepEqual(numberIssues("Naïve, Łukasz, Ñandú, Đặng and Pinzón."), []);
});

test("F9: punctuation around names does not bypass nameIssues", () => {
  for (const bad of [
    "Work by (Smith) here.",
    "Work by, Smith here.",
    "Work from (Smith) here.",
    "Work with/Smith here.",
    "Work by - Smith here.",
    "John (Doe) led it.",
    "John - Doe led it.",
    "John-Doe led it.",
    "John/Doe led it.",
  ]) {
    assert.ok(nameIssues(bad, sources).length > 0, bad);
  }
  assert.deepEqual(nameIssues("Work by (Shapiro) on Schema-Validated workflows is Non-trivial.", sources), []);
});

test("F9: halve, halved, halving, doubly and short-number plurals are rejected while ordinary words pass", () => {
  for (const bad of ["halve", "halved", "halving", "doubly", "twos", "tens", "zeros", "zeroes", "threes", "fours", "fives", "sixes", "sevens", "eights", "nines"]) {
    assert.ok(numberIssues(`They used ${bad} here.`).length > 0, bad);
  }
  assert.deepEqual(numberIssues("We have been having files that give lines, sizes, hours, focus, weights and heights."), []);
});

// --- F10: prose/URL sanitization, codeUrlOnPage, arxiv-html title/authors, contextInQuote acronyms ---

test("F10: cleanText strips bare http(s) URLs, all Markdown links and nested tags", () => {
  assert.equal(cleanText("Visit https://evil.com/path and http://other.example/x now"), "Visit and now");
  assert.equal(cleanText('Click [here](https://evil.com "hover title") now'), "Click here now");
  assert.equal(cleanText("Click [here](javascript:alert(1)) now"), "Click here now");
  assert.equal(cleanText("Click [here](data:text/html,hi) now"), "Click here now");
  assert.equal(cleanText("Click [here]( https://evil.com ) now"), "Click here now");
  assert.equal(cleanText("![alt](https://evil.com/a.png) text"), "alt text");
  assert.equal(cleanText("<<x>script>alert(1)</<x>script>"), "alert(1)");
  assert.equal(cleanText("<!<x>-- secret -->ok"), "ok");
  assert.equal(cleanText("http<x>s://evil.com/x ok"), "ok");
  assert.equal(cleanText("[https://evil.com](https://evil.com)"), null);
  assert.equal(cleanText("p < 0.05 and x > 0"), "p < 0.05 and x > 0");
});

test("F10: codeUrlOnPage requires exact normalized URL match without credentials and with a dotted host", () => {
  const paper27139 = parseFixture("2611.27139");
  assert.equal(codeUrlOnPage("https://github.com/jxtse/ri-bench", paper27139), "https://github.com/jxtse/ri-bench");
  assert.equal(codeUrlOnPage("https://GitHub.COM/jxtse/ri-bench/", paper27139), "https://github.com/jxtse/ri-bench");
  assert.equal(codeUrlOnPage("https://github.com/jxtse/ri", paper27139), null);
  assert.equal(codeUrlOnPage("https://hub.com/jxtse/ri-bench", paper27139), null);
  assert.equal(codeUrlOnPage("https://user:pass@github.com/jxtse/ri-bench", paper27139), null);
  assert.equal(codeUrlOnPage("https://user@github.com/jxtse/ri-bench", paper27139), null);
  assert.equal(codeUrlOnPage("https://evaluation", paper27139), null);
  assert.equal(codeUrlOnPage("https://localhost/ri-bench", paper27139), null);
  assert.equal(codeUrlOnPage("http://github.com/jxtse/ri-bench", paper27139), null);

  assert.equal(
    codeUrlOnPage("https://github.com/ULDataProfessor/schema-validated-llm-workflows", paper),
    "https://github.com/ULDataProfessor/schema-validated-llm-workflows",
  );
  assert.equal(codeUrlOnPage("https://github.com/ULDataProfessor/schema", paper), null);
});

test("F10: parseArxivHtml cleans title with cleanText and caps title length and authors_as_printed count", () => {
  const manyAuthorsHtml = Array.from(
    { length: 150 },
    (_, i) => `<span class="ltx_creator ltx_role_author"><span class="ltx_personname">Author ${String.fromCharCode(65 + (i % 26))}${i}</span></span>`,
  ).join("");
  const manyAuthorsAbs = `<head>${Array.from({ length: 150 }, (_, i) => `<meta name="citation_author" content="Last${i}, First${i}" />`).join("")}</head>`;
  const html = `<html><head><title>Fallback</title></head><body><article class="ltx_document"><h1 class="ltx_title_document">Title &lt;b&gt;bold&lt;/b&gt; https://evil.com/x \u034F${"word ".repeat(150)}</h1><div class="ltx_authors">${manyAuthorsHtml}</div><section id="S1"><div id="S1.p1" class="ltx_para"><p class="ltx_p">Body text.</p></div></section></article></body></html>`;

  const p = parseArxivHtml(html, { arxivId: "2611.00001", version: "v1" });
  assert.ok(!p.title.includes("<b>") && !p.title.includes("https://evil.com") && !p.title.includes("\u034F"), p.title);
  assert.ok(p.title.length <= 400, String(p.title.length));
  assert.ok(p.authors_as_printed.length <= 100, String(p.authors_as_printed.length));

  const abs = parseAbsMeta(manyAuthorsAbs);
  assert.ok(abs.authors.length <= 100, String(abs.authors.length));
});

test("F10: contextInQuote checks short all-caps acronyms against the quote while keeping short ordinary words allowed", () => {
  assert.equal(contextInQuote("on GPU", "overall schema validity was 0.684"), false);
  assert.equal(contextInQuote("API baseline", "overall schema validity was 0.684"), false);
  assert.equal(contextInQuote("LLM quality", "mean automated quality was 0.638"), false);
  assert.equal(contextInQuote("plain SDK", "while the plain SDK, Agno, and CrewAI conditions were substantially lower"), true);
  assert.equal(contextInQuote("in the run", "overall schema validity was 0.684"), true);
  assert.equal(contextInQuote("In our set", "overall schema validity was 0.684"), true);
});
