"""Build-time test for scripts/guestphone.py (run by the Dockerfile). No network."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "scripts"))
import guestphone  # noqa: E402

sent = []


def fake(answer):
    def post(text):
        sent.append(text)
        return answer
    return post


assert guestphone.reply("") == guestphone.USAGE, "no args: usage, nothing sent"
assert sent == []

guestphone.post = fake({"reference": "RK-24DEC-GG6S6", "source": "makeMyTrip", "firstName": "Avijnan",
                        "checkIn": "2026-12-24", "checkOut": "2026-12-26", "phoneEnding": "3210"})
out = guestphone.reply("NH24124530531044 98765 43210")
assert sent[-1] == "NH24124530531044 98765 43210", "the owner's text goes to the site as typed"
assert "ending 3210" in out and "24 Dec to 26 Dec" in out and "MakeMyTrip" in out and "Avijnan" in out, out
assert "98765" not in out, "the reply never repeats the whole number"

guestphone.post = fake({"error": "That stay has already ended."})
assert guestphone.reply("RK-01DEC-AAAAA 9876543210") == "Not added: That stay has already ended."
print("test_guestphone ok")
