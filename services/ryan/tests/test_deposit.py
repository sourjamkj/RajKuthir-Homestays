import importlib.util, json, os, sys, tempfile, unittest

spec = importlib.util.spec_from_file_location("deposit", os.path.join(os.path.dirname(__file__), "..", "scripts", "deposit.py"))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)

ALL = [{"bookingId": "b1", "guestName": "Asha", "reference": "R1", "checkOut": "2026-12-01", "status": "completed", "amountPaise": 250000},
               {"bookingId": "b2", "guestName": "Ben", "reference": "R2", "checkOut": "2026-12-02", "status": "completed", "amountPaise": 250000}]
DUE = {"due": ALL}


class Deposit(unittest.TestCase):
    def setUp(self):
        d.STATE = tempfile.mkdtemp()
        self.calls = []
        def fake(path, body=None):
            self.calls.append((path, body))
            if path.endswith("/partial"):
                return {"amountPaise": 250000, "refundPaise": 250000 - body["deductRupees"] * 100}
            return DUE if path.endswith("/due") else {"amountPaise": 250000}
        d.call = fake
        sys.argv = ["deposit.py", "--list"]
        d.quiet = lambda: False

    def ids(self):
        out = d.list_due()
        rows = json.loads(out.split("@@rk-buttons ")[1])
        return [r[0][1].split(":")[2] for r in rows[::3]]  # each deposit: Refund, Keep part, then the manual row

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

    def test_old_buttons_still_work_but_skip_if_refunded_meanwhile(self):
        a, b = self.ids()
        for f in os.listdir(d.STATE):  # a day passes
            p = os.path.join(d.STATE, f); item = json.load(open(p)); item["at"] = 0; json.dump(item, open(p, "w"))
        self.assertIn("Confirm", d.tap("ask", a))
        DUE["due"] = [x for x in DUE["due"] if x["guestName"] != "Ben"]  # Ben refunded elsewhere
        try:
            self.assertIn("already refunded", d.tap("go", b))
            self.assertEqual(len([c for c in self.calls if c[0].endswith("/refund")]), 0)
            self.assertIn("Refund recorded", d.tap("go", a))
        finally:
            DUE["due"] = ALL

    def test_reminder_every_3h_with_same_buttons_and_cap(self):
        a, b = self.ids()
        sys.argv = ["deposit.py", "--remind"]
        self.assertEqual(d.list_due(), "")  # just sent
        p = os.path.join(d.STATE, a + ".json"); item = json.load(open(p)); item["at"] -= 4 * 3600; json.dump(item, open(p, "w"))
        out = d.list_due()
        self.assertIn("Reminder", out); self.assertIn("rk:ask:" + a, out); self.assertNotIn(b, out)
        item = json.load(open(p)); item["at"] -= 4 * 3600; item["sent"] = d.REMIND_MAX; json.dump(item, open(p, "w"))
        self.assertEqual(d.list_due(), "")

    def test_no_reminder_in_quiet_hours(self):
        self.ids()
        sys.argv = ["deposit.py", "--remind"]
        d.quiet = lambda: True
        try:
            self.assertEqual(d.list_due(), "")
        finally:
            d.quiet = lambda: False

    def test_manual_refund_never_calls_razorpay_and_is_single_use(self):
        a, _ = self.ids()
        self.assertIn("outside Razorpay", d.list_due())
        self.assertIn("Yes, already refunded", d.tap("mx", a))
        self.assertEqual([c for c in self.calls if "refund" in c[0]], [])  # asking consumes nothing
        out = d.tap("mgo", a)
        self.assertIn("Recorded", out)
        self.assertIn("rk:ntf:b1", out)  # the notice is a separate, optional tap
        self.assertEqual([c[0] for c in self.calls if "refund" in c[0]], ["/api/ops/deposits/refund/manual"])
        self.assertIn("Already handled", d.tap("mgo", a))
        self.assertIn("queued", d.tap("ntf", "b1"))
        self.assertEqual(self.calls[-1], ("/api/ops/deposits/refund/manual/notice", {"bookingId": "b1"}))

    def test_upi_recorded_deposit_has_no_refund_button_and_never_calls_refund(self):
        upi = [dict(ALL[0], razorpay=False)]
        DUE["due"] = upi
        try:
            out = d.list_due()
            self.assertIn("Recorded as paid by UPI", out)
            rows = json.loads(out.split("@@rk-buttons ")[1])
            self.assertEqual([r[0][1].split(":")[1] for r in rows], ["part", "mx"])  # no Refund button
            self.assertIn("refund: 1", out)
            nid = rows[0][0][1].split(":")[2]
            self.assertIn("Recorded as paid by UPI", d.tap("ask", nid))  # an old Refund button explains, refunds nothing
            self.assertIn("Recorded as paid by UPI", d.tap("go", nid))
            self.assertEqual([c for c in self.calls if c[0] == "/api/ops/deposits/refund"], [])
            self.assertIn("Recorded", d.tap("mgo", nid))  # the manual record still works after that
        finally:
            DUE["due"] = ALL

    def buttons(self, out):
        return {b[1].split(":")[1]: b[1].split(":")[2] for r in json.loads(out.split("@@rk-buttons ")[1]) for b in r}

    def refunds(self):
        return [c for c in self.calls if "refund" in c[0]]

    def test_part_refund_shows_everything_then_refunds_once(self):
        a, _ = self.ids()
        self.assertIn("/deduct R1 500", d.tap("part", a))
        card = d.deduct("r1 ₹1,600 heater two days,\nbroken vase")
        for want in ("Asha", "Refund: ₹900", "Keep: ₹1,600 of ₹2,500", "Reason: heater two days, broken vase"):
            self.assertIn(want, card)
        self.assertEqual(self.refunds(), [])  # the card moves nothing
        tap = self.buttons(card)["pgo"]
        self.assertTrue(tap.replace("-", "").isalnum())  # patch_buttons.py's id rule
        self.assertIn("₹900. Kept ₹1,600", d.tap("pgo", tap))
        self.assertIn("Already handled", d.tap("pgo", tap))
        self.assertEqual(self.refunds(), [("/api/ops/deposits/refund/partial", {"bookingId": "b1", "deductRupees": 1600, "deductReason": "heater two days, broken vase", "outside": False})])

    def test_part_refund_works_without_a_list_and_survives_a_reminder(self):
        tap = self.buttons(d.deduct("R2 500 vase"))["pmg"]
        d.list_due()
        self.assertIn("already paid back", d.tap("pmg", tap))
        self.assertIs(self.refunds()[0][1]["outside"], True)

    def test_changed_deduction_kills_the_old_card_and_refundok_waits(self):
        old = self.buttons(d.deduct("R1 500 vase"))["pgo"]
        new = self.buttons(d.deduct("R1 1600 vase"))
        self.assertIn("changed", d.tap("pgo", old))
        self.assertIn("keep ₹1,600", d.approve())
        self.assertEqual(self.refunds(), [])
        d.tap("no", new["no"])
        self.assertIn("Already handled", d.tap("pgo", new["pgo"]))

    def test_deduct_refuses_bad_input(self):
        for text in ("", "R1", "R1 500", "R1 five vase", "R1 -5 vase", "R1 0 vase", "R1 10.5 vase", "R1 ² vase"):
            self.assertEqual(d.deduct(text), d.DEDUCT_USAGE, text)
        self.assertIn("nothing to refund", d.deduct("R1 2500 vase"))
        self.assertIn("No deposit is waiting", d.deduct("R9 500 vase"))

    def test_part_refund_of_upi_deposit_only_records(self):
        DUE["due"] = [dict(ALL[0], razorpay=False)]
        try:
            self.assertEqual(sorted(self.buttons(d.deduct("R1 500 vase"))), ["no", "pmg"])
        finally:
            DUE["due"] = ALL

    def test_bad_ids(self):
        self.assertIn("Already handled", d.tap("go", "../x"))

if __name__ == "__main__":
    unittest.main()
