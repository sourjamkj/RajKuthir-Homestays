#!/usr/bin/env python3
"""Put a reply for a guest in front of the owner, ready to send. Sends nothing.

Usage (the reply text on stdin):  guest_draft.py --ig mechfoodie   or   guest_draft.py --ref K7M2QX
The site checks the guest can still be written to (Instagram/WhatsApp 24-hour window), keeps the
exact text, and posts it to the owner's Telegram with Send / Hermes takes over / Cancel buttons.
Print the one line it returns, word for word. Never offer "send" yourself: the buttons do that.
"""
import json
import os
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")


def draft(who_key, who, text):
    req = urllib.request.Request(SITE + "/api/ops/guest-drafts", data=json.dumps({who_key: who, "text": text}).encode(), method="POST", headers={
        "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
        "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return json.loads(res.read().decode()).get("message", "Drafted.")
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode()).get("message") or f"Not drafted (HTTP {e.code})."
        except ValueError:
            return f"Not drafted (HTTP {e.code})."


if __name__ == "__main__":
    try:
        a = sys.argv
        key = "ig" if "--ig" in a else "ref" if "--ref" in a else None
        if not key:
            print("Usage: guest_draft.py --ig HANDLE | --ref CODE, with the reply text on stdin.")
            sys.exit(2)
        text = sys.stdin.read().strip()
        print(draft(key, a[a.index("--" + key) + 1], text) if text else "Not drafted: the reply text was empty.")
    except Exception as e:  # never a traceback in Telegram
        print(f"Not drafted: could not reach the site ({type(e).__name__}). Nothing was sent.")
