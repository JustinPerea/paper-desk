/**
 * The extractor's declared blocks: blocks.json in the harness folder lists every block of paper.md that the extractor
 * writes and the paper does not print. Acceptance reads it from the repo at check time. A block that matches one of its
 * forms is dropped by every family, and its slots are checked by type; any other text in paper.md is paper text, which
 * the PDF must print as often as paper.md prints it.
 *
 * Template syntax (blocks.json `syntax` says the same): `{name}` is a slot, whose type is in the form's `slots`;
 * `{[ ... ]}` may be absent; `{{` and `}}` are literal braces. A slot is a type name, `{"enum": [...]}` (one of the
 * alternatives, which may hold slots) or `{"list": <slot>, "separator": "..."}` (one or more). A template matches one
 * whole Markdown block: its lines as paper.md writes them, container markers included, joined with "\n". `then` lists
 * the blocks that belong to the form after the matched one.
 *
 * Loading is strict: an unknown key, an unknown slot type, a slot type with a capturing group, a pattern outside the
 * subset JavaScript and Python read alike, a template that names an undeclared slot or a slot no template uses, a form
 * id used twice, all fail to load. test/support/blocks_conformance.py reads the registry the same way in Python, and
 * test/fixtures/ground-truth/blocks/conformance.json holds the cases both must agree on.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mdBlocks, type MdBlock } from "./acceptance-blocks.ts";

/** Where the registry lives, from the repo root. */
export const REGISTRY_PATH = "agent/subagents/extractor/sandbox/workspace/paper_extract/harness/blocks.json";
export const REGISTRY_FILE = fileURLToPath(new URL(`../${REGISTRY_PATH}`, import.meta.url));

/** Every slot type acceptance can check. A registry type outside this list fails to load: no slot is free. */
export const SLOT_TYPES = [
  "text", "figure-text", "int", "plot-value", "version", "equation-id", "figure-source-id", "page", "page-list", "pages",
  "arxiv-id", "submitted", "updated", "categories", "licence", "arxiv-comment", "authors", "arxiv-title", "source-file",
  "bundle-path", "bundle-paths", "figure-number", "figure-label", "figure-page", "figure-phrase", "plot-header", "table-number", "table-label",
  "table-page", "cell", "column", "column-number", "equation-number", "cite-label",
] as const;
export type SlotType = (typeof SLOT_TYPES)[number];

export type SlotDef = string | { enum: string[] } | { list: SlotDef; separator: string };

export interface ThenPart {
  list?: string;
  template?: string;
  slots?: Record<string, SlotDef>;
  optional?: boolean;
  repeat?: ThenPart[];
  fence?: string;
  pipe_table?: boolean;
  header?: string;
  cells?: string;
}

export interface FormDef {
  id: string;
  template: string;
  slots: Record<string, SlotDef>;
  /** The words of the block the paper prints, over the form's own slots ("Figure {number}"). */
  prints?: string;
  then?: ThenPart[];
  scope?: "figure" | "table" | "unnumbered";
  writers?: string[];
  writer_change?: string;
  note?: string;
}

export interface InlineForm {
  id: string;
  form: string;
  reads: string;
  means: string;
  /** The form applies only where the character before it is not a word character (isWordChar). */
  starts_word?: boolean;
}

export interface RegistryFile {
  format: 1;
  about: string;
  syntax: Record<string, string>;
  inline: { about: string; forms: InlineForm[] };
  slot_types: Record<string, { pattern: string; check: string }>;
  model_text?: { open: string; close: string; about?: string };
  blocks: FormDef[];
}

/** One typed value a block holds. */
export interface SlotValue {
  name: string;
  type: SlotType;
  value: string;
  /** For a pipe table's header or body cell, its column, 0 for the first. */
  column?: number;
  /** For a pipe table's body cell, its row, 0 for the first body row; for a value inside a list slot, its item. */
  item?: number;
}

interface Group {
  name: string;
  type?: SlotType;
  /**
   * `start` and `rest` are sticky (set lastIndex): `start` matches where an item begins that the separator or the end
   * follows, `rest` where a whole list runs to the end.
   */
  list?: { item: Matcher; start: RegExp; rest: RegExp; separator: string };
}

/** An anchored regular expression for one template, with the slot each capturing group holds. */
export interface Matcher {
  source: string;
  re: RegExp;
  groups: Group[];
}

export interface Registry {
  file: RegistryFile;
  forms: Array<{ def: FormDef; head: Matcher; then: CompiledPart[]; prints: Piece[] | null }>;
  inline: Array<{ id: string; re: RegExp; reads: string; startsWord: boolean }>;
  /** Each slot type's pattern, anchored: a whole value of the type matches it. */
  types: Map<SlotType, RegExp>;
  /** Every template by address: a form's id for its head, "<id>/then/<k>" for a then part, "/repeat/<k>" inside. */
  matchers: Map<string, Matcher>;
}

type CompiledPart =
  | { kind: "list"; item: Matcher; optional: boolean }
  | { kind: "template"; one: Matcher; optional: boolean }
  | { kind: "repeat"; parts: CompiledPart[]; optional: boolean }
  | { kind: "fence"; info: string; optional: boolean }
  | { kind: "table"; header: SlotType; cells: SlotType; optional: boolean };

export class RegistryError extends Error {}

const TOP_KEYS = new Set(["format", "about", "syntax", "inline", "slot_types", "model_text", "blocks"]);
const FORM_KEYS = new Set(["id", "template", "slots", "prints", "then", "scope", "writers", "writer_change", "note"]);
const PART_KEYS = new Set(["list", "template", "slots", "optional", "repeat", "fence", "pipe_table", "header", "cells"]);

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const escapeRe = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

function unknownKeys(o: Record<string, unknown>, allowed: Set<string>, where: string): void {
  for (const k of Object.keys(o)) if (!allowed.has(k)) throw new RegistryError(`${where}: unknown key "${k}"`);
}

/**
 * Why a pattern is outside the subset JavaScript (u flag) and Python read alike, or null. \b \w \d \s and their
 * capitals differ between the two (JavaScript's are ASCII or a different space set), "." differs on line terminators,
 * Python's "$" also matches before a final newline, \p and named groups are spelled differently or not at all, and a
 * backreference to a group that took no part matches the empty string in JavaScript and nothing in Python.
 */
export function subsetProblem(p: string): string | null {
  let inClass = false;
  for (let i = 0; i < p.length; i++) {
    const c = p[i] as string;
    if (c === "\\") {
      const n = p[i + 1] ?? "";
      if ("bBwWdDsS".includes(n)) return `\\${n} (write the class out, or [\\s\\S] for any character)`;
      if ("pPk".includes(n)) return `\\${n}`;
      if (n >= "1" && n <= "9") return "a backreference";
      i++;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      if (p.startsWith("[\\s\\S]", i)) {
        i += 5;
        continue;
      }
      inClass = true;
      if (p[i + 1] === "^") i++;
      if (p[i + 1] === "]") return "a class that starts with ] (empty in JavaScript, a literal ] in Python)";
      continue;
    }
    if (c === ".") return '"." outside a class';
    if (c === "^" || c === "$") return `"${c}" outside a class`;
    if (c === "(" && p.startsWith("(?<", i) && p[i + 3] !== "=" && p[i + 3] !== "!") return "a named group";
    // JavaScript reads a lookbehind of any width and Python only a fixed one; and the list reader tests where an item
    // begins inside the whole value, where a lookbehind would see the separator before it
    if (c === "(" && (p.startsWith("(?<=", i) || p.startsWith("(?<!", i))) return "a lookbehind";
    if (c === "(" && p.startsWith("(?P", i)) return "a named group";
  }
  return null;
}

/**
 * A subset pattern with each lookahead read as always true: "(?=a)" as "(?:(?=a)|)", which keeps its groups' numbers.
 * The subset has no other assertion (no ^ $ \b outside a class, no lookbehind) and no backreference, so a form can
 * match the empty string at some place in some text only if this matches the empty string.
 */
export function lookaheadsOptional(p: string): string {
  let out = "";
  let inClass = false;
  const open: boolean[] = [];
  for (let i = 0; i < p.length; i++) {
    const c = p[i] as string;
    if (c === "\\") {
      out += p.slice(i, i + 2);
      i++;
    } else if (inClass) {
      if (c === "]") inClass = false;
      out += c;
    } else if (c === "[") {
      inClass = true;
      out += c;
      if (p[i + 1] === "^") out += p[++i];
    } else if (c === "(") {
      const look = p.startsWith("(?=", i) || p.startsWith("(?!", i);
      open.push(look);
      out += look ? `(?:${p.slice(i, i + 3)}` : c;
      if (look) i += 2;
    } else if (c === ")") {
      out += open.pop() ? ")|)" : ")";
    } else out += c;
  }
  return out;
}

/** The template's pieces: literal text, a slot name, or an optional part. */
export type Piece = { lit: string } | { slot: string } | { opt: Piece[] };

export function parseTemplate(t: string, where: string): Piece[] {
  const out: Piece[] = [];
  let lit = "";
  const flush = (): void => {
    if (lit) out.push({ lit });
    lit = "";
  };
  let i = 0;
  while (i < t.length) {
    if (t.startsWith("{{", i)) {
      lit += "{";
      i += 2;
    } else if (t.startsWith("}}", i)) {
      lit += "}";
      i += 2;
    } else if (t.startsWith("{[", i)) {
      let depth = 1;
      let j = i + 2;
      while (depth > 0) {
        if (j >= t.length) throw new RegistryError(`${where}: "{[" without "]}"`);
        if (t.startsWith("{{", j) || t.startsWith("}}", j)) j += 2;
        else if (t.startsWith("{[", j)) {
          depth++;
          j += 2;
        } else if (t.startsWith("]}", j)) {
          depth--;
          j += 2;
        } else j++;
      }
      flush();
      out.push({ opt: parseTemplate(t.slice(i + 2, j - 2), where) });
      i = j;
    } else if (t[i] === "{") {
      const j = t.indexOf("}", i);
      const name = j < 0 ? "" : t.slice(i + 1, j);
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new RegistryError(`${where}: bad slot at "${t.slice(i, i + 20)}"`);
      flush();
      out.push({ slot: name });
      i = j + 1;
    } else if (t[i] === "}" || t.startsWith("]}", i)) {
      throw new RegistryError(`${where}: unmatched "${t[i]}" at ${i}`);
    } else {
      lit += t[i];
      i++;
    }
  }
  flush();
  return out;
}

class Compiler {
  groups: Group[] = [];
  used = new Set<string>();
  constructor(
    private slots: Record<string, SlotDef>,
    private types: Record<string, string>,
    private where: string,
  ) {}

  template(t: string, capture: boolean): string {
    return this.pieces(parseTemplate(t, this.where), capture);
  }

  private pieces(ps: Piece[], capture: boolean): string {
    return ps
      .map((p) => {
        if ("lit" in p) return escapeRe(p.lit);
        if ("opt" in p) return `(?:${this.pieces(p.opt, capture)})?`;
        return this.slot(p.slot, capture);
      })
      .join("");
  }

  private slot(name: string, capture: boolean): string {
    const def = this.slots[name];
    if (def === undefined) throw new RegistryError(`${this.where}: slot {${name}} is not in slots`);
    this.used.add(name);
    if (typeof def === "string") {
      const p = this.types[def];
      if (p === undefined) throw new RegistryError(`${this.where}: slot {${name}} has type "${def}", which slot_types doesn't declare`);
      if (!capture) return `(?:${p})`;
      this.groups.push({ name, type: def as SlotType });
      return `(${p})`;
    }
    if (isObj(def) && Array.isArray((def as { enum?: unknown }).enum)) {
      const alts = (def as { enum: unknown[] }).enum;
      if (alts.length === 0 || !alts.every((a) => typeof a === "string")) throw new RegistryError(`${this.where}: {${name}} enum must list strings`);
      return `(?:${(alts as string[]).map((a) => `(?:${this.template(a, capture)})`).join("|")})`;
    }
    if (isObj(def) && "list" in def) {
      const sep = (def as { separator?: unknown }).separator;
      if (typeof sep !== "string" || sep === "") throw new RegistryError(`${this.where}: {${name}} list needs a separator`);
      unknownKeys(def, new Set(["list", "separator"]), `${this.where}: {${name}}`);
      // the item is matched again on its own to read its values: a repeated group keeps only its last match
      const itemSlots = { ...this.slots, [`${name}__item`]: (def as { list: SlotDef }).list };
      const inner = new Compiler(itemSlots, this.types, this.where);
      const itemPlain = inner.template(`{${name}__item}`, false);
      const itemCap = new Compiler(itemSlots, this.types, this.where);
      const capSource = itemCap.template(`{${name}__item}`, true);
      for (const u of [...inner.used, ...itemCap.used]) if (u !== `${name}__item`) this.used.add(u);
      const body = `(?:${itemPlain})(?:${escapeRe(sep)}(?:${itemPlain}))*`;
      if (!capture) return `(?:${body})`;
      const list = {
        item: matcher(capSource, itemCap.groups),
        start: new RegExp(`(?:${itemPlain})(?=${escapeRe(sep)}|$)`, "uy"),
        rest: new RegExp(`(?:${body})$`, "uy"),
        separator: sep,
      };
      this.groups.push({ name, list });
      return `(${body})`;
    }
    throw new RegistryError(`${this.where}: {${name}} is neither a type, an enum nor a list`);
  }
}

function matcher(source: string, groups: Group[]): Matcher {
  return { source, re: new RegExp(`^(?:${source})$`, "u"), groups };
}

function compileOne(t: unknown, slots: unknown, types: Record<string, string>, where: string): Matcher {
  if (typeof t !== "string") throw new RegistryError(`${where}: template is not a string`);
  if (slots !== undefined && !isObj(slots)) throw new RegistryError(`${where}: slots is not an object`);
  const s = (slots ?? {}) as Record<string, SlotDef>;
  const c = new Compiler(s, types, where);
  const source = c.template(t, true);
  for (const k of Object.keys(s)) if (!c.used.has(k)) throw new RegistryError(`${where}: slot "${k}" is declared and never used`);
  return matcher(source, c.groups);
}

function compilePart(p: unknown, types: Record<string, string>, where: string, address: string, out: Map<string, Matcher>): CompiledPart {
  if (!isObj(p)) throw new RegistryError(`${where}: not an object`);
  unknownKeys(p, PART_KEYS, where);
  const optional = p.optional === true;
  if (p.optional !== undefined && typeof p.optional !== "boolean") throw new RegistryError(`${where}: optional is not a boolean`);
  const kinds = ["list", "template", "repeat", "fence", "pipe_table"].filter((k) => p[k] !== undefined);
  if (kinds.length !== 1) throw new RegistryError(`${where}: a then part needs exactly one of list, template, repeat, fence and pipe_table`);
  if (p.slots !== undefined && p.list === undefined && p.template === undefined) throw new RegistryError(`${where}: slots without a template`);
  if ((p.header !== undefined || p.cells !== undefined) && p.pipe_table === undefined) throw new RegistryError(`${where}: header or cells without pipe_table`);
  if (typeof p.list === "string") {
    const item = compileOne(p.list, p.slots, types, `${where} list`);
    out.set(address, item);
    return { kind: "list", item, optional };
  }
  if (typeof p.template === "string") {
    const one = compileOne(p.template, p.slots, types, `${where} template`);
    out.set(address, one);
    return { kind: "template", one, optional };
  }
  if (Array.isArray(p.repeat)) {
    if (p.repeat.length === 0) throw new RegistryError(`${where}: empty repeat`);
    return { kind: "repeat", parts: p.repeat.map((q, i) => compilePart(q, types, `${where} repeat[${i}]`, `${address}/repeat/${i}`, out)), optional };
  }
  if (typeof p.fence === "string") return { kind: "fence", info: p.fence, optional };
  if (p.pipe_table === true) {
    const header = (p.header ?? "text") as string;
    const cells = p.cells as string;
    if (p.cells === undefined) throw new RegistryError(`${where}: pipe_table needs cells`);
    for (const t of [header, cells])
      if (typeof t !== "string" || !(t in types)) throw new RegistryError(`${where}: pipe_table slot type "${String(t)}" is not declared`);
    return { kind: "table", header: header as SlotType, cells: cells as SlotType, optional };
  }
  throw new RegistryError(`${where}: a then part needs list, template, repeat, fence or pipe_table`);
}

/** Checks and compiles a registry: throws RegistryError on anything it can't read exactly. */
export function compileRegistry(raw: unknown): Registry {
  if (!isObj(raw)) throw new RegistryError("the registry is not an object");
  unknownKeys(raw, TOP_KEYS, "registry");
  if (raw.format !== 1) throw new RegistryError("registry: format must be 1");
  for (const k of ["about", "syntax", "inline", "slot_types", "blocks"])
    if (raw[k] === undefined) throw new RegistryError(`registry: "${k}" is missing`);
  if (!isObj(raw.slot_types)) throw new RegistryError("registry: slot_types is not an object");
  const types: Record<string, string> = {};
  for (const [name, t] of Object.entries(raw.slot_types)) {
    if (!(SLOT_TYPES as readonly string[]).includes(name)) throw new RegistryError(`slot type "${name}": acceptance has no check for it`);
    if (!isObj(t) || typeof t.pattern !== "string" || typeof t.check !== "string")
      throw new RegistryError(`slot type "${name}": needs a pattern and a check`);
    unknownKeys(t, new Set(["pattern", "check"]), `slot type "${name}"`);
    const outside = subsetProblem(t.pattern);
    if (outside) throw new RegistryError(`slot type "${name}": ${outside} is outside the subset JavaScript and Python read alike`);
    let re: RegExp;
    try {
      re = new RegExp(`(?:${t.pattern})|`, "u");
    } catch (e) {
      throw new RegistryError(`slot type "${name}": pattern doesn't compile (${(e as Error).message})`);
    }
    if ((re.exec("") as RegExpExecArray).length !== 1) throw new RegistryError(`slot type "${name}": pattern has a capturing group`);
    types[name] = t.pattern;
  }
  if (!isObj(raw.inline) || !Array.isArray(raw.inline.forms)) throw new RegistryError("registry: inline.forms is missing");
  unknownKeys(raw.inline, new Set(["about", "forms"]), "inline");
  const inline = (raw.inline.forms as unknown[]).map((f, i) => {
    if (!isObj(f) || typeof f.id !== "string" || typeof f.form !== "string" || typeof f.reads !== "string" || typeof f.means !== "string")
      throw new RegistryError(`inline form ${i}: needs id, form, reads and means`);
    unknownKeys(f, new Set(["id", "form", "reads", "means", "starts_word"]), `inline form "${f.id}"`);
    if (f.starts_word !== undefined && typeof f.starts_word !== "boolean") throw new RegistryError(`inline form "${f.id}": starts_word is not a boolean`);
    const outside = subsetProblem(f.form);
    if (outside) throw new RegistryError(`inline form "${f.id}": ${outside} is outside the subset JavaScript and Python read alike`);
    let re: RegExp;
    try {
      re = new RegExp(f.form, "gu");
    } catch (e) {
      throw new RegistryError(`inline form "${f.id}": doesn't compile (${(e as Error).message})`);
    }
    // foldInline would never move past an empty match of a starts_word form, and replace would write `reads` between
    // every two characters
    if (new RegExp(`^(?:${lookaheadsOptional(f.form)})$`, "u").test("")) throw new RegistryError(`inline form "${f.id}": can match the empty string`);
    const groups = (new RegExp(`${f.form}|`, "u").exec("") as RegExpExecArray).length - 1;
    for (const m of f.reads.matchAll(/\{(\d+)\}/g))
      if (Number(m[1]) < 1 || Number(m[1]) > groups) throw new RegistryError(`inline form "${f.id}": reads {${m[1]}}, the form has ${groups} groups`);
    return { id: f.id, re, reads: f.reads, startsWord: f.starts_word === true };
  });
  if (raw.model_text !== undefined) {
    const m = raw.model_text;
    if (!isObj(m) || typeof m.open !== "string" || typeof m.close !== "string" || !m.open || !m.close || m.open === m.close)
      throw new RegistryError("model_text: needs two different, non-empty strings open and close");
    unknownKeys(m, new Set(["open", "close", "about"]), "model_text");
  }
  if (!Array.isArray(raw.blocks) || raw.blocks.length === 0) throw new RegistryError("registry: blocks is not a list");
  const seen = new Set<string>();
  const matchers = new Map<string, Matcher>();
  const forms = (raw.blocks as unknown[]).map((b, i) => {
    if (!isObj(b) || typeof b.id !== "string") throw new RegistryError(`block ${i}: needs an id`);
    unknownKeys(b, FORM_KEYS, `block "${b.id}"`);
    if (seen.has(b.id)) throw new RegistryError(`block "${b.id}": id used twice`);
    seen.add(b.id);
    if (b.scope !== undefined && !["figure", "table", "unnumbered"].includes(b.scope as string))
      throw new RegistryError(`block "${b.id}": scope "${String(b.scope)}"`);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(b.id)) throw new RegistryError(`block "${b.id}": an id is lower-case words joined by "-"`);
    const head = compileOne(b.template, b.slots ?? {}, types, `block "${b.id}"`);
    matchers.set(b.id, head);
    if (b.then !== undefined && !Array.isArray(b.then)) throw new RegistryError(`block "${b.id}": then is not a list`);
    const then = ((b.then ?? []) as unknown[]).map((p, k) => compilePart(p, types, `block "${b.id}" then[${k}]`, `${b.id}/then/${k}`, matchers));
    let prints: Piece[] | null = null;
    if (b.prints !== undefined) {
      if (typeof b.prints !== "string") throw new RegistryError(`block "${b.id}": prints is not a string`);
      prints = parseTemplate(b.prints, `block "${b.id}" prints`);
      const names = (ps: Piece[]): string[] => ps.flatMap((p) => ("slot" in p ? [p.slot] : "opt" in p ? names(p.opt) : []));
      if (prints.some((p) => "opt" in p)) throw new RegistryError(`block "${b.id}": prints has an optional part`);
      for (const n of names(prints))
        if (typeof (b.slots as Record<string, unknown> | undefined)?.[n] !== "string")
          throw new RegistryError(`block "${b.id}": prints names {${n}}, which is not a typed slot of the form`);
    }
    if (b.scope === "figure" && !head.groups.some((g) => g.type === "figure-number"))
      throw new RegistryError(`block "${b.id}": a figure scope needs a figure-number slot`);
    if (b.scope === "table" && !head.groups.some((g) => g.type === "table-number"))
      throw new RegistryError(`block "${b.id}": a table scope needs a table-number slot`);
    return { def: b as unknown as FormDef, head, then, prints };
  });
  const typeRes = new Map(Object.entries(types).map(([k, p]) => [k as SlotType, new RegExp(`^(?:${p})$`, "u")]));
  return { file: raw as unknown as RegistryFile, forms, inline, matchers, types: typeRes };
}

let cached: Registry | null = null;
/** The repo's registry, read once per process. */
export function loadRegistry(file: string = REGISTRY_FILE): Registry {
  if (file === REGISTRY_FILE && cached) return cached;
  const r = compileRegistry(JSON.parse(readFileSync(file, "utf8")));
  if (file === REGISTRY_FILE) cached = r;
  return r;
}

// ---------------------------------------------------------------- matching

/** The values a matcher reads from a whole block, or null when it doesn't match. */
export function readSlots(m: Matcher, text: string): SlotValue[] | null {
  const hit = m.re.exec(text);
  if (!hit) return null;
  const out: SlotValue[] = [];
  const firstValue = new Map<string, string>();
  for (let i = 0; i < m.groups.length; i++) {
    const v = hit[i + 1];
    if (v === undefined) continue;
    const g = m.groups[i] as Group;
    if (g.list) {
      const items = splitList(g.list, v);
      if (items === null) return null;
      const itemMatcher = g.list.item;
      items.forEach((piece, item) => out.push(...(readSlots(itemMatcher, piece) as SlotValue[]).map((x) => ({ ...x, item }))));
      continue;
    }
    // a name used twice in one template holds one value
    const prev = firstValue.get(g.name);
    if (prev !== undefined) {
      if (prev !== v) return null;
      continue;
    }
    firstValue.set(g.name, v);
    out.push({ name: g.name, type: g.type as SlotType, value: v });
  }
  return out;
}

/**
 * A list value cut into its items: the first item ends at the leftmost separator where what comes before is one item
 * and what comes after is still a list, so a separator inside an item's text doesn't cut it.
 *
 * First a greedy pass cuts at the leftmost separator where what comes before is one item and what comes after begins
 * with one. When every piece it leaves is an item, each of its tails was a list, so its cuts are the ones above. Only a
 * list whose items hold the separator followed by what begins an item can leave a piece that isn't an item; then each
 * cut also tests its whole tail. Each separator is tested first by whether an item begins after it, so the text before
 * a separator is read only where the next item could begin. The registry admits no lookbehind (`subsetProblem`), so
 * what begins after a separator reads the same in the whole value as in its tail.
 *
 * The list is read in time linear in its length only when its items meet two conditions. First, no two items joined by
 * the separator read as one item, so the template's own pattern reads the list one way, and a list whose end doesn't
 * match fails in one pass instead of trying every reading (an axes label that could hold " · x-axis: …" doubled the
 * time with every two items). Second, inside an item's own text, the test for an item beginning after a separator
 * fails within a few characters ("a; a" in a cell begins no "row"), so a separator an item's text holds costs no read
 * of the text before it. An item `(?:a;)*ax` with the separator ";" breaks the second: in "a;a;…;ax" an item begins
 * after every separator and runs to the end, so each test reads the rest of the value. Every list in blocks.json meets
 * both, and test/acceptance-scaling.test.ts checks each list on samples built from its own templates, timing both
 * readers; that is a check on samples, not a proof.
 */
function splitList(list: NonNullable<Group["list"]>, v: string): string[] | null {
  return cutList(list, v, false) ?? cutList(list, v, true);
}

function cutList(list: NonNullable<Group["list"]>, v: string, checkTail: boolean): string[] | null {
  const sep = list.separator;
  const out: string[] = [];
  let from = 0;
  for (;;) {
    let cut = -1;
    for (let at = v.indexOf(sep, from); at >= 0; at = v.indexOf(sep, at + 1)) {
      const next = at + sep.length;
      list.start.lastIndex = next;
      if (!list.start.test(v)) continue;
      if (readSlots(list.item, v.slice(from, at)) === null) continue;
      list.rest.lastIndex = next;
      if (checkTail && !list.rest.test(v)) continue;
      cut = at;
      break;
    }
    if (cut < 0) {
      const last = v.slice(from);
      if (readSlots(list.item, last) === null) return null;
      out.push(last);
      return out;
    }
    out.push(v.slice(from, cut));
    from = cut + sep.length;
  }
}

/** The words a matched head prints, from its form's `prints`, or null when the form prints none. */
export function printedWords(reg: Registry, form: string, slots: SlotValue[]): string | null {
  const f = reg.forms.find((x) => x.def.id === form);
  if (!f?.prints) return null;
  return f.prints.map((p) => ("lit" in p ? p.lit : "slot" in p ? (slots.find((v) => v.name === p.slot)?.value ?? "") : "")).join("");
}

/** The text a block's template is matched against: its lines as written, container markers included. */
export const blockText = (b: MdBlock): string => b.lines.join("\n");

/** Every form whose head matches the block. More than one is a registry overlap. */
export function headMatches(reg: Registry, b: MdBlock): Array<{ id: string; slots: SlotValue[] }> {
  if (b.kind === "code" || b.kind === "table") return [];
  const out: Array<{ id: string; slots: SlotValue[] }> = [];
  const t = blockText(b);
  for (const f of reg.forms) {
    const s = readSlots(f.head, t);
    if (s !== null) out.push({ id: f.def.id, slots: s });
  }
  return out;
}

/**
 * A word character, for an inline form's `starts_word`: a letter, mark or number (Unicode general categories L, M and N)
 * or "_". test/support/blocks_conformance.py's is_word_char reads the same categories from Python's unicodedata;
 * test/acceptance-registry.test.ts sweeps every code point through both.
 */
const WORD_CHAR = /^[\p{L}\p{M}\p{N}_]$/u;
export function isWordChar(ch: string): boolean {
  return WORD_CHAR.test(ch);
}

/** The code point that ends just before index i of s (a surrogate pair read whole), or "" at the start. */
function codePointBefore(s: string, i: number): string {
  if (i <= 0) return "";
  const lo = s.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = s.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return s.slice(i - 2, i);
  }
  return s.slice(i - 1, i);
}

/** Paper text with the extractor's inline notation read as the text it stands for, in the registry's order. */
export function foldInline(reg: Registry, s: string): string {
  for (const f of reg.inline) {
    const sub = (m: ArrayLike<string | undefined>): string => f.reads.replace(/\{(\d+)\}/g, (_, n: string) => m[Number(n)] ?? "");
    if (!f.startsWord) {
      s = s.replace(f.re, (...m: Array<string | undefined>) => sub(m));
      continue;
    }
    // leftmost matches from each position, as replace would take them, skipping one that follows a word character
    const re = new RegExp(f.re.source, "gu");
    let out = "";
    let at = 0;
    for (let m = re.exec(s); m !== null; m = re.exec(s)) {
      if (isWordChar(codePointBefore(s, m.index))) {
        re.lastIndex = m.index + (s.codePointAt(m.index) as number > 0xffff ? 2 : 1);
        continue;
      }
      out += s.slice(at, m.index) + sub(m);
      at = m.index + m[0].length;
    }
    s = out + s.slice(at);
  }
  return s;
}

// ---------------------------------------------------------------- reading paper.md

export type Scope = { kind: "figure"; number: string } | { kind: "table"; number: string } | { kind: "unnumbered" } | null;

/** One block of paper.md and what it is. */
export interface Segment {
  block: MdBlock;
  /** The form whose block this is, or null for paper text. */
  form: string | null;
  /** "head", or the then part that took the block: "list", "template", "fence", "table". */
  part?: "head" | "list" | "template" | "fence" | "table";
  slots: SlotValue[];
  scope: Scope;
  /** For a fence: its lines without the fence markers. For a pipe table: its header cells and body cells. */
  fence?: string;
  header?: string[];
  cells?: string[];
  /** For a pipe table: its body cells' slot type, which a table with no body rows fails (`checkSlots`). */
  cellType?: SlotType;
}

export interface Reading {
  segments: Segment[];
  /** Blocks of a form that are missing or can't be read, each with its 1-based line. */
  problems: Array<{ line: number; form: string; problem: string }>;
}

/** Cells of a pipe-table row, outer pipes trimmed, "\|" kept as a pipe. */
export function pipeCells(row: string): string[] {
  let r = row.trim();
  if (r.startsWith("|")) r = r.slice(1);
  if (r.endsWith("|") && !r.endsWith("\\|")) r = r.slice(0, -1);
  return r.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
}

function fenceBody(b: MdBlock): string {
  const c = b.content.slice(1);
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(b.content[0] ?? "");
  const last = c[c.length - 1];
  if (open && last !== undefined) {
    const f = open[1] as string;
    if (new RegExp(`^ {0,3}${escapeRe(f[0] as string)}{${f.length},}\\s*$`).test(last)) c.pop();
  }
  return c.join("\n");
}

/** Drops the model-text spans, keeping every line break so line numbers stay put. */
function dropModelText(reg: Registry, md: string): string {
  const m = reg.file.model_text;
  if (!m) return md;
  let out = "";
  let i = 0;
  for (;;) {
    const a = md.indexOf(m.open, i);
    if (a < 0) return out + md.slice(i);
    const b = md.indexOf(m.close, a + m.open.length);
    const end = b < 0 ? md.length : b + m.close.length;
    out += md.slice(i, a) + md.slice(a, end).replace(/[^\n]/g, "");
    i = end;
  }
}

/**
 * paper.md cut into its blocks, each one paper text or a block of a declared form, with the form's typed slots and
 * the figure or table it belongs to. A head with `scope` opens that scope; a heading or the next scoped head ends it.
 */
export function readPaper(reg: Registry, md: string): Reading {
  const blocks = mdBlocks(dropModelText(reg, md));
  const segments: Segment[] = [];
  const problems: Reading["problems"] = [];
  let scope: Scope = null;
  let k = 0;
  /** Why the last then part didn't match, when that says more than "missing or doesn't match". */
  let why: string | null = null;

  const take = (part: CompiledPart, form: string): boolean => {
    const b = blocks[k];
    switch (part.kind) {
      case "list": {
        let n = 0;
        // the line the next item starts on: a blank line between two items ends the list, so a body list after a
        // figure's text is the body's own (the registry's "then kinds")
        let next = -1;
        while (k < blocks.length) {
          const c = blocks[k] as MdBlock;
          if (!c.itemStart || c.kind !== "paragraph") break;
          if (n > 0 && c.start !== next) break;
          const s = readSlots(part.item, blockText(c));
          if (s === null) break;
          segments.push({ block: c, form, part: "list", slots: s, scope });
          next = c.start + c.lines.length;
          k++;
          n++;
        }
        return n > 0;
      }
      case "template": {
        if (!b || b.kind === "code" || b.kind === "table") return false;
        const s = readSlots(part.one, blockText(b));
        if (s === null) return false;
        segments.push({ block: b, form, part: "template", slots: s, scope });
        k++;
        return true;
      }
      case "repeat": {
        let any = false;
        for (;;) {
          let progressed = false;
          for (const q of part.parts) if (take(q, form)) progressed = true;
          if (!progressed) break;
          any = true;
        }
        return any;
      }
      case "fence": {
        if (!b || b.kind !== "code" || b.info !== part.info) return false;
        segments.push({ block: b, form, part: "fence", slots: [], scope, fence: fenceBody(b) });
        k++;
        return true;
      }
      case "table": {
        if (!b || b.kind !== "table") return false;
        const at = b.content.flatMap((r, i) => (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(r) ? [] : [i]));
        const [head, ...body] = at.map((i) => pipeCells(b.content[i] as string));
        // a cell holds a value of its type, or nothing: an empty cell is an empty cell
        const typed = (row: string[], r: number, type: SlotType): string | null => {
          const j = row.findIndex((v) => v !== "" && !(reg.types.get(type) as RegExp).test(v));
          return j < 0 ? null : `L${b.start + (at[r] as number) + 1} column ${j + 1}: "${row[j]}" is not a ${type}`;
        };
        const bad = [head ?? []].map((row) => typed(row, 0, part.header)).concat(body.map((row, i) => typed(row, i + 1, part.cells))).find((x) => x !== null);
        if (bad) {
          why = bad;
          return false;
        }
        const slots: SlotValue[] = [
          ...(head ?? []).map((v, column) => ({ name: "header", type: part.header, value: v, column })),
          ...body.flatMap((row, item) => row.map((v, column) => ({ name: "cell", type: part.cells, value: v, column, item }))),
        ];
        segments.push({ block: b, form, part: "table", slots, scope, header: head ?? [], cells: body.flat(), cellType: part.cells });
        k++;
        return true;
      }
    }
  };

  while (k < blocks.length) {
    const b = blocks[k] as MdBlock;
    const hits = headMatches(reg, b);
    if (hits.length > 1) {
      problems.push({ line: b.start + 1, form: hits.map((h) => h.id).join(" and "), problem: "the block matches two forms" });
      segments.push({ block: b, form: null, slots: [], scope });
      k++;
      continue;
    }
    const hit = hits[0];
    if (!hit) {
      if (b.kind === "heading") scope = null;
      segments.push({ block: b, form: null, slots: [], scope });
      k++;
      continue;
    }
    const f = reg.forms.find((x) => x.def.id === hit.id) as Registry["forms"][number];
    if (f.def.scope === "figure") scope = { kind: "figure", number: (hit.slots.find((s) => s.type === "figure-number") as SlotValue).value };
    else if (f.def.scope === "table") scope = { kind: "table", number: (hit.slots.find((s) => s.type === "table-number") as SlotValue).value };
    else if (f.def.scope === "unnumbered") scope = { kind: "unnumbered" };
    segments.push({ block: b, form: hit.id, part: "head", slots: hit.slots, scope });
    k++;
    for (const [i, part] of f.then.entries()) {
      why = null;
      if (!take(part, hit.id) && !part.optional) {
        problems.push({ line: b.start + 1, form: hit.id, problem: `then[${i}] (${part.kind}) ${why === null ? "is missing or doesn't match the next block" : `doesn't match: ${why}`}` });
        break;
      }
    }
  }
  return { segments, problems };
}
