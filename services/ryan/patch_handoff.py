"""Build-time patch: the owner's Telegram reply to a guest-handoff alert goes to the guest, with no AI.
A plain (non-command) message that replies to one of the bot's own messages containing "Ref #CODE"
is posted to handoff_reply.py and its one-line result is the answer. Everything else is untouched.
Also the owner's words on a guest draft (guest_send.py): a reply to a "Draft #CODE" message, or a plain
"send" / "Hermes take over" message, which means the newest waiting draft. guest_send.py exits 3 when a
plain message isn't about a draft, and the AI answers it as usual.
Fails the build if the code it patches has moved."""
import importlib.util
import pathlib

path = pathlib.Path(importlib.util.find_spec("gateway.run").origin)
src = path.read_text()
anchor = "        # User-defined quick commands (bypass agent loop, no LLM call)\n"
assert src.count(anchor) == 1, "hermes-agent changed: re-check the quick-command dispatch"
inject = '''        _rk_reply = (getattr(event, "reply_to_text", None) or "") if getattr(event, "reply_to_is_own_message", False) else ""
        if (
            not command
            and getattr(getattr(source, "platform", None), "value", "") == "telegram"
            and ("Draft #" in _rk_reply or not getattr(event, "reply_to_text", None))
            and len(event.text or "") <= 300
        ):
            import json as _json
            from tools.environments.local import _sanitize_subprocess_env
            _proc = await asyncio.create_subprocess_exec(
                "python3", os.path.join(os.environ.get("HERMES_HOME", "/data/hermes"), "scripts", "guest_send.py"), "--words",
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                env=_sanitize_subprocess_env(os.environ.copy()),
            )
            try:
                _out, _err = await asyncio.wait_for(
                    _proc.communicate(_json.dumps({"replyTo": _rk_reply, "text": event.text or ""}).encode()), timeout=40,
                )
                if _proc.returncode != 3:
                    return (_out or _err).decode().strip() or "Status unknown: no answer from the site. Check the chat in the console."
            except asyncio.TimeoutError:
                _proc.kill()
                return "Status unknown: the site took too long. Check the chat in the console before sending again."
        if (
            not command
            and getattr(getattr(source, "platform", None), "value", "") == "telegram"
            and getattr(event, "reply_to_is_own_message", False)
            and "Ref #" in (getattr(event, "reply_to_text", None) or "")
        ):
            import json as _json
            from tools.environments.local import _sanitize_subprocess_env
            _proc = await asyncio.create_subprocess_exec(
                "python3", os.path.join(os.environ.get("HERMES_HOME", "/data/hermes"), "scripts", "handoff_reply.py"),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                env=_sanitize_subprocess_env(os.environ.copy()),
            )
            try:
                _out, _err = await asyncio.wait_for(
                    _proc.communicate(_json.dumps({"alertText": event.reply_to_text, "text": event.text or ""}).encode()),
                    timeout=35,
                )
                return (_out or _err).decode().strip() or "Not sent: no answer from the site."
            except asyncio.TimeoutError:
                _proc.kill()
                return "Not sent: the site took too long. Reply again to retry."

'''
path.write_text(src.replace(anchor, inject + anchor))
print("patched handoff relay and guest drafts", path)
