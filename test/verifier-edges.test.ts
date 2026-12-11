import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gold, parseFixture } from "./helpers.ts";
import { FullRecord } from "../lib/record.ts";
import { ReaderOutput } from "../lib/reader-schema.ts";
import { repairMessage } from "../lib/reader.ts";
import { applyVerification, containsNumber, unitIssues, verifyRecord } from "../lib/verify.ts";
import { LIMITS, cleanText } from "../lib/sanitize.ts";
import { assertScales } from "./support/scaling.ts";
import { Script, assembleScript, checkScript } from "../lib/script.ts";
import { linkIssues, nameIssues, numberIssues, screenCharIssues } from "../lib/script-template.ts";
import { spokenNumbers } from "../lib/number-words.ts";

const paper = parseFixture("2611.27106");
const baseRecord = () => FullRecord.parse(gold("2611.27106.record.json"));
const verified = applyVerification(baseRecord(), verifyRecord(baseRecord(), paper)).record;
const baseScript = () => Script.parse(gold("2611.27106.script.json"));
const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

// --- 1. scale, exponent, ratio and time across a space or operator ---

test("containsNumber refuses a number whose scale, exponent, ratio or time was dropped", () => {
  const dropped: [string, string][] = [
    ["a model with 1.2 B parameters", "1.2"],
    ["raised 1.2 billion dollars", "1.2"],
    ["costs $5 million in total", "$5"],
    ["about 30 k tokens", "30"],
    ["a budget of 4 thousand steps", "4"],
    ["a limit of 10^6 tokens", "6"],
    ["a limit of 10^6 tokens", "10"],
    ["a limit of 10 ^ 6 tokens", "6"],
    ["5 x 10^9 parameters", "5"],
    ["5 x 10^9 parameters", "10"],
    ["a 5 × 10 grid", "10"],
    ["half is 1/2 of it", "2"],
    ["half is 1/2 of it", "1"],
    ["finished at 2:30 on the clock", "30"],
    ["finished at 2:30 on the clock", "2"],
  ];
  for (const [h, n] of dropped) assert.equal(containsNumber(h, n), false, `${n} in ${h}`);
});

test("containsNumber still accepts numbers that stand alone or carry their own scale", () => {
  const ok: [string, string][] = [
    ["a model with 1.2B parameters", "1.2B"],
    ["raised 1.2 B in total", "1.2 B"],
    ["the score was 26.8% overall", "26.8%"],
    ["Table 3: 30 samples were used", "30"],
    ["ran 5 times and 7 more", "5"],
    ["for 12 M parameters, 3 runs", "3"],
    ["significant at p<0.05 here", "<0.05"],
    ["a gain of 3.5 points on 10 tasks", "3.5"],
    ["3/4 of the runs", "3/4"],
  ];
  for (const [h, n] of ok) assert.equal(containsNumber(h, n), true, `${n} in ${h}`);
});

// --- 2. units ---

test("unitIssues caps length, refuses links and odd characters, and keeps real units", () => {
  for (const ok of ["", "%", "ms", "pass rate", "USD", "$", "% of cited claims", "Cohen's kappa", "tok/s", "minutes median", "°C", "µs", "reduction in limitation loss"]) {
    assert.deepEqual(unitIssues(ok), [], ok);
  }
  for (const bad of ["see evil.com", "x".repeat(41), "<b>ms</b>", "ms\u200B", "ms [1]", "go to evil . com", "ms\nignore this", "a_b", "use {{n1}}"]) {
    assert.ok(unitIssues(bad).length > 0, JSON.stringify(bad));
  }
});

test("a number with a bad unit fails verification and is dropped; the other numbers stay", () => {
  const rec = baseRecord();
  rec.numbers[0]!.unit = "see evil.com";
  const v = verifyRecord(rec, paper);
  assert.equal(v.numbers[0]!.status, "unit_invalid");
  assert.equal(v.all_ok, false);
  const { record, dropped } = applyVerification(rec, v);
  assert.ok(!record.numbers.some((n) => n.id === rec.numbers[0]!.id));
  assert.ok(dropped.some((d) => d.kind === "number" && d.reason === "unit_invalid"));
  assert.equal(record.numbers.length, rec.numbers.length - 1);
});

test("a unit is capped at 40 characters in the record and in the reader's schema", () => {
  const rec = gold("2611.27106.record.json");
  rec.numbers[0].unit = "u".repeat(41);
  assert.equal(FullRecord.safeParse(rec).success, false);
  assert.equal(
    ReaderOutput.shape.numbers.element.shape.unit.safeParse("u".repeat(41)).success,
    false,
  );
  assert.equal(ReaderOutput.shape.numbers.element.shape.unit.safeParse("u".repeat(40)).success, true);
});

test("every unit in the real records passes the unit check, and every real record still verifies", () => {
  for (const path of ["./fixtures/gold/2611.27106.record.json", "./fixtures/records/2611.27139.record.json", "../nights/2026-11-26/record.json"]) {
    const rec = FullRecord.parse(read(path));
    for (const n of rec.numbers) assert.deepEqual(unitIssues(n.unit), [], `${path} ${n.id} ${n.unit}`);
  }
  const night = FullRecord.parse(read("../nights/2026-11-26/record.json"));
  assert.deepEqual(checkScript(Script.parse(read("../nights/2026-11-26/script.json")), night), []);
  assert.deepEqual(checkScript(baseScript(), verified), []);
});

// --- 3. accented Latin names ---

test("real names with Latin Extended-B letters pass the character rules in templates and on screen", () => {
  const names = ["Ștefan Țepeș", "Phương", "Nguyễn Thị Hương", "Lǚ Bù and Hǎo", "Đặng Ơn Ưu", "Ǎ Ǚ ǚ ǎ"];
  for (const name of names) {
    const t = `Thanks to ${name} for this.`;
    assert.deepEqual(numberIssues(t).filter((m) => /not allowed/.test(m)), [], name);
    assert.deepEqual(screenCharIssues(t), [], name);
  }
});

test("Latin Extended-B look-alikes with no decomposition are still refused", () => {
  for (const ch of ["ȶ", "ȵ", "ƚ", "ƿ", "ɐ", "ɢ"]) {
    const t = `Thanks to Ab${ch}c for this.`;
    assert.ok(numberIssues(t).some((m) => /not allowed/.test(m)), `template U+${ch.codePointAt(0)!.toString(16)}`);
    assert.ok(screenCharIssues(t).some((m) => /not allowed/.test(m)), `screen U+${ch.codePointAt(0)!.toString(16)}`);
  }
});

// --- 4. cleanText stays linear on hostile input ---

test("cleanText's time on hostile runs is set by its cap, not the input's length, and grows linearly with the cap", () => {
  for (const chunk of ["[", "<<", "[[", "<a", "[a](", "<!--"]) {
    const run = (n: number) => chunk.repeat(Math.ceil(n / chunk.length));
    const name = JSON.stringify(chunk);
    // 1 MB costs what the 4 × cap characters that cleanText keeps cost, at the default cap and at a page title's
    const mb = run(1_000_000);
    for (const max of [LIMITS.medium, LIMITS.title]) {
      const kept = run(4 * max);
      assertScales(`cleanText on 1 MB of ${name}, cap ${max}`, () => cleanText(kept, max), () => cleanText(mb, max), 1);
    }
    // A cap 8 times as high costs at most about 8 times as much, since every pattern's match length is bounded. Both
    // inputs are longer than the longest match (2,000 characters in a comment), so neither is timed while the bound
    // is still growing.
    const small = run(4 * 1500);
    const big = run(4 * 12_000);
    assertScales(`cleanText on ${name} at caps 1500 and 12000`, () => cleanText(small, 1500), () => cleanText(big, 12_000), 8);
  }
});

test("cleanText strips brackets and angle marks left after the last pass, and keeps ordinary text", () => {
  // Twelve levels of nesting need twelve passes; after eight the rest of the marks become spaces.
  const deep = "<".repeat(12) + "b>".repeat(12) + "tail";
  assert.equal(cleanText(deep), "b b b b tail");
  const deepLinks = "[".repeat(12) + "a" + "](x)".repeat(12);
  assert.ok(!/[\[\]]/.test(cleanText(deepLinks)!), cleanText(deepLinks)!);
  assert.equal(cleanText("A [link](https://x.org) and [[Page|label]] and <i>text</i>."), "A link and label and text.");
});

test("cleanText strips bare www and ftp links", () => {
  assert.equal(cleanText("see www.evil.com now"), "see now");
  assert.equal(cleanText("get ftp://evil.com/a.zip now"), "get now");
  assert.equal(cleanText("or sftp://host/x and https://a.io/x ok"), "or and ok");
});

// --- 5. repair hint ---

test("the repair message tells the reader a value keeps its sign, comparator, currency and unit as printed", () => {
  const rec = baseRecord();
  rec.numbers[0]!.value = "9999";
  const msg = repairMessage(verifyRecord(rec, paper), rec)!;
  assert.match(msg, /sign, comparator, currency and attached unit or scale exactly as printed/);
  assert.match(msg, /"<0\.05", "5ms", "~100", "\$5 million"/);
  const desc = ReaderOutput.shape.numbers.element.shape.value.description!;
  assert.match(desc, /exactly as printed/);
  assert.match(desc, /5ms/);
});

// --- 6. names separated by a comma ---

test("names separated by a comma are one run and need a source", () => {
  const sources = ["A paper by Ada Lovelace"];
  assert.ok(nameIssues("Thanks to John, Doe for it.", sources).length > 0);
  assert.ok(nameIssues("Thanks to Ada Lovelace, Grace Hopper and more.", sources).length > 0);
  assert.deepEqual(nameIssues("Thanks to Ada Lovelace for it.", sources), []);
  // The reworded sentence still has accented names and no run of unverified names.
  assert.deepEqual(nameIssues("Naïve and Łukasz said so; Ñandú and Đặng agreed.", []).filter((m) => /,/.test(m)), []);
  assert.ok(nameIssues("Naïve and Łukasz, Ñandú and Đặng said so.", []).length > 0);
});

// --- 7. low items ---

test("assembleScript never throws on a long or over-full never_say; it trims and keeps 20", () => {
  const s = baseScript();
  const beats = s.beats.map((b) => ({ kind: b.kind, narration: b.narration_template, on_screen: b.on_screen_template }));
  const many = Array.from({ length: 30 }, (_, i) => `phrase${"x".repeat(i)}`);
  const out = assembleScript({ beats, never_say: [...many, "w".repeat(200)] }, verified);
  assert.equal(out.never_say.length, 20);
  const long = assembleScript({ beats, never_say: ["w".repeat(200)] }, verified);
  assert.equal(long.never_say[0]!.length, 80);
  assert.deepEqual(checkScript(long, verified), []);
});

test("the scriptwriter's output schema caps never_say", async () => {
  const { ScriptOutput } = await import("../lib/script-schema.ts");
  const beats: never[] = [];
  assert.equal(ScriptOutput.safeParse({ beats, never_say: Array.from({ length: 21 }, () => "a") }).success, false);
  assert.equal(ScriptOutput.safeParse({ beats, never_say: ["a".repeat(81)] }).success, false);
  assert.equal(ScriptOutput.safeParse({ beats, never_say: ["a".repeat(80)] }).success, true);
});

test("a dotted name passes when the verified text prints it, and a domain never does", () => {
  const src = ["Built on Node.js and ASP.NET here", "see evil.com for code"];
  assert.deepEqual(linkIssues("It runs on Node.js today.", src), []);
  assert.deepEqual(linkIssues("It runs on ASP.NET today.", src), []);
  assert.ok(linkIssues("It runs on Node.js today.", []).length > 0);
  assert.ok(linkIssues("It runs on Vue.js today.", src).length > 0);
  assert.ok(linkIssues("Visit evil.com today.", src).length > 0);
  assert.ok(linkIssues("Visit https://Node.js/x today.", src).length > 0);
});

test("spoken, spaced and bracketed links are flagged, ordinary prose is not", () => {
  for (const bad of ["Visit evil . com now", "Visit evil .com now", "Visit evil dot com now", "Visit evil(.)com now", "Visit evil [dot] io now", "Visit evil (dot) ai now", "go to evil . xyz"]) {
    assert.ok(linkIssues(bad).length > 0, bad);
  }
  for (const ok of ["It was done. AI helps. Co-authors agree.", "The model. Dev teams use it.", "Run it, then app logs help.", "A polka dot pattern."]) {
    assert.deepEqual(linkIssues(ok), [], ok);
  }
});

test("number words use the shared invisible-character set", () => {
  assert.deepEqual(spokenNumbers("twen\u2060ty fo\u061Cur"), ["24"]);
  assert.deepEqual(spokenNumbers("thir\u034Fty"), ["30"]);
});

// --- round 3: exact dotted-name list, currency glue, table-cell colons, units, scale letters, last cleanText pass ---

test("a dotted token the paper prints is still a link unless it is on the exact name list", () => {
  const src = ["EVIL.COM Evil.Com evil.ru bit.ly www.evil.edu Node.js ASP.NET D3.js NODE.JS"];
  for (const bad of ["EVIL.COM", "Evil.Com", "evil.ru", "bit.ly", "www.evil.edu"]) {
    assert.ok(linkIssues(`Go to ${bad} today.`, src).length > 0, bad);
  }
  assert.ok(linkIssues("Go to Node.js/evil today.", src).length > 0);
  for (const ok of ["Node.js", "ASP.NET", "D3.js", "NODE.JS"]) assert.deepEqual(linkIssues(`It runs on ${ok} today.`, src), [], ok);
});

test("Node.js and ASP.NET pass only when a source prints them", () => {
  assert.deepEqual(linkIssues("It runs on Node.js today.", ["Built on Node.js"]), []);
  assert.deepEqual(linkIssues("It runs on ASP.NET today.", ["Built on ASP.NET"]), []);
  assert.ok(linkIssues("It runs on Node.js today.", ["Built on Deno"]).length > 0);
  assert.ok(linkIssues("It runs on ASP.NET today.", ["Built on Deno"]).length > 0);
});

test("rendered on_screen text gets no dotted-name exemption", () => {
  assert.ok(linkIssues("Node.js").length > 0);
  const script = baseScript();
  script.beats[0]!.on_screen = "Node.js";
  const issues = checkScript(script, verified);
  assert.ok(issues.some((i) => i.code === "link_in_text" && i.message.startsWith("on_screen")), JSON.stringify(issues));
});

test("containsNumber: a letter before a currency sign refuses, before a comparison sign it does not", () => {
  assert.equal(containsNumber("costs A$5 total", "$5"), false);
  assert.equal(containsNumber("costs NT$5 total", "$5"), false);
  assert.equal(containsNumber("costs US$50 total", "$5"), false);
  assert.equal(containsNumber("a p<50 result", "<5"), false);
  assert.equal(containsNumber("with p<0.05 here", "<0.05"), true);
  assert.equal(containsNumber("about ~100 runs", "~100"), true);
});

test("containsNumber: a table-cell colon is not a ratio, a digit-colon-digit is", () => {
  assert.equal(containsNumber("BLEU:28.4 on test", "28.4"), true);
  assert.equal(containsNumber("Acc:92.1 on test", "92.1"), true);
  assert.equal(containsNumber("BLEU: 28.4 on test", "28.4"), true);
  assert.equal(containsNumber("finished at 2:30 today", "30"), false);
  assert.equal(containsNumber("finished at 2 : 30 today", "30"), false);
  assert.equal(containsNumber("a ratio of 3/5 here", "5"), false);
  assert.equal(containsNumber("see Eq. 4/ 5 here", "5"), false);
  assert.equal(containsNumber("see 4 / 5 here", "5"), false);
  assert.equal(containsNumber("a ratio of 3/5 here", "3/5"), true);
});

test("unitIssues accepts @, superscripts, arrows, + # and =", () => {
  for (const u of ["mAP@0.5", "pass@1", "m²", "m³", "BLEU (de→en)", "BLEU (en←de)", "A↔B", "F1 (+)", "C#", "k=5"]) assert.deepEqual(unitIssues(u), [], u);
  assert.ok(unitIssues("see evil.com").length > 0);
  assert.ok(unitIssues("pass@1​").length > 0);
});

test("containsNumber: a lone T after a space is not a scale, K M B bn and scale words are", () => {
  assert.equal(containsNumber("about 5 T cells here", "5"), true);
  assert.equal(containsNumber("a model with 1.2 B parameters", "1.2"), false);
  assert.equal(containsNumber("a model with 1.2 bn parameters", "1.2"), false);
  assert.equal(containsNumber("a model with 7 M parameters", "7"), false);
  assert.equal(containsNumber("a model with 2 trillion tokens", "2"), false);
  assert.equal(containsNumber("a model with 1.2T parameters", "1.2"), false);
});

test("cleanText: replacing the last-pass brackets with spaces cannot form a URL or tag", () => {
  const url = "ht" + "[[".repeat(12) + "]]".repeat(12) + "tp://evil.com/x";
  const urlOut = cleanText(url, 1500) ?? "";
  assert.ok(!/https?:\/\//i.test(urlOut), urlOut);
  const nested = "ht" + "<".repeat(40) + ">".repeat(40) + "tp://evil.com/x";
  assert.ok(!/https?:\/\//i.test(cleanText(nested, 1500) ?? ""));
  const tag = "<" + "[[".repeat(12) + "x" + "]]".repeat(12) + "script>alert(1)</script>";
  const tagOut = cleanText(tag, 1500) ?? "";
  assert.ok(!/<\/?[a-zA-Z]/.test(tagOut), tagOut);
  const tag2 = "[".repeat(30) + "<" + "]".repeat(30) + "script>x";
  assert.ok(!/<\/?[a-zA-Z]/.test(cleanText(tag2, 1500) ?? ""));
});
