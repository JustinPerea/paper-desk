"""The report lines that may quote an agent's own text or an exception's message, which can carry it.

validation_report.md is published with a PASS bundle, and a FAIL bundle never leaves the sandbox. Each line below is
written only next to a failure, so it can quote what failed. If a change ever wrote one into a passing report,
validate.py fails the run instead of publishing the quote (test/agent-text-route.test.ts holds every template here).
"""
import re

FAIL_ONLY = {
    # validate.py: a check that crashed, with the exception's message
    "meaning checks stopped": re.compile(r"^- FAIL; the meaning checks stopped on "),
    "agent-text checks stopped": re.compile(r"^- FAIL; the agent-text checks stopped on "),
    # meaning.py: a data file that is not JSON, and pgfplots coordinates that are not numbers
    "unreadable data file": re.compile(r"^- Figure [^\n]*: FAIL; `[^`]*` is not a readable JSON file \("),
    "pgfplots coordinates": re.compile(r"^- Figure [^\n]*: FAIL; pgfplots coordinates are not numbers \("),
    # prose_rules.py: ambiguous JSON, and the excerpt of each link, address, handle, look-alike or instruction found
    "ambiguous JSON": re.compile(r"^- FAIL; JSON that readers may take two ways "),
    "agent text excerpt": re.compile(r"^  - `agent/[^`]*`: (?:link|email|@handle|look-alike characters|"
                                     r"instruction \([^)]*\)): `"),
}


def stray(lines):
    """The names of the FAIL_ONLY templates that some line of the report matches."""
    return sorted({name for line in lines for name, rx in FAIL_ONLY.items() if rx.search(line)})
