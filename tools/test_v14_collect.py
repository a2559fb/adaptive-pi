import json
import tempfile
import time
import unittest
from pathlib import Path

import v14_collect as c


class V14Collector(unittest.TestCase):
    def test_metadata_only_and_primary_classification(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "sessions" / "p"
            project.mkdir(parents=True)
            src = project / "s.jsonl"
            rows = [
                {"type": "session", "id": "s", "cwd": "/secret/private/project"},
                {"type": "model_change", "provider": "openai-codex", "modelId": "gpt-6.3-astra"},
                {"type": "thinking_level_change", "thinkingLevel": "low"},
                {"type": "message", "timestamp": "2026-12-20T00:00:00.000Z",
                 "message": {"role": "user", "content": "PRIVATE PROMPT BODY"}},
                {"type": "message", "timestamp": "2026-12-20T00:00:20.000Z",
                 "message": {"role": "assistant", "provider": "openai-codex", "model": "gpt-6.3-astra",
                             "thinkingLevel": "low", "usage": {"input": 10, "output": 5, "cacheRead": 2, "cacheWrite": 1},
                             "content": [{"type": "toolCall", "name": "edit"}], "stopReason": "toolUse"}},
                {"type": "message", "timestamp": "2026-12-20T00:00:21.000Z",
                 "message": {"role": "toolResult", "toolName": "edit", "isError": False,
                             "content": [{"type": "text", "text": "PRIVATE TOOL OUTPUT"}]}},
                {"type": "message", "timestamp": "2026-12-20T00:00:22.000Z",
                 "message": {"role": "assistant", "provider": "openai-codex", "model": "gpt-6.3-astra",
                             "thinkingLevel": "low", "usage": {"input": 5, "output": 2},
                             "content": [{"type": "text", "text": "PRIVATE FINAL"}], "stopReason": "stop"}},
            ]
            src.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
            age = time.time() - src.stat().st_mtime
            if age < 120:
                import os
                os.utime(src, (src.stat().st_atime, time.time() - 500))
            collected = c.collect(root / "sessions")
            self.assertEqual(len(collected), 1)
            row = collected[0]
            self.assertTrue(row["primary_queue"])
            self.assertEqual(row["queue"], "primary")
            self.assertEqual(row["strong_io"], 23)  # (10+5+1) + (5+2)
            self.assertTrue(row["known_usage"])
            self.assertFalse(row["right_censored"])
            encoded = json.dumps(row, ensure_ascii=False)
            self.assertNotIn("PRIVATE", encoded)
            self.assertNotIn("/secret/private", encoded)
            self.assertTrue(row["id"].startswith("task-"))
            self.assertTrue(row["anchors"]["E"]["eligible"] is not None)
            self.assertIsNone(row["anchors"]["C"]["eligible"])
            self.assertIsNone(row["anchors"]["G"]["eligible"])
            self.assertEqual(row["anchors"]["C"]["kind"], "unknown")
            self.assertEqual(row["anchors"]["G"]["kind"], "unknown")
            self.assertEqual(row["source"], "archive")


if __name__ == "__main__":
    unittest.main()
