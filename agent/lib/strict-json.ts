/**
 * A JSON reader for text agent code doesn't trust: a model's answer, or a file another stage wrote (the verifier's
 * figure reference). It accepts only RFC 8259 JSON and refuses what JSON.parse lets through:
 * an object with the same key twice (JSON.parse keeps the last one silently), a number too large to be finite
 * (JSON.parse reads 1e999 as Infinity), nesting deeper than MAX_DEPTH, and text longer than the caller's cap. Errors
 * name a character position, never the text found there. Objects are built with defineProperty, so a "__proto__"
 * key is an ordinary key (and a strict schema then refuses it).
 *
 * No Node built-ins.
 */

export const MAX_DEPTH = 64;

export type StrictJsonResult = { ok: true; value: unknown } | { ok: false; error: string };

class JsonError extends Error {}

export function parseStrictJson(text: string, maxChars: number): StrictJsonResult {
  if (text.length > maxChars) return { ok: false, error: `the answer is ${text.length} characters, over the cap of ${maxChars}` };
  let i = 0;
  const fail = (what: string): never => {
    throw new JsonError(`${what} at character ${i}`);
  };
  const ws = () => {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const value = (depth: number): unknown => {
    if (depth > MAX_DEPTH) fail(`nesting deeper than ${MAX_DEPTH}`);
    ws();
    const c = text[i];
    if (c === "{") return object(depth);
    if (c === "[") return array(depth);
    if (c === '"') return string();
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) return number();
    for (const [word, v] of [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return v;
      }
    }
    return fail(c === undefined ? "unexpected end" : "unexpected character");
  };
  const object = (depth: number): Record<string, unknown> => {
    i++; // {
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    ws();
    if (text[i] === "}") {
      i++;
      return out;
    }
    for (;;) {
      ws();
      if (text[i] !== '"') fail("expected a key");
      const at = i;
      const key = string();
      if (seen.has(key)) {
        i = at;
        fail("a key repeated in one object");
      }
      seen.add(key);
      ws();
      if (text[i] !== ":") fail("expected ':'");
      i++;
      Object.defineProperty(out, key, { value: value(depth + 1), enumerable: true, writable: true, configurable: true });
      ws();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "}") {
        i++;
        return out;
      }
      fail("expected ',' or '}'");
    }
  };
  const array = (depth: number): unknown[] => {
    i++; // [
    const out: unknown[] = [];
    ws();
    if (text[i] === "]") {
      i++;
      return out;
    }
    for (;;) {
      out.push(value(depth + 1));
      ws();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "]") {
        i++;
        return out;
      }
      fail("expected ',' or ']'");
    }
  };
  const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
  const string = (): string => {
    i++; // opening quote
    let out = "";
    for (;;) {
      const c = text[i];
      if (c === undefined) fail("unterminated string");
      if (c === '"') {
        i++;
        return out;
      }
      if (c! < " ") fail("a control character inside a string");
      if (c === "\\") {
        const e = text[i + 1];
        if (e === "u") {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) fail("a bad \\u escape");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        } else if (e !== undefined && e in ESCAPES) {
          out += ESCAPES[e];
          i += 2;
        } else {
          fail("a bad escape");
        }
        continue;
      }
      out += c;
      i++;
    }
  };
  const number = (): number => {
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 400));
    if (!m) return fail("a bad number");
    const v = Number(m[0]);
    if (!Number.isFinite(v)) fail("a number too large to be finite");
    i += m[0].length;
    return v;
  };
  try {
    const v = value(0);
    ws();
    if (i !== text.length) fail("text after the JSON value");
    return { ok: true, value: v };
  } catch (e) {
    if (e instanceof JsonError) return { ok: false, error: e.message };
    throw e;
  }
}
