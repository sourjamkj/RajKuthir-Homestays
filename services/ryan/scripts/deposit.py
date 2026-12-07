#!/usr/bin/env python3
"""Security-deposit refunds, approved by the owner on Telegram with no AI.

/refunds   -> deposit.py --list    : lists deposits due back and remembers the oldest one
/refundok  -> deposit.py --approve : refunds exactly that one (if /refunds ran in the last 10 minutes)
cron 12:13 IST -> deposit.py (no flag)  : same list, silent when nothing is due

Quick commands can't take arguments, hence the two steps: the owner sees the
guest and reference, then confirms. The site refunds each payment at most once.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
STATE = os.environ.get("RYAN_DEPOSIT_STATE", "/data/ryan/refund-next.json")
FRESH = 600


def call(path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(SITE + path, data=data, method="POST" if data else "GET", headers={
        "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
        "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=25) as res:
            return json.loads(res.read().decode())
    except urllib.error.HTTPError as e:
        try:
            return {"error": json.loads(e.read().decode()).get("error") or f"HTTP {e.code}"}
        except ValueError:
            return {"error": f"HTTP {e.code}" + (" (RYAN_TOKEN missing or different on the site?)" if e.code == 404 else "")}


def rupees(paise):
    return f"₹{paise // 100:,}"


def list_due():
    got = call("/api/ops/deposits/due")
    if "error" in got:
        return f"Could not read deposits: {got['error']}"
    due = got.get("due", [])
    if not due:
        try:
            os.remove(STATE)
        except OSError:
            pass
        return "No deposits to refund." if "--list" in sys.argv else ""
    lines = [f"• {d['guestName']} · ref {d.get('reference') or '-'} · out {d['checkOut']}{' (cancelled)' if d['status'] == 'cancelled' else ''} · {rupees(d['amountPaise'])}{' (' + str(d['payments']) + ' payments)' if d.get('payments', 1) > 1 else ''}" for d in due]
    nxt = due[0]
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    with open(STATE, "w") as f:
        json.dump({"bookingId": nxt["bookingId"], "label": f"{nxt['guestName']} (ref {nxt.get('reference') or '-'})", "at": time.time()}, f)
    return "\n".join([f"Deposits to refund: {len(due)}", *lines, "", f"Send /refundok to refund {nxt['guestName']} (ref {nxt.get('reference') or '-'}) now, full amount to the same account."])


def approve():
    try:
        with open(STATE) as f:
            nxt = json.load(f)
    except (OSError, ValueError):
        return "Send /refunds first."
    if time.time() - nxt.get("at", 0) > FRESH:
        return "That list is over 10 minutes old. Send /refunds again."
    os.remove(STATE)  # one approval refunds one deposit
    got = call("/api/ops/deposits/refund", {"bookingId": nxt["bookingId"]})
    if "error" in got:
        return f"Not refunded: {got['error']}"
    return f"Refund recorded for {nxt['label']}: {rupees(got['amountPaise'])}" + (f" ({got['alreadyRefunded']} already refunded on Razorpay, not repeated)" if got.get("alreadyRefunded") else "") + ". Send /refunds for the next one."


if __name__ == "__main__":
    try:
        print(approve() if "--approve" in sys.argv else list_due())
    except Exception as e:  # never a traceback in Telegram
        print(f"Deposit command failed: {type(e).__name__}")
