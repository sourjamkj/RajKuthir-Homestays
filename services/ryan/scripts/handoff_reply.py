#!/usr/bin/env python3
"""Owner's Telegram reply to a guest-handoff alert -> the guest on WhatsApp. No AI.

patch_handoff.py makes the gateway run this (stdin: {"alertText", "text"}) when the owner
replies to one of the site's "Ref #CODE" alerts. The site finds the guest from the code
and answers with the confirmation or failure line that goes back to Telegram.
"""
import json
import os
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")


def main():
    body = json.loads(sys.stdin.read() or "{}")
    req = urllib.request.Request(SITE + "/api/ops/handoff/reply", data=json.dumps(
        {"alertText": str(body.get("alertText", ""))[:4000], "text": str(body.get("text", ""))[:4096]}).encode(), method="POST", headers={
        "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
        "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=25) as res:
            print(json.loads(res.read().decode()).get("message", "Sent."))
    except urllib.error.HTTPError as e:
        try:
            print(json.loads(e.read().decode()).get("message") or f"Not sent (HTTP {e.code}).")
        except ValueError:
            print(f"Not sent (HTTP {e.code})" + (": RYAN_TOKEN missing or different on the site?" if e.code == 404 else "."))
    except Exception as e:  # network, timeout: say so, never claim it was sent
        print(f"Not sent: could not reach the site ({type(e).__name__}). Reply again to retry.")


main()
