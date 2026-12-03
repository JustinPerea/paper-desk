import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArxivHtml } from "../lib/arxiv-html.ts";
import { FullRecord } from "../lib/record.ts";
import { verifyRecord } from "../lib/verify.ts";
import { fixtureHtml, gold, parseFixture } from "./helpers.ts";

/**
 * Records already published (or kept as the gold example) must keep verifying against their saved pages after any
 * parser change. If one of these fails, the parser change broke quotes people can see.
 */

const nightRecord = () => JSON.parse(readFileSync(new URL("../nights/2026-11-26/record.json", import.meta.url), "utf8"));

function assertAllOk(v: ReturnType<typeof verifyRecord>) {
  assert.ok(v.paper_match);
  assert.ok(v.quotes.every((q) => q.status === "ok"), JSON.stringify(v.quotes.filter((q) => q.status !== "ok")));
  assert.ok(v.numbers.every((n) => n.status === "ok"), JSON.stringify(v.numbers.filter((n) => n.status !== "ok")));
  assert.ok(v.claims.every((c) => c.status !== "no_ok_quote"));
  assert.ok(v.limits_authors.every((l) => l.status === "ok"));
  assert.ok(v.people.every((p) => p.status === "ok"));
  assert.deepEqual(v.numeral_issues, []);
  assert.ok(v.all_ok);
}

test("back-compat: the gold record for 2611.27106 verifies cleanly against its saved page", () => {
  const record = FullRecord.parse(gold("2611.27106.record.json"));
  assert.ok(record.quotes.length >= 6);
  assertAllOk(verifyRecord(record, parseFixture("2611.27106")));
});

test("back-compat: the 2026-11-26 night's record parses and verifies cleanly against 2611.33402", () => {
  const parsed = FullRecord.safeParse(nightRecord());
  assert.ok(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 3)));
  const record = parsed.data!;
  assert.equal(record.paper.arxiv_id, "2611.33402");
  assert.ok(record.quotes.length > 0 && record.numbers.length > 0 && record.claims.length > 0 && record.limits_authors.length > 0);
  const page = parseArxivHtml(fixtureHtml("2611.33402"), { arxivId: "2611.33402", version: "v1" });
  assertAllOk(verifyRecord(record, page));
  // the published names are what the page's own author block gives
  assert.deepEqual(page.authors_as_printed, record.paper.authors_as_printed);
});

test("a record from the reader with the critic pass (counter_evidence, 2026-11-28 run) parses and verifies cleanly against 2611.27139", () => {
  const raw = JSON.parse(readFileSync(new URL("./fixtures/records/2611.27139.record.json", import.meta.url), "utf8"));
  const parsed = FullRecord.safeParse(raw);
  assert.ok(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 3)));
  const record = parsed.data!;
  assert.ok((record.counter_evidence ?? []).length > 0);
  const v = verifyRecord(record, parseFixture("2611.27139"));
  assertAllOk(v);
  assert.ok((v.counter_evidence ?? []).every((c) => c.status === "ok"), JSON.stringify(v.counter_evidence));
});
