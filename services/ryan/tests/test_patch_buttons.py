"""Run after patch_buttons.py in the hermes image: the marker parser and the owner-only gate."""
import asyncio, os, unittest
from types import SimpleNamespace as NS
from unittest import mock
from plugins.platforms.telegram import adapter as a


class Buttons(unittest.TestCase):
    def test_split(self):
        t, r = a._rk_split_buttons('Hi\n\n@@rk-buttons [[["Go","rk:ask:ab12"]]]')
        self.assertEqual((t, r), ("Hi", [[("Go", "rk:ask:ab12")]]))
        self.assertEqual(a._rk_split_buttons("plain")[1], None)
        self.assertEqual(a._rk_split_buttons("x @@rk-buttons [1]")[1], None)  # must be its own line
        self.assertEqual(a._rk_split_buttons("x\n@@rk-buttons not json"), ("x", None))  # raw line never shown
        # Hermes cron wraps output with a header and footer: the line is not last
        wrapped = 'Cronjob Response: rk\n----\n\nDue: 1\n@@rk-buttons [[["Go","rk:ask:ab12"]]]\n\nTo stop, message me.'
        t, r = a._rk_split_buttons(wrapped)
        self.assertEqual(r, [[("Go", "rk:ask:ab12")]])
        self.assertNotIn("@@rk-buttons", t)

    def test_only_owner_in_private_chat(self):
        q = NS(from_user=NS(id=999), answer=mock.AsyncMock(), edit_message_text=mock.AsyncMock())
        ad = object.__new__(a.TelegramAdapter)
        ad._is_callback_user_authorized = lambda *x, **k: True
        with mock.patch.dict(os.environ, {"TELEGRAM_HOME_CHANNEL": "111"}):
            asyncio.run(ad._rk_callback(q, "rk:go:ab12", 111, "private", None, "x"))
        q.answer.assert_awaited_with(text="Not authorized.")
        q.edit_message_text.assert_not_awaited()

    def test_owner_tap_runs_script_and_edits_message(self):
        q = NS(from_user=NS(id=111), answer=mock.AsyncMock(), edit_message_text=mock.AsyncMock())
        ad = object.__new__(a.TelegramAdapter)
        ad._is_callback_user_authorized = lambda *x, **k: True
        proc = mock.Mock(communicate=mock.AsyncMock(return_value=(b'Sure?\n@@rk-buttons [[["Yes","rk:go:ab12"]]]', b"")))
        with mock.patch.dict(os.environ, {"TELEGRAM_HOME_CHANNEL": "111"}), \
             mock.patch("asyncio.create_subprocess_exec", mock.AsyncMock(return_value=proc)) as run:
            asyncio.run(ad._rk_callback(q, "rk:ask:ab12", 111, "private", None, "x"))
        self.assertEqual(run.await_args.args[-3:], ("--tap", "ask", "ab12"))
        self.assertEqual(q.edit_message_text.await_args.kwargs["text"], "Sure?")

    def test_outbox_retry_tap_runs_outbox_script(self):
        q = NS(from_user=NS(id=111), answer=mock.AsyncMock(), edit_message_text=mock.AsyncMock())
        ad = object.__new__(a.TelegramAdapter)
        ad._is_callback_user_authorized = lambda *x, **k: True
        proc = mock.Mock(communicate=mock.AsyncMock(return_value=(b"Retry started. Status now: sent.", b"")))
        mid = "11111111-2222-3333-4444-555555555555"
        with mock.patch.dict(os.environ, {"TELEGRAM_HOME_CHANNEL": "111"}), \
             mock.patch("asyncio.create_subprocess_exec", mock.AsyncMock(return_value=proc)) as run:
            asyncio.run(ad._rk_callback(q, f"wm:r:{mid}", 111, "private", None, "x"))
        self.assertIn("/data/hermes/scripts/outbox.py", run.await_args.args)
        self.assertEqual(run.await_args.args[-3:], ("--tap", "r", mid))

    def test_collab_approve_tap_runs_collab_script(self):
        q = NS(from_user=NS(id=111), answer=mock.AsyncMock(), edit_message_text=mock.AsyncMock())
        ad = object.__new__(a.TelegramAdapter)
        ad._is_callback_user_authorized = lambda *x, **k: True
        proc = mock.Mock(communicate=mock.AsyncMock(return_value=(b"Approved @creator: created RK-1234-5678", b"")))
        cid = "11111111-2222-3333-4444-555555555555"
        with mock.patch.dict(os.environ, {"TELEGRAM_HOME_CHANNEL": "111"}), \
             mock.patch("asyncio.create_subprocess_exec", mock.AsyncMock(return_value=proc)) as run:
            asyncio.run(ad._rk_callback(q, f"cl:a:{cid}", 111, "private", None, "x"))
        self.assertIn("/data/hermes/scripts/collab.py", run.await_args.args)
        self.assertEqual(run.await_args.args[-3:], ("--tap", "a", cid))
        self.assertIn("Approved @creator", q.edit_message_text.await_args.kwargs["text"])


if __name__ == "__main__":
    unittest.main()
