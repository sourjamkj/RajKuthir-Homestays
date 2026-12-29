# WhatsApp templates for the 10-step booking flow (v2)

Submit each one in Meta > WhatsApp Manager exactly as written: category **Utility**, language **English**, footer `Raj Kuthir Homestays – Sobuj Potro`.
A body that differs from the one in code (artifacts/api-server/src/lib/templates-v2.ts) is refused at send time, not at approval.

**Buttons:** add the URL button first and the quick reply second. The send fills the first button's link end, so the order matters.

**Why every template has a quick reply:** a tap (or the same word typed) is a message from the guest. It reopens WhatsApp's 24-hour window, so you can text them by hand again, and Hermes answers with the stay's case file, which includes the template they tapped. Every word routes to Claude (rk_router: id, booking, payment, refund).

Once **all nine** are approved, set `WHATSAPP_TEMPLATES_V2=on` on Railway. Until then the old templates keep sending.

Unchanged and still used: the three review asks (rk_review_general / _pet / _short and their _btn twins), rk_balance_due, rk_enquiry_quote, the offers, and the staff templates (caretaker alert, management ID pack, rk_owner_new_booking).

## rk_payment_received_v2

- **Replaces:** rk_payment_received_id
- **Flow step:** Steps 0–2: website payment received
- **Header:** None
- **Buttons:**
  1. URL **Upload IDs**: same dynamic URL as on rk_payment_received_id
  2. Quick reply **ID HELP**

```
Hello {{1}}, thank you, we have received your payment and your stay at Raj Kuthir Homestays – Sobuj Potro is booked.

*Dates:* {{2}} to {{3}}
*Booking ref:* {{4}}
*Paid:* ₹{{5}}
*Balance:* ₹{{6}}

Your booking confirmation with the house rules follows in a moment. Please upload a photo ID for every guest with the button below.

Need a hand with the IDs? Tap *ID HELP* below, or just reply here.
```

Sample values for the approval form:
- {{1}} Riya
- {{2}} 24 Dec 2026
- {{3}} 26 Dec 2026
- {{4}} RK-24DEC-ABCDE
- {{5}} 4,200
- {{6}} 4,200

## rk_booking_received_v2

- **Replaces:** rk_booking_received
- **Flow step:** Step 1: OTA and complimentary bookings
- **Header:** None
- **Buttons:**
  1. URL **House rules**: https://rajkuthirhomestays.casa/house-rules
  2. Quick reply **BOOKING**

```
Hello {{1}}, thank you for choosing Raj Kuthir Homestays – Sobuj Potro. Your stay from {{2}} to {{3}} is booked (ref {{4}}).

*Check-in:* 12 noon
*Check-out:* 11 am
*Security deposit:* ₹2,500, paid online at check-in and refunded after check-out

Your booking confirmation with the house rules follows in a moment, then a link to upload a photo ID for every guest.

Any questions about your booking? Tap *BOOKING* below, or just reply here.
```

Sample values for the approval form:
- {{1}} Riya
- {{2}} 24 Dec 2026
- {{3}} 26 Dec 2026
- {{4}} RK-24DEC-ABCDE

## rk_booking_confirmation_v2

- **Replaces:** rk_booking_confirmation_pdf
- **Flow step:** Step 1: confirmation PDF with house rules, now at payment
- **Header:** Document (the confirmation PDF)
- **Buttons:**
  1. URL **House rules**: https://rajkuthirhomestays.casa/house-rules
  2. Quick reply **BOOKING**

```
Hello {{1}}, your booking confirmation (ref {{2}}) is attached, with the house rules. Please keep it handy for check-in.

*Check-in:* 12 noon
*Check-out:* 11 am
*Security deposit:* ₹2,500, paid online at check-in and refunded after check-out

Any questions about your stay? Tap *BOOKING* below, or just reply here.
```

Sample values for the approval form:
- {{1}} Riya
- {{2}} RK-24DEC-ABCDE

## rk_id_reminder_v2

- **Replaces:** rk_verification_reminder / _deposit
- **Flow step:** Steps 2–3: ID request and the 18-hour reminders
- **Header:** None
- **Buttons:**
  1. URL **Upload IDs**: same dynamic URL as on rk_verification_reminder
  2. Quick reply **ID HELP**

```
Hello {{1}}, we still need a photo ID for every guest before your stay on {{2}}. IDs are checked as per West Bengal Government guidelines, and we need them before check-in.

Please upload them with the button below, or send clear photos of the front and back here in this chat.

Need a hand? Tap *ID HELP* below, or just reply here.
```

Sample values for the approval form:
- {{1}} Riya
- {{2}} 24 Dec 2026

## rk_checkin_reminder_v2

- **Replaces:** rk_checkin_reminder / _btn
- **Flow step:** Step 5: day before, caretaker and check-in
- **Header:** None
- **Buttons:**
  1. URL **Get directions**: https://maps.app.goo.gl/aEdaJaaeEy1DZ8Ps8
  2. Quick reply **CHECK-IN**

```
Hello {{1}}, we look forward to welcoming you tomorrow, {{2}}.

*Check-in:* from 12 noon
*Caretaker:* {{3}}, please let them know when you expect to arrive
*Security deposit:* ₹2,500, paid online when you arrive. We send you the link at check-in.

Directions are on the button below. To share your arrival time or ask anything, tap *CHECK-IN* or just reply here.
```

Sample values for the approval form:
- {{1}} Riya
- {{2}} 24 Dec 2026
- {{3}} +91 78726 85558

## rk_deposit_due_v2

- **Replaces:** rk_checkin_deposit
- **Flow step:** Steps 6–7: deposit link at check-in, every 3 hours until paid
- **Header:** None
- **Buttons:**
  1. URL **Pay deposit**: https://rajkuthirhomestays.casa/deposit/{{1}}
  2. Quick reply **DEPOSIT**

```
Hello {{1}}, to complete your check-in at Raj Kuthir Homestays – Sobuj Potro, please pay the refundable security deposit of *₹2,500* with the button below.

As soon as it is paid, we send your Wi-Fi details and contacts for your stay. Our caretaker is on {{2}} if you need anything meanwhile.

The deposit is refunded after check-out, once the villa is checked. Any trouble paying? Tap *DEPOSIT* below, or just reply here.
```

Sample values for the approval form:
- {{1}} Riya
- {{2}} +91 78726 85558

## rk_stay_details_v2

- **Replaces:** rk_checkin_welcome / _deposit (Wi-Fi poster)
- **Flow step:** Step 8: after the deposit, details that stop at check-out
- **Header:** None (no poster)
- **Buttons:**
  1. URL **Stay details**: https://rajkuthirhomestays.casa/deposit/{{1}}
  2. Quick reply **STAY HELP**

```
Hello {{1}}, thank you, your security deposit is received. Welcome to Raj Kuthir Homestays – Sobuj Potro!

Your Wi-Fi details, important contacts and check-in details are on the button below. They stay available until check-out at 11 am.

For anything during your stay, tap *STAY HELP* below or just message us here.
```

Sample values for the approval form:
- {{1}} Riya

## rk_checkout_v2

- **Replaces:** rk_checkout_today / rk_checkout_deposit
- **Flow step:** Step 10: check-out morning
- **Header:** None
- **Buttons:**
  1. Quick reply **CHECK-OUT**

```
Hello {{1}}, check-out is at 11 am today.

Before you leave, please call our caretaker on {{2}} so the villa can be checked together. Once it is checked, we refund your ₹2,500 security deposit.

Any questions about check-out? Tap *CHECK-OUT* below, or just reply here. Thank you for staying with us, and safe travels!
```

Sample values for the approval form:
- {{1}} Riya
- {{2}} +91 78726 85558

## rk_deposit_refunded_v3

- **Replaces:** rk_deposit_refunded, rk_deposit_refunded_v2
- **Flow step:** Step 10: deposit refunded
- **Header:** None
- **Buttons:**
  1. Quick reply **REFUND**

```
Hello {{1}}, your security deposit for your stay at Raj Kuthir Homestays – Sobuj Potro has been refunded.

*Amount:* ₹{{2}}
*Transaction ID:* {{3}}
*Refund started:* {{4}}

It goes back to the account you paid from. Refunds to UPI usually arrive the same day. Card and bank refunds can take 5 to 7 working days to show.

Any questions about the refund? Tap *REFUND* below, or just reply here. Thank you for staying with us.
```

Sample values for the approval form:
- {{1}} Riya
- {{2}} 2,500
- {{3}} 123456789012
- {{4}} 24 Dec 2026, 11:30 am
