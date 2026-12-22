"""/booking: the owner sends a channel PDF, a photo, a screenshot or a typed change, and the stay is updated
once they tap Save. No AI here (Sourja, 21 Dec 2026).

patch_bookingupdate.py runs this with {"text": caption or typed words, "files": [paths Telegram saved]} on stdin.
The site reads it (POST /api/ops/bookings/update-preview, Bearer RYAN_TOKEN), finds the stay and answers with
the before and after; nothing changes until Save (--tap s <id>, POST /api/ops/bookings/update-apply). Cancel is
--tap c <id>. Every save is in the booking's edit history as "Ryan".
"""
import base64
import json
import os
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
USAGE = ("Send a channel PDF, a photo or a screenshot with the caption /booking, or type the change, "
         "e.g. /booking RK-26DEC-A9JDH 4 guests, total 17040")
CHANNEL = {"makeMyTrip": "MakeMyTrip", "bookingCom": "Booking.com", "airbnb": "Airbnb", "direct": "website"}
MIME = {".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}
MAX_BYTES = 8 * 1024 * 1024


def post(path, body, timeout):
    req = urllib.request.Request(SITE + path, data=json.dumps(body).encode(), method="POST", headers={
        "User-Agent": "Raj-Kuthir-Agent-Ryan/1.0",
        "Authorization": "Bearer " + os.environ.get("RYAN_TOKEN", ""),
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.loads(res.read().decode())
    except urllib.error.HTTPError as e:
        try:
            return {"error": json.loads(e.read().decode()).get("error") or f"HTTP {e.code}"}
        except ValueError:
            return {"error": f"HTTP {e.code}"}
    except (urllib.error.URLError, TimeoutError):
        return {"error": "The site did not answer. Nothing was changed; send it again in a minute."}


def files_of(paths):
    """[{mime, data}] for the PDFs and pictures; an error line for anything else."""
    out, total = [], 0
    for p in paths[:4]:
        ext = os.path.splitext(p)[1].lower()
        if ext not in MIME:
            return None, "Only PDFs and photos (JPEG, PNG, WebP) can be read."
        with open(p, "rb") as f:
            data = f.read()
        total += len(data)
        if total > MAX_BYTES:
            return None, "Those files are too large (8 MB in all)."
        out.append({"mime": MIME[ext], "data": base64.b64encode(data).decode()})
    return out, None


def reply(text, paths):
    text = (text or "").strip()
    if not text and not paths:
        return USAGE
    files, problem = files_of(paths)
    if problem:
        return "Not read: " + problem
    r = post("/api/ops/bookings/update-preview", {"text": text, "files": files}, 120)
    if r.get("error"):
        return "Not changed: " + r["error"]
    who = (r.get("guestName") or "the guest").strip()
    where = CHANNEL.get(r.get("source"), r.get("source") or "")
    lines = "\n".join("• " + line for line in r.get("lines", []))
    buttons = json.dumps([[["Save", "bu:s:" + r["id"]], ["Cancel", "bu:c:" + r["id"]]]])
    return (f"{who}'s stay ({where}, {r.get('reference') or 'no RK ref'}). Tap Save to make these changes:\n"
            f"{lines}\n@@rk-buttons {buttons}")


def tap(action, ident):
    r = post("/api/ops/bookings/update-apply", {"id": ident, "action": "save" if action == "s" else "cancel"}, 30)
    if r.get("error"):
        return "Not changed: " + r["error"]
    if not r.get("saved"):
        return "Cancelled. The stay was not changed."
    lines = "\n".join("• " + line for line in r.get("lines", []))
    return f"Saved on {r.get('reference') or 'the stay'}:\n{lines}\nIt shows in the booking's edit history as Ryan."


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--tap" and sys.argv[2] in ("s", "c"):
        print(tap(sys.argv[2], sys.argv[3]))
    else:
        try:
            body = json.loads(sys.stdin.read() or "{}")
        except ValueError:
            body = {}
        print(reply(body.get("text", ""), [p for p in body.get("files", []) if isinstance(p, str)]))
