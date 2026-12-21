"""Owner taps on a guest's stay-change card (Telegram buttons), no AI.

patch_buttons.py runs `stay_change.py --tap <a|r> <id>` for an `sc:` tap from the owner.
a = approve: the site re-checks the nights, makes a Razorpay payment link and sends it to the guest
r = reject: nothing is sent to the guest
The booking itself changes only once the link is paid. The server moves a request on only once from
`pending`, so a double tap is harmless.
"""
import json
import os
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
ACTIONS = {"a": "approve", "r": "reject"}


def post(body):
    req = urllib.request.Request(
        SITE + "/api/ops/stay-changes/review",
        data=json.dumps(body).encode(),
        method="POST",
        headers={
            "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
            "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=35) as res:
            return json.loads(res.read().decode()).get("text", "Done.")
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode()).get("error") or f"HTTP {e.code}"
        except ValueError:
            return f"HTTP {e.code}"
    except (urllib.error.URLError, TimeoutError):
        return "No answer from the site. Check the console before tapping again: a link may already have gone."


def tap(code, cid):
    action = ACTIONS.get(code)
    if not action or not cid.replace("-", "").isalnum():
        return "Invalid button."
    return post({"id": cid, "action": action})


if __name__ == "__main__":
    try:
        a = sys.argv
        print(tap(a[a.index("--tap") + 1], a[a.index("--tap") + 2]))
    except Exception as e:  # never a traceback in Telegram
        print(f"Stay change button failed: {type(e).__name__}. Use Change in the console instead.")
