#!/usr/bin/env python3
"""A creator's engagement and what a collab could bring, from Meta's own lookup. Read-only; sends nothing.

Usage:  creator.py @handle
The site asks Meta and writes the same analysis as on the Approve card. Print it word for word.
"""
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")


def check(handle):
    req = urllib.request.Request(SITE + "/api/ops/collab/creator?" + urllib.parse.urlencode({"handle": handle}), headers={
        "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
        "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
    })
    try:
        with urllib.request.urlopen(req, timeout=25) as res:
            return json.loads(res.read().decode())["text"]
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode()).get("text") or f"Not checked (HTTP {e.code})."
        except ValueError:
            return f"Not checked (HTTP {e.code})."


if __name__ == "__main__":
    try:
        print(check(sys.argv[1]) if len(sys.argv) == 2 else "Usage: creator.py @handle")
    except Exception as e:  # never a traceback in Telegram
        print(f"Not checked: could not reach the site ({type(e).__name__}).")
