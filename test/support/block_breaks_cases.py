# usage: block_breaks_cases.py <harness dir>
# prose_rules.block_breaks on Markdown that starts a new block at a line end, and on near misses that a viewer shows
# as one paragraph. Each case gives the numbers the number rule reads in the two views together, a line end as ⏎;
# "a⏎b" is the joined reading. Then the time block_breaks takes on hostile input of two sizes, 25k and 200k
# characters.
import json, sys, time

sys.path.insert(0, sys.argv[1])
import prose_rules as R  # noqa: E402

CASES = {
    "bare lines are one paragraph": "100\n200\n300",
    "* list items": "* 100\n* 200\n* 300",
    "a * item indented four spaces continues the paragraph": "4\n    * 368",
    "an escaped * continues the paragraph": "4\n\\* 368",
    "*368 with no space is no list item": "4\n*368",
    "an ATX heading": "## Table 3\n128 rows",
    "##Table with no space is no heading": "##Table 3\n128",
    "an escaped # is no heading": "\\## Table 3\n128",
    "a line end written as an entity stays in the heading": "# Table 3&#10;128",
    "a fenced code block": "```\n100\n200\n```",
    "a tilde fence": "~~~\n100\n200\n~~~",
    "a backtick fence with a backtick after it is inline code": "``` a`b\n100\n200",
    "a fence that closed before": "~~~\nx\n~~~\n4\n368",
    "a fence inside an HTML comment": "<!--\n```\n-->\n4\n368",
    "a fence inside a block quote ends with the quote": "> ```\n4\n368",
    "an indented fence (maybe in a list item) counts as unsure": "  ```\n100\n200\n  ```",
    "a fence that never closes runs to the end": "```\n100\n200",
    "a fence with CRLF line ends": "```\r\n100\r\n200\r\n```",
    "a table": "\n| a | b |\n|---|---|\n| x | 100\n200 | y |",
    "a table with no outer pipes": "a | b\n--|--\nc | 100\n200 | d",
    "a header with fewer cells than the delimiter is no table": "a | b\n--|--|--\nc | 100\n200 | d",
    "a table right after a paragraph line counts as unsure": "x\na | b\n--|--\nc | 100\n200 | d",
    "an ordered item ends a table": "a | b\n--|--\nc | d\n1. x | 4\n368 | y",
    "a line with no pipe ends a table": "a | b\n--|--\nc | 4\n368 more",
    "an escaped pipe in the header counts as unsure": "a \\| b\n--|--\nc | 100\n200 | d",
    "a code span in the header counts as unsure": "`a | b`\n--|--\nc | 100\n200 | d",
    "lines of one quoted paragraph": "> 4\n> 368",
    "a blank quote line": "> 4\n>\n> 368",
    "a block quote after a paragraph": "4\n> 368",
    "a deeper block quote": "> 4\n> > 368",
    "a lazy line continues the quote": "> 4\n368",
    "* items inside a quote": "> * 4\n> * 368",
    "raw HTML until a blank line": "<div>\n4\n* 368\n</div>",
    "a blank line after raw HTML": "<div>\n</div>\n\n4\n* 368",
    "an HTML comment lasts until a blank line after its end": "<!--\n-->\n4\n* 368",
}


def readings(text):
    out = []
    for v in R.views(R.block_breaks(text)):
        for n in R.numbers(R._norm(v)):
            t = n.text.replace("\r", "").replace("\n", "⏎")
            if t not in out:
                out.append(t)
    return out


def best_pair(small, big, rounds=5):
    """The fastest of rounds calls on each input, small and big in turn, in ms of this process's CPU time (as
    assertScales times them, and for the same reason: wall time on a loaded machine moves the ratio both ways)."""
    s = b = float("inf")
    for _ in range(rounds):
        a = time.process_time()
        R.block_breaks(small)
        s = min(s, time.process_time() - a)
        a = time.process_time()
        R.block_breaks(big)
        b = min(b, time.process_time() - a)
    return [s * 1000, b * 1000]


HOSTILE = {
    "one line of >": lambda n: ">" * n,
    "> lines": lambda n: "> 1\n" * (n // 4),
    "a long delimiter row": lambda n: "a | b\n|" + "-|" * (n // 2) + "\n1 | 2",
    "* items": lambda n: "* 1\n" * (n // 4),
    "an open fence": lambda n: "```\n" + "1\n" * (n // 2),
    "an open comment": lambda n: "<!--\n" + "* 1\n" * (n // 4),
    "fence openers": lambda n: "~~~ x\n" * (n // 6),
}
times = {}
for name, make in HOSTILE.items():
    small, big = make(25_000), make(200_000)
    R.block_breaks(small), R.block_breaks(big)
    times[name] = best_pair(small, big)

print(json.dumps({"readings": {k: readings(t) for k, t in CASES.items()}, "times": times}, ensure_ascii=False))
