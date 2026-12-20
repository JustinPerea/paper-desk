"""For test/model-text-markers.test.ts through runPython: for each text of a JSON list, read as a figure transcription
(agent/figures/fig1.md), the marker spans declared_pair_spans lets stand, hidden_markup's kinds, and the kinds
paper_hidden_html finds in the same text with those spans standing, as validate.py's scan of paper.md reads a copy.
usage: model_text_oracle.py <harness dir> <cases.json>"""
import json
import sys

sys.path.insert(0, sys.argv[1])
import prose_rules  # noqa: E402

with open(sys.argv[2], encoding="utf-8") as f:
    texts = json.load(f)
out = []
for t in texts:
    spans = prose_rules.declared_pair_spans(t, "agent/figures/fig1.md")
    out.append({"spans": spans, "agent": prose_rules.hidden_markup(t, "agent/figures/fig1.md"),
                "paper": prose_rules.paper_hidden_html(t, spans)})
print(json.dumps(out))
