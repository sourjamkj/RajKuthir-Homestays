"""Build-time test for scripts/booking_update.py (run by the Dockerfile). No network."""
import json
import os
import pathlib
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "scripts"))
import booking_update  # noqa: E402

sent = []


def fake(answer):
    def post(path, body, timeout):
        sent.append((path, body))
        return answer
    return post


assert booking_update.reply("", []) == booking_update.USAGE, "nothing sent: usage"
assert sent == []

booking_update.post = fake({"ok": True, "id": "0b6c2b9e-1f7a-4c33-9a65-1b2f3c4d5e6f", "reference": "RK-26DEC-A9JDH",
                            "guestName": "Kamal J", "source": "bookingCom", "lines": ["Guests: 3 → 4"]})
with tempfile.TemporaryDirectory() as d:
    pdf = os.path.join(d, "doc_ab12.pdf")
    with open(pdf, "wb") as f:
        f.write(b"%PDF-1.4 test")
    out = booking_update.reply("4 guests", [pdf])
path, body = sent[-1]
assert path == "/api/ops/bookings/update-preview" and body["text"] == "4 guests"
assert body["files"][0]["mime"] == "application/pdf"
assert "Kamal J's stay (Booking.com, RK-26DEC-A9JDH)" in out and "• Guests: 3 → 4" in out, out
buttons = json.loads(out.splitlines()[-1][len("@@rk-buttons "):])
assert buttons == [[["Save", "bu:s:0b6c2b9e-1f7a-4c33-9a65-1b2f3c4d5e6f"], ["Cancel", "bu:c:0b6c2b9e-1f7a-4c33-9a65-1b2f3c4d5e6f"]]]
assert all(len(b[1].encode()) <= 64 for b in buttons[0]), "Telegram callback data is at most 64 bytes"

assert booking_update.reply("x", ["/tmp/notes.docx"]).startswith("Not read:"), "only PDFs and photos"

booking_update.post = fake({"ok": True, "saved": True, "reference": "RK-26DEC-A9JDH", "lines": ["Guests: 3 → 4"]})
assert booking_update.tap("s", "id1").startswith("Saved on RK-26DEC-A9JDH")
assert sent[-1] == ("/api/ops/bookings/update-apply", {"id": "id1", "action": "save"})
booking_update.post = fake({"ok": True, "saved": False})
assert booking_update.tap("c", "id1") == "Cancelled. The stay was not changed."
booking_update.post = fake({"error": "The stay changed since this was read."})
assert booking_update.tap("s", "id1") == "Not changed: The stay changed since this was read."
print("test_booking_update ok")
