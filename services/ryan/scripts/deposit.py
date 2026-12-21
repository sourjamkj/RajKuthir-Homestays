"""Security-deposit refunds, approved by the owner on Telegram with no AI.

/refunds (or cron 12:13 IST) -> deposit.py --list   : lists deposits due, one "Refund" button each
cron every 3 h -> deposit.py --remind    : re-sends buttons for deposits still waiting (max 8 times each)
Buttons never expire: a tap re-checks the site, so a deposit refunded meanwhile is skipped.
tap Refund  -> deposit.py --tap ask <id>  : asks "Confirm?" (consumes nothing)
tap Confirm -> deposit.py --tap go <id>   : refunds that one deposit, once
tap Cancel  -> deposit.py --tap no <id>   : forgets it
tap "Already refunded outside Razorpay" -> --tap mx <id> (Confirm?) then --tap mgo <id>: records it as manual, no money moves;
  then "Send refund notice to guest" -> --tap ntf <booking id>: WhatsApp rk_deposit_refunded, only on that tap
/refundok   -> deposit.py --approve       : typed fallback, refunds the oldest listed deposit

Each listed deposit is a file in STATE; unlinking it is the single-use claim, so a
double tap cannot refund twice (and the site refunds each payment at most once).
The button line ("@@rk-buttons" + JSON) is turned into Telegram buttons by patch_buttons.py.
"""
import json
import os
import datetime
import hashlib
import sys
import time
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
STATE = os.environ.get("RYAN_DEPOSIT_DIR", "/data/ryan/refunds")
REMIND_EVERY = 3 * 3600 - 300
REMIND_MAX = 8
# A deposit recorded without a Razorpay pay_ id (UPI reference, UPI handle, phone...) can't be refunded by the site.
NO_RZP = ("Recorded as paid by UPI (no Razorpay payment id on the site), so I can't refund it. "
          "Pay it back yourself (UPI, or the Razorpay dashboard if it came in through Razorpay), then tap \"Already refunded outside Razorpay\".")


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
    """Read a listed deposit; None if unknown or already used."""
    if not nid.isalnum():
        return None
    try:
        with open(os.path.join(STATE, nid + ".json")) as f:
            item = json.load(f)
    except (OSError, ValueError):
        return None
    return item


def claim(nid):
    """Single use: whoever unlinks the file first may refund; any later tap gets False."""
    try:
        os.unlink(os.path.join(STATE, nid + ".json"))
        return True
    except FileNotFoundError:
        return False


def nid_of(booking_id):
    return hashlib.sha256(str(booking_id).encode()).hexdigest()[:8]  # same id on every reminder


def quiet():
    """Reminders pause 11 pm to 7 am India time."""
    h = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=5, minutes=30))).hour
    return h >= 23 or h < 7


def due_now():
    got = call("/api/ops/deposits/due")
    return None if "error" in got else got.get("due", [])


def list_due():
    due = due_now()
    if due is None:
        return "Could not read deposits."
    os.makedirs(STATE, exist_ok=True)
    remind = "--remind" in sys.argv
    if remind and quiet():
        return ""
    keep = {nid_of(d["bookingId"]) for d in due}
    for f in os.listdir(STATE):  # refunded or no longer due: forget
        if f[:-5] not in keep:
            os.remove(os.path.join(STATE, f))
    lines, rows = [], []
    for n, d in enumerate(due):
        ref = d.get("reference") or "-"
        nid = nid_of(d["bookingId"])
        old = load(nid) or {}
        if remind and old and (time.time() - old.get("at", 0) < REMIND_EVERY or old.get("sent", 1) >= REMIND_MAX):
            continue
        label = f"{d['guestName']} (ref {ref})"
        by_razorpay = d.get("razorpay", True) is not False
        with open(os.path.join(STATE, nid + ".json"), "w") as f:
            json.dump({"bookingId": d["bookingId"], "label": label, "amountPaise": d["amountPaise"], "razorpay": by_razorpay, "n": n, "at": time.time(), "sent": old.get("sent", 0) + 1}, f)
        lines.append(f"• {label} · out {d['checkOut']}{' (cancelled)' if d['status'] == 'cancelled' else ''} · {rupees(d['amountPaise'])}{' (' + str(d['payments']) + ' payments)' if d.get('payments', 1) > 1 else ''}" + ("" if by_razorpay else f"\n  {NO_RZP}"))
        if by_razorpay:
            rows.append([[f"Refund {rupees(d['amountPaise'])} · {d['guestName']}"[:40], f"rk:ask:{nid}"]])
        rows.append([["Already refunded outside Razorpay", f"rk:mx:{nid}"]])
    if not rows:
        return "No deposits to refund." if "--list" in sys.argv else ""
    return "\n".join([("Reminder: " if remind else "") + f"Deposits waiting for your refund: {len(rows)}", *lines, "", "Tap a button to refund. You will be asked to confirm. Already paid it back yourself (PhonePe)? Use the second button.", buttons(rows)])


def still_due(item, nid):
    """Re-check at tap time. True / False (refunded or gone, file removed) / None (could not check)."""
    due = due_now()
    if due is None:
        return None
    if any(d["bookingId"] == item["bookingId"] for d in due):
        return True
    claim(nid)
    return False


def refund(nid):
    item = load(nid)
    if not item:
        return "Already handled. Send /refunds for the current list."
    ok = still_due(item, nid)
    if ok is None:
        return "Could not check the deposit just now. Tap again in a minute."
    if not ok:
        return f"{item['label']} is already refunded or no longer due. Nothing done."
    if item.get("razorpay") is False:
        return f"{item['label']}: {NO_RZP}\n" + buttons([[["Already refunded outside Razorpay", f"rk:mx:{nid}"]]])
    if not claim(nid):
        return f"{item['label']} is already refunded or no longer due. Nothing done."
    try:
        got = call("/api/ops/deposits/refund", {"bookingId": item["bookingId"]})
    except Exception:  # the request may have gone through: never say "failed"
        return f"Status unknown for {item['label']}. Send /refunds: a refunded deposit no longer appears."
    if "error" in got:
        return f"Not refunded: {got['error']}"
    return f"Refund recorded for {item['label']}: {rupees(got['amountPaise'])}" + (f" ({got['alreadyRefunded']} already refunded on Razorpay, not repeated)" if got.get("alreadyRefunded") else "") + ". Send /refunds for the next one."


def manual(nid):
    """Record a deposit as already refunded outside Razorpay. No money moves, no guest message."""
    item = load(nid)
    if not item:
        return "Already handled. Send /refunds for the current list."
    ok = still_due(item, nid)
    if ok is None:
        return "Could not check the deposit just now. Tap again in a minute."
    if not ok or not claim(nid):
        return f"{item['label']} is already refunded or no longer due. Nothing done."
    try:
        got = call("/api/ops/deposits/refund/manual", {"bookingId": item["bookingId"]})
    except Exception:
        return f"Status unknown for {item['label']}. Send /refunds: a recorded deposit no longer appears."
    if "error" in got:
        return f"Not recorded: {got['error']}"
    return f"Recorded: {item['label']} {rupees(got['amountPaise'])} was refunded outside Razorpay. Nothing was sent to Razorpay and the guest has not been messaged.\n" + buttons([[["Send refund notice to guest", f"rk:ntf:{item['bookingId']}"]]])


def notice(booking_id):
    got = call("/api/ops/deposits/refund/manual/notice", {"bookingId": booking_id})
    return f"Not sent: {got['error']}" if "error" in got else "Refund notice queued for the guest on WhatsApp (it goes out if refund notices are on in the console, otherwise it waits there as a draft)."


def tap(action, nid):
    if action == "no":
        claim(nid)
        return "Cancelled. Nothing refunded. You will be reminded again if it is still due."
    if action == "ntf":
        return notice(nid)
    item = load(nid)
    if not item:
        return "Already handled. Send /refunds for the current list."
    if action == "mx":
        ok = still_due(item, nid)
        if ok is None:
            return "Could not check the deposit just now. Tap again in a minute."
        if not ok:
            return f"{item['label']} is already refunded or no longer due. Nothing done."
        return f"Mark {item['label']} ({rupees(item['amountPaise'])}) as already refunded outside Razorpay? Nothing is sent to Razorpay and the guest is not messaged.\n" + buttons([[["Yes, already refunded", f"rk:mgo:{nid}"], ["Cancel", f"rk:no:{nid}"]]])
    if action == "mgo":
        return manual(nid)
    if action == "ask":
        ok = still_due(item, nid)
        if ok is None:
            return "Could not check the deposit just now. Tap again in a minute."
        if not ok:
            return f"{item['label']} is already refunded or no longer due. Nothing done."
        if item.get("razorpay") is False:
            return f"{item['label']}: {NO_RZP}\n" + buttons([[["Already refunded outside Razorpay", f"rk:mx:{nid}"]]])
        return f"Refund {rupees(item['amountPaise'])} to {item['label']}? Full amount back to the same account. This cannot be undone.\n" + buttons([[["Confirm refund", f"rk:go:{nid}"], ["Cancel", f"rk:no:{nid}"]], [["Already refunded outside Razorpay", f"rk:mx:{nid}"]]])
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
