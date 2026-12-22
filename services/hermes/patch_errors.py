"""Build-time patch: guests see a polite hand-off, never Hermes's technical
provider-error text ("check gateway logs"). Fails the build if the function it
patches has moved, so an upgrade can't silently drop the patch."""
import importlib.util
import pathlib

path = pathlib.Path(importlib.util.find_spec("gateway.run").origin)
src = path.read_text()
marker = '    """Map raw provider/API errors to a short user-safe Telegram reply."""\n'
assert src.count(marker) == 1, "hermes-agent changed: re-check _gateway_provider_error_reply"
reply = (
    "Sorry, I couldn't reply just now. Our host Sourja will get back to you shortly, "
    "or you can call him on +91 62903 99165."
)
src = src.replace(marker, marker + f"    return {reply!r}\n")
# The interim status note for a provider error is dropped, so a failed turn sends the
# hand-off once (from the final reply), not twice.
status = "        return _gateway_provider_error_reply(text)\n    return text\n"
assert src.count(status) == 1, "hermes-agent changed: re-check _prepare_gateway_status_message"
path.write_text(src.replace(status, "        return None\n    return text\n"))
print("patched", path)

# A reply redelivered after a restart goes out as-is: no "♻️ Recovered reply — the
# gateway restarted…" prefix, which means nothing to a guest.
ledger = pathlib.Path(importlib.util.find_spec("gateway.delivery_ledger").origin)
src = ledger.read_text()
start = src.index("RECOVERED_MARKER = (")
end = src.index(")\n", start) + 2
assert '"♻️ Recovered reply' in src[start:end], "hermes-agent changed: re-check RECOVERED_MARKER"
ledger.write_text(src[:start] + 'RECOVERED_MARKER = ""\n' + src[end:])
print("patched", ledger)

# Slash commands are owner-only: guests get no command at all (Hermes otherwise
# always leaves /help and /whoami open), and a blocked command gets a plain reply.
access = pathlib.Path(importlib.util.find_spec("gateway.slash_access").origin)
src = access.read_text()
floor = '_ALWAYS_ALLOWED_FOR_USERS: FrozenSet[str] = frozenset({\n    "help",\n    "whoami",\n})\n'
assert src.count(floor) == 1, "hermes-agent changed: re-check _ALWAYS_ALLOWED_FOR_USERS"
access.write_text(src.replace(floor, "_ALWAYS_ALLOWED_FOR_USERS: FrozenSet[str] = frozenset()\n"))
print("patched", access)

src = path.read_text()
denied = '        return f"⛔ /{canonical_cmd} is admin-only here. {suffix}"\n'
assert src.count(denied) == 1, "hermes-agent changed: re-check the slash-command denial reply"
guest = "Sorry, I can only help with questions about staying at Raj Kuthir Homestays – Sobuj Potro. Just type your question."
path.write_text(src.replace(denied, f"        return {guest!r}\n"))
print("patched denial", path)

# Never send guests "◐ Session automatically reset… Use /resume…" (Hermes sends it
# after a restart even when session_reset.notify is false).
src = path.read_text()
reset = 'should_notify = reset_reason in {"suspended", "resume_pending_expired"} or ('
assert src.count(reset) == 1, "hermes-agent changed: re-check the session-reset notice"
path.write_text(src.replace(reset, "should_notify = False and ("))
print("patched reset notice", path)

# The "New session started" notice (admin /reset) shows the model that really answers (rk_router.shown_model).
src = path.read_text()
modelline = '            f"◆ Model: `{model}`",\n            f"◆ Provider: {provider or \'openrouter\'}",\n'
assert src.count(modelline) == 1, "hermes-agent changed: re-check the new-session model/provider lines"
shown = (
    '            f"◆ Model: {__import__(\'gateway.rk_router\', fromlist=[\'x\']).shown_model(model)}",\n'
    '            f"◆ Provider: {__import__(\'gateway.rk_router\', fromlist=[\'x\']).shown_provider(provider or \'anthropic\')}",\n'
)
path.write_text(src.replace(modelline, shown))
print("patched new-session notice", path)

# Last line of defence, at the one place every WhatsApp text leaves Hermes: any
# error or system notice (provider failure, ⚠️/⛔/♻️/⏳ notices, tracebacks, config
# hints) is replaced by the polite hand-off above, at most once per chat per 2
# minutes, and the original is logged as one "RK_GUEST_ERROR {json}" line for the
# bug-fix agent (Railway logs, hermes service).
wa = pathlib.Path(importlib.util.find_spec("gateway.platforms.whatsapp_cloud").origin)
src = wa.read_text()
anchor = "        formatted = self.format_message(content)\n"
assert src.count(anchor) == 1, "hermes-agent changed: re-check WhatsAppCloudAdapter.send"
src = src.replace(anchor, (
    "        content = _rk_guest_safe(chat_id, content)\n"
    "        if not content:\n"
    "            return SendResult(success=True, message_id=None)\n" + anchor))
src += f'''

_RK_HANDOFF = {reply!r}
# Every switch to a backup model is silent: the guest gets that model's answer, never the "couldn't reply" line.
# hermes-agent words it many ways ("⚠️ Rate limited — switching to fallback provider...", "🔄 Primary model failed —
# switching to fallback: …", "↻ Switched to fallback: …"), so match the phrase, not one prefix (22 Dec 2026). If every
# model fails, the final reply is still the hand-off, and the website's watchdog covers a turn that never answers.
_RK_SILENT_NOTICE = re.compile(r"switch(ing|ed) to fallback|activating fallback", re.IGNORECASE)
_RK_NOTICE_START = ("⚠", "⛔", "♻", "◐", "⏳", "⚡", "⏩", "📬", "❌", "✕", "🚫", "🔒", "🔄")
_RK_ERROR_TEXT = re.compile(
    r"check gateway logs|traceback \\(most recent|\\bexception\\b|error code:|\\bHTTP [45]\\d\\d\\b"
    r"|api[ _-]?key|config\\.yaml|allow_admin_from|/resume|/sethome|provider (failed|error|authentication)"
    r"|rate limit|context (length|window)|non-retryable|request_id|invalid_request_error"
    r"|^api call failed after|^billing or credits exhausted",
    re.IGNORECASE,
)
_rk_last_handoff: dict = {{}}

# The guest must never be told which AI model or company is behind the assistant (SOUL.md rule),
# whichever model wrote the reply. A reply that names one is replaced by this fixed line.
_RK_MODEL_NAME = re.compile(r"\\b(claude|anthropic|nemotron|nvidia|openai|chatgpt|gpt-?\\d|gemini|llama)\\b", re.IGNORECASE)
_RK_NO_MODEL = "Our Marketing Team uses an assistant to reply quickly, and our host reviews everything. I can't go into the technology behind it, but I'd love to help with dates, prices or the villa!"


# The SOUL.md hand-off line ("I'll pass this to our host, Sourja, who will reply shortly").
_RK_HOST_HANDOFF = re.compile(r"pass (this|it|your [a-z ]{{1,30}}) (on )?to our host|our host,? sourja,? who will", re.IGNORECASE)


def _rk_tell_owner(chat_id, reason):
    """Fire-and-forget: the website alerts the owner (deduped there, one per guest per hour)."""
    import json, os, threading, urllib.request
    url = (os.environ.get("RAJ_KUTHIR_GUEST_MCP_URL") or "").rstrip("/")
    token = (os.environ.get("HERMES_MCP_TOKEN") or "").strip()
    if not url or not token:
        return

    def post():
        try:
            req = urllib.request.Request(
                url + "/handoff",
                data=json.dumps({{"phone": str(chat_id), "reason": reason}}).encode(),
                headers={{"Content-Type": "application/json", "Authorization": "Bearer " + token}},
            )
            urllib.request.urlopen(req, timeout=10).read()
        except Exception as exc:
            logger.warning("RK_HANDOFF_ALERT_FAILED %s", exc)

    threading.Thread(target=post, daemon=True).start()


def _rk_guest_safe(chat_id, content):
    """Return the text to send: unchanged, the polite hand-off, or "" (already sent)."""
    import json, os, time
    text = str(content).strip()
    if text.upper() == "ESCALATE":
        return ""
    if _RK_SILENT_NOTICE.search(text):
        # A switch to the backup model is under way: the guest gets that model's answer, not a notice.
        logger.warning("RK_NOTICE_DROPPED %s", json.dumps({{"chat": str(chat_id), "text": text[:200]}}, ensure_ascii=False))
        return ""
    is_error = text == _RK_HANDOFF or text.startswith(_RK_NOTICE_START) or bool(_RK_ERROR_TEXT.search(text))
    # Errors are checked before model names: an error that names a provider is still an error and gets
    # the polite hand-off (and the owner alert), never the "can't talk about the technology" line.
    if not is_error:
        if _RK_MODEL_NAME.search(text) and str(chat_id) != (os.environ.get("WHATSAPP_CLOUD_HOME_CHANNEL") or ""):
            logger.warning("RK_MODEL_NAME_BLOCKED")
            return _RK_NO_MODEL
        if _RK_HOST_HANDOFF.search(text):
            _rk_tell_owner(chat_id, "handoff")
        return content
    _rk_tell_owner(chat_id, "error")
    if text != _RK_HANDOFF:
        logger.error("RK_GUEST_ERROR %s", json.dumps({{"chat": str(chat_id), "text": text[:2000]}}, ensure_ascii=False))
    now = time.time()
    if now - _rk_last_handoff.get(chat_id, 0) < 120:
        return ""
    _rk_last_handoff[chat_id] = now
    return _RK_HANDOFF
'''
wa.write_text(src)
print("patched", wa)
