"""Build-time patch: "/booking" with a channel PDF, a photo, a screenshot or a typed change goes to
scripts/booking_update.py, with no AI (Sourja, 21 Dec 2026). A PDF sent with no caption counts too.
Telegram has already saved the files on disk (event.media_urls); their paths and the caption go to the
script on stdin, and its reply (the before and after, with Save/Cancel buttons) comes back.
Applies the same slash-command access check as quick commands. Fails the build if the code it patches has moved."""
import importlib.util
import pathlib

path = pathlib.Path(importlib.util.find_spec("gateway.run").origin)
src = path.read_text()
anchor = "        # User-defined quick commands (bypass agent loop, no LLM call)\n"
assert src.count(anchor) == 1, "hermes-agent changed: re-check the quick-command dispatch"
inject = '''        _bu_media = list(getattr(event, "media_urls", None) or [])
        _bu_pdf_only = (not command and not (event.text or "").strip() and _bu_media
                        and all(str(p).lower().endswith(".pdf") for p in _bu_media))
        if (command == "booking" or _bu_pdf_only) and getattr(getattr(source, "platform", None), "value", "") == "telegram":
            _denied = self._check_slash_access(source, "booking")
            if _denied is not None:
                return _denied
            import json as _json
            from tools.environments.local import _sanitize_subprocess_env
            _proc = await asyncio.create_subprocess_exec(
                "python3", os.path.join(os.environ.get("HERMES_HOME", "/data/hermes"), "scripts", "booking_update.py"),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                env=_sanitize_subprocess_env(os.environ.copy()),
            )
            _bu_text = event.get_command_args() if command == "booking" else ""
            try:
                _out, _err = await asyncio.wait_for(
                    _proc.communicate(_json.dumps({"text": _bu_text or "", "files": [str(p) for p in _bu_media]}).encode()),
                    timeout=150,
                )
                return (_out or _err).decode().strip() or "Not read: no answer from the site."
            except asyncio.TimeoutError:
                _proc.kill()
                return "Not read: the site took too long. Nothing was changed; send it again."

'''
path.write_text(src.replace(anchor, inject + anchor))
print("patched /booking", path)
