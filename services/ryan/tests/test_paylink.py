"""Build-time test for scripts/paylink.py (run by the Dockerfile). No network."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "scripts"))
import paylink  # noqa: E402

sent = []


def fake(answer):
    def post(text):
        sent.append(text)
        return answer
    return post


assert paylink.reply("") == paylink.USAGE, "no args: usage, nothing sent"
assert sent == []

paylink.post = fake({"url": "https://rzp.io/rzp/abc123", "amountPaise": 150000, "note": "4th guest", "reference": "RK-26DEC-A9JDH",
                     "source": "bookingCom", "firstName": "Kamal", "checkIn": "2026-12-26", "checkOut": "2026-12-29"})
out = paylink.reply("RK-26DEC-A9JDH 1500 4th guest")
assert sent[-1] == "RK-26DEC-A9JDH 1500 4th guest", "the owner's text goes to the site as typed"
assert "Kamal" in out and "₹1,500" in out and "26 Dec to 29 Dec" in out and "Booking.com" in out, out
assert out.endswith("https://rzp.io/rzp/abc123") and "Nothing was sent to the guest" in out, out

paylink.post = fake({"error": "That stay has already ended."})
assert paylink.reply("RK-01DEC-AAAAA 500 late checkout") == "No link made: That stay has already ended."
print("test_paylink ok")
