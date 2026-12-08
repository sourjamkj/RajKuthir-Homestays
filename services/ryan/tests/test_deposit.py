import importlib.util, json, os, sys, tempfile, unittest

spec = importlib.util.spec_from_file_location("deposit", os.path.join(os.path.dirname(__file__), "..", "scripts", "deposit.py"))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)

DUE = {"due": [{"bookingId": "b1", "guestName": "Asha", "reference": "R1", "checkOut": "2026-12-01", "status": "completed", "amountPaise": 250000},
               {"bookingId": "b2", "guestName": "Ben", "reference": "R2", "checkOut": "2026-12-02", "status": "completed", "amountPaise": 250000}]}


class Deposit(unittest.TestCase):
    def setUp(self):
        d.STATE = tempfile.mkdtemp()
        self.calls = []
        def fake(path, body=None):
            self.calls.append((path, body))
            return DUE if path.endswith("/due") else {"amountPaise": 250000}
        d.call = fake
        sys.argv = ["deposit.py", "--list"]

    def ids(self):
        out = d.list_due()
        rows = json.loads(out.split("@@rk-buttons ")[1])
        return [r[0][1].split(":")[2] for r in rows]

    def test_double_tap_refunds_once(self):
        a, _ = self.ids()
        self.assertIn("Confirm", d.tap("ask", a))
        self.assertEqual(len([c for c in self.calls if "refund" in c[0]]), 0)  # ask consumes nothing
        self.assertIn("Refund recorded", d.tap("go", a))
        self.assertIn("Already handled", d.tap("go", a))
        self.assertEqual(len([c for c in self.calls if c[0].endswith("/refund")]), 1)

    def test_other_deposit_survives_and_cancel(self):
        a, b = self.ids()
        d.tap("go", a)
        self.assertIn("Cancelled", d.tap("no", b))
        self.assertIn("Already handled", d.tap("go", b))

    def test_typed_fallback_refunds_oldest(self):
        self.ids()
        self.assertIn("Asha", d.approve())

    def test_stale_and_bad_ids(self):
        a, _ = self.ids()
        p = os.path.join(d.STATE, a + ".json")
        item = json.load(open(p)); item["at"] = 0; json.dump(item, open(p, "w"))
        self.assertIn("Already handled", d.tap("go", a))
        self.assertIn("Already handled", d.tap("go", "../x"))


if __name__ == "__main__":
    unittest.main()
