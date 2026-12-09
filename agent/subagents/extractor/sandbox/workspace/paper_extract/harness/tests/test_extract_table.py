#!/usr/bin/env python3
"""Offline unit tests for harness/extract_table.py (multi-paper schema extraction & verbatim quote verification)."""
import csv
import json
import pathlib
import sys
import tempfile
import unittest

HARNESS = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HARNESS))
import extract_table as et  # noqa: E402


def _make_fake_paper(root: pathlib.Path, pid: str, title: str, slim_text: str, csv_text: str | None = None) -> pathlib.Path:
    P = root / pid
    O = P / "out"
    (O / "parts").mkdir(parents=True, exist_ok=True)
    (O / "tables").mkdir(parents=True, exist_ok=True)
    (O / "paper.slim.md").write_text(slim_text, encoding="utf-8")
    (O / "paper.md").write_text(slim_text + "\n\n## Appendix\nFull paper text only.\n", encoding="utf-8")
    (O / "index.json").write_text(json.dumps({"paper": title, "sections": [], "objects": []}), encoding="utf-8")
    (O / "validation_report.md").write_text(
        "**Verdict: PASS**\nAccounted for: **100.00%**\nExact 8-gram coverage: **99.10%**\nPDF words: 400\n",
        encoding="utf-8",
    )
    if csv_text is not None:
        (O / "tables/table01.csv").write_text(csv_text, encoding="utf-8")
        md_rows = ["| " + " | ".join(r.split(",")) + " |" for r in csv_text.strip().splitlines()]
        (O / "parts/table01.md").write_text("# Table 1\n" + "\n".join(md_rows) + "\n", encoding="utf-8")
    return P


class TestExtractTable(unittest.TestCase):
    def test_load_schema_file_and_inline_cols(self):
        with tempfile.TemporaryDirectory() as td:
            sp = pathlib.Path(td) / "schema.json"
            sp.write_text(json.dumps({
                "title": "Benchmarks",
                "columns": [
                    {"id": "method", "label": "Method", "description": "Core method"},
                    {"label": "Sample Size", "description": "Number of samples", "type": "number"},
                ],
            }))
            sc = et.load_schema(str(sp), cols=["Main Result:Headline accuracy metric", "Method:Duplicate check"])
            self.assertEqual(sc["title"], "Benchmarks")
            self.assertEqual([c["id"] for c in sc["columns"]], ["method", "sample_size", "main_result", "method_2"])
            self.assertEqual(sc["columns"][2]["description"], "Headline accuracy metric")

    def test_verify_quote_exact_normalized_not_found_and_unverified(self):
        with tempfile.TemporaryDirectory() as td:
            P = _make_fake_paper(
                pathlib.Path(td),
                "p1",
                "Demo Paper",
                "# Demo Paper\n\n## Results\nOur model achieves **94.2%** accuracy (Δ = −1.5 ms) on the held-out set.\n",
                csv_text="model,acc\nOurs,94.2\nBaseline,88.1\n",
            )
            O = P / "out"

            # 1. Exact verbatim match
            v_exact = et.verify_quote(
                O,
                "Our model achieves **94.2%** accuracy (Δ = −1.5 ms) on the held-out set.",
                source_file="paper.slim.md",
                value="94.2%",
            )
            self.assertTrue(v_exact["verified"])
            self.assertEqual(v_exact["status"], "exact")
            self.assertEqual(v_exact["matched_file"], "paper.slim.md")
            self.assertEqual(v_exact["line_start"], 4)
            self.assertEqual(v_exact["section"], "Results")
            self.assertTrue(any(ln["highlight"] and ln["line"] == 4 for ln in v_exact["context"]))

            # 2. Normalized match (stripped markdown bold + ASCII hyphen instead of minus sign)
            v_norm = et.verify_quote(
                O,
                "Our model achieves 94.2% accuracy (Δ = -1.5 ms) on the held-out set.",
                source_file="paper.slim.md",
                value="94.2%",
            )
            self.assertTrue(v_norm["verified"])
            self.assertEqual(v_norm["status"], "normalized")
            self.assertEqual(v_norm["line_start"], 4)

            # 3. Fallback search into CSV sidecar when source_file is omitted
            v_csv = et.verify_quote(O, "Ours,94.2", source_file="", value="94.2")
            self.assertTrue(v_csv["verified"])
            self.assertEqual(v_csv["status"], "exact")
            self.assertEqual(v_csv["matched_file"], "tables/table01.csv")

            # 4. Fabricated quote fails verification
            v_bad = et.verify_quote(O, "Our model achieves 99.9% accuracy on ImageNet.", source_file="paper.slim.md", value="99.9%")
            self.assertFalse(v_bad["verified"])
            self.assertEqual(v_bad["status"], "unverified")

            # 5. NOT FOUND with empty quote is cleanly accounted for
            v_nf = et.verify_quote(O, "", source_file="", value="NOT FOUND")
            self.assertTrue(v_nf["verified"])
            self.assertEqual(v_nf["status"], "not_found")

            # 6. Non-NOT FOUND with missing/tiny quote fails
            v_empty = et.verify_quote(O, "94%", source_file="paper.slim.md", value="94%")
            self.assertFalse(v_empty["verified"])
            self.assertEqual(v_empty["status"], "missing_quote")

    def test_extract_paper_self_correction_and_matrix_outputs(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            p1 = _make_fake_paper(
                root,
                "paper-a",
                "Alpha Method",
                "# Alpha Method\n\n## Abstract\nAlphaNet reaches 91.4% F1 on 2,400 clinical records.\n",
            )
            p2 = _make_fake_paper(
                root,
                "paper-b",
                "Beta Study",
                "# Beta Study\n\n## Abstract\nBetaFormer achieves 87.0% F1; sample size is not reported.\n",
            )
            schema = et.load_schema(cols=["f1:Reported F1 score", "sample_size:Number of evaluated records"])

            # Mock OpenRouter:
            # - paper-a: turn 1 reads paper.slim.md, turn 2 submits paraphrased quote -> triggers 1 verify retry,
            #   turn 3 submits exact verbatim quote -> accepted!
            # - paper-b: turn 1 submits exact quote + NOT FOUND -> accepted immediately!
            calls_by_paper = {"paper-a": 0, "paper-b": 0}

            def fake_or_call(payload, api_key):
                user0 = payload["messages"][1]["content"]
                pid = "paper-a" if "(paper-a)" in user0 else "paper-b"
                calls_by_paper[pid] += 1
                n = calls_by_paper[pid]

                if pid == "paper-a" and n == 1:
                    tc = {
                        "id": "tc_read",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": json.dumps({"path": "paper.slim.md"})},
                    }
                elif pid == "paper-a" and n == 2:
                    tc = {
                        "id": "tc_sub1",
                        "type": "function",
                        "function": {
                            "name": "submit_extraction",
                            "arguments": json.dumps({
                                "cells": [
                                    {
                                        "column_id": "f1",
                                        "value": "91.4%",
                                        "quote": "Paraphrased F1 score of 91.4 percent.",
                                        "source_file": "paper.slim.md",
                                        "where": "Abstract",
                                        "confidence": "high",
                                    },
                                    {
                                        "column_id": "sample_size",
                                        "value": "2,400 clinical records",
                                        "quote": "AlphaNet reaches 91.4% F1 on 2,400 clinical records.",
                                        "source_file": "paper.slim.md",
                                        "where": "Abstract",
                                        "confidence": "high",
                                    },
                                ]
                            }),
                        },
                    }
                elif pid == "paper-a" and n >= 3:
                    # Confirm the retry tool feedback reached the model
                    last_tool_msg = payload["messages"][-1]["content"]
                    assert "QUOTE VERIFICATION FAILED" in last_tool_msg and "f1" in last_tool_msg, last_tool_msg
                    tc = {
                        "id": "tc_sub2",
                        "type": "function",
                        "function": {
                            "name": "submit_extraction",
                            "arguments": json.dumps({
                                "cells": [
                                    {
                                        "column_id": "f1",
                                        "value": "91.4%",
                                        "quote": "AlphaNet reaches 91.4% F1 on 2,400 clinical records.",
                                        "source_file": "paper.slim.md",
                                        "where": "Abstract",
                                        "confidence": "high",
                                    },
                                    {
                                        "column_id": "sample_size",
                                        "value": "2,400 clinical records",
                                        "quote": "AlphaNet reaches 91.4% F1 on 2,400 clinical records.",
                                        "source_file": "paper.slim.md",
                                        "where": "Abstract",
                                        "confidence": "high",
                                    },
                                ]
                            }),
                        },
                    }
                else:
                    tc = {
                        "id": "tc_b1",
                        "type": "function",
                        "function": {
                            "name": "submit_extraction",
                            "arguments": json.dumps({
                                "cells": [
                                    {
                                        "column_id": "f1",
                                        "value": "87.0%",
                                        "quote": "BetaFormer achieves 87.0% F1; sample size is not reported.",
                                        "source_file": "paper.slim.md",
                                        "where": "Abstract",
                                        "confidence": "high",
                                    },
                                    {
                                        "column_id": "sample_size",
                                        "value": "NOT FOUND",
                                        "quote": "",
                                        "source_file": "",
                                        "where": "Abstract",
                                        "confidence": "high",
                                    },
                                ]
                            }),
                        },
                    }
                return {
                    "usage": {"prompt_tokens": 500, "completion_tokens": 80, "cost": 0.0012},
                    "choices": [{"message": {"role": "assistant", "content": None, "tool_calls": [tc]}}],
                }

            mat = et.extract_matrix(
                [p1, p2], schema=schema, model="mock/model", bundle="slim",
                api_key="dummy", workers=1, or_call_fn=fake_or_call, quiet=True,
            )
            s = mat["summary"]
            self.assertEqual(s["papers_count"], 2)
            self.assertEqual(s["cells_total"], 4)
            self.assertEqual(s["verified_exact"], 3)
            self.assertEqual(s["not_found"], 1)
            self.assertEqual(s["unverified"], 0)
            self.assertEqual(s["quote_verification_rate"], 100.0)
            self.assertEqual(mat["rows"][0]["telemetry"]["verify_retries"], 1)

            out_dir = root / "out_matrix"
            written = et.write_outputs(mat, out_dir=out_dir)
            self.assertTrue(pathlib.Path(written["json"]).exists())
            self.assertTrue(pathlib.Path(written["csv"]).exists())
            self.assertTrue(pathlib.Path(written["html"]).exists())

            with open(written["csv"], encoding="utf-8") as fh:
                csv_rows = list(csv.DictReader(fh))
            self.assertEqual(len(csv_rows), 2)
            self.assertEqual(csv_rows[0]["f1"], "91.4%")
            self.assertEqual(csv_rows[0]["f1__status"], "exact")
            self.assertEqual(csv_rows[1]["sample_size__status"], "not_found")

            html_txt = pathlib.Path(written["html"]).read_text(encoding="utf-8")
            self.assertIn("AlphaNet reaches 91.4% F1", html_txt)
            self.assertIn("Download CSV", html_txt)
            self.assertNotIn("border-left: 3px", html_txt)

    def test_slim_mode_blocks_paper_md_and_path_escape(self):
        with tempfile.TemporaryDirectory() as td:
            P = _make_fake_paper(pathlib.Path(td), "p1", "Demo", "# Demo\nHello world.\n")
            O = P / "out"
            self.assertNotIn("paper.md", et._list_bundle_files(O, bundle="slim"))
            self.assertIn("paper.slim.md", et._list_bundle_files(O, bundle="slim"))
            self.assertIn("ERROR", et._read_bundle_file(O, "paper.md", bundle="slim"))
            with self.assertRaises(ValueError):
                et._safe_path(O, "../../etc/passwd")

    def test_paper_metadata_prefers_agent_header_title(self):
        with tempfile.TemporaryDirectory() as td:
            P = _make_fake_paper(pathlib.Path(td), "scan-1929", "noisy preceding journal snippet", "# Text\nBody.\n")
            (P / "agent").mkdir(parents=True, exist_ok=True)
            (P / "agent/header.md").write_text("# Canonical Paper Title\n\n**Author:** E. Hubble\n", encoding="utf-8")
            meta = et._paper_metadata(P)
            self.assertEqual(meta["title"], "Canonical Paper Title")


if __name__ == "__main__":
    unittest.main()
