#!/usr/bin/env python3
"""The owner's Send / Hermes / Cancel on a guest draft. Owner only, no AI (denied to the AI in config.yaml).

  guest_send.py --tap s|h|c CODE   a button tap (patch_buttons.py, prefix gd:)
  guest_send.py --words            stdin {"replyTo", "text"} from patch_handoff.py: the owner's own Telegram
                                   words, either as a reply to a "Draft #CODE" message or as a plain message.
                                   Exit 3 when a plain message isn't about a draft, so the AI answers it instead.
"""
import json
import os
import re
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
CODE_RE = re.compile(r"Draft #([A-HJ-NP-Z2-9]{6})")


def action_from_words(text):
    """'send', 'send it', 'yes send' -> s; 'resume', 'Tell Hermes to take over and reply' -> h; 'cancel' -> c."""
    t = re.sub(r"[.!]+$", "", text.strip().lower())
    if re.fullmatch(r"(yes,? )?(ok,? )?send( it| this| that| now)?", t):
        return "s"
    if re.fullmatch(r"/?(resume|bot)", t) or (re.search(r"\bhermes\b", t) and re.search(r"\b(take over|takeover|reply|answer|handle)\b", t) and len(t) <= 80):
        return "h"
    if re.fullmatch(r"cancel|don'?t send|do not send", t):
        return "c"
    return None


def tap(action, code):
    req = urllib.request.Request(f"{SITE}/api/ops/guest-drafts/{code}/{action}", data=b"{}", method="POST", headers={
        "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
        "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=35) as res:
            return json.loads(res.read().decode()).get("message", "Done.")
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode()).get("message") or f"Not sent (HTTP {e.code})."
        except ValueError:
            return f"Not sent (HTTP {e.code})."


def words(body):
    reply_to, text = str(body.get("replyTo") or ""), str(body.get("text") or "")
    action = action_from_words(text)
    found = CODE_RE.findall(reply_to)
    if found:
        if not action:
            return 'Not sent. Reply "send", "Hermes" or "cancel" to the draft, or use its buttons. To change the words, ask me for a new draft.'
        return tap(action, found[-1])
    if reply_to or not action:
        return None  # not about a draft: the AI answers
    return tap(action, "latest")


if __name__ == "__main__":
    try:
        a = sys.argv
        if "--tap" in a:
            print(tap(a[a.index("--tap") + 1], a[a.index("--tap") + 2]))
        else:
            out = words(json.loads(sys.stdin.read() or "{}"))
            if out is None:
                sys.exit(3)
            print(out)
    except SystemExit:
        raise
    except Exception as e:  # never a traceback in Telegram; status unknown, so never "not sent"
        print(f"Status unknown ({type(e).__name__}). Check the chat in the console before sending again.")
