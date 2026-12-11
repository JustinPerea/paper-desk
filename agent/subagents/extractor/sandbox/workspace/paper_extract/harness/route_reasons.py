"""The route sentences: one map from the caller's reason for the PDF route to the fixed sentence that validate.py's
Route line and assemble_pdf.py's route line use. The caller (agent/lib/route-plan.ts) chooses the route and the reason;
cli.py passes them to every stage as PAPER_ROUTE and PAPER_ROUTE_REASON. Nothing from a file in the paper folder goes
into either line, and a reason this map does not hold stops the program without repeating it.
"""
import os

SENTENCES = {
    "route_forced_pdf": "the PDF route was requested",
    "no_tex_source": "arXiv has no TeX source for this paper",
    "tex_stage_failed": "the TeX route stopped before its bundle was built",
    "tex_over_budget": "the TeX route ran out of time",
    "tex_verdict": "the TeX route's bundle did not pass validation",
}
# the reasons that mean the TeX route was tried and the PDF route made the bundle after it
FALLBACK_REASONS = ("tex_stage_failed", "tex_over_budget", "tex_verdict")


def reason_or_exit(environ=None):
    """PAPER_ROUTE_REASON from the environment: unset is route_forced_pdf; a value not in SENTENCES stops the program."""
    value = (os.environ if environ is None else environ).get("PAPER_ROUTE_REASON")
    if value is None:
        return "route_forced_pdf"
    if value not in SENTENCES:
        raise SystemExit("PAPER_ROUTE_REASON is not one of the route reasons")
    return value


def route_from_env(environ=None):
    """(route, reason) from PAPER_ROUTE and PAPER_ROUTE_REASON, or None unless they are exactly a pair the caller gives:
    tex with no reason, or pdf with a reason in SENTENCES."""
    env = os.environ if environ is None else environ
    route, reason = env.get("PAPER_ROUTE"), env.get("PAPER_ROUTE_REASON")
    if route == "tex" and reason is None:
        return "tex", None
    if route == "pdf" and reason in SENTENCES:
        return "pdf", reason
    return None


TEX_ROUTE_LINE = "Route: TeX source."


def route_line(route, reason):
    """Line 4 of validation_report.md: the route in fixed words. The PDF route names its reason's sentence."""
    return TEX_ROUTE_LINE if route == "tex" else f"Route: PDF text layer ({SENTENCES[reason]})."


def capitalised(sentence):
    return sentence[:1].upper() + sentence[1:]
