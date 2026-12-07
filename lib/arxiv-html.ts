import * as cheerio from "cheerio";
import { cleanText, instructionFlags, LIMITS } from "./sanitize.ts";

export interface Paragraph {
  id: string;
  section_id: string;
  section_title: string;
  text: string;
}

/**
 * What a figure block holds. `figure` has a caption only; the others carry text from the float's body in `body`:
 * an algorithm box, a code or prompt listing, text inside a figure (a minipage, an inline text box), or a table
 * float whose content is panels of paragraphs instead of rows.
 */
export type FigureKind = "figure" | "algorithm" | "listing" | "figure_text" | "table_text";
/** The label the reader sees in front of a figure block. */
export const FIGURE_LABELS: Record<FigureKind, string> = {
  figure: "Figure",
  algorithm: "Algorithm",
  listing: "Listing",
  figure_text: "Figure text",
  table_text: "Table text",
};
export interface Figure {
  id: string;
  caption: string;
  kind: FigureKind;
  /** The float's own text, one line per listing line or paragraph. Empty for a caption-only figure. */
  body: string;
}

/** How much of the page's body text ended up inside a quotable block. */
export interface Coverage {
  /** Non-whitespace characters of body text: the article without navigation, bibliography, svg text, title, author block and headings. */
  body_chars: number;
  /** Of those, the characters that sit inside an abstract, paragraph, table or figure block. */
  captured_chars: number;
  /** captured_chars / body_chars, 0 to 1; 0 when the page has no body text. */
  ratio: number;
}

export interface ParsedPaper {
  arxiv_id: string;
  version: string;
  title: string;
  authors_as_printed: string[];
  /** Only when the page marks each affiliation up as its own element with no email, URL or note in it; otherwise empty. */
  affiliations: string[];
  abstract: Paragraph[];
  sections: { id: string; title: string }[];
  paragraphs: Paragraph[];
  tables: { id: string; caption: string; text: string }[];
  figures: Figure[];
  coverage: Coverage;
}

/**
 * A page whose blocks hold less than this share of its body text is treated as unreadable: the run moves to the next
 * ranked paper, or stops when Justin named the paper. Chosen from the 36-paper measurement in implementation-notes.md;
 * `scripts/parser-coverage.ts` re-measures it.
 */
export const MIN_COVERAGE = 0.97;

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** Names and abstract from arXiv's abstract page (`citation_author` and `citation_abstract` meta tags). */
export function parseAbsMeta(absHtml: string): { authors: string[]; abstract: string | null } {
  const $ = cheerio.load(absHtml);
  const authors = $('meta[name="citation_author"]')
    .map((_, el) => personName($(el).attr("content") ?? "", true))
    .get()
    .filter(Boolean)
    .slice(0, MAX_AUTHORS);
  const abstract = $('meta[name="citation_abstract"]').first().attr("content")?.trim() || null;
  return { authors, abstract };
}

/** Longest author name kept. A longer string is not a name, and is dropped instead of cut. */
const MAX_NAME = 200;
/** Maximum number of authors kept from a page or abstract metadata. */
export const MAX_AUTHORS = 100;

/**
 * One author name from untrusted text: markup and control characters removed, "Last, First" flipped when `flip` is
 * set, and "" when the result is too long, holds an email, a link or text that reads as an instruction. The length is
 * checked first so that no pattern runs on a long string.
 */
function personName(raw: string, flip: boolean): string {
  if (raw.length > 4 * MAX_NAME || EMAIL.test(raw) || URL_LIKE.test(raw)) return "";
  const cleaned = cleanText(raw, LIMITS.title) ?? "";
  const name = flip ? flipName(cleaned) : collapse(cleaned);
  if (name.length > MAX_NAME || EMAIL.test(name) || URL_LIKE.test(name) || instructionFlags(name).length) return "";
  return name;
}

/** arXiv lists "Last, First". One comma flips to "First Last"; anything else (suffixes, no comma) stays as given. */
function flipName(raw: string): string {
  const s = collapse(raw);
  const parts = s.split(",");
  if (parts.length !== 2) return s;
  const [last, first] = [parts[0]!.trim(), parts[1]!.trim()];
  return last && first ? `${first} ${last}` : s;
}

/**
 * Text that may not stand in an author or affiliation field. Any "@" counts as an email: a name or an institution has
 * none, and "name @ host" gets past a test that wants a character on each side. A single character test is linear;
 * `\S+@\S+` backtracks quadratically on a long run with no "@".
 */
const EMAIL = /@/;
const URL_LIKE = /https?:\/\/|www\./i;
const NOTE_LIKE = /equal contribution|contributed equally|corresponding|[*†‡§¶]/i;

/** Block-level elements: a line break goes before and after each when a float's body is cut into lines. */
const BLOCKS =
  "p, div, li, ul, ol, tr, table, figure, section, pre, blockquote, dd, dt, h1, h2, h3, h4, h5, h6, .ltx_minipage, .ltx_inline-logical-block";

const TABULAR = "table.ltx_tabular, span.ltx_tabular";

/** Replaces each svg with the HTML held in its foreignObject elements, one block per element. Everything else in the svg is dropped. */
function unwrapSvg($: cheerio.CheerioAPI): void {
  let svg = $("svg").first();
  while (svg.length) {
    const holder = $("<div>");
    svg.find("*").each((_, el: any) => {
      if (String(el.name).toLowerCase() !== "foreignobject") return;
      // Only the outermost foreignObject: one inside an inner svg is cloned with its parent, and that svg is unwrapped next.
      if ($(el).parents().filter((__, a: any) => String(a.name).toLowerCase() === "foreignobject").length) return;
      const box = $("<div>").append($(el).contents().clone());
      holder.append(box).append(" ");
    });
    svg.replaceWith(holder.contents());
    svg = $("svg").first();
  }
}

/** A cell's text. A cell that holds a table gets a space between that table's cells and rows, so they don't run together. */
function cellText($: cheerio.CheerioAPI, cell: any): string {
  const c = $(cell);
  if (!c.find(".ltx_tabular").length) return collapse(c.text());
  const copy = c.clone();
  copy.find("td, th, tr, br, p, div, .ltx_td, .ltx_tr").after(" ");
  return collapse(copy.text());
}

/**
 * The lines of text inside an element. Block elements and `br` start a new line, a `pre` keeps its own line breaks,
 * and everything else is collapsed to single spaces. Math is already alttext by the time this runs.
 */
function linesOf($: cheerio.CheerioAPI, el: cheerio.Cheerio<any>): string[] {
  const c = el.clone();
  c.find("*")
    .addBack()
    .contents()
    .each((_, n: any) => {
      if (n.type === "text" && !$(n).parents("pre").length) n.data = String(n.data).replace(/\s+/g, " ");
    });
  c.find("br").replaceWith("\n");
  c.find("td, th").after(" ");
  c.find(BLOCKS).each((_, b) => {
    $(b).prepend("\n");
    $(b).append("\n");
  });
  return c
    .text()
    .split("\n")
    .map(collapse)
    .filter(Boolean);
}

/**
 * Parse arXiv's LaTeXML HTML into addressable blocks. The text is untrusted data. When `absHtml` (the paper's
 * abstract page) is given, author names come from its `citation_author` tags and a missing abstract block is filled
 * from `citation_abstract`.
 */
export function parseArxivHtml(html: string, opts: { arxivId: string; version: string; absHtml?: string }): ParsedPaper {
  return parseMarked(html, opts).paper;
}

/** The page's body text that no block holds, as runs of text with the tag and classes of their parent element. For `scripts/parser-coverage.ts --why`. */
export function uncapturedText(html: string, opts: { arxivId: string; version: string }): { where: string; chars: number; sample: string }[] {
  const { $ } = parseMarked(html, opts);
  const out: { where: string; chars: number; sample: string }[] = [];
  walkBody($, (node, captured) => {
    if (captured) return;
    const chars = String(node.data).replace(/\s+/g, "").length;
    if (chars === 0) return;
    const parent = node.parent;
    const where = parent ? `${parent.name}.${String(parent.attribs?.class ?? "").replace(/ltx_/g, "").replace(/\s+/g, ".")}` : "";
    out.push({ where, chars, sample: collapse(String(node.data)).slice(0, 70) });
  });
  return out;
}

function parseMarked(html: string, opts: { arxivId: string; version: string; absHtml?: string }): { paper: ParsedPaper; $: cheerio.CheerioAPI } {
  const $ = cheerio.load(html);
  // Drop everything that is not paper body.
  $("script, style, nav, footer, .ltx_page_navbar, .ltx_TOC, .ltx_bibliography, .ltx_page_footer, .modal").remove();
  // The coverage walk reads these two attributes as its own marks, so a page must not arrive with them already set.
  $("[data-cap], [data-nocap]").removeAttr("data-cap").removeAttr("data-nocap");
  // svg holds chart text (text and tspan elements: axis ticks, legends), which is not quotable, so it goes. HTML inside
  // an svg foreignObject (tikz and tcolorbox output: prose, code, checklists) is content and takes the svg's place, so
  // the block that owns the svg owns that text.
  unwrapSvg($);
  // Render math as its alttext, so numbers inside math survive.
  $("math").each((_, el) => {
    const alt = $(el).attr("alttext") ?? "";
    $(el).replaceWith($("<span>").text(alt));
  });
  // Drop ltx_tag labels ("1", "Table 2:") from headings only.
  const headingText = (sec: cheerio.Cheerio<any>): string => {
    const h = sec.children("h1,h2,h3,h4,h5,h6").first().clone();
    h.find(".ltx_tag").remove();
    return collapse(h.text());
  };

  const abs = opts.absHtml ? parseAbsMeta(opts.absHtml) : null;
  const title = cleanText($("h1.ltx_title_document").first().text(), LIMITS.title) || cleanText($("title").text(), LIMITS.title) || "";
  const authors_as_printed = abs && abs.authors.length > 0 ? abs.authors : namesFromPage($);
  const affiliations = affiliationsFromPage($);

  const sections: { id: string; title: string }[] = [];
  $("section[id]").each((_, el) => {
    sections.push({ id: $(el).attr("id")!, title: headingText($(el)) });
  });
  const titleOf = new Map(sections.map((s) => [s.id, s.title]));

  // Coverage bookkeeping: a block marks the element whose text it holds. Text counts as captured when its nearest
  // marked ancestor says so (a section LaTeXML swallowed into a float is marked off, and its paragraphs mark back on).
  const take = (el: cheerio.Cheerio<any>) => el.attr("data-cap", "1");

  const abstract: Paragraph[] = [];
  $(".ltx_abstract p.ltx_p").each((_, el) => {
    const text = collapse($(el).text());
    if (!text) return;
    abstract.push({ id: `abstract.p${abstract.length + 1}`, section_id: "abstract", section_title: "Abstract", text });
    take($(el));
  });
  // Some pages carry no abstract block; the abstract page's own text stands in for it.
  if (abstract.length === 0 && abs?.abstract) {
    for (const part of abs.abstract.split(/\n\s*\n/)) {
      const text = collapse(part);
      if (text) abstract.push({ id: `abstract.p${abstract.length + 1}`, section_id: "abstract", section_title: "Abstract", text });
    }
  }

  const paragraphs: Paragraph[] = [];
  $("div.ltx_para[id]").each((_, el) => {
    const $el = $(el);
    if ($el.parents(".ltx_abstract, .ltx_bibliography").length) return;
    const sec: cheerio.Cheerio<any> = $el.closest("section[id]");
    const section_id = sec.attr("id") ?? "";
    if (!section_id) return; // LaTeXML leaks preamble junk as top-level paragraphs outside any section
    // Outermost body paragraphs only: a paragraph inside another paragraph or inside a float, with no section between,
    // is part of that block. A section LaTeXML swallowed into a float is body text, and its paragraphs stay.
    if ($el.parentsUntil(sec).filter(".ltx_para, figure").length) return;
    // LaTeXML sometimes leaves a float or the rest of the paper's sections inside a paragraph (after an error in a
    // prompt box, for one). Those are blocks of their own, so their text is not repeated here.
    const own = $el.clone();
    own.find("figure[id], section[id]").remove();
    $el.find("section[id]").attr("data-nocap", "1");
    const text = collapse(own.text());
    if (!text) return;
    paragraphs.push({ id: $el.attr("id")!, section_id, section_title: titleOf.get(section_id) ?? "", text });
    take($el);
  });

  const tables: ParsedPaper["tables"] = [];
  const figures: Figure[] = [];
  $("figure[id]").each((_, el) => {
    const $el = $(el);
    const id = $el.attr("id")!;
    const caption = collapse($el.children("figcaption").text());
    const cls = $el.attr("class") ?? "";
    // What this float owns: its own text, not that of a float or a section nested inside it.
    const own = $el.clone();
    own.find("figure[id], section[id]").remove();
    own.children("figcaption").remove();
    $el.find("section[id]").attr("data-nocap", "1");
    take($el);
    // Rows come from `own`, the copy without nested floats: a float nested in a cell is its own block, and its text is
    // not repeated in the row. A table inside a cell belongs to that cell, so only tabulars at the float's top level
    // give rows. LaTeXML writes a table inside a paragraph as spans (span.ltx_tabular, span.ltx_tr, span.ltx_td),
    // which count the same way.
    const tabulars = own.find(TABULAR).filter((__, t) => !$(t).parents(".ltx_tabular").length);
    const tabularNodes = new Set<unknown>(tabulars.toArray());
    const lines = linesOf($, own);
    const rows = tabulars
      .find("tr, span.ltx_tr")
      .filter((__, tr) => tabularNodes.has($(tr).closest(".ltx_tabular")[0] as any))
      .map((__, tr) =>
        $(tr)
          .children("td, th, span.ltx_td")
          .map((___, c) => cellText($, c))
          .get()
          .join(" | "),
      )
      .get();
    // A tabular that holds only nested floats (subfigures laid out with a tabular) has no text of its own and is layout.
    const hasCells = rows.some((r) => r.replace(/[|\s]/g, "") !== "");
    const isTable = tabulars.length > 0 ? hasCells || cls.includes("ltx_table") : cls.includes("ltx_table") && lines.length === 0;
    if (isTable) {
      // Text beside the tabulars (a note under the table, a panel) follows the rows.
      const rest = own.clone();
      rest.find(TABULAR).remove();
      tables.push({ id, caption, text: rows.concat(linesOf($, rest)).join("\n") });
      return;
    }
    const listing = own.find(".ltx_listing, .ltx_lstlisting, .ltx_verbatim, pre").length > 0 || /ltx_float_listing/.test(cls);
    const kind: FigureKind =
      lines.length === 0 ? "figure"
      : /algorithm/i.test(cls) ? "algorithm"
      : listing ? "listing"
      : cls.includes("ltx_table") ? "table_text"
      : "figure_text";
    figures.push({ id, caption, kind, body: lines.join("\n") });
  });

  const paper: ParsedPaper = {
    arxiv_id: opts.arxivId,
    version: opts.version,
    title,
    authors_as_printed,
    affiliations,
    abstract,
    sections,
    paragraphs,
    tables,
    figures,
    coverage: coverageOf($),
  };
  return { paper, $ };
}

/** Names from the page's author block, one per `ltx_personname`: the first line, without marks, notes or contacts. */
function namesFromPage($: cheerio.CheerioAPI): string[] {
  return $(".ltx_authors .ltx_personname")
    .map((_, el) => {
      const c = $(el).clone();
      c.find("sup, .ltx_note, .ltx_author_notes, .ltx_contact").remove();
      c.find("br").replaceWith("\n");
      const first = c.text().split("\n").map(collapse).find(Boolean) ?? "";
      const name = personName(first.replace(/^[\s*†‡§¶,;:]+|[\s*†‡§¶,;:]+$/g, ""), false);
      return /\p{L}/u.test(name) ? name : "";
    })
    .get()
    .filter(Boolean)
    .slice(0, MAX_AUTHORS);
}

/**
 * Affiliations, when the page gives each one as its own `ltx_role_affiliation` element: one entry per element, as
 * printed, without repeats. Elements are never merged or split, because the markup does not say whether two of them
 * are one institution. A page whose affiliation elements hold an email, a URL or a note (equal contribution, a marker
 * symbol), or something with no word in it, is not clean enough to tell the affiliation from them, so none are returned.
 */
/** Zero-width joiners, direction marks and the byte-order mark: invisible, and part of ordinary text in several scripts. */
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;

function affiliationsFromPage($: cheerio.CheerioAPI): string[] {
  const out: string[] = [];
  let clean = true;
  $(".ltx_authors .ltx_contact.ltx_role_affiliation").each((_, el) => {
    const c = $(el).clone();
    c.find(".ltx_contact_name").remove();
    const text = collapse(c.text());
    if (!text) return;
    // A string over the cap is not an affiliation. No pattern runs on it, and the list is not trusted.
    if (text.length > LIMITS.title) {
      clean = false;
      return;
    }
    // cleanText drops markup and invisible format characters. Joiners and direction marks are ordinary in Persian,
    // Arabic, Hebrew and Indic text, so they are set aside before the comparison: only markup makes the list untrusted.
    // The stored value is the cleaned one.
    const plain = cleanText(text, LIMITS.title) ?? "";
    if (plain !== collapse(text.replace(INVISIBLE, "")) || EMAIL.test(text) || URL_LIKE.test(text) || NOTE_LIKE.test(text) || instructionFlags(text).length || !/\p{L}{2}/u.test(text))
      clean = false;
    if (clean && !out.includes(plain)) out.push(plain);
  });
  return clean ? out : [];
}

/** Visits every text node of the body: not the title, author block, dates or any heading. `captured` is the nearest marker's verdict. */
function walkBody($: cheerio.CheerioAPI, visit: (text: any, captured: boolean) => void): void {
  const root = $("article").first().length ? $("article").first() : $("body").first();
  const skip = "h1, h2, h3, h4, h5, h6, .ltx_title, .ltx_authors, .ltx_dates, .ltx_page_logo";
  const walk = (node: any, state: boolean) => {
    if (node.type === "text") return visit(node, state);
    if (node.type !== "tag" || $(node).is(skip)) return;
    const a = node.attribs ?? {};
    const next = "data-cap" in a ? true : "data-nocap" in a ? false : state;
    for (const child of node.children ?? []) walk(child, next);
  };
  if (root[0]) walk(root[0], false);
}

/** Body text inside a marked block, as a share of all body text. */
function coverageOf($: cheerio.CheerioAPI): Coverage {
  let body = 0;
  let captured = 0;
  walkBody($, (node, isCaptured) => {
    const n = String(node.data).replace(/\s+/g, "").length;
    body += n;
    if (isCaptured) captured += n;
  });
  return { body_chars: body, captured_chars: captured, ratio: body > 0 ? captured / body : 0 };
}
