"""Owner taps on a failed WhatsApp message (Telegram buttons), no AI.

patch_buttons.py runs `outbox.py --tap <action> <id>` for a `wm:` tap from the owner.
r = retry, c = cancel, m = "I sent it myself"; for a message held while the owner has the chat,
s = send now, h = hold one more hour, b = hand the chat back to Hermes. The server decides; a repeat tap is harmless.
"""
import json
import os
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
ACTIONS = {"r": "retry", "c": "cancel", "m": "sent", "s": "send", "h": "hold", "b": "handback"}


def tap(code, mid):
    action = ACTIONS.get(code)
    if not action or not mid.replace("-", "").isalnum():
        return "Invalid button."
    req = urllib.request.Request(
        f"{SITE}/api/ops/outbox/{mid}/{action}",
        data=b"{}",
        method="POST",
        headers={
            "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
            "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=40) as res:
            return json.loads(res.read().decode()).get("text", "Done.")
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode()).get("error") or f"HTTP {e.code}"
        except ValueError:
            return f"HTTP {e.code}"


if __name__ == "__main__":
    try:
        a = sys.argv
        print(tap(a[a.index("--tap") + 1], a[a.index("--tap") + 2]))
    except Exception as e:  # never a traceback in Telegram
        print(f"Button failed: {type(e).__name__}. Use the console outbox instead.")
