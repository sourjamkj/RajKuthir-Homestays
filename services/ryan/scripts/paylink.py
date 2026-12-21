"""/paylink <booking ID or RK reference> <amount in ₹> <what for>: the owner gets a Razorpay payment
link for an extra charge on one stay (an extra guest, a late checkout), to forward to the guest. No AI.

patch_paylink.py runs this for the owner's typed command and sends its reply back. The site parses
and checks everything (POST /api/ops/payments/link, Bearer RYAN_TOKEN, off unless RYAN_PAYLINKS=on)
and makes the link with its own Razorpay keys. Nothing is sent to the guest; the payment is filed on
the stay when it arrives.
"""
import datetime
import json
import os
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
USAGE = ("Send: /paylink <booking ID or RK reference> <amount in ₹> <what it is for>, "
         "e.g. /paylink RK-26DEC-A9JDH 1500 4th guest")
CHANNEL = {"makeMyTrip": "MakeMyTrip", "bookingCom": "Booking.com", "airbnb": "Airbnb", "direct": "website"}


def post(text):
    req = urllib.request.Request(SITE + "/api/ops/payments/link", data=json.dumps({"text": text}).encode(), method="POST", headers={
        "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
        "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return json.loads(res.read().decode())
    except urllib.error.HTTPError as e:
        try:
            return {"error": json.loads(e.read().decode()).get("error") or f"HTTP {e.code}"}
        except ValueError:
            return {"error": f"HTTP {e.code}"}
    except (urllib.error.URLError, TimeoutError):
        return {"error": "The site did not answer. Check Razorpay for a new link before sending it again."}


def day(iso):
    return datetime.date.fromisoformat(iso).strftime("%-d %b")


def reply(text):
    text = (text or "").strip()
    if not text:
        return USAGE
    r = post(text)
    if r.get("error"):
        return "No link made: " + r["error"]
    who = r.get("firstName") or "the guest"
    where = CHANNEL.get(r.get("source"), r.get("source") or "")
    amount = f"₹{int(r['amountPaise']) // 100:,}"
    return (f"Payment link for {who}, {amount} ({r.get('note')}), stay {day(r['checkIn'])} to {day(r['checkOut'])}"
            f" ({where}, {r.get('reference')}). Valid 7 days. Nothing was sent to the guest; forward it yourself:\n{r['url']}")


if __name__ == "__main__":
    try:
        body = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        body = {}
    print(reply(body.get("text", "")))
