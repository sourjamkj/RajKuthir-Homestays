import datetime
import json
import tempfile
import types
import unittest

import rk_cache as c

MARK = {"type": "ephemeral", "ttl": "1h"}


def usage(i=0, r=0, w=0, o=0):
    return types.SimpleNamespace(input_tokens=i, cache_read_tokens=r, cache_write_tokens=w, output_tokens=o)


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

    def test_same_text_with_or_without_the_mark(self):
        # Claude refuses its own thinking when the system prompt's blocks differ between two calls of one turn.
        text = "Persona\n\nConversation started: Mon\n\n**User:** Asha"
        plain, marked = c.split_system(text), c.split_system(text, MARK)
        self.assertEqual([p["text"] for p in plain], [p["text"] for p in marked])
        self.assertFalse(any("cache_control" in p for p in plain))

    def test_leaves_other_prompts_alone(self):
        self.assertIsNone(c.split_system("no session line", MARK))
        self.assertIsNone(c.split_system("\n\nConversation started: x", MARK))
        self.assertIsNone(c.split_system([{"type": "text", "text": "x"}], MARK))
        self.assertIsNone(c.split_system(None, MARK))


class StartsTurn(unittest.TestCase):
    def test_only_a_new_guest_message_starts_a_turn(self):
        tool = {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t", "content": "ok"}]}
        self.assertTrue(c.starts_turn([{"role": "user", "content": "Hi"}]))
        self.assertTrue(c.starts_turn([tool, {"role": "user", "content": [{"type": "text", "text": "Hi"}]}]))
        self.assertFalse(c.starts_turn([tool]))
        self.assertFalse(c.starts_turn([{"role": "assistant", "content": "Hi"}]))
        self.assertFalse(c.starts_turn([]))


class Cost(unittest.TestCase):
    def test_sonnet_with_cache(self):
        usd = c.cost_usd("claude-sonnet-5-5", c.counts(usage(1000, 8000, 2000, 500)))
        self.assertAlmostEqual(usd, (1000 * 2 + 8000 * 0.10 + 2000 * 4 + 500 * 10) / 1e6)

    def test_dated_and_prefixed_ids_and_unknown(self):
        k = c.counts(usage(1_000_000))
        self.assertAlmostEqual(c.cost_usd("claude-haiku-5-5-20261101", k), 0.10)
        self.assertAlmostEqual(c.cost_usd("models/gemini-3.5-flash-lite", k), 0.30)
        self.assertIsNone(c.cost_usd("some-other-model", k))

    def test_nvidia_free_by_default_and_priced_by_env(self):
        k = c.counts(usage(1_000_000, 0, 0, 1_000_000))
        self.assertEqual(c.cost_usd("nvidia/nemotron-3-ultra-550b-a55b", k, {}), 0.0)
        self.assertAlmostEqual(c.cost_usd("nvidia/nemotron-3-ultra-550b-a55b", k, {"RK_NVIDIA_PRICE": "0.25,2"}), 2.25)
        self.assertEqual(c.cost_usd("nemotron-x", k, {"RK_NVIDIA_PRICE": "bad"}), 0.0)

    def test_inr_rate_and_debug_switch(self):
        self.assertEqual(c.usd_inr({"RK_USD_INR": "90"}), 90.0)
        self.assertEqual(c.usd_inr({"RK_USD_INR": "x"}), 88.0)
        self.assertTrue(c.debug_on({}))
        self.assertFalse(c.debug_on({"LLM_DEBUG_LOGS": " OFF "}))


class Record(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.logged = []

    def tearDown(self):
        self.dir.cleanup()

    def rec(self, when, env_extra=None, model="claude-sonnet-5-5"):
        env = {"HERMES_HOME": self.dir.name, "LLM_DEBUG_LOGS": "off", **(env_extra or {})}
        return json.loads(c.record(model, "anthropic", "whatsapp_cloud", usage(100, 8000, 0, 200), 2.34,
                                   session_id="s1", call_no=3, log=self.logged.append, env=env, now=when))

    def test_line_has_counts_and_cost_only(self):
        d = datetime.datetime(2026, 12, 14, 10, tzinfo=c.IST)
        line = self.rec(d)
        self.assertEqual(set(line), {"model", "channel", "in", "cache_read", "cache_write", "out", "sec", "usd", "inr"})
        self.assertEqual(line["channel"], "whatsapp")
        self.assertEqual(line["sec"], 2.3)
        self.assertAlmostEqual(line["inr"], round(line["usd"] * 88, 3))

    def test_debug_adds_fields(self):
        d = datetime.datetime(2026, 12, 14, 10, tzinfo=c.IST)
        line = self.rec(d, {"LLM_DEBUG_LOGS": "on"})
        self.assertEqual(line["call"], 3)
        self.assertEqual(len(line["session"]), 12)
        self.assertIn("day_usd", line)

    def test_day_summary_when_the_day_changes(self):
        d = datetime.datetime(2026, 12, 14, 23, tzinfo=c.IST)
        self.rec(d)
        self.rec(d, model="nvidia/nemotron-3-ultra-550b-a55b")
        self.assertEqual(self.logged, [])
        self.rec(d + datetime.timedelta(hours=2))
        rows = [json.loads(x.split(" ", 1)[1]) for x in self.logged]
        self.assertEqual([r.get("model") for r in rows[:-1]], ["claude-sonnet-5-5", "nvidia/nemotron-3-ultra-550b-a55b"])
        self.assertEqual(rows[0]["day"], "2026-12-14")
        self.assertEqual(rows[0]["calls"], 1)
        self.assertEqual(rows[1]["usd"], 0.0)
        self.assertAlmostEqual(rows[-1]["total_usd"], round(rows[0]["usd"], 4))

    def test_never_raises(self):
        self.assertIn("error", json.loads(c.record("m", "p", "x", usage(), "bad", env={})))


if __name__ == "__main__":
    unittest.main()
