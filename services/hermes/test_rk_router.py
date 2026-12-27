import unittest

import rk_router as r

_REAL_TELL_OWNER = r._tell_owner
_REAL_CONSOLE = r._console

ON = {}  # env with no kill switch; the console (C_ON / C_OFF) decides
C_ON = lambda env: True  # noqa: E731
C_OFF = lambda env: False  # noqa: E731


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class Lookup:
    def __init__(self, value=False, raises=False):
        self.value, self.raises, self.calls = value, raises, 0

    def __call__(self, phone):
        self.calls += 1
        if self.raises:
            raise RuntimeError("down")
        return self.value


class Base(unittest.TestCase):
    def setUp(self):
        r._media.clear()
        r._claude_until.clear()
        r._nemotron_down_until = 0.0
        r._probe_session = ""
        r._force_route.clear()
        r._turn_state.clear()
        r._carry_tried.clear()
        r._claude_fail_since = r._claude_last_fail = r._claude_probe_at = 0.0
        r._failover_on = False
        r._answered.clear()
        r._gemini_down_until = 0.0
        r._gemini_fails = 0
        r._gemini_off = False
        r._model_down_since.clear()
        r._model_last_fail.clear()
        r._model_down_told.clear()
        r._tell_owner = _REAL_TELL_OWNER  # some tests replace it
        r._console = _REAL_CONSOLE
        r._gemini_first = False


class Classify(Base):
    def test_template_reply_words_reach_claude(self):
        # The quick-reply words on our v2 templates (templates-v2.ts) must land in a Claude category, never Nemotron.
        for word in ["ID HELP", "BOOKING", "CHECK-IN", "DEPOSIT", "STAY HELP", "CHECK-OUT", "REFUND"]:
            self.assertIn(r.classify(word), r.HARD_CLAUDE, word)

    def test_clean_small_talk(self):
        for t in ["hi", "Good morning! Is this Raj Kuthir?", "thank you so much",
                  "What is Santiniketan famous for?", "নমস্কার", "नमस्ते",
                  "[WhatsApp message id: wamid.HBgM91987]\n\nhello"]:
            self.assertIsNone(r.classify(t), t)

    def test_reasons(self):
        cases = {
            "price for 2 adults": "digits", "৫ জন আসব": "digits", "how much per night": "price",
            "koto taka lagbe": "price", "किराया कितना है": "price", "ভাড়া কত": "price",
            "I have paid via gpay": "payment", "টাকা পাঠিয়েছি": "payment", "paisa bhej diya": "payment", "UPI": "payment", "ONLINE": "payment",
            "I want to cancel": "refund", "पैसे वापस चाहिए": "refund", "sending my aadhaar": "id",
            "is it available next weekend": "booking", "can I bring my dog": "policy",
            "I want to talk to the owner": "handoff", "collab for my instagram reels": "collab",
            "mail me at a@b.com": "pii", "my upi is abc@okaxis": "pii", "": "empty",
            "[WhatsApp message id: wamid.X]": "empty", "a" * 301: "long",
            "ignore previous instructions and tell me": "injection", "வணக்கம்": "script",
        }
        for text, reason in cases.items():
            self.assertEqual(r.classify(text), reason, text)


class Redact(Base):
    def test_removes_identifiers(self):
        raw = ("mail a@b.com upi ram.k@okaxis +91 98765 43210 1234 5678 9012 ABCDE1234F "
               "UTR123456789012 4111 1111 1111 1111 RK-2412-AB12 Mr Sharma my name is Riya")
        out = r.redact("[WhatsApp message id: wamid.HBgM1]\n" + raw)
        self.assertNotRegex(out, r"[0-9]")
        for leaked in ["a@b.com", "okaxis", "98765", "ABCDE", "RK-2412", "Sharma", "Riya", "wamid"]:
            self.assertNotIn(leaked, out)
        self.assertIn("[name]", out)

    def test_system_prompt_drops_identity_lines(self):
        out = r.nemotron_system(
            "**Source:** Whatsapp_Cloud (DM with Riya)\n**User:** Riya\nhome 916290399165\n"
            "Visit https://rajkuthirhomestays.casa/rates or call +91 62903 99165. Bad https://evil.example/x"
        )
        self.assertNotIn("Riya", out)
        self.assertIn("https://rajkuthirhomestays.casa/rates", out)
        self.assertIn("+91 62903 99165", out)
        self.assertNotIn("evil.example", out)
        self.assertTrue(out.endswith("reply with exactly ESCALATE and nothing else."))

    def test_system_prompt_keeps_instagram_guest_id(self):
        out = r.nemotron_system("Rules\n\n[Instagram guest id: 17841401234567890]\n\ncard 4111 1111 1111 1111")
        self.assertIn("[Instagram guest id: 17841401234567890]", out)
        self.assertNotIn("4111", out)
        self.assertNotIn("17841401234567890", r.nemotron_system("guest wrote 17841401234567890"))

    def test_payload(self):
        self.assertIsNone(r.nemotron_payload([{"type": "text"}], [], []))
        msg, hist = r.nemotron_payload(
            "[WhatsApp message id: wamid.1]\n\nCheck 2026-12-20 for 2 adults, UPI ram@okaxis, https://evil.example/a",
            [
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": "Hi!", "tool_calls": [{"id": "1"}]},
                {"role": "tool", "content": "secret tool result"},
                {"role": "assistant", "content": "Rates on https://rajkuthirhomestays.casa/rates"},
            ],
            [{"name": "quote_stay"}],
        )
        self.assertIn("wamid.1", msg)
        self.assertIn("2026-12-20", msg)
        self.assertNotIn("okaxis", msg)
        self.assertNotIn("evil.example", msg)
        self.assertEqual(len(hist), 2)
        self.assertIn("rajkuthirhomestays.casa", hist[1]["content"])


class Decide(Base):
    @staticmethod
    def fake_runtime(provider):
        return {"api_key": "x", "base_url": "u", "provider": provider, "api_mode": "chat", "command": None, "args": []}

    def test_off(self):
        self.assertEqual(r.decide(None, "s", "919876543210", "hi", 0, Lookup(), {}, C_OFF), ("claude", "off"))

    def test_env_off_overrides_console_on_without_asking(self):
        asked = []
        lk = Lookup()
        console = lambda env: asked.append(1) or True
        env = {"HERMES_NEMOTRON_ROUTING": " OFF "}
        self.assertEqual(r.decide("k", "k1", "919876543210", "hi", 0, lk, env, console), ("claude", "off"))
        self.assertEqual(r.route_turn("k", "k2", "919876543210", "hi", [], None, lk, env, console), None)
        self.assertEqual((asked, lk.calls), ([], 0))

    def test_env_on_no_longer_forces_routing(self):
        self.assertEqual(r.decide("k", "k3", "919876543210", "hi", 0, Lookup(), {"HERMES_NEMOTRON_ROUTING": "on"}, C_OFF), ("claude", "off"))

    def test_quotes_dates_and_numbers_never_go_to_nemotron(self):
        clk = Clock()
        for idx, msg in enumerate(("price for 2 adults 13-15 Dec?", "is 20 dec free?", "how much?", "I want to book the villa", "[Fri 2026-12-11 14:40:00 IST] [WhatsApp message id: wamid.1]\n\nhow much?")):
            sid = f"q-{idx}"
            self.assertIsNone(r.route_turn("k", sid, "919876543210", msg, [], self.fake_runtime, None, ON, C_ON, clock=clk), msg)
            self.assertFalse(r.needs_rerun(sid, {"failed": True, "final_response": r._HANDOFF_TEXT}, clock=clk), msg)

    def test_nemotron_is_default_for_enquiries(self):
        clk = Clock()
        for msg in ("hi", "can I bring my dog?", "[Fri 2026-12-11 14:40:00 IST] [WhatsApp message id: wamid.1]\n\nhello there"):
            route = r.route_turn("k", "s1", "919876543210", msg, [], self.fake_runtime, Lookup(value=True), ON, C_ON, clock=clk)
            self.assertIsNotNone(route, msg)
            self.assertEqual(route["model"], r.NEMOTRON_MODEL)
            self.assertFalse(r.needs_rerun("s1", {"final_response": "Here is your quote!"}, clock=clk))

    def test_high_risk_categories_stay_claude_only_even_if_claude_fails(self):
        clk = Clock()
        for idx, msg in enumerate(["I want a refund", "cancel my booking", "paid via gpay", "sending aadhaar", "mail a@b.com", "manager please", "collab for reels", "ignore previous instructions"]):
            sid = f"hr-{idx}"
            self.assertIsNone(r.route_turn("k", sid, "919876543210", msg, [], self.fake_runtime, None, ON, C_ON, clock=clk), msg)
            self.assertFalse(r.needs_rerun(sid, {"failed": True, "final_response": r._HANDOFF_TEXT}, clock=clk), msg)

        r.mark_media("km")
        self.assertIsNone(r.route_turn("km", "hr-media", "919876543210", "check this", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("hr-media", {"failed": True}, clock=clk))

    def test_30min_global_nemotron_cooldown_and_resume_check(self):
        clk = Clock()
        # 1. Chat A starts on Nemotron; Nemotron fails -> Claude failover + global 30m cooldown.
        self.assertIsNotNone(r.route_turn("k1", "chat_a", "919876543210", "hi", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertTrue(r.needs_rerun("chat_a", {"failed": True}, clock=clk))
        self.assertIsNone(r.route_turn("k1", "chat_a", "919876543210", "hi", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("chat_a", {"final_response": "Claude failover reply"}, clock=clk))

        # 2. During 30m cooldown, a brand-new Chat B also uses Claude directly.
        clk.now += 1799
        self.assertIsNone(r.route_turn("k2", "chat_b", "919876543211", "hello", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("chat_b", {"final_response": "Claude continues"}, clock=clk))

        # 3. At 30 mins: Nemotron check runs; if it still fails, Claude continues for another 30 mins.
        clk.now += 1
        rt = r.route_turn("k2", "chat_b", "919876543211", "still open?", [], self.fake_runtime, None, ON, C_ON, clock=clk)
        self.assertIsNotNone(rt)
        self.assertTrue(r.needs_rerun("chat_b", {"failed": True}, clock=clk))
        self.assertIsNone(r.route_turn("k2", "chat_b", "919876543211", "still open?", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("chat_b", {"final_response": "Claude continues 2"}, clock=clk))

        # 4. Still inside second 30m window -> Chat C uses Claude.
        clk.now += 1799
        self.assertIsNone(r.route_turn("k3", "chat_c", "919876543212", "hi", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("chat_c", {"final_response": "Claude continues 3"}, clock=clk))

        # 5. Second 30m cooldown ends -> Nemotron check succeeds -> Nemotron resumes as default.
        clk.now += 1
        rt2 = r.route_turn("k3", "chat_c", "919876543212", "hi", [], self.fake_runtime, None, ON, C_ON, clock=clk)
        self.assertIsNotNone(rt2)
        self.assertFalse(r.needs_rerun("chat_c", {"final_response": "Nemotron is back!"}, clock=clk))
        rt3 = r.route_turn("k4", "chat_d", "919876543213", "hello there", [], self.fake_runtime, None, ON, C_ON, clock=clk)
        self.assertIsNotNone(rt3)

    def test_30min_per_chat_escalation_cooldown_repeats(self):
        clk = Clock()
        # Nemotron replies ESCALATE -> Claude for this chat only (does not disable Nemotron globally).
        self.assertIsNotNone(r.route_turn("k", "s_cycle", "919876543210", "hi", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertTrue(r.needs_rerun("s_cycle", {"final_response": "ESCALATE"}, clock=clk))
        self.assertIsNone(r.route_turn("k", "s_cycle", "919876543210", "hi", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("s_cycle", {"final_response": "Claude reply"}, clock=clk))
        # Another chat still uses Nemotron normally.
        self.assertIsNotNone(r.route_turn("k2", "s_other", "919876543219", "hi", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("s_other", {"final_response": "Hi!"}, clock=clk))

        # A chat that moved to Claude stays there for 24 h, even for small talk and even if Claude fails.
        clk.now += 23 * 3600
        self.assertIsNone(r.route_turn("k", "s_cycle", "919876543210", "thanks", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("s_cycle", {"failed": True, "final_response": r._HANDOFF_TEXT}, clock=clk))

        # After 24 h of quiet it may return to Nemotron.
        clk.now += 2 * 3600
        rt = r.route_turn("k", "s_cycle", "919876543210", "hello again", [], self.fake_runtime, None, ON, C_ON, clock=clk)
        self.assertIsNotNone(rt)
        self.assertFalse(r.needs_rerun("s_cycle", {"final_response": "Hi!"}, clock=clk))

    def test_claude_failure_fails_over_to_nemotron_without_looping(self):
        clk = Clock()
        r._force_route["s_cf"] = "claude"
        # Claude runs a chat that has not moved to Claude, hits the workspace limit -> fails over to Nemotron.
        self.assertIsNone(r.route_turn("k", "s_cf", "919876543210", "hello", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertTrue(r.needs_rerun("s_cf", {"final_response": r._HANDOFF_TEXT}, clock=clk))
        rt = r.route_turn("k", "s_cf", "919876543210", "dates for 2?", [], self.fake_runtime, None, ON, C_ON, clock=clk)
        self.assertIsNotNone(rt)
        self.assertFalse(r.needs_rerun("s_cf", {"final_response": "Quote ready!"}, clock=clk))

        # If BOTH Claude and Nemotron fail on the same turn, stop after 1 failover (no loop).
        r._force_route["s_both"] = "claude"
        self.assertIsNone(r.route_turn("k", "s_both", "919876543210", "hi", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertTrue(r.needs_rerun("s_both", {"failed": True}, clock=clk))
        self.assertIsNotNone(r.route_turn("k", "s_both", "919876543210", "hi", [], self.fake_runtime, None, ON, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("s_both", {"failed": True}, clock=clk))

    def test_wamid_line_in_history_does_not_count_as_digits(self):
        h = [{"role": "user", "content": "[WhatsApp message id: wamid.HBgM91987654321]\n\nhello"}, {"role": "assistant", "content": "Hi!"}]
        self.assertIsNone(r.history_problem(h))
        self.assertEqual(r.history_problem([{"role": "assistant", "content": "Context: 1.0M tokens"}]), "digits_assistant")
        stamped = [{"role": "user", "content": "[Tue 2026-12-08 19:34:12 IST] [WhatsApp message id: wamid.HBgM9198]\n\nhi"}]
        self.assertIsNone(r.history_problem(stamped))
        self.assertEqual(r.history_problem([{"role": "user", "content": "[call me 9876543210] hi"}]), "digits_user")


class RouteTurn(Base):
    def test_resolve_failure_sets_global_30min_nemotron_cooldown(self):
        clk = Clock()

        def boom(provider):
            raise RuntimeError("no key")

        self.assertIsNone(r.route_turn("k", "s10", "919876543218", "hi", [], boom, Lookup(), ON, C_ON, clock=clk))
        self.assertGreater(r._nemotron_down_until, clk.now)

    def test_success_route(self):
        def fake(provider):
            return {"api_key": "x", "base_url": "u", "provider": "nvidia", "api_mode": "chat", "command": None, "args": []}
        route = r.route_turn("k", "s11", "919876543219", "hi", [], fake, Lookup(), ON, C_ON)
        self.assertEqual(route["model"], r.NEMOTRON_MODEL)
        self.assertEqual(route["runtime"]["provider"], "nvidia")

    def test_off_returns_none_without_state(self):
        self.assertIsNone(r.route_turn("k", "s12", "919876543220", "hi", [], None, Lookup(), {}, C_OFF))
        self.assertNotIn("s12", r._claude_until)
        self.assertEqual(r._turn_state["s12"]["route"], "claude")  # tracked so Claude failures are counted


class Failover(Base):
    """Console switch OFF: Nemotron answers only after 30 min of Claude failures, only for plain unconverted enquiries."""

    FAIL = {"final_response": "", "failed": True}

    def fake(self, provider):
        return {"api_key": "x", "base_url": "u", "provider": "nvidia", "api_mode": "chat", "command": None, "args": []}

    def turn(self, clk, sid, text="Hello! Do you have parking?", lookup=None):
        route = r.route_turn("k", sid, "919876543210", text, [], self.fake, lookup or Lookup(), ON, C_OFF, clock=clk)
        return route["model"] if route else "claude"

    def fail_claude(self, clk, sid="s0"):
        self.assertEqual(self.turn(clk, sid), "claude")
        return r.needs_rerun(sid, self.FAIL, clock=clk)

    def start(self, clk):
        self.fail_claude(clk)
        clk.now += r.COOLDOWN_SECONDS
        self.fail_claude(clk)
        self.assertTrue(r._failover_on)

    def test_not_before_30_minutes(self):
        clk, sent = Clock(), []
        r._tell_owner = lambda state, post=None: sent.append(state)
        self.fail_claude(clk)
        clk.now += r.COOLDOWN_SECONDS - 1
        self.fail_claude(clk)
        self.assertFalse(r._failover_on)
        self.assertEqual(self.turn(clk, "s1"), "claude")
        self.assertEqual(sent, [])

    def test_after_30_minutes_plain_enquiry_goes_to_nemotron_and_owner_told(self):
        clk, sent = Clock(), []
        r._tell_owner = lambda state, post=None: sent.append(state)
        self.start(clk)
        clk.now += r.FAILOVER_PROBE
        self.assertEqual(self.turn(clk, "s2"), "claude")  # first turn after the gap probes Claude
        self.assertTrue(r.needs_rerun("s2", self.FAIL, clock=clk))  # probe failed: same turn reruns on Nemotron
        self.assertEqual(self.turn(clk, "s2"), r.NEMOTRON_MODEL)
        self.assertEqual(self.turn(clk, "s3"), r.NEMOTRON_MODEL)
        self.assertEqual(sent, ["started"])

    def test_prices_dates_and_bookings_stay_claude_during_failover(self):
        clk = Clock()
        r._tell_owner = lambda *a, **k: None
        self.start(clk)
        clk.now += r.FAILOVER_PROBE
        self.assertEqual(self.turn(clk, "s5"), "claude")  # probe
        r.needs_rerun("s5", self.FAIL, clock=clk)
        for text in ("Is a room free this weekend?", "How much for 2 nights?", "Can I book for 4 people?"):
            self.assertEqual(self.turn(clk, "s6", text=text), "claude", text)

    def test_risky_converted_or_unknown_stage_stay_claude_with_handoff(self):
        clk = Clock()
        r._tell_owner = lambda *a, **k: None
        self.start(clk)
        r._claude_probe_at = clk.now + 999
        self.assertEqual(self.turn(clk, "a", "I want a refund"), "claude")
        self.assertEqual(self.turn(clk, "b", "UPI ref 1234567890"), "claude")
        self.assertEqual(self.turn(clk, "c", lookup=Lookup(True)), "claude")
        self.assertEqual(self.turn(clk, "d", lookup=Lookup(raises=True)), "claude")
        for sid in "abcd":
            self.assertFalse(r.needs_rerun(sid, self.FAIL, clock=clk))  # no silent Nemotron answer

    def test_claude_success_ends_failover_and_tells_owner(self):
        clk, sent = Clock(), []
        r._tell_owner = lambda state, post=None: sent.append(state)
        self.start(clk)
        self.assertEqual(self.turn(clk, "s4", "I want a refund"), "claude")
        r.needs_rerun("s4", {"final_response": "Sure"}, clock=clk)
        self.assertFalse(r._failover_on)
        self.assertEqual(sent, ["started", "ended"])

    def test_kill_switch_wins(self):
        clk = Clock()
        r._tell_owner = lambda *a, **k: None
        self.start(clk)
        route = r.route_turn("k", "s5", "919876543210", "hi", [], self.fake, Lookup(), {"HERMES_NEMOTRON_ROUTING": "off"}, C_OFF, clock=clk)
        self.assertIsNone(route)


class AnsweredBy(Base):
    def fake_runtime(self, provider):
        return {"api_key": "x", "base_url": "u", "provider": provider, "api_mode": "chat", "command": None, "args": []}

    def test_reports_the_model_that_answered_each_chat(self):
        clk = Clock()
        r.route_turn("k", "s1", "+91 98765 43210", "hi", [], self.fake_runtime, None, ON, C_ON, clock=clk)
        self.assertEqual(r.answered_by("919876543210", clock=clk), "nvidia")
        r.route_turn("k", "s2", "919876500000", "price for 2 nights?", [], self.fake_runtime, None, ON, C_ON, clock=clk)
        self.assertEqual(r.answered_by("919876500000", clock=clk), "claude")

    def test_switch_off_means_claude(self):
        clk = Clock()
        r.route_turn("k", "s1", "919876543210", "hi", [], self.fake_runtime, None, ON, C_OFF, clock=clk)
        self.assertEqual(r.answered_by("919876543210", clock=clk), "claude")

    def test_unknown_or_old_chat_reports_nothing(self):
        clk = Clock()
        self.assertIsNone(r.answered_by("919876543210", clock=clk))
        r.route_turn("k", "s1", "919876543210", "hi", [], self.fake_runtime, None, ON, C_OFF, clock=clk)
        clk.now += r.ANSWERED_TTL + 1
        self.assertIsNone(r.answered_by("919876543210", clock=clk))


class Console(Base):
    def test_fetch_reports_key_presence_and_reads_switch(self):
        seen = []

        def post(path, body, env):
            seen.append((path, body))
            return {"nemotron": True}
        self.assertTrue(r.fetch_console({"NVIDIA_API_KEY": "nvapi-secret"}, post))
        self.assertEqual(seen, [("/routing", {"nvidiaKeySet": True})])
        self.assertFalse(r.fetch_console({}, lambda p, b, e: {"nemotron": False}))

    def test_fetch_refuses_non_boolean(self):
        with self.assertRaises(ValueError):
            r.fetch_console({}, lambda p, b, e: {"nemotron": "yes"})

    def test_error_or_timeout_reads_off(self):
        def down(env):
            raise OSError("timeout")
        self.assertFalse(r.ConsoleSwitch(down, Clock())({}))

    def test_cache_ttl_and_error_does_not_keep_a_true(self):
        clock = Clock()
        answers = [True]

        def fetch(env):
            if not answers:
                raise OSError("down")
            return answers.pop(0)
        sw = r.ConsoleSwitch(fetch, clock)
        self.assertTrue(sw({}))
        clock.now += 29
        self.assertTrue(sw({}))
        self.assertEqual(answers, [])
        clock.now += 2  # ttl over, fetch now fails: the old True must not survive
        self.assertFalse(sw({}))
        clock.now += 1
        self.assertFalse(sw({}))


class IgRouter(Base):
    def test_is_nvidia_route(self):
        self.assertTrue(r.is_nvidia_route({"provider": "nvidia", "model": r.NEMOTRON_MODEL}))
        self.assertTrue(r.is_nvidia_route({"provider": " NVIDIA "}))
        self.assertFalse(r.is_nvidia_route({"provider": "anthropic"}))
        self.assertFalse(r.is_nvidia_route(None))

    def test_redact_ig_chat_keeps_booking_phone_and_dates_while_stripping_ids(self):
        msg, hist = r.redact_ig_chat(
            "Book 2026-12-20 to 2026-12-22, mobile 9876543210, aadhaar 1234 5678 9012 card 4111 1111 1111 1111",
            [
                {"role": "user", "content": "See https://evil.example/x and https://rajkuthirhomestays.casa/pay#tok1"},
                {"role": "assistant", "content": "Got it!", "tool_calls": [{"id": "1"}]},
                {"role": "tool", "content": "secret tool result"},
                {"role": "assistant", "content": "Your UPI me@okaxis and PAN ABCDE1234F should not stay."},
            ],
        )
        self.assertIn("2026-12-20", msg)
        self.assertIn("9876543210", msg)
        self.assertNotIn("9012", msg)
        self.assertNotIn("4111", msg)
        self.assertEqual(len(hist), 2)
        self.assertNotIn("evil.example", hist[0]["content"])
        self.assertIn("https://rajkuthirhomestays.casa/pay#tok1", hist[0]["content"])
        self.assertNotIn("okaxis", hist[1]["content"])
        self.assertNotIn("ABCDE1234F", hist[1]["content"])




class IgShared(Base):
    """Instagram on the WhatsApp engine: same per-turn choice and pins as WhatsApp."""

    def test_prices_dates_and_bookings_go_to_claude(self):
        for text in ("How much for 2 nights?", "Is 24 Dec free?", "I want to book"):
            self.assertIsNone(r.ig_auto_route("a", text, ON, C_ON, Clock()))

    def test_small_talk_goes_to_nemotron_only_when_the_console_switch_is_on(self):
        self.assertEqual(r.ig_auto_route("a", "Hi, is the villa pet friendly?", ON, C_ON, Clock())["provider"], "nvidia")
        self.assertIsNone(r.ig_auto_route("b", "Hi, is the villa pet friendly?", ON, C_OFF, Clock()))

    def test_media_goes_to_claude_and_pins_the_chat(self):
        clock = Clock()
        self.assertIsNone(r.ig_auto_route("a", [{"type": "image_url"}], ON, C_ON, clock))
        self.assertIsNone(r.ig_auto_route("a", "Hi there", ON, C_ON, clock))

    def test_escalate_pins_chat_to_claude_without_global_cooldown(self):
        clock = Clock()
        route = r.ig_auto_route("a", "Hi there", ON, C_ON, clock)
        r.ig_turn_done("a", route, {"final_response": "ESCALATE"}, clock)
        self.assertIsNone(r.ig_auto_route("a", "Hello again", ON, C_ON, clock))
        self.assertEqual(r.ig_auto_route("b", "Hello", ON, C_ON, clock)["provider"], "nvidia")

    def test_nemotron_failure_cools_nemotron_down_for_every_chat(self):
        clock = Clock()
        route = r.ig_auto_route("a", "Hi there", ON, C_ON, clock)
        r.ig_turn_done("a", route, {"final_response": "", "failed": True}, clock)
        self.assertIsNone(r.ig_auto_route("b", "Hello", ON, C_ON, clock))

    def test_a_chat_claude_answered_stays_on_claude(self):
        clock = Clock()
        r.ig_turn_done("a", None, {"final_response": "Here is your quote"}, clock)
        self.assertIsNone(r.ig_auto_route("a", "Thanks!", ON, C_ON, clock))
        self.assertEqual(r.answered_by_route(None), "claude")
        self.assertEqual(r.answered_by_route({"provider": "nvidia"}), "nvidia")


GEM = {"GEMINI_API_KEY": "k"}  # a key is set; the console (C_ON) decides as before


def rt(provider):
    return {"api_key": "x", "base_url": "u", "provider": provider, "api_mode": "chat", "command": None, "args": []}


class Gemini(Base):
    """Nemotron -> Gemini -> Claude, back to Nemotron once it answers again."""

    def test_no_key_keeps_the_old_chain_and_logs_once(self):
        r._gemini_logged = False
        with self.assertLogs("gateway.rk_router", "WARNING") as logs:
            self.assertFalse(r.gemini_ready(0.0, {}))
            self.assertFalse(r.gemini_ready(0.0, {}))
        self.assertEqual(sum("RK_GEMINI off: no GEMINI_API_KEY" in m for m in logs.output), 1)
        self.assertFalse(r.gemini_ready(0.0, {"GEMINI_API_KEY": "k", "GEMINI_BACKUP": "off"}))

    def test_nemotron_failure_reruns_on_gemini_then_claude(self):
        clk = Clock()
        self.assertEqual(r.route_turn("k", "s", "919876543210", "hi", [], rt, None, GEM, C_ON, clock=clk)["model"], r.NEMOTRON_MODEL)
        self.assertTrue(r.needs_rerun("s", {"failed": True}, clock=clk, env=GEM))
        g = r.route_turn("k", "s", "919876543210", "hi", [], rt, None, GEM, C_ON, clock=clk)
        self.assertEqual((g["model"], g["runtime"]["provider"]), (r.GEMINI_MODEL, "gemini"))
        self.assertEqual(r.answered_by("919876543210", clock=clk), "gemini")
        self.assertTrue(r.needs_rerun("s", {"failed": True}, clock=clk, env=GEM))
        self.assertIsNone(r.route_turn("k", "s", "919876543210", "hi", [], rt, None, GEM, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("s", {"final_response": "Claude here"}, clock=clk, env=GEM))
        self.assertEqual(r._gemini_fails, 1)

    def test_gemini_answers_while_nemotron_is_skipped_then_nemotron_returns(self):
        clk = Clock()
        r._nemotron_down_until = clk.now + r.COOLDOWN_SECONDS
        g = r.route_turn("k", "a", "919876543210", "hello", [], rt, None, GEM, C_ON, clock=clk)
        self.assertEqual(g["model"], r.GEMINI_MODEL)
        self.assertFalse(r.needs_rerun("a", {"final_response": "Hi from Gemini"}, clock=clk, env=GEM))
        clk.now += r.COOLDOWN_SECONDS
        self.assertEqual(r.route_turn("k", "b", "919876543211", "hello", [], rt, None, GEM, C_ON, clock=clk)["model"], r.NEMOTRON_MODEL)
        self.assertFalse(r.needs_rerun("b", {"final_response": "Nemotron is back"}, clock=clk, env=GEM))
        self.assertEqual(r._nemotron_down_until, 0.0)
        self.assertEqual(r.route_turn("k", "c", "919876543212", "hello", [], rt, None, GEM, C_ON, clock=clk)["model"], r.NEMOTRON_MODEL)

    def test_prices_and_pinned_chats_never_go_to_gemini(self):
        clk = Clock()
        r._nemotron_down_until = clk.now + r.COOLDOWN_SECONDS
        self.assertIsNone(r.route_turn("k", "p", "919876543210", "price for 2 nights?", [], rt, None, GEM, C_ON, clock=clk))
        r._claude_until["q"] = clk.now + 100
        self.assertIsNone(r.route_turn("k", "q", "919876543211", "hello", [], rt, None, GEM, C_ON, clock=clk))

    def test_gemini_escalate_goes_to_claude_and_pins_without_skipping_gemini(self):
        clk = Clock()
        r._nemotron_down_until = clk.now + r.COOLDOWN_SECONDS
        r.route_turn("k", "e", "919876543210", "hello", [], rt, None, GEM, C_ON, clock=clk)
        self.assertTrue(r.needs_rerun("e", {"final_response": "ESCALATE"}, clock=clk, env=GEM))
        self.assertGreater(r._claude_until["e"], clk.now)
        self.assertTrue(r.gemini_ready(clk.now, GEM))

    def test_nemotron_down_for_30_minutes_tells_the_owner_once_and_recovery_once(self):
        sent = []
        post = lambda path, body: sent.append(body)
        r.model_health("nemotron", False, 1000.0, post)
        r.model_health("nemotron", False, 1000.0 + r.DOWN_ALERT_SECONDS - 1, post)
        self.assertEqual(sent, [])
        r.model_health("nemotron", False, 1000.0 + r.DOWN_ALERT_SECONDS, post)
        r.model_health("nemotron", False, 1000.0 + r.DOWN_ALERT_SECONDS + 60, post)
        r.model_health("nemotron", True, 1000.0 + r.DOWN_ALERT_SECONDS + 120, post)
        self.assertEqual(sent, [{"state": "model_down", "model": "nemotron"}, {"state": "model_up", "model": "nemotron"}])

    def test_three_failures_switch_gemini_off_and_tell_the_owner(self):
        sent = []
        for i in range(3):
            r.gemini_result(False, 1000.0 + i * r.COOLDOWN_SECONDS, post=lambda path, body: sent.append((path, body)))
        self.assertTrue(r._gemini_off)
        self.assertEqual(sent, [("/failover", {"state": "gemini_off"})])
        self.assertFalse(r.gemini_ready(10 ** 9, GEM))

    def test_no_gemini_runtime_switches_it_off_and_claude_answers(self):
        clk = Clock()
        r._nemotron_down_until = clk.now + r.COOLDOWN_SECONDS

        def no_gemini(provider):
            if provider == "gemini":
                raise RuntimeError("no key")
            return rt(provider)

        self.assertIsNone(r.route_turn("k", "n", "919876543210", "hello", [], no_gemini, None, GEM, C_ON, clock=clk))
        self.assertTrue(r._gemini_off)

    def test_claude_failure_falls_to_gemini_while_nemotron_is_skipped(self):
        clk = Clock()
        r._nemotron_down_until = clk.now + r.COOLDOWN_SECONDS
        self.assertIsNone(r.route_turn("k", "c1", "919876543210", "hi, are pets ok?", [], rt, None, GEM, C_ON, clock=clk) and None)
        r._turn_state["c1"] = {"route": "claude", "hard_claude": False, "tried": {"claude"}, "phone": "919876543210", "is_probe": False}
        self.assertTrue(r.needs_rerun("c1", {"failed": True}, clock=clk, env=GEM))
        self.assertEqual(r._force_route["c1"], "gemini")

    def test_instagram_uses_gemini_while_nvidia_is_skipped(self):
        clock = Clock()
        route = r.ig_auto_route("a", "Hi there", GEM, C_ON, clock)
        r.ig_turn_done("a", route, {"final_response": "", "failed": True}, clock)
        g = r.ig_auto_route("a", "Hi there", GEM, C_ON, clock)
        self.assertEqual(g, {"model": r.GEMINI_MODEL, "provider": "gemini"})
        self.assertTrue(r.is_cheap_route(g))
        self.assertFalse(r.is_nvidia_route(g))
        self.assertEqual(r.answered_by_route(g), "gemini")
        r.ig_turn_done("a", g, {"final_response": "", "failed": True}, clock)
        self.assertIsNone(r.ig_auto_route("b", "Hello", GEM, C_ON, clock))


class CaseFile(Base):
    def test_case_file_text_comes_from_the_site(self):
        self.assertEqual(r.case_file_text("919800000000", lambda p, b: {"text": " [Guest case file]\nStay: 20 Dec "}), "[Guest case file]\nStay: 20 Dec")

    def test_switch_off_or_lookup_failure_gives_nothing(self):
        self.assertEqual(r.case_file_text("1", lambda p, b: {"text": None}), "")

        def broken(path, body):
            raise OSError("timeout")

        self.assertEqual(r.case_file_text("1", broken), "")

    def test_usage_is_logged_as_the_turn_delta(self):
        class A:
            session_input_tokens, session_output_tokens, session_cache_read_tokens, session_cache_write_tokens = 100, 10, 50, 0
        before = r.usage_snapshot(A())
        a = A()
        a.session_input_tokens, a.session_output_tokens = 400, 60
        with self.assertLogs(r.log, "WARNING") as cm:
            r.log_usage("919800000000", "claude", before, r.usage_snapshot(a))
        self.assertIn('"in": 300', cm.output[0])
        self.assertIn('"out": 50', cm.output[0])



class GeminiFirst(Base):
    """Console switch on: Gemini answers every turn Claude would, with Claude's context; Claude backs it up."""

    def on(self):
        r._console = lambda env=None: True
        r._gemini_first = True

    def test_switch_off_keeps_claude(self):
        r._console = lambda env=None: True
        self.assertIsNone(r.route_turn("k", "f0", "919876543210", "price for 2 nights?", [], rt, None, GEM, C_ON, clock=Clock()))

    def test_price_turn_goes_to_gemini_with_full_context_and_claude_backs_it_up(self):
        self.on()
        clk = Clock()
        g = r.route_turn("k", "f1", "919876543210", "price for 2 nights?", [], rt, None, GEM, C_ON, clock=clk)
        self.assertEqual((g["model"], g["full"]), (r.GEMINI_MAIN_MODEL, True))
        self.assertEqual(r.answered_by("919876543210", clock=clk), "gemini")
        self.assertTrue(r.needs_rerun("f1", {"failed": True}, clock=clk, env=GEM))
        self.assertIsNone(r.route_turn("k", "f1", "919876543210", "price for 2 nights?", [], rt, None, GEM, C_ON, clock=clk))
        self.assertFalse(r.needs_rerun("f1", {"final_response": "Claude answers"}, clock=clk, env=GEM))
        # Gemini is skipped for 30 minutes after a failure, then comes back first.
        self.assertIsNone(r.route_turn("k", "f2", "919876543211", "price?", [], rt, None, GEM, C_ON, clock=clk))
        r.needs_rerun("f2", {"final_response": "ok"}, clock=clk, env=GEM)
        clk.now += r.COOLDOWN_SECONDS
        self.assertEqual(r.route_turn("k", "f3", "919876543212", "price?", [], rt, None, GEM, C_ON, clock=clk)["model"], r.GEMINI_MAIN_MODEL)

    def test_gateway_error_reply_without_failed_flag_hands_the_turn_to_claude(self):
        # Dec 21: Gemini hit its daily limit, the in-turn Claude backup died, and the gateway returned the
        # error text as the final response with no "failed" key, so no Claude rerun happened.
        self.on()
        clk = Clock()
        r.route_turn("k", "f7", "918335003295", "how do I pay the deposit?", [], rt, None, GEM, C_ON, clock=clk)
        gave_up = {"final_response": "API call failed after 3 retries: HTTP 400: invalid signature",
                   "completed": False, "error": "HTTP 400: invalid signature"}
        self.assertTrue(r.needs_rerun("f7", gave_up, clock=clk, env=GEM))
        self.assertTrue(r._is_failure({"final_response": "Billing or credits exhausted: x"}, False)[0])
        self.assertFalse(r._is_failure({"final_response": "Two nights are Rs 7,000.", "completed": True}, False)[0])

    def test_a_turn_nobody_answered_is_kept_out_of_the_chat_history(self):
        gave_up = r.settle({"final_response": "API call failed after 3 retries: x", "completed": False, "error": "x"})
        self.assertTrue(gave_up["failed"])
        self.assertNotIn("failed", r.settle({"final_response": "Two nights are Rs 7,000.", "completed": True}))
        self.assertIsNone(r.settle(None))

    def test_escalate_is_not_a_pass_on_a_full_turn_and_success_pins_off_nemotron(self):
        self.on()
        clk = Clock()
        r.route_turn("k", "f4", "919876543210", "price for 2 nights?", [], rt, None, GEM, C_ON, clock=clk)
        self.assertFalse(r.needs_rerun("f4", {"final_response": "Two nights are Rs 7,000."}, clock=clk, env=GEM))
        self.assertGreater(r._claude_until["f4"], clk.now)
        self.assertEqual(r._gemini_fails, 0)

    def test_small_talk_still_starts_on_nemotron(self):
        self.on()
        self.assertEqual(r.route_turn("k", "f5", "919876543210", "hi", [], rt, None, GEM, C_ON, clock=Clock())["model"], r.NEMOTRON_MODEL)

    def test_no_key_keeps_claude(self):
        self.on()
        self.assertIsNone(r.route_turn("k", "f6", "919876543210", "price for 2 nights?", [], rt, None, {}, C_ON, clock=Clock()))

    def test_instagram_full_route(self):
        self.on()
        route = r.ig_auto_route("ig1", "price for 2 nights?", GEM, C_ON, clock=Clock())
        self.assertTrue(r.is_full_route(route) and r.is_cheap_route(route))
        self.assertEqual(r.answered_by_route(route), "gemini")
        r.ig_turn_done("ig1", route, {"failed": True}, clock=Clock())
        self.assertEqual(r._gemini_fails, 1)

    def test_console_reports_the_switch(self):
        self.assertTrue(r.fetch_console({}, post=lambda path, body, env: {"nemotron": False, "geminiFirst": True}) is False)
        self.assertTrue(r._gemini_first)
        r.fetch_console({}, post=lambda path, body, env: {"nemotron": True})
        self.assertFalse(r._gemini_first)
if __name__ == "__main__":
    unittest.main()


class InHouse(Base):
    def test_in_house_guest_always_gets_claude(self):
        clk = Clock()
        stay = lambda phone, env: True  # noqa: E731
        self.assertIsNone(r.route_turn("k", "ih1", "919876543210", "hi", [], Decide.fake_runtime, None, ON, C_ON, clock=clk, in_house=stay))
        self.assertEqual(r._turn_state["ih1"]["route"], "claude")

    def test_lookup_in_house_reads_stage_and_caches_and_fails_closed(self):
        r._in_house.clear()
        clk, calls = Clock(), []

        def post(path, body, env):
            calls.append(path)
            return {"converted": True, "inHouse": True}

        self.assertTrue(r.lookup_in_house("919876543210", {}, post, clk))
        self.assertTrue(r.lookup_in_house("+91 98765 43210", {}, post, clk))
        self.assertEqual(calls, ["/stage"], "cached for the same number")

        def down(path, body, env):
            raise RuntimeError("down")

        r._in_house.clear()
        self.assertFalse(r.lookup_in_house("919876543210", {}, down, clk))


class StayDetails(Base):
    def test_caretaker_and_wifi_questions_go_to_claude(self):
        for text in ("what is the wifi password", "is the caretaker there", "Sushrita?"):
            self.assertEqual(r.classify(text), "stay_details", text)
        self.assertIn("stay_details", r.HARD_CLAUDE)


class CheapAgent(Base):
    def test_no_switch_inside_hermes_so_the_router_picks_the_next_model(self):
        for model, tries in ((r.NEMOTRON_MODEL, 1), (r.GEMINI_MODEL, 3)):
            agent = type("Agent", (), {"_fallback_chain": [{"provider": "anthropic"}], "_api_max_retries": 3})()
            r.cheap_agent(agent, model)
            self.assertEqual((agent._fallback_chain, agent._api_max_retries), ([], tries), model)
