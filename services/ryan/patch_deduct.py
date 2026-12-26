"""Build-time patch: the owner's typed "/deduct <RK ref> <amount to keep> <reason>" goes to scripts/deposit.py --deduct, with no AI.
Hermes quick commands get no arguments, so this hands the command's text to the script on stdin and
returns its card with Confirm buttons; nothing is refunded here. Applies the same slash-command access check as quick commands.
Fails the build if the code it patches has moved."""
import importlib.util
import pathlib

path = pathlib.Path(importlib.util.find_spec("gateway.run").origin)
src = path.read_text()
anchor = "        # User-defined quick commands (bypass agent loop, no LLM call)\n"
assert src.count(anchor) == 1, "hermes-agent changed: re-check the quick-command dispatch"
inject = '''        if command == "deduct" and getattr(getattr(source, "platform", None), "value", "") == "telegram":
            _denied = self._check_slash_access(source, command)
            if _denied is not None:
                return _denied
            import json as _json
            from tools.environments.local import _sanitize_subprocess_env
            _proc = await asyncio.create_subprocess_exec(
                "python3", os.path.join(os.environ.get("HERMES_HOME", "/data/hermes"), "scripts", "deposit.py"), "--deduct",
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                env=_sanitize_subprocess_env(os.environ.copy()),
            )
            try:
                _out, _err = await asyncio.wait_for(
                    _proc.communicate(_json.dumps({"text": event.get_command_args() or ""}).encode()),
                    timeout=35,
                )
                return (_out or _err).decode().strip() or "No answer. Nothing was refunded; send it again."
            except asyncio.TimeoutError:
                _proc.kill()
                return "The site took too long. Nothing was refunded; send it again."

'''
path.write_text(src.replace(anchor, inject + anchor))
print("patched /deduct", path)
