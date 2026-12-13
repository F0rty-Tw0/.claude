"""Tests for usage-audit.py. Run: python3 scripts/test_usage_audit.py"""
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path


def load_audit():
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("usage_audit", Path(__file__).with_name("usage-audit.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ClaudeCounts(unittest.TestCase):
    def test_tool_use_copied_into_a_resumed_session_counts_once(self):
        with tempfile.TemporaryDirectory() as home:
            (Path(home) / ".claude.json").write_text('{"skillUsage": {}}', encoding="utf-8")
            row = {"type": "assistant", "sessionId": "s", "message": {"content": [
                {"type": "tool_use", "id": "toolu_1", "name": "Agent", "input": {"subagent_type": "executor"}}]}}
            for sid in ("a", "b"):
                p = Path(home) / ".claude" / "projects" / "proj" / f"{sid}.jsonl"
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(json.dumps(row) + "\n", encoding="utf-8")
            audit = load_audit()
            audit.H = home
            self.assertEqual(audit.claude()[2]["executor"], 1)


if __name__ == "__main__":
    unittest.main()
