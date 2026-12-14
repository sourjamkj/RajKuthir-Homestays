"""Build-time test for scripts/depositpaid.py (run by the Dockerfile). No network."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "scripts"))
import depositpaid  # noqa: E402

sent = []


def fake(answer):
    def post(text):
        sent.append(text)
        return answer
    return post


assert depositpaid.reply("") == depositpaid.USAGE, "no args: usage, nothing sent"
assert sent == []

depositpaid.post = fake({"ok": True, "amountPaise": 250000, "razorpay": True, "reference": "RK-12DEC-GCDQK",
                         "source": "makeMyTrip", "firstName": "Arpita", "checkIn": "2026-12-12", "checkOut": "2026-12-14"})
out = depositpaid.reply("NH73097536926144 pay_UB5F7SynQgk2Wu")
assert sent[-1] == "NH73097536926144 pay_UB5F7SynQgk2Wu", "the owner's text goes to the site as typed"
assert "Arpita" in out and "₹2,500" in out and "checked with Razorpay" in out and "12 Dec to 14 Dec" in out and "MakeMyTrip" in out, out

depositpaid.post = fake({"ok": True, "amountPaise": 250000, "razorpay": False, "reference": None,
                         "source": "direct", "firstName": None, "checkIn": "2026-12-20", "checkOut": "2026-12-21"})
assert "by UPI reference" in depositpaid.reply("RK-20DEC-AAAAA 634810189590")

depositpaid.post = fake({"error": "Razorpay has no payment with that id on this account."})
assert depositpaid.reply("RK-01DEC-AAAAA pay_x12345678") == "Not recorded: Razorpay has no payment with that id on this account."
print("test_depositpaid ok")
