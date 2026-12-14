"""/depositpaid <booking ID or RK reference> <Razorpay pay_ id or UPI reference>: the owner records a
₹2,500 deposit that came in outside the deposit page (a Razorpay link or QR, or UPI to the owner). No AI.

patch_depositpaid.py runs this for the owner's typed command and sends its one reply line back.
The site parses and checks everything (POST /api/ops/deposits/paid, Bearer RYAN_TOKEN) and is the
only writer, exactly as the console's "Deposit paid" button: a pay_ id is checked with Razorpay
(it must be on this account and be ₹2,500) before anything is recorded. The reply names the stay.
"""
import datetime
import json
import os
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
USAGE = ("Send: /depositpaid <booking ID or RK reference> <Razorpay pay_ id or UPI reference>, "
         "e.g. /depositpaid NH73097536926144 pay_AbCdEf123456")
CHANNEL = {"makeMyTrip": "MakeMyTrip", "bookingCom": "Booking.com", "airbnb": "Airbnb", "direct": "website"}


def post(text):
    req = urllib.request.Request(SITE + "/api/ops/deposits/paid", data=json.dumps({"text": text}).encode(), method="POST", headers={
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
        return {"error": "The site did not answer. Nothing was recorded; send it again in a minute."}


def day(iso):
    return datetime.date.fromisoformat(iso).strftime("%-d %b")


def reply(text):
    text = (text or "").strip()
    if not text:
        return USAGE
    r = post(text)
    if r.get("error"):
        return "Not recorded: " + r["error"]
    who = r.get("firstName") or "the guest"
    where = CHANNEL.get(r.get("source"), r.get("source") or "")
    how = "checked with Razorpay" if r.get("razorpay") else "by UPI reference"
    amount = f"₹{int(r.get('amountPaise') or 250000) // 100:,}"
    return (f"Recorded {who}'s {amount} deposit as paid ({how}), stay {day(r['checkIn'])} to {day(r['checkOut'])}"
            f" ({where}, {r.get('reference') or 'no RK ref'}). After check-out it shows in /refunds.")


if __name__ == "__main__":
    try:
        body = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        body = {}
    print(reply(body.get("text", "")))
