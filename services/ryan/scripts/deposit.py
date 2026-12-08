"""Security-deposit refunds, approved by the owner on Telegram with no AI.

/refunds (or cron 12:13 IST) -> deposit.py --list   : lists deposits due, one "Refund" button each
tap Refund  -> deposit.py --tap ask <id>  : asks "Confirm?" (consumes nothing)
tap Confirm -> deposit.py --tap go <id>   : refunds that one deposit, once
tap Cancel  -> deposit.py --tap no <id>   : forgets it
/refundok   -> deposit.py --approve       : typed fallback, refunds the oldest listed deposit

Each listed deposit is a file in STATE; unlinking it is the single-use claim, so a
double tap cannot refund twice (and the site refunds each payment at most once).
The button line ("@@rk-buttons" + JSON) is turned into Telegram buttons by patch_buttons.py.
"""
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
STATE = os.environ.get("RYAN_DEPOSIT_DIR", "/data/ryan/refunds")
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


def buttons(rows):
    return "@@rk-buttons " + json.dumps(rows)


def clear():
    for f in os.listdir(STATE) if os.path.isdir(STATE) else []:
        os.remove(os.path.join(STATE, f))


def load(nid):
    """Read a listed deposit; None if unknown, used or older than 10 minutes."""
    if not nid.isalnum():
        return None
    try:
        with open(os.path.join(STATE, nid + ".json")) as f:
            item = json.load(f)
    except (OSError, ValueError):
        return None
    return item if time.time() - item.get("at", 0) <= FRESH else None


def claim(nid):
    """Single use: whoever unlinks the file first may refund; any later tap gets False."""
    try:
        os.unlink(os.path.join(STATE, nid + ".json"))
        return True
    except FileNotFoundError:
        return False


def list_due():
    got = call("/api/ops/deposits/due")
    if "error" in got:
        return f"Could not read deposits: {got['error']}"
    due = got.get("due", [])
    clear()
    if not due:
        return "No deposits to refund." if "--list" in sys.argv else ""
    os.makedirs(STATE, exist_ok=True)
    lines, rows = [], []
    for n, d in enumerate(due):
        ref = d.get("reference") or "-"
        nid = secrets.token_hex(4)
        label = f"{d['guestName']} (ref {ref})"
        with open(os.path.join(STATE, nid + ".json"), "w") as f:
            json.dump({"bookingId": d["bookingId"], "label": label, "amountPaise": d["amountPaise"], "n": n, "at": time.time()}, f)
        lines.append(f"• {label} · out {d['checkOut']}{' (cancelled)' if d['status'] == 'cancelled' else ''} · {rupees(d['amountPaise'])}{' (' + str(d['payments']) + ' payments)' if d.get('payments', 1) > 1 else ''}")
        rows.append([[f"Refund {rupees(d['amountPaise'])} · {d['guestName']}"[:40], f"rk:ask:{nid}"]])
    return "\n".join([f"Deposits to refund: {len(due)}", *lines, "", "Tap a button to refund. You will be asked to confirm.", buttons(rows)])


def refund(nid):
    item = load(nid)
    if not item or not claim(nid):
        return "Already handled or too old (10 min). Send /refunds for a fresh list."
    try:
        got = call("/api/ops/deposits/refund", {"bookingId": item["bookingId"]})
    except Exception:  # the request may have gone through: never say "failed"
        return f"Status unknown for {item['label']}. Send /refunds: a refunded deposit no longer appears."
    if "error" in got:
        return f"Not refunded: {got['error']}"
    return f"Refund recorded for {item['label']}: {rupees(got['amountPaise'])}" + (f" ({got['alreadyRefunded']} already refunded on Razorpay, not repeated)" if got.get("alreadyRefunded") else "") + ". Send /refunds for the next one."


def tap(action, nid):
    if action == "no":
        claim(nid)
        return "Cancelled. Nothing refunded."
    item = load(nid)
    if not item:
        return "Already handled or too old (10 min). Send /refunds for a fresh list."
    if action == "ask":
        return f"Refund {rupees(item['amountPaise'])} to {item['label']}? Full amount back to the same account. This cannot be undone.\n" + buttons([[["Confirm refund", f"rk:go:{nid}"], ["Cancel", f"rk:no:{nid}"]]])
    return refund(nid) if action == "go" else "Unknown action."


def approve():
    items = []
    for f in os.listdir(STATE) if os.path.isdir(STATE) else []:
        nid = f[:-5]
        item = load(nid)
        if item:
            items.append((item["n"], nid))
    return refund(min(items)[1]) if items else "Send /refunds first."


if __name__ == "__main__":
    try:
        a = sys.argv
        print(tap(a[a.index("--tap") + 1], a[a.index("--tap") + 2]) if "--tap" in a else approve() if "--approve" in a else list_due())
    except Exception as e:  # never a traceback in Telegram
        print(f"Deposit command failed: {type(e).__name__}")
