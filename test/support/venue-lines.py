"""Runs the vendored harness's views.venue_lines on page text given as JSON, with a stand-in for PyMuPDF.

Usage: python3 -I -B venue-lines.py <harness dir> <cases json>. The cases are {name: [page, ...]}, a page a list of
blocks [[y, size, text], ...] on a 612 x 792 page (one line each). Prints {name: venue_lines(...)} as JSON.
"""
import json, pathlib, sys, types

harness, cases = pathlib.Path(sys.argv[1]), json.loads(pathlib.Path(sys.argv[2]).read_text())
fake = types.ModuleType("pymupdf")


class Page:
    def __init__(self, blocks):
        self.rect = types.SimpleNamespace(height=792.0, width=612.0)
        self.blocks = [{"lines": [{"bbox": [72, y, 540, y + size], "spans": [{"text": text, "size": size}]}]}
                       for y, size, text in blocks]

    def get_text(self, kind):
        assert kind == "dict"
        return {"blocks": self.blocks}


current = []
fake.open = lambda path: [Page(b) for b in current]
sys.modules["pymupdf"] = fake
sys.path.insert(0, str(harness))
import views  # noqa: E402

out = {}
for name, pages in cases.items():
    current[:] = pages
    out[name] = views.venue_lines("paper.pdf")
print(json.dumps(out))
