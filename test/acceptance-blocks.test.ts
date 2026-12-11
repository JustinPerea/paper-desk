import { deepEqual, equal } from "node:assert/strict";
import { describe, it } from "node:test";
import { mdBlocks } from "../lib/acceptance-blocks.ts";

const kinds = (md: string): string[] => mdBlocks(md).map((b) => `${b.kind}@${b.start}`);

describe("Markdown blocks", () => {
  it("split paragraphs at blank lines, headings, list items and tables", () => {
    deepEqual(kinds("a\nb\n\n# H\nc\n- d\n- e\n| x |\n| - |\n| y |"), ["paragraph@0", "heading@3", "paragraph@4", "paragraph@5", "paragraph@6", "table@7"]);
  });
  it("open a pipe table only on a header row and a delimiter row with as many cells, as GFM does", () => {
    // a directory listing written as list items whose text starts with a pipe (2611.27106v1, PDF route)
    deepEqual(kinds("- .\n- |-- docs/\n- # Protocol\n| x |\n| y |"), ["paragraph@0", "paragraph@1", "heading@2", "paragraph@3"]);
    deepEqual(kinds("- e\n| x | y |\n|---|:-:|\n| 1 | 2 |"), ["paragraph@0", "table@1"]);
    deepEqual(kinds("> a\n> | x |\n> | - |"), ["paragraph@0", "table@1"]);
    deepEqual(kinds("| x | y |\n| - |"), ["paragraph@0"]);
    deepEqual(kinds("| x |\n|-- y"), ["paragraph@0"]);
  });
  it("read a fence and its info string, closed only by the same character at least as long", () => {
    const [b] = mdBlocks("```text\nx = 1\n``\n```");
    equal(b?.kind, "code");
    equal(b?.info, "text");
    deepEqual(b?.lines, ["```text", "x = 1", "``", "```"]);
  });
  it("leave an unclosed fence open to the end of its container", () => {
    deepEqual(kinds("```\na\n\nb"), ["code@0"]);
    deepEqual(kinds("> ```\n> a\n\nb"), ["code@0", "paragraph@3"]);
  });
  it("read four columns of indent as code, unless they continue a paragraph", () => {
    deepEqual(kinds("a\n\n    code\n\tcode too\nb"), ["paragraph@0", "code@2", "paragraph@4"]);
    deepEqual(kinds("a\n    still a"), ["paragraph@0"]);
  });
  it("measure a list item's code from its content column", () => {
    const md = "- item\n\n  ```\n  code\n  ```\n\n      indented code\n\n  more item";
    deepEqual(kinds(md), ["paragraph@0", "code@2", "code@6", "paragraph@8"]);
    equal(mdBlocks(md)[3]?.items, 1);
    deepEqual(kinds("10. item\n    ```\n    code\n    ```"), ["paragraph@0", "code@1"]);
  });
  it("close a list item at a line indented less than its content, and a fence with it", () => {
    deepEqual(kinds("- a\n  ```\n  code\nb"), ["paragraph@0", "code@1", "paragraph@3"]);
    equal(mdBlocks("- a\n  ```\n  code\nb")[2]?.items, 0);
  });
  it("continue a paragraph lazily, inside a quote or an item", () => {
    deepEqual(kinds("> a\nb\n\nc"), ["paragraph@0", "paragraph@3"]);
    deepEqual(mdBlocks("- a\nb")[0]?.content, ["a", "b"]);
  });
  it("strip the containers from the content, and mark an item's first block", () => {
    const [b] = mdBlocks("> - **a**\n>   b");
    deepEqual(b?.content, ["**a**", "b"]);
    equal(b?.quotes, 1);
    equal(b?.items, 1);
    equal(b?.itemStart, true);
  });
  it("count a tab after a list or quote marker to the next multiple of four columns", () => {
    const md = "-\titem\n\t```\n\tcode **x**\n\t```\n";
    deepEqual(kinds(md), ["paragraph@0", "code@1"]);
    equal(mdBlocks(md)[1]?.items, 1);
    deepEqual(mdBlocks(md)[0]?.lines, ["-\titem"]);
    deepEqual(kinds("1.\tx\n\t```\n\tcode\n\t```"), ["paragraph@0", "code@1"]);
    // CommonMark example 6: the tab after ">" fills three columns, so the second leaves an indented code block "  foo"
    deepEqual(mdBlocks(">\t\tfoo")[0]?.content, ["  foo"]);
  });
  it("let a list item interrupt a paragraph only with text and, if ordered, from 1", () => {
    deepEqual(mdBlocks("foo\n2019. bar **x**\n")[0]?.content, ["foo", "2019. bar **x**"]);
    deepEqual(kinds("foo\n*\nbar"), ["paragraph@0"]);
    deepEqual(kinds("foo\n1. bar"), ["paragraph@0", "paragraph@1"]);
    deepEqual(kinds("- a\n2. b"), ["paragraph@0", "paragraph@1"]);
  });
  it("end a list item that opens with a blank line at the next blank line", () => {
    equal(mdBlocks("-\n\n  text")[0]?.items, 0);
    equal(mdBlocks("-\n\n  text")[0]?.itemStart, false);
    equal(mdBlocks("-\n  text")[0]?.items, 1);
    equal(mdBlocks("- a\n\n  text")[1]?.items, 1);
  });
  it("end a paragraph at a thematic break, never reading it as a list item", () => {
    deepEqual(kinds("a\n- - -\nb\n***\nc"), ["paragraph@0", "paragraph@2", "paragraph@4"]);
  });
});
