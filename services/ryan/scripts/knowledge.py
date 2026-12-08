"""Owner taps on Hermes-knowledge prompts (Telegram buttons), no AI.

patch_buttons.py runs `knowledge.py --tap <a|r|y|n> <id>` for a `kn:` tap from the owner.
a = approve a suggestion, r = reject it, y = "still true" (reset review date), n = "no longer true" (retire).
The site changes an entry only from the state the tap applies to, so a double tap is harmless.
"""
import json
import os
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
ACTIONS = {"a": "approve", "r": "reject", "y": "reconfirm", "n": "retire"}


def tap(code, kid):
    action = ACTIONS.get(code)
    if not action or not kid.replace("-", "").replace("_", "").isalnum():
        return "Invalid button."
    req = urllib.request.Request(SITE + "/api/ops/knowledge/review", data=json.dumps({"id": kid, "action": action}).encode(), method="POST", headers={
        "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
        "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
        "Content-Type": "application/json",
    })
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
        print(f"Knowledge button failed: {type(e).__name__}. Review it in the console instead.")
