"""Build-time patch: each WhatsApp turn starts with "[WhatsApp message id: wamid…]",
so the agent can pass that id to start_stay_booking / create_guest_enquiry (the
api-server takes the guest's number from it). Hermes 0.19.0 does this only for
Discord, so every WhatsApp hold was refused. Fails the build if the code moved."""
import importlib.util
import pathlib

path = pathlib.Path(importlib.util.find_spec("gateway.run").origin)
src = path.read_text()
anchor = '        if getattr(event, "reply_to_text", None) and event.reply_to_message_id:\n'
assert src.count(anchor) == 1, "hermes-agent changed: re-check the per-turn message_text prefixes"
assert "Platform.WHATSAPP_CLOUD" in src, "hermes-agent changed: Platform.WHATSAPP_CLOUD missing"
inject = (
    "        if (\n"
    "            source is not None\n"
    '            and getattr(source, "platform", None) == Platform.WHATSAPP_CLOUD\n'
    '            and getattr(event, "message_id", None)\n'
    "        ):\n"
    '            message_text = f"[WhatsApp message id: {event.message_id}]\\n\\n{message_text}"\n'
    "\n"
)
path.write_text(src.replace(anchor, inject + anchor))
print("patched message id", path)
