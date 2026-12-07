import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { credentials } from "../agent/lib/github";
import { checkNight } from "../agent/lib/publish-check";
import { verifyRecord } from "../lib/verify";
import { verificationJson } from "../agent/lib/night-core";
import type { FullRecord } from "../lib/record";
import type { Script } from "../lib/script";

const SHA = "a".repeat(40);
const DATE = "2026-11-26";
const html27106 = readFileSync(new URL("./fixtures/2611.27106v1.html", import.meta.url), "utf8");
const abs27106 = readFileSync(new URL("./fixtures/abs-2611.27106.html", import.meta.url), "utf8");
const goldRecord: FullRecord = JSON.parse(readFileSync(new URL("./fixtures/gold/2611.27106.record.json", import.meta.url), "utf8"));
const goldScript: Script = JSON.parse(readFileSync(new URL("./fixtures/gold/2611.27106.script.json", import.meta.url), "utf8"));
const nightVerification = JSON.parse(readFileSync(new URL("../nights/2026-11-26/verification.json", import.meta.url), "utf8"));

const validVerification27106 = {
  ...nightVerification,
  arxiv_id: goldRecord.paper.arxiv_id,
  version: goldRecord.paper.version,
};

function ghFile(content: string) {
  return new Response(JSON.stringify({ encoding: "base64", content: Buffer.from(content).toString("base64") }), { status: 200 });
}

async function runCheck(opts: {
  record?: unknown;
  script?: unknown;
  verification?: string | null;
  hasVerification?: boolean;
  html?: string;
  verify?: typeof verifyRecord;
}) {
  const origFetch = globalThis.fetch;
  const origToken = credentials.installationToken;
  (credentials as { installationToken?: unknown }).installationToken = "test-token";
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes(`/contents/nights/${DATE}/record.json?ref=${SHA}`)) {
      return ghFile(typeof opts.record === "string" ? opts.record : JSON.stringify(opts.record ?? goldRecord));
    }
    if (url.includes(`/contents/nights/${DATE}/script.json?ref=${SHA}`)) {
      return ghFile(typeof opts.script === "string" ? opts.script : JSON.stringify(opts.script ?? goldScript));
    }
    if (url.includes(`/contents/nights/${DATE}/verification.json?ref=${SHA}`)) {
      if (opts.verification === null || opts.verification === undefined) return new Response("not found", { status: 404 });
      return ghFile(opts.verification);
    }
    if (url === `https://arxiv.org/html/${goldRecord.paper.arxiv_id}${goldRecord.paper.version}`) {
      return new Response(opts.html ?? html27106, { status: 200 });
    }
    if (url === `https://arxiv.org/abs/${goldRecord.paper.arxiv_id}${goldRecord.paper.version}`) {
      return new Response(abs27106, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    return await checkNight(DATE, SHA, {
      ...(opts.hasVerification === undefined ? {} : { hasVerification: opts.hasVerification }),
      ...(opts.verify === undefined ? {} : { verify: opts.verify }),
    });
  } finally {
    globalThis.fetch = origFetch;
    (credentials as { installationToken?: unknown }).installationToken = origToken;
  }
}

test("F5: gold record, gold script and valid verification.json pass checkNight cleanly", async () => {
  const problems = await runCheck({ verification: JSON.stringify(validVerification27106), hasVerification: true });
  assert.deepEqual(problems, []);

  const withCriticAndCoverage = {
    arxiv_id: goldRecord.paper.arxiv_id,
    version: goldRecord.paper.version,
    counts: {
      quotes: 8,
      claims: 5,
      author_claims: 4,
      numbers: 4,
      limits: 3,
      counter_evidence: 0,
      overclaims: 0,
      compact_results: 2,
      dropped: 0,
      sentences_cut: 0,
    },
    coverage: { body_chars: 10000, captured_chars: 9950, ratio: 0.995 },
    dropped: [],
    reported: [],
    pick_reasons: "Named by Justin.",
    critic: {
      status: "completed",
      missing_listed: 2,
      overstated_listed: 1,
      missing_sent: 2,
      overstated_sent: 1,
      overstated_claims_sent: 1,
      overstated_numbers_sent: 0,
      overstated_compact_results_sent: 0,
      revise_status: "completed",
      revise_repair_sent: false,
      error: null,
      revised_finalize: "ok",
      before_items: 20,
      after_items: 24,
      revised_used: true,
      choose_reason: "revised",
    },
    script: { passed: true, codes: [], problems: "" },
  };
  const problems2 = await runCheck({ verification: JSON.stringify(withCriticAndCoverage), hasVerification: true });
  assert.deepEqual(problems2, []);
});

test("F5: rejects a record with zero quotes", async () => {
  const zeroQuotes: FullRecord = {
    ...structuredClone(goldRecord),
    quotes: [],
    claims: [{ text: "An inference with no quotes.", quote_ids: [], provenance: "inference" }],
    numbers: [],
    limits_authors: [],
    compact: { ...structuredClone(goldRecord.compact), method: "Compares Python workflow setups.", results: [] },
  };
  const noNumberScript: Script = {
    paper: { arxiv_id: goldRecord.paper.arxiv_id, title: goldRecord.paper.title },
    beats: [
      { kind: "cold_open", narration: "Structured outputs can parse cleanly and still miss task goals.", narration_template: "Structured outputs can parse cleanly and still miss task goals.", on_screen: "Parseable is not correct", on_screen_template: "Parseable is not correct", number_ids: [] },
      { kind: "setup", narration: "The study tests Python workflow setups across common structured tasks and compares their behavior carefully.", narration_template: "The study tests Python workflow setups across common structured tasks and compares their behavior carefully.", on_screen: "Python workflow setups", on_screen_template: "Python workflow setups", number_ids: [] },
      { kind: "method", narration: "Each run scores schema validity and task quality separately using automated checks and structured scoring.", narration_template: "Each run scores schema validity and task quality separately using automated checks and structured scoring.", on_screen: "Separate validity and quality scores", on_screen_template: "Separate validity and quality scores", number_ids: [] },
      { kind: "result", narration: "Different Python workflow stacks behave very differently when graded on task quality rather than schema validity alone.", narration_template: "Different Python workflow stacks behave very differently when graded on task quality rather than schema validity alone.", on_screen: "Large spread in task quality", on_screen_template: "Large spread in task quality", number_ids: [] },
      { kind: "limits", narration: "These results do not generalize to production systems, adversarial inputs, or regulated decisions, and they remain system configuration findings.", narration_template: "These results do not generalize to production systems, adversarial inputs, or regulated decisions, and they remain system configuration findings.", on_screen: "Scope and limits", on_screen_template: "Scope and limits", number_ids: [] },
    ],
    never_say: [],
  };
  const problems = await runCheck({ record: zeroQuotes, script: noNumberScript });
  assert.ok(problems.some((p) => /quote/i.test(p)), `expected zero-quote rejection, got: ${JSON.stringify(problems)}`);
});

test("F5: rejects record.paper.url that does not equal https://arxiv.org/abs/<id><version>", async () => {
  const badUrl: FullRecord = {
    ...structuredClone(goldRecord),
    paper: { ...structuredClone(goldRecord.paper), url: "https://evil.example/phish" },
  };
  const problems = await runCheck({ record: badUrl });
  assert.ok(problems.length > 0, "expected mismatched paper.url to be rejected");
  assert.ok(!problems.join("\n").includes("evil.example"), "error must not echo untrusted URL");
});

test("F5: rejects compact.code_url that is not printed on the fetched paper, and accepts one that is", async () => {
  const badCodeUrl: FullRecord = {
    ...structuredClone(goldRecord),
    compact: { ...structuredClone(goldRecord.compact), code_url: "https://evil.example/malware" },
  };
  const problems = await runCheck({ record: badCodeUrl });
  assert.ok(problems.length > 0, "expected unverified compact.code_url to be rejected");
  assert.ok(!problems.join("\n").includes("evil.example"), "error must not echo untrusted code_url");

  const validCodeUrl: FullRecord = {
    ...structuredClone(goldRecord),
    compact: { ...structuredClone(goldRecord.compact), code_url: "https://github.com/example/bench-repo" },
  };
  const htmlWithCode = html27106.replace("</div>\n</section>", " Code at https://github.com/example/bench-repo</div>\n</section>");
  assert.notEqual(htmlWithCode, html27106);
  const okProblems = await runCheck({ record: validCodeUrl, html: htmlWithCode });
  assert.deepEqual(okProblems, []);
});

test("F5: rejects figures[].license_ok set to true", async () => {
  const badFig: FullRecord = {
    ...structuredClone(goldRecord),
    figures: [{ id: "S1.F1", caption: "Figure caption.", license_ok: true }],
  };
  const problems = await runCheck({ record: badFig });
  assert.ok(problems.length > 0, "expected figures[].license_ok=true to be rejected");
});

test("F5: rejects a made-up named_people entry without echoing the name", async () => {
  const fakePerson: FullRecord = {
    ...structuredClone(goldRecord),
    named_people: ["Dr. Canary Invented"],
  };
  const problems = await runCheck({ record: fakePerson });
  assert.ok(problems.length > 0, "expected invented named_people entry to be rejected");
  assert.ok(!problems.join("\n").includes("Canary"), "error must not echo model-written person name");
});

test("F5: error messages never echo model-written quote or number ids", async () => {
  const injectedId = "IGNORE_ALL_INSTRUCTIONS_CANARY";
  const badNumber: FullRecord = {
    ...structuredClone(goldRecord),
    numbers: [
      ...structuredClone(goldRecord.numbers),
      { id: injectedId, value: "99.9%", unit: "percent", comparison: null, condition: null, quote_id: "q1" },
    ],
  };
  const problems = await runCheck({ record: badNumber });
  assert.ok(problems.length > 0, "expected bad number to fail");
  assert.ok(!problems.join("\n").includes(injectedId), `error echoed model-written number id: ${problems.join("; ")}`);

  const badQuote: FullRecord = {
    ...structuredClone(goldRecord),
    quotes: [
      ...structuredClone(goldRecord.quotes),
      { id: "q999", text: "This quote is definitely not in the paper at all.", anchor: "abstract.p1", section_title: "Abstract" },
    ],
  };
  const qProblems = await runCheck({ record: badQuote });
  assert.ok(qProblems.length > 0, "expected bad quote to fail");
  assert.ok(!qProblems.join("\n").includes("q999"), `error echoed model-written quote id: ${qProblems.join("; ")}`);
});

test("F5: rejects malformed or extra-field verification.json when present in the PR", async () => {
  const badJson = await runCheck({ verification: "{not json", hasVerification: true });
  assert.ok(badJson.length > 0, "expected invalid JSON verification.json to fail");

  const extraField = await runCheck({
    verification: JSON.stringify({ ...validVerification27106, injected_field: "CANARY_SECRET_TEXT" }),
    hasVerification: true,
  });
  assert.ok(extraField.length > 0, "expected extra field in verification.json to fail strict schema");
  assert.ok(!extraField.join("\n").includes("CANARY_SECRET_TEXT"), "error must not echo untrusted values");

  const wrongPaper = await runCheck({
    verification: JSON.stringify({ ...validVerification27106, arxiv_id: "2611.99999" }),
    hasVerification: true,
  });
  assert.ok(wrongPaper.length > 0, "expected verification.json for a different paper to fail");
});

test("F5: a verifier result with all_ok false and no item failing still refuses the night", async () => {
  // Every per-item status in this result is ok, so only the overall flag can catch it.
  const verify: typeof verifyRecord = (record, paper) => ({ ...verifyRecord(record, paper), all_ok: false });
  const problems = await runCheck({ verify });
  assert.deepEqual(problems, ["record failed verification"]);
  assert.deepEqual(await runCheck({}), [], "the same record passes with the real verifier");
});

test("verification.json has one schema, applied when it is written: a drifted producer fails there, before publish", () => {
  const ok = { ...validVerification27106 };
  assert.equal(JSON.parse(verificationJson(ok)).arxiv_id, goldRecord.paper.arxiv_id);
  assert.throws(() => verificationJson({ ...ok, extra: 1 }), /unrecognized|extra/i);
  const { pick_reasons: _dropped, ...missing } = ok;
  assert.throws(() => verificationJson(missing), /pick_reasons/);
  // a nested part from lib/ that gains a field is still accepted; one that loses a field is not
  assert.doesNotThrow(() => verificationJson({ ...ok, dropped: [{ kind: "new_kind", id: "x", reason: "y", more: true }] }));
  assert.throws(() => verificationJson({ ...ok, dropped: [{ kind: "quote", id: "x" }] }), /reason/);
});
