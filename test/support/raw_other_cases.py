"""prose_rules.raw_other against the regex it replaced, and its cost on unclosed openers, for
test/hidden-markup-oracle.test.ts through runPython.

Prints JSON: "differ", the generated texts (seeded) where raw_other's spans differ from the regex's, at most five;
"checked", how many texts were compared and how many held a span; and "times", for each opener repeated to 12,500 and
to 100,000 characters, the fastest of five calls of hidden_markup and of views on each, in ms of this process's CPU
time, with what each returned on the long text.
usage: raw_other_cases.py <harness dir>
"""
import json
import random
import re
import sys
import time

sys.path.insert(0, sys.argv[1])
import prose_rules as R  # noqa: E402

# the regex raw_other replaced: processing instructions, declarations and CDATA sections, each to its first closer
REGEX = re.compile(r"<\?.*?\?>|<![A-Za-z][^>]*>|<!\[CDATA\[.*?\]\]>", re.S)
KIND = {"<?": "processing instruction", "<![": "CDATA section"}
PIECES = ["<?", "?>", "?", "<!", "<!a", "<!X ", "<![CDATA[", "<![CDAT", "]]>", "]]", "]", ">", "<", "!", "[", "a",
          " ", "\n", "<!--", "-->", "<b>", "x"]
rng = random.Random(20261211)
differ, held = [], 0
for _ in range(30000):
    t = "".join(rng.choice(PIECES) for _ in range(rng.randint(1, 24)))
    want = [(m.start(), m.end(), KIND.get(m.group(0)[:3], KIND.get(m.group(0)[:2], "declaration")))
            for m in REGEX.finditer(t)]
    got = R.raw_other(t)
    held += bool(want)
    if got != want and len(differ) < 5:
        differ.append(t)
    if R._cut(t, got) != REGEX.sub("", t) and len(differ) < 5:
        differ.append(t)


def best(f, small, big, rounds=5, budget=2.0):
    """The fastest of rounds calls on each input, small and big in turn; no round starts after budget seconds of CPU
    time once each has one, so code gone quadratic fails after one slow call."""
    s = b = float("inf")
    t0 = time.process_time()
    for _ in range(rounds):
        if b < float("inf") and time.process_time() - t0 > budget:
            break
        a = time.process_time()
        f(small)
        s = min(s, time.process_time() - a)
        a = time.process_time()
        f(big)
        b = min(b, time.process_time() - a)
    return [s * 1000, b * 1000]


times = {}
for opener in ("<?", "<![CDATA[", "<!a"):
    small = (opener * 12_500)[:12_500]
    big = (opener * 100_000)[:100_000]
    times[opener] = {
        "hidden_markup": best(lambda t: R.hidden_markup(t, "agent/overview.md"), small, big),
        "views": best(R.views, small, big),
        "kinds": R.hidden_markup(big, "agent/overview.md"),
        "rendered_whole": R.views(big)[1] == R._plain(big),
    }
print(json.dumps({"differ": differ, "checked": [30000, held], "times": times}))
