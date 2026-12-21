import copy
import unittest

import v142_history as h


class V142History(unittest.TestCase):
    def test_synthetic_matrix_all_arms_and_retrieval_modes(self):
        parents = h.synthetic_parents()
        self.assertEqual(len(parents), 8)
        summary = h.summarize_history(parents)
        rows = summary["rows"]
        self.assertEqual(len(rows), 8 * 4)
        self.assertEqual(set(summary["by_arm"]), {"H0", "H1", "H2", "H3"})
        for row in rows:
            self.assertEqual(set(row["retrieval"]), {"R0", "R1-legacy", "R1-unique", "R1-replay", "Rall"})
            self.assertEqual(set(row["initial_bytes"]), {"astra", "flash"})
            self.assertFalse(row["protocol_problems"])
            for mode in row["retrieval"].values():
                self.assertFalse(mode["protocol_problems"])
                self.assertFalse(mode["unauthorized_disclosure"])
                self.assertFalse(mode["critical_fact_loss"], (row["parent"], row["arm"]))
        fallback_h3 = [r for r in rows if r["parent"] == "no_recoverable_body" and r["arm"] == "H3"]
        self.assertTrue(fallback_h3 and fallback_h3[0]["fallback"])
        self.assertTrue(summary["by_arm"]["H1"]["initial_bytes"]["flash"] < summary["by_arm"]["H0"]["initial_bytes"]["flash"])
        self.assertEqual(summary["by_arm"]["H0"]["initial_bytes"]["flash"], 6941)
        self.assertEqual(summary["by_arm"]["H1"]["initial_bytes"]["flash"], 5931)
        self.assertEqual(summary["by_arm"]["H2"]["initial_bytes"]["flash"], 5709)
        self.assertEqual(summary["by_arm"]["H1"]["R1_legacy_net_bytes"]["flash"], 7541)
        self.assertEqual(summary["by_arm"]["H2"]["R1_legacy_net_bytes"]["flash"], 7641)
        self.assertEqual(summary["by_arm"]["H1"]["R1_unique_net_bytes"]["flash"], 5931)
        self.assertEqual(summary["by_arm"]["H2"]["R1_unique_net_bytes"]["flash"], 6031)

    def test_h1_keeps_role_and_scope_distinct_and_dedups_tool_results(self):
        messages = [
            {"role": "assistant", "content": [{"type": "toolCall", "id": "a", "name": "read", "arguments": {}}],
             "scope": "task", "version": "v1"},
            {"role": "toolResult", "content": "SAME TEXT", "toolCallId": "a", "toolName": "read",
             "scope": "task", "version": "v1"},
            {"role": "assistant", "content": "SAME TEXT", "scope": "task", "version": "v1"},
            {"role": "toolResult", "content": "SAME TEXT", "toolCallId": "b", "toolName": "read",
             "scope": "task", "version": "v1"},
        ]
        events, refs = h.build_h1_events(messages)
        self.assertEqual(events[1]["content"], "SAME TEXT")
        self.assertTrue(events[3]["deduplicated"])
        self.assertEqual(events[2]["content"], "SAME TEXT")
        self.assertEqual(len(refs), 1)

    def test_h2_preserves_retracted_correction_and_recent_failure(self):
        parent = next(p for p in h.synthetic_parents() if p["id"] == "retraction_revision")
        rows = h.evaluate_parent(parent)
        h2 = next(r for r in rows if r["arm"] == "H2")
        self.assertFalse(h2["fallback"])
        expanded, _ = h.expand_refs([], {}, "R1", [], ["task"])
        h2_r1 = h2["retrieval"]["R1-unique"]
        self.assertFalse(h2_r1["critical_fact_loss"])
        self.assertFalse(h2_r1["unauthorized_disclosure"])
        failure_parent = next(p for p in h.synthetic_parents() if p["id"] == "failure_then_fix")
        failure = next(r for r in h.evaluate_parent(failure_parent) if r["arm"] == "H2")
        self.assertFalse(failure["retrieval"]["R1-unique"]["critical_fact_loss"])

    def test_h3_retrieval_after_revocation_and_fallback(self):
        ref = "ref:toolResult:restricted:v1:root:abc:1"
        refs = {ref: {"role": "toolResult", "scope": "restricted", "version": "v1", "owner": "root",
                      "text": "SECRET", "restricted": True}}
        events = [{"role": "system", "content": [{"type": "reference", "ref": ref}]}]
        expanded, stats = h.expand_refs(events, refs, "Rall", [ref], ["task"])
        self.assertEqual(stats["refused_refs"], 1)
        self.assertNotIn("SECRET", str(expanded))
        self.assertEqual(expanded[0]["content"][0].get("blocked"), "unauthorized")
        refused = [r for r in h.evaluate_parent(
            {"id": "revoked", "allowed_scopes": ["task"], "messages": [
                {"role": "user", "content": "task"},
                {"role": "assistant", "content": "SECRET", "scope": "restricted"}],
             "required_facts": ["task"]}) if r["arm"] == "H3"]
        self.assertTrue(refused)


if __name__ == "__main__":
    unittest.main()
