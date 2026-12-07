import { z } from "zod";
import { FIGURE_ID_RE, MAX_UNIT_LENGTH, NUMBER_ID_RE } from "./record.ts";

const id = z.string().min(1);

/**
 * What the reader model returns: the judgment fields of FullRecord. No `paper` (it comes from the parsed page),
 * no quote section_title, no compact.license or compact.depth (set by code). Not strict and no superRefine:
 * this schema becomes JSON Schema for structured output. FullRecord.parse in assembleRecord does the strict checks.
 */
export const ReaderOutput = z.object({
  quotes: z
    .array(
      z.object({
        id: z.string().regex(/^q\d+$/).describe('Quote id: "q1", "q2", ... unique within the record.'),
        text: z
          .string()
          .min(1)
          .describe("Copied word for word from the paragraph, table or figure caption whose id is `anchor`. No paraphrase, no ellipsis. At least 6 words (3 cells or tokens for a table)."),
        anchor: id.describe("The id of the paragraph, table or figure the text comes from, exactly as shown in square brackets in the paper text."),
      }),
    )
    .describe("Verbatim evidence. Every claim, number and limit points at one of these."),
  claims: z
    .array(
      z.object({
        text: z.string().min(1),
        quote_ids: z.array(id).describe("Ids of quotes that support the claim."),
        provenance: z.enum(["authors", "inference"]).describe('"authors" when the paper states the claim; "inference" when you derived it. An "authors" claim needs a supporting quote.'),
      }),
    )
    .describe(
      "What the paper claims and finds, one finding per entry: the central claim, the headline results, how they compare with the closest baselines, how the reported setting was chosen when several were tried, and how many samples and runs the headline numbers rest on.",
    ),
  numbers: z
    .array(
      z.object({
        id: z.string().regex(NUMBER_ID_RE).describe('Number id: "n1", "n2", ... unique within the record.'),
        value: z.string().min(1).describe("The number exactly as it is written in the quote, e.g. \"26.8%\" or \"0.68\". It must appear in the quote's text. Keep its sign, comparator, currency and attached unit or scale exactly as printed: \"<0.05\", \"5ms\", \"~100\", \"$5 million\"."),
        unit: z.string().max(MAX_UNIT_LENGTH).describe('Unit or metric, at most 40 characters of letters, digits, spaces and symbols such as % $ / - . No links. E.g. "%", "accuracy", "ms". Empty string when none.'),
        comparison: z.string().nullable().describe("What it is compared with (baseline, prior work), in the quote's own words: every content word must appear in the quote, or the number is dropped. Null when the quote names no comparison."),
        condition: z.string().nullable().describe("The setting it holds in (dataset, model size), in the quote's own words: every content word must appear in the quote, or the number is dropped. Null when the quote names none."),
        quote_id: id.describe("The quote that contains the value."),
      }),
    )
    .describe(
      "Headline numbers, the numbers of the closest baselines they are compared with, and the sample sizes and run counts behind them. Do not state any numeral in other fields that is not in a number or a quote.",
    ),
  limits_authors: z
    .array(z.object({ text: z.string().min(1), quote_id: id.describe("The quote where the authors state this limit.") }))
    .describe("Limits the authors themselves state, those that bear on the main claim first."),
  counter_evidence: z
    .array(
      z.object({
        text: z
          .string()
          .min(1)
          .describe("One plain sentence on something in the paper that qualifies or cuts against its main claim. Any numeral in it must appear in one of its quotes."),
        quote_ids: z.array(id).describe("Ids of the quotes that show it. At least one must verify, or the entry is dropped."),
      }),
    )
    .describe(
      "The strongest evidence in the paper itself against or narrowing its main claim: a baseline that comes close to or beats the method, a result that goes the other way, a setting where the gain disappears, a headline setting picked from several tried. Empty only when the paper has none.",
    ),
  likely_overclaims: z.array(z.string()).describe("Places where the paper's claim may exceed its evidence. Your judgment; contain no numerals that are not in a quote."),
  named_people: z.array(z.string()).describe("People named in the paper's text who are not authors, spelled exactly as printed there. Each name must appear word for word in the abstract, a paragraph, a table or a caption, or it is dropped. Empty when none."),
  figures: z
    .array(
      z.object({
        id: z.string().regex(FIGURE_ID_RE).describe("A figure id from the paper text."),
        caption: z.string(),
        license_ok: z.boolean().describe("True only when the paper states the figure is under a license that allows reuse. When unsure, false."),
      }),
    )
    .describe("Figures worth showing."),
  change_for_agents: z.string().nullable().describe("What someone building agents should do differently because of this paper, or null when nothing."),
  compact: z.object({
    claim: z
      .string()
      .describe("One sentence: the main claim as far as the evidence supports it, no broader. When the results hold only in some of the settings tested, say which."),
    method: z.string().describe("One or two sentences on how they did it."),
    results: z
      .array(z.object({ finding: z.string(), location: z.string().nullable().describe("Table or figure id the finding comes from, or null.") }))
      .describe("Key results. Numerals here must come from a number or a quote."),
    limits: z.string().min(1).describe("The main caveat a reader should weigh against the claim, in one sentence."),
    code_url: z.string().url().nullable().describe("Link to the code if the paper gives one, else null."),
    applies_to: z.array(z.string()).describe("Short tags for the kinds of systems this applies to."),
  }),
});
export type ReaderOutput = z.infer<typeof ReaderOutput>;
