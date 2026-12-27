"""Build-time patch: owner approvals on Telegram arrive as tap buttons.
1. Any text ending in a line `@@rk-buttons [[["label","data"],...],...]` is sent with
   those inline buttons (callback data `rk:<action>:<id>`, at most 64 bytes).
2. Taps on `rk:` / `kn:` / `cl:` / `wm:` / `sc:` / `bu:` buttons run `deposit.py` / `knowledge.py` / `collab.py` / `outbox.py` / `stay_change.py` / `booking_update.py --tap <action> <id>` and show its output,
   with new buttons if it prints some. Only the owner (TELEGRAM_HOME_CHANNEL) in a
   private chat is accepted. Nothing here approves anything by itself.
Fails the build if the code it patches has moved."""
import importlib.util
import pathlib

RK_HELPERS = '''
def _rk_split_buttons(text):
    """Take the '@@rk-buttons <json>' line out of the text (it may sit before a footer). Returns (text, rows or None)."""
    import json
    lines = text.rstrip().split("\\n")
    for i in range(len(lines) - 1, -1, -1):
        if lines[i].startswith("@@rk-buttons "):
            rest = "\\n".join(lines[:i] + lines[i + 1:]).strip()
            try:
                rows = [[(str(b[0])[:60], str(b[1])[:64]) for b in row] for row in json.loads(lines[i][13:])]
            except (ValueError, TypeError, IndexError):
                return rest, None
            return rest, rows or None
    return text, None


'''

RK_METHODS = '''    def _rk_markup(self, rows):
        return InlineKeyboardMarkup([[InlineKeyboardButton(t, callback_data=d) for t, d in row] for row in rows])

    async def _rk_send_buttons(self, chat_id, text, rows, metadata=None):
        msg = await self._bot.send_message(
            chat_id=normalize_telegram_chat_id(chat_id), text=text[:4000],
            reply_markup=self._rk_markup(rows),
            **self._thread_kwargs_for_send(chat_id, self._metadata_thread_id(metadata), metadata),
        )
        return SendResult(success=True, message_id=str(msg.message_id))

    async def _rk_callback(self, query, data, chat_id, chat_type, thread_id, user_name):
        import asyncio, os
        owner = os.environ.get("TELEGRAM_HOME_CHANNEL", "").strip()
        caller = str(getattr(query.from_user, "id", ""))
        if not owner or caller != owner or str(chat_id) != owner or str(chat_type) != "private" or not self._is_callback_user_authorized(
            caller, chat_id=str(chat_id), chat_type=str(chat_type), user_name=user_name,
        ):
            await query.answer(text="Not authorized.")
            return
        parts = data.split(":", 2)
        # prefix -> (script, allowed actions); ids are letters, digits, '-' or '_' (UUIDs are fine)
        script, actions = {
            "rk": ("deposit", ("ask", "go", "no", "mx", "mgo", "ntf", "part", "pgo", "pmg")),
            "kn": ("knowledge", ("a", "r", "y", "n")),
            "cl": ("collab", ("a", "r")),
            "wm": ("outbox", ("r", "c", "m", "s", "h", "b")),
            "sc": ("stay_change", ("a", "r", "f", "g", "n")),
            "bu": ("booking_update", ("s", "c")),
            "gd": ("guest_send", ("s", "h", "c")),
        }[parts[0]]
        if len(parts) != 3 or parts[1] not in actions or not parts[2].replace("-", "").replace("_", "").isalnum():
            await query.answer(text="Invalid button.")
            return
        await query.answer(text="Working…")
        try:
            from tools.environments.local import _sanitize_subprocess_env
            proc = await asyncio.create_subprocess_exec(
                "python3", f"/data/hermes/scripts/{script}.py", "--tap", parts[1], parts[2],
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                env=_sanitize_subprocess_env(os.environ.copy()),
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=40)
            text, rows = _rk_split_buttons(out.decode().strip() or "Done.")
        except Exception:
            # the refund request may have gone through, so never say it failed
            text, rows = "Status unknown. Send /refunds to check: a refunded deposit no longer appears.", None
        try:
            await query.edit_message_text(text=text[:4000], reply_markup=self._rk_markup(rows) if rows else None)
        except Exception:
            pass

'''

path = pathlib.Path(importlib.util.find_spec("plugins.platforms.telegram.adapter").origin)
src = path.read_text()

def once(s, old, new):
    assert s.count(old) == 1, f"hermes-agent changed: re-check anchor {old[:50]!r}"
    return s.replace(old, new)

send_def = "    async def send(\n        self,\n        chat_id: str,\n        content: str,\n"
src = once(src, send_def, RK_METHODS + send_def)
skip = "        if not content or not content.strip():\n            return SendResult(success=True, message_id=None)\n"
src = once(src, skip, skip + "        content, _rk_rows = _rk_split_buttons(content)\n        if _rk_rows:\n            return await self._rk_send_buttons(chat_id, content, _rk_rows, metadata)\n")
cb = '        if data.startswith("ea:"):\n'
src = once(src, cb, '        if data.startswith(("rk:", "kn:", "cl:", "wm:", "sc:", "bu:", "gd:")):\n            await self._rk_callback(query, data, query_chat_id, query_chat_type, query_thread_id, query_user_name)\n            return\n\n' + cb)
cls = "class TelegramAdapter("
src = once(src, cls, RK_HELPERS.lstrip("\n") + "\n" + cls)
path.write_text(src)
print("patched", path)
