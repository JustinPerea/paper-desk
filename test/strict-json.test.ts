import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_DEPTH, parseStrictJson } from "../agent/lib/strict-json";

const read = (text: string, cap = 10_000) => parseStrictJson(text, cap);
const value = (text: string) => {
  const r = read(text);
  assert.ok(r.ok, text);
  return r.value;
};
const error = (text: string, cap?: number) => {
  const r = read(text, cap);
  assert.ok(!r.ok, text);
  return r.error;
};

test("reads what JSON.parse reads, for JSON that is valid", () => {
  for (const t of ['{"a":[1,-2.5,3e2,0,true,false,null,"x\\n\\u00e9\\"\\\\\\/"],"b":{}}', "[]", ' "s" ', "-0", "1E-7", '{"":1}']) {
    assert.deepEqual(value(t), JSON.parse(t), t);
  }
});

test("refuses what JSON.parse lets through or reads loosely", () => {
  assert.match(error('{"a":1,"a":2}'), /^a key repeated in one object at character 7$/);
  assert.match(error('{"a":{"b":1,"b":1}}'), /a key repeated/);
  assert.match(error("1e999"), /too large to be finite/);
  assert.match(error("-1e999"), /too large to be finite/);
  for (const t of ["NaN", "Infinity", "-Infinity", "[1,]", '{"a":1,}', "01", "1.", ".5", "+1", "'a'", '"\\x41"', '"\\u12G4"', '"\\u12"', '"a\tb"', '{"a" 1}', "[1 2]", "", "  ", "nul", "[1]x", "{a:1}",
    // only JSON's four whitespace characters, and the literals in lower case
    "[1,\u00a02]", "\u00a0[1]", "[1]\u2028", "{\"a\":\ufeff1}", "\v[1]", "\f[1]", "TRUE", "True", "Null", "FALSE", "[tRue]"]) {
    assert.ok(!read(t).ok, t);
  }
  assert.match(error("x".repeat(11), 10), /^the answer is 11 characters, over the cap of 10$/);
  assert.match(error("[".repeat(MAX_DEPTH + 2) + "]".repeat(MAX_DEPTH + 2)), /nesting deeper than 64/);
  assert.ok(read("[".repeat(MAX_DEPTH) + "]".repeat(MAX_DEPTH)).ok);
});

test("a __proto__ key is an ordinary key and touches no prototype", () => {
  const v = value('{"__proto__":{"polluted":1}}') as Record<string, unknown>;
  assert.deepEqual(Object.keys(v), ["__proto__"]);
  assert.equal(Object.getPrototypeOf(v), Object.prototype);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("an error names a position, never the text found there", () => {
  for (const t of ['{"SECRET":1,"SECRET":2}', '["SECRET" "x"]', '{"SECRET"}', "SECRET"]) {
    assert.doesNotMatch(error(t), /SECRET/);
  }
});
