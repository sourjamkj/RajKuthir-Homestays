"""/phone <booking ID or RK reference> <mobile>: the owner adds a guest's number to one stay. No AI.

patch_phone.py runs this for the owner's typed /phone command and sends its one reply line back.
The site parses and checks everything (POST /api/ops/bookings/phone, Bearer RYAN_TOKEN) and is the
only writer: one field, on a confirmed stay that has not ended and has no other number. The reply
names the stay so the owner can see it is the right one, and shows only the number's last 4 digits.
"""
import datetime
import json
import os
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
USAGE = "Send: /phone <booking ID or RK reference> <mobile>, e.g. /phone NH24124530531044 98765 43210"
CHANNEL = {"makeMyTrip": "MakeMyTrip", "bookingCom": "Booking.com", "airbnb": "Airbnb", "direct": "website"}


def post(text):
    req = urllib.request.Request(SITE + "/api/ops/bookings/phone", data=json.dumps({"text": text}).encode(), method="POST", headers={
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
            return {"error": f"HTTP {e.code}"}
    except (urllib.error.URLError, TimeoutError):
        return {"error": "The site did not answer. Nothing was changed; send it again in a minute."}


def day(iso):
    return datetime.date.fromisoformat(iso).strftime("%-d %b")


def reply(text):
    text = (text or "").strip()
    if not text:
        return USAGE
    r = post(text)
    if r.get("error"):
        return "Not added: " + r["error"]
    who = r.get("firstName") or "the guest"
    where = CHANNEL.get(r.get("source"), r.get("source") or "")
    return (f"Added the number ending {r['phoneEnding']} to {who}'s stay, {day(r['checkIn'])} to {day(r['checkOut'])}"
            f" ({where}, {r.get('reference') or 'no RK ref'}). The ID request goes out on WhatsApp within a few minutes.")


if __name__ == "__main__":
    try:
        body = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        body = {}
    print(reply(body.get("text", "")))
