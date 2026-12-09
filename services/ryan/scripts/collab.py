"""Owner taps on creator collaboration proposals (Telegram buttons), no AI.

patch_buttons.py runs `collab.py --tap <a|r> <id>` for a `cl:` tap from the owner.
a = approve proposal + create single-use coupon + send offer (or draft if 24h closed)
r = reject proposal quietly (sends nothing to the creator)
The server updates the offer only once from `pending`, so double taps are harmless.
"""
import json
import os
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
ACTIONS = {"a": "approve", "r": "reject"}


def tap(code, cid):
    action = ACTIONS.get(code)
    if not action or not cid.replace("-", "").replace("_", "").isalnum():
        return "Invalid button."
    req = urllib.request.Request(
        SITE + "/api/ops/collab/review",
        data=json.dumps({"id": cid, "action": action}).encode(),
        method="POST",
        headers={
            "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
            "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=25) as res:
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
        print(f"Collab button failed: {type(e).__name__}. Review it in the console instead.")
