import json
import types
import unittest

import rk_cache as c

MARK = {"type": "ephemeral", "ttl": "1h"}


class SplitSystem(unittest.TestCase):
    def test_splits_shared_part_with_mark(self):
        text = "Persona\n\nHouse rules\n\nConversation started: Monday, December 14, 2026\nModel: m\n\n**User:** Asha"
        parts = c.split_system(text, MARK)
        self.assertEqual(parts[0], {"type": "text", "text": "Persona\n\nHouse rules", "cache_control": MARK})
        self.assertEqual(parts[1]["text"], "Conversation started: Monday, December 14, 2026\nModel: m\n\n**User:** Asha")
        self.assertNotIn("cache_control", parts[1])
        self.assertIsNot(parts[0]["cache_control"], MARK)

    def test_two_guests_share_the_marked_part(self):
        a = c.split_system("Rules\n\nConversation started: Mon\n\n**User:** A", MARK)
        b = c.split_system("Rules\n\nConversation started: Mon\n\n**User:** B", MARK)
        self.assertEqual(a[0], b[0])

    def test_leaves_other_prompts_alone(self):
        self.assertIsNone(c.split_system("no session line", MARK))
        self.assertIsNone(c.split_system("\n\nConversation started: x", MARK))
        self.assertIsNone(c.split_system([{"type": "text", "text": "x"}], MARK))
        self.assertIsNone(c.split_system(None, MARK))


class UsageLine(unittest.TestCase):
    def test_counts_only(self):
        u = types.SimpleNamespace(input_tokens=40, cache_read_tokens=8000, cache_write_tokens=300, output_tokens=120)
        self.assertEqual(json.loads(c.usage_line("claude-sonnet-5-5", u)),
                         {"model": "claude-sonnet-5-5", "in": 40, "cache_read": 8000, "cache_write": 300, "out": 120})

    def test_missing_fields_are_zero(self):
        self.assertEqual(json.loads(c.usage_line(None, object()))["cache_read"], 0)


if __name__ == "__main__":
    unittest.main()
