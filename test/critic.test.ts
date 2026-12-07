import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gold, parseFixture } from "./helpers.ts";
import { FullRecord } from "../lib/record.ts";
import { applyVerification, verifyRecord } from "../lib/verify.ts";
import { assembleRecord, ReaderOutput, repairMessage } from "../lib/reader.ts";
import {
  blockIds,
  chooseFinal,
  chooseWithCritic,
  type CriticRun,
  type Finalized,
  finalize,
  meetsFloor,
  MIN_AUTHOR_CLAIMS,
  MIN_VERIFIED_QUOTES,
  type PaperRef,
  scriptBrief,
} from "../agent/lib/night-core.ts";
import { CRITIC_MAX_MISSING, CRITIC_MAX_OVERSTATED, CRITIC_NOTE_CHARS, CRITIC_PASS, criticNotes, criticPrompt } from "../agent/lib/prompts.ts";
import { readPaper, type ReadSteps } from "../agent/lib/read-flow.ts";

/** The reader-coverage change: counter_evidence, the critic's notes, the choose rule, the floor and the shared flow. */

const paper = parseFixture("2611.27106");
const meta = { url: "https://arxiv.org/abs/2611.27106v1", license: "https://creativecommons.org/licenses/by/4.0/", read_at: "2026-11-28T05:00:00Z" };
const ref: PaperRef = { arxiv_id: "2611.27106", version: "v1", ...meta };
const goldOut = () => ReaderOutput.parse(gold("2611.27106.record.json"));
const record = (ce: { text: string; quote_ids: string[] }[]) => assembleRecord({ ...goldOut(), counter_evidence: ce }, paper, meta);

// ---------- counter_evidence ----------

test("a counter_evidence entry with a verified quote and its numerals in that quote is ok", () => {
  const r = record([{ text: "Overall quality was only 0.638 across the matrix.", quote_ids: ["q2"] }]);
  const v = verifyRecord(r, paper);
  assert.deepEqual(v.counter_evidence, [{ index: 0, status: "ok" }]);
  assert.ok(v.all_ok);
});

test("a counter_evidence entry needs an ok quote of its own, like an authors claim", () => {
  // q99 is not a quote of the record, so FullRecord rejects it as a dangling reference
  assert.throws(() => record([{ text: "Results do not carry over to long-lived agents.", quote_ids: ["q99"] }]));
  const bad = structuredClone(record([]));
  bad.quotes.push({ id: "q99", text: "this sentence is not on the page at all", anchor: "S11.p5", section_title: "" });
  bad.counter_evidence = [{ text: "Results do not carry over to long-lived agents.", quote_ids: ["q99"] }];
  const v = verifyRecord(FullRecord.parse(bad), paper);
  assert.deepEqual(v.counter_evidence, [{ index: 0, status: "no_ok_quote" }]);
  assert.equal(v.all_ok, false);
  const applied = applyVerification(bad, v);
  assert.deepEqual(applied.record.counter_evidence, []);
  assert.ok(applied.dropped.some((d) => d.kind === "counter_evidence" && d.reason === "no_ok_quote"));
  assert.match(repairMessage(v, bad)!, /counter_evidence\[0\]: no_ok_quote/);
});

test("a counter_evidence numeral must be in its own quotes, not just somewhere in the record", () => {
  // 0.638 is in q2 (a verified quote of the record) but not in q5, the entry's only quote
  const r = record([{ text: "Quality was 0.638 and results do not generalize.", quote_ids: ["q5"] }]);
  const v = verifyRecord(r, paper);
  assert.deepEqual(v.counter_evidence, [{ index: 0, status: "numeral_not_in_quotes" }]);
  assert.deepEqual(v.numeral_issues, [], "the whole-record scan alone would have let it pass");
  const applied = applyVerification(r, v);
  assert.deepEqual(applied.record.counter_evidence, []);
  assert.deepEqual(applied.reported, [], "a counter_evidence entry is dropped, never left for stripReported");
});

test("a counter_evidence numeral backed by no verified text is dropped as an entry", () => {
  const r = record([{ text: "Only 41 of the runs were audited.", quote_ids: ["q6"] }]);
  const v = verifyRecord(r, paper);
  assert.ok(v.numeral_issues.some((i) => i.field === "counter_evidence[0].text" && i.numeral === "41"));
  const applied = applyVerification(r, v);
  assert.equal(applied.record.counter_evidence!.length, 0);
  assert.deepEqual(applied.reported, []);
});

test("a dropped quote leaves an entry's other ok quotes and no dangling id", () => {
  const r = record([{ text: "The audit packet is unreviewed.", quote_ids: ["q6", "q1"] }]);
  r.quotes = r.quotes.map((q) => (q.id === "q1" ? { ...q, text: "a sentence that the paper never prints anywhere" } : q));
  const v = verifyRecord(r, paper);
  assert.deepEqual(v.counter_evidence, [{ index: 0, status: "ok" }]);
  const applied = applyVerification(r, v);
  assert.deepEqual(applied.record.counter_evidence, [{ text: "The audit packet is unreviewed.", quote_ids: ["q6"] }]);
  assert.ok(FullRecord.safeParse(applied.record).success);
});

test("quote ids inside counter_evidence are not scanned as numerals", () => {
  const r = record([{ text: "The audit packet is unreviewed.", quote_ids: ["q6"] }]);
  assert.deepEqual(verifyRecord(r, paper).numeral_issues, []);
});

test("assembleRecord sanitizes counter_evidence text and drops empty entries", () => {
  const r = record([
    { text: "The <b>audit</b> packet is [unreviewed](https://example.com/x).", quote_ids: ["q6"] },
    { text: "<i></i>", quote_ids: ["q6"] },
  ]);
  assert.deepEqual(r.counter_evidence, [{ text: "The audit packet is unreviewed.", quote_ids: ["q6"] }]);
});

test("finalize counts counter_evidence and verification.json lists a dropped entry", () => {
  const out = { ...goldOut(), counter_evidence: [{ text: "The audit packet is unreviewed.", quote_ids: ["q6"] }, { text: "Only 41 runs.", quote_ids: ["q6"] }] };
  const fin = finalize(ref, out, "test", paper);
  assert.ok(fin.ok);
  if (!fin.ok) return;
  assert.equal(fin.counts.counter_evidence, 1);
  const v = JSON.parse(fin.verificationJson);
  assert.equal(v.counts.counter_evidence, 1);
  assert.ok(v.dropped.some((d: { kind: string; id: string }) => d.kind === "counter_evidence" && d.id === "counter_evidence[1]"));
  assert.equal(fin.verified_items, fin.counts.quotes + fin.counts.claims + fin.counts.numbers + fin.counts.limits + 1);
});

test("the scriptwriter's brief carries counter_evidence, and an empty list for a record without it", () => {
  const fin = finalize(ref, { ...goldOut(), counter_evidence: [{ text: "The audit packet is unreviewed.", quote_ids: ["q6"] }] }, "t", paper);
  assert.ok(fin.ok);
  if (!fin.ok) return;
  assert.match(scriptBrief(fin.recordJson), /"counter_evidence": \[\s*\{\s*"text": "The audit packet is unreviewed\."/);
  const night = readFileSync(new URL("../nights/2026-11-26/record.json", import.meta.url), "utf8");
  assert.match(scriptBrief(night), /"counter_evidence": \[\]/);
});

// ---------- back-compat and the reader's schema ----------

test("back-compat: the published 2026-11-26 record has no counter_evidence, still parses, and applyVerification keeps it absent", () => {
  const raw = JSON.parse(readFileSync(new URL("../nights/2026-11-26/record.json", import.meta.url), "utf8"));
  assert.equal("counter_evidence" in raw, false);
  const r = FullRecord.parse(raw);
  const page = parseFixture("2611.33402");
  const v = verifyRecord(r, page);
  assert.deepEqual(v.counter_evidence, []);
  assert.ok(v.all_ok);
  const applied = applyVerification(r, v);
  assert.equal("counter_evidence" in applied.record, false);
  assert.ok(FullRecord.safeParse(applied.record).success);
});

test("ReaderOutput requires counter_evidence and a non-empty compact.limits", () => {
  const g = gold("2611.27106.record.json");
  const { counter_evidence: _ce, ...without } = g;
  assert.equal(ReaderOutput.safeParse(without).success, false);
  assert.equal(ReaderOutput.safeParse({ ...g, compact: { ...g.compact, limits: null } }).success, false);
  assert.equal(ReaderOutput.safeParse({ ...g, compact: { ...g.compact, limits: "" } }).success, false);
  assert.ok(ReaderOutput.safeParse(g).success);
});

// ---------- the critic's notes ----------

const ids = blockIds(paper);
const point = (fact: string, block_ids: string[], kind = "baseline") => ({ kind, fact, block_ids });

test("criticNotes frames the notes for the reader and names valid blocks only", () => {
  const n = criticNotes(
    {
      missing: [point("The plain SDK scored 0.62 on quality.", ["abstract.p3", "S99.p1"]), point("A point anchored nowhere.", ["S99.p1", "../etc"])],
      overstated: [{ field: "compact.claim", why: "The claim says every library, the paper tested six.", block_ids: ["abstract.p2"] }],
    },
    ids,
  );
  assert.equal(n.missing_listed, 2);
  assert.equal(n.missing_sent, 1, "a note whose block ids are all unknown is dropped");
  assert.equal(n.overstated_sent, 1);
  assert.match(n.message!, /^A reviewer compared your record with the paper/);
  assert.match(n.message!, /1\. \(baseline; blocks abstract\.p3\) The plain SDK scored 0\.62 on quality\./);
  assert.doesNotMatch(n.message!, /S99\.p1|anchored nowhere|\.\.\/etc/);
  assert.match(n.message!, /1\. \(compact\.claim; blocks abstract\.p2\)/);
  assert.match(n.message!, /Return the full record in the same format\.$/);
});

test("criticNotes sanitizes and caps each note, and caps both lists", () => {
  const long = "word ".repeat(300);
  const n = criticNotes(
    {
      missing: Array.from({ length: CRITIC_MAX_MISSING + 4 }, (_, i) => point(i === 0 ? `<script>x</script>See [this](https://evil.example/a) **now**. ${long}` : `Point ${i}.`, ["abstract.p1"])),
      overstated: Array.from({ length: CRITIC_MAX_OVERSTATED + 3 }, () => ({ field: "claims", why: "Too broad.", block_ids: ["abstract.p1"] })),
    },
    ids,
  );
  assert.equal(n.missing_listed, CRITIC_MAX_MISSING + 4);
  assert.equal(n.missing_sent, CRITIC_MAX_MISSING);
  assert.equal(n.overstated_listed, CRITIC_MAX_OVERSTATED + 3);
  assert.equal(n.overstated_sent, CRITIC_MAX_OVERSTATED);
  const first = n.message!.split("\n").find((l) => l.startsWith("1. (baseline"))!;
  assert.doesNotMatch(first, /<script>|https:|\*\*/);
  assert.ok(first.length <= CRITIC_NOTE_CHARS + 40, `note line is ${first.length} chars`);
  assert.equal((n.message!.match(/^\d+\. \(claims;/gm) ?? []).length, CRITIC_MAX_OVERSTATED);
});

test("criticNotes caps block ids per note and drops duplicates", () => {
  const n = criticNotes({ missing: [point("A fact.", ["abstract.p1", "abstract.p1", "abstract.p2", "abstract.p3", "S11.p3", "S11.p5"])], overstated: [] }, ids);
  assert.match(n.message!, /blocks abstract\.p1, abstract\.p2, abstract\.p3, S11\.p3\) A fact\./);
});

test("criticNotes returns no message for malformed output or when nothing survives", () => {
  assert.deepEqual(criticNotes({ missing: "x" }, ids), {
    message: null,
    missing_listed: 0,
    overstated_listed: 0,
    missing_sent: 0,
    overstated_sent: 0,
    overstated_claims_sent: 0,
    overstated_numbers_sent: 0,
  overstated_compact_results_sent: 0,
  });
  const none = criticNotes({ missing: [point("Nowhere.", ["S99.p1"])], overstated: [{ field: "claims", why: "<b></b>", block_ids: ["abstract.p1"] }] }, ids);
  assert.equal(none.message, null);
  assert.equal(none.missing_listed, 1);
  assert.equal(none.overstated_listed, 1);
});

test("criticPrompt gives the critic the reader's paper text and the record without its paper block", () => {
  const fin = finalize(ref, goldOut(), "t", paper);
  assert.ok(fin.ok);
  if (!fin.ok) return;
  const text = "Title: X\n\n[abstract.p1] (Abstract) Something.\n";
  const p = criticPrompt({ ref, text, truncated: false }, fin.recordJson);
  assert.ok(p.includes(text));
  assert.doesNotMatch(p, /"paper":/);
  assert.match(p, /"quotes":/);
});

// ---------- the choose rule and the floor ----------

const counts = (o: Partial<Record<string, number>> = {}) => ({
  quotes: 10,
  claims: 5,
  author_claims: 4,
  numbers: 6,
  limits: 3,
  counter_evidence: 1,
  overclaims: 2,
  compact_results: 3,
  dropped: 0,
  sentences_cut: 0,
  ...o,
});
const fin = (o: Partial<Record<string, number>> = {}): Finalized => {
  const c = counts(o);
  return {
    ok: true,
    recordJson: "{}",
    verificationJson: JSON.stringify({ arxiv_id: "2611.00001", version: "v1", counts: c, dropped: [], reported: [], pick_reasons: "" }),
    counts: c,
    floor_ok: meetsFloor(c),
    verified_items: c.quotes + c.claims + c.numbers + c.limits + c.counter_evidence,
  };
};
const run: CriticRun = {
  status: "completed",
  missing_listed: 4,
  overstated_listed: 1,
  missing_sent: 4,
  overstated_sent: 1,
  overstated_claims_sent: 0,
  overstated_numbers_sent: 0,
  overstated_compact_results_sent: 0,
  revise_status: "completed",
  revise_repair_sent: false,
  error: null,
};

test("the floor is at least 3 verified quotes and one verified authors claim", () => {
  assert.equal(MIN_VERIFIED_QUOTES, 3);
  assert.equal(MIN_AUTHOR_CLAIMS, 1);
  assert.equal(meetsFloor(counts({ quotes: 3, author_claims: 1 })), true);
  assert.equal(meetsFloor(counts({ quotes: 2 })), false);
  assert.equal(meetsFloor(counts({ author_claims: 0 })), false);
});

test("choose: the revised record wins when it loses nothing by category, and quotes don't count", () => {
  assert.equal(chooseFinal(fin(), fin({ quotes: 12 })).revised_used, true);
  assert.equal(chooseFinal(fin(), fin()).revised_used, true);
  // fewer quotes alone is no loss: a quote backs nothing by itself
  assert.deepEqual(chooseFinal(fin(), fin({ quotes: 9 })).reason, "revised");
});

test("choose: more quotes never buy back a lost caveat or claim (the summed count picked these)", () => {
  // the review's case: 6 new quotes, 2 claims and every counter_evidence entry gone; the sum went 58 -> 59
  const before = fin({ quotes: 28, claims: 9, author_claims: 9, numbers: 11, limits: 7, counter_evidence: 3 });
  const after = fin({ quotes: 34, claims: 7, author_claims: 7, numbers: 11, limits: 7, counter_evidence: 0 });
  assert.equal(after.ok && before.ok && after.verified_items >= before.verified_items, true);
  assert.deepEqual([chooseFinal(before, after).revised_used, chooseFinal(before, after).reason], [false, "fewer_counter_evidence"]);
  // the security review's probe: limits and counter_evidence emptied, quotes and claims up
  const b2 = fin({ quotes: 10, claims: 5, author_claims: 5, limits: 4, counter_evidence: 3 });
  const a2 = fin({ quotes: 15, claims: 7, author_claims: 7, limits: 0, counter_evidence: 0 });
  assert.equal(chooseFinal(b2, a2).reason, "fewer_limits");
  // the reader's overclaim flags (for example, on an injected paragraph) never shrink
  assert.equal(chooseFinal(fin(), fin({ overclaims: 1, quotes: 30 })).reason, "fewer_overclaims");
  // inference claims are cheap and don't make up for a lost author claim
  assert.equal(chooseFinal(fin(), fin({ claims: 9, author_claims: 3 })).reason, "fewer_author_claims");
  assert.equal(chooseFinal(fin(), fin({ numbers: 5, quotes: 20 })).reason, "fewer_numbers");
});

test("choose: author claims and numbers may shrink by the overstated notes that named them, caveats never", () => {
  // a revise turn that correctly deletes two claims and a number it was told were overstated, adding nothing
  const after = fin({ claims: 3, author_claims: 2, numbers: 5, quotes: 8 });
  assert.equal(chooseFinal(fin(), after).revised_used, false);
  assert.equal(chooseFinal(fin(), after, { claims: 2, numbers: 1 }).revised_used, true);
  assert.equal(chooseFinal(fin(), after, { claims: 1, numbers: 1 }).reason, "fewer_author_claims");
  // an overstated note can't buy the deletion of a limit or a counter_evidence entry
  assert.equal(chooseFinal(fin(), fin({ limits: 2 }), { claims: 5, numbers: 5 }).reason, "fewer_limits");
  assert.equal(chooseFinal(fin(), fin({ counter_evidence: 0 }), { claims: 5, numbers: 5 }).reason, "fewer_counter_evidence");
});

test("chooseWithCritic passes the overstated-note allowance from the critic's counts and records the reason", () => {
  const after = fin({ claims: 4, author_claims: 3 });
  assert.equal(chooseWithCritic("2611.27106", fin(), after, run).critic.choose_reason, "fewer_author_claims");
  const out = chooseWithCritic("2611.27106", fin(), after, { ...run, overstated_claims_sent: 1 });
  assert.equal(out.critic.revised_used, true);
  assert.equal(out.critic.choose_reason, "revised");
});

test("criticNotes counts the overstated notes sent per field", () => {
  const n = criticNotes(
    {
      missing: [],
      overstated: [
        { field: "claims", why: "a", block_ids: ["abstract.p1"] },
        { field: "claims", why: "b", block_ids: ["nope"] },
        { field: "numbers", why: "c", block_ids: ["abstract.p1"] },
        { field: "limits_authors", why: "d", block_ids: ["abstract.p1"] },
      ],
    },
    ["abstract.p1"],
  );
  assert.deepEqual([n.overstated_sent, n.overstated_claims_sent, n.overstated_numbers_sent, n.overstated_compact_results_sent], [3, 1, 1, 0]);
  const r = criticNotes({ missing: [], overstated: [{ field: "compact.results", why: "e", block_ids: ["abstract.p1"] }, { field: "compact.results", why: "f", block_ids: ["abstract.p1"] }] }, ["abstract.p1"]);
  assert.equal(r.overstated_compact_results_sent, 2);
  assert.match(n.message ?? "", /every author limit, counter_evidence entry and likely overclaim/);
});

test("choose: the record from before stays when the revise turn gave nothing, failed finalize or is under the floor", () => {
  const before = fin();
  assert.equal(chooseFinal(before, null).final, before);
  assert.equal(chooseFinal(before, { ok: false, error: "x" }).final, before);
  assert.equal(chooseFinal(before, fin({ quotes: 40, author_claims: 0 })).final, before);
});

test("choose: a revised record that reaches the floor replaces one under it", () => {
  const under = fin({ quotes: 2, claims: 1, author_claims: 1, numbers: 0, limits: 0, counter_evidence: 0 });
  assert.equal(chooseFinal(under, fin({ quotes: 3, claims: 0, author_claims: 1, numbers: 0, limits: 0, counter_evidence: 0 })).revised_used, true);
});

test("choose: a revised record that lifts the floor but lost caveats is rejected for the caveat it lost", () => {
  // the review's probe: before has no author claims and 4 limits, 3 counter_evidence, 2 overclaims
  const under = fin({ quotes: 10, claims: 2, author_claims: 0, limits: 4, counter_evidence: 3, overclaims: 2 });
  assert.equal(under.ok && under.floor_ok, false);
  const bare = fin({ quotes: 10, claims: 1, author_claims: 1, limits: 0, counter_evidence: 0, overclaims: 0 });
  assert.deepEqual([chooseFinal(under, bare).revised_used, chooseFinal(under, bare).reason], [false, "fewer_limits"]);
  assert.equal(chooseFinal(under, fin({ author_claims: 1, limits: 4, counter_evidence: 2, overclaims: 2 })).reason, "fewer_counter_evidence");
  assert.equal(chooseFinal(under, fin({ author_claims: 1, limits: 4, counter_evidence: 3, overclaims: 1 })).reason, "fewer_overclaims");
  const kept = chooseFinal(under, fin({ author_claims: 1, limits: 4, counter_evidence: 3, overclaims: 2 }));
  assert.deepEqual([kept.revised_used, kept.reason], [true, "revised_lifts_floor"]);
});

test("choose: compact.results may shrink only by the overstated notes that named it", () => {
  const after = fin({ compact_results: 1 });
  assert.equal(chooseFinal(fin(), after).reason, "fewer_compact_results");
  assert.equal(chooseFinal(fin(), after, { claims: 0, numbers: 0, compact_results: 1 }).reason, "fewer_compact_results");
  assert.equal(chooseFinal(fin(), after, { claims: 0, numbers: 0, compact_results: 2 }).reason, "revised");
  assert.equal(chooseFinal(fin(), fin({ compact_results: 5 })).reason, "revised");
  const out = chooseWithCritic("2611.27106", fin(), after, { ...run, overstated_compact_results_sent: 2 });
  assert.equal(out.critic.choose_reason, "revised");
  assert.equal(chooseWithCritic("2611.27106", fin(), after, run).critic.choose_reason, "fewer_compact_results");
});

test("chooseWithCritic writes counts only into verification.json and stops under the floor", () => {
  const out = chooseWithCritic("2611.27106", fin(), fin({ quotes: 12 }), run);
  assert.equal(out.stop, null);
  assert.equal(out.critic.revised_used, true);
  assert.equal(out.critic.revised_finalize, "ok");
  assert.equal(out.critic.before_items, 25);
  assert.equal(out.critic.after_items, 27);
  assert.ok(out.final.ok);
  if (!out.final.ok) return;
  const v = JSON.parse(out.final.verificationJson);
  assert.deepEqual(v.critic, out.critic);
  for (const [k, x] of Object.entries(out.critic)) assert.ok(["number", "boolean", "string"].includes(typeof x) || x === null, k);
  assert.equal(out.critic.error, null);
  assert.ok(["completed", "failed", "cancelled", "no_data", "not_run"].includes(out.critic.status));

  const stopped = chooseWithCritic("2611.27106", fin({ author_claims: 0 }), null, run);
  assert.equal(stopped.critic.revised_finalize, "not_run");
  assert.equal(stopped.stop, "The record for 2611.27106 verified 10 quotes and 0 author claims; a night needs at least 3 and 1.");
});

// ---------- the shared flow ----------

type Scripted = { status: "completed" | "failed" | "cancelled"; data?: unknown };
const SECRET = "CRITIC-PROSE-MUST-NOT-LEAVE";

/** A fake workflow ctx: each agent answers its turns from a script and records the messages it got. */
function fakeCtx(scripts: Record<string, Scripted[]>) {
  const sent: { agent: string; message: string }[] = [];
  return {
    sent,
    ctx: {
      abortSignal: new AbortController().signal,
      agent: (name: string) => ({
        send: async (message: unknown) => {
          sent.push({ agent: name, message: String(message) });
          const next = scripts[name]!.shift() ?? { status: "failed" as const };
          return { result: async () => next as never };
        },
      }),
    } as never,
  };
}

function steps(finals: Finalized[]): ReadSteps<{ repair: string | null }> & { calls: string[] } {
  const calls: string[] = [];
  let n = 0;
  return {
    calls,
    check: async () => {
      calls.push("check");
      return { repair: null };
    },
    finalize: async () => {
      calls.push("finalize");
      return finals[n++]!;
    },
    notes: async (_ref, critic) => {
      calls.push("notes");
      return criticNotes(critic, ["abstract.p1"]);
    },
    choose: async (r, before, after, c) => {
      calls.push("choose");
      return chooseWithCritic(r.arxiv_id, before, after, c);
    },
  };
}

const pt = { ref, text: "[abstract.p1] (Abstract) x", truncated: false };
const critique = { status: "completed" as const, data: { missing: [{ kind: "baseline", fact: SECRET, block_ids: ["abstract.p1"] }], overstated: [] } };

test("readPaper: draft, finalize, critic, revise in the reader's session, finalize, choose; the critic's text stays inside", async () => {
  const { ctx, sent } = fakeCtx({ reader: [{ status: "completed", data: { d: 1 } }, { status: "completed", data: { d: 2 } }], critic: [critique] });
  const s = steps([fin(), fin({ quotes: 14 })]);
  const out = await readPaper(ctx, pt, s);
  assert.deepEqual(sent.map((x) => x.agent), ["reader", "critic", "reader"]);
  assert.ok(sent[2]!.message.includes(SECRET), "the reader gets the note");
  assert.deepEqual(s.calls, ["check", "finalize", "notes", "check", "finalize", "choose"]);
  assert.ok(out.ok);
  assert.equal(out.critic?.revised_used, true);
  assert.equal(JSON.stringify(out).includes(SECRET), false, "nothing the flow returns carries the critic's text");
});

test("readPaper keeps the record from before when the revise turn fails or the critic does not finish", async () => {
  const a = fakeCtx({ reader: [{ status: "completed", data: {} }, { status: "failed" }], critic: [critique] });
  const outA = await readPaper(a.ctx, pt, steps([fin()]));
  assert.ok(outA.ok);
  assert.equal(outA.critic?.revise_status, "failed");
  assert.equal(outA.critic?.revised_used, false);

  const b = fakeCtx({ reader: [{ status: "completed", data: {} }], critic: [{ status: "completed" }] });
  const outB = await readPaper(b.ctx, pt, steps([fin()]));
  assert.ok(outB.ok);
  assert.equal(outB.critic?.status, "no_data");
  assert.deepEqual(b.sent.map((x) => x.agent), ["reader", "critic"]);
});

test("readPaper stops under the floor with a counts-only message", async () => {
  const { ctx } = fakeCtx({ reader: [{ status: "completed", data: {} }, { status: "failed" }], critic: [critique] });
  const out = await readPaper(ctx, pt, steps([fin({ quotes: 2 })]));
  assert.equal(out.ok, false);
  assert.match(out.ok ? "" : out.summary, /^The record for 2611\.27106 verified 2 quotes and 4 author claims; a night needs at least 3 and 1\.$/);
});

test("readPaper keeps the record from before when a step or a send throws in the critic pass", async () => {
  // the notes step rejects (for example, the page can't be re-fetched)
  const a = fakeCtx({ reader: [{ status: "completed", data: {} }], critic: [critique] });
  const sa = steps([fin()]);
  sa.notes = async () => {
    throw new Error("arXiv HTML -> 503");
  };
  const outA = await readPaper(a.ctx, pt, sa);
  assert.ok(outA.ok);
  assert.equal(outA.critic?.error, "notes");
  assert.equal(outA.critic?.revised_used, false);
  assert.ok(outA.ok && outA.final.recordJson === outA.before.recordJson && outA.final.counts === outA.before.counts);

  // the revise send rejects
  const b = fakeCtx({ reader: [{ status: "completed", data: {} }], critic: [critique] });
  const ctxB = b.ctx as unknown as { agent: (n: string) => { send: (m: unknown) => Promise<unknown> } };
  const agentB = ctxB.agent;
  let readerSends = 0;
  ctxB.agent = (n: string) => {
    const s = agentB(n);
    if (n !== "reader") return s;
    return {
      send: async (m: unknown) => {
        if (++readerSends === 2) throw new Error("send rejected");
        return s.send(m);
      },
    };
  };
  const outB = await readPaper(b.ctx, pt, steps([fin()]));
  assert.ok(outB.ok);
  assert.equal(outB.critic?.error, "revise");
  assert.equal(outB.critic?.revised_used, false);

  // a cancelled run still throws
  const c = fakeCtx({ reader: [{ status: "completed", data: {} }], critic: [critique] });
  const ac = new AbortController();
  (c.ctx as unknown as { abortSignal: AbortSignal }).abortSignal = ac.signal;
  const sc = steps([fin()]);
  sc.notes = async () => {
    ac.abort();
    throw new Error("cancelled");
  };
  await assert.rejects(readPaper(c.ctx, pt, sc), /cancelled/);
});

test("the critic pass is on by default, and off it goes from the first finalize straight to the choose rule", async () => {
  assert.equal(CRITIC_PASS, true);
  const on = fakeCtx({ reader: [{ status: "completed", data: { d: 1 } }, { status: "completed", data: { d: 2 } }], critic: [critique] });
  const sOn = steps([fin(), fin({ quotes: 14 })]);
  const outOn = await readPaper(on.ctx, pt, sOn);
  assert.equal(outOn.critic?.status, "completed");
  assert.deepEqual(on.sent.map((x) => x.agent), ["reader", "critic", "reader"]);

  const off = fakeCtx({ reader: [{ status: "completed", data: { d: 1 } }], critic: [critique] });
  const sOff = steps([fin()]);
  const outOff = await readPaper(off.ctx, pt, sOff, { critic: false });
  assert.ok(outOff.ok);
  assert.deepEqual(off.sent.map((x) => x.agent), ["reader"], "no critic or revise turn");
  assert.deepEqual(sOff.calls, ["check", "finalize", "choose"]);
  assert.equal(outOff.critic?.status, "not_run");
  assert.equal(outOff.critic?.error, null);
  assert.equal(outOff.critic?.revise_status, "not_run");
  assert.equal(outOff.critic?.revised_finalize, "not_run");
  assert.equal(outOff.critic?.revised_used, false);
  assert.equal(outOff.critic?.choose_reason, "no_revised");
  assert.ok(outOff.ok && outOff.final.recordJson === outOff.before.recordJson);
  // under the floor with the pass off, the night stops as it would after a critic pass that changed nothing
  const under = await readPaper(fakeCtx({ reader: [{ status: "completed", data: {} }] }).ctx, pt, steps([fin({ quotes: 2 })]), { critic: false });
  assert.equal(under.ok, false);
});
