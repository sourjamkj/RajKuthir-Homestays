# WhatsApp templates without reply buttons

Submit each in Meta > WhatsApp Manager > Message templates > Create template: category **Utility**, language **English**, footer `Raj Kuthir Homestays – Sobuj Potro`, the exact name below.
No switch to set: each send tries the new name first and uses the old approved template until Meta approves the new one. Don't delete the old templates.
Buttons: only the link button listed. No quick replies.

## rk_payment_received_v3

- **Replaces:** rk_payment_received_v2
- **Header:** None
- **Button:** Visit website, **Upload IDs** → same dynamic URL as on rk_payment_received_id

```
Hello {{1}}, thank you, we have received your payment and your stay at Raj Kuthir Homestays – Sobuj Potro is booked.

*Dates:* {{2}} to {{3}}
*Booking ref:* {{4}}
*Paid:* ₹{{5}}
*Balance:* ₹{{6}}

Your booking confirmation with the house rules follows in a moment. Please upload a photo ID for every guest with the button below.

Need a hand with the IDs? Just reply here.
```

## rk_booking_received_v3

- **Replaces:** rk_booking_received_v2
- **Header:** None
- **Button:** None

```
Hello {{1}}, thank you for choosing Raj Kuthir Homestays – Sobuj Potro. Your stay from {{2}} to {{3}} is booked (ref {{4}}).

*Check-in:* 12 noon
*Check-out:* 11 am
*Security deposit:* ₹2,500, paid online at check-in and refunded after check-out

Your booking confirmation with the house rules follows in a moment, then a link to upload a photo ID for every guest.

Any questions about your booking? Just reply here.
```

## rk_booking_confirmation_v3

- **Replaces:** rk_booking_confirmation_v2
- **Header:** Document
- **Button:** None

```
Hello {{1}}, your booking confirmation (ref {{2}}) is attached, with the house rules. Please keep it handy for check-in.

*Check-in:* 12 noon
*Check-out:* 11 am
*Security deposit:* ₹2,500, paid online at check-in and refunded after check-out

Any questions about your stay? Just reply here.
```

## rk_id_reminder_v3

- **Replaces:** rk_id_reminder_v2
- **Header:** None
- **Button:** Visit website, **Upload IDs** → same dynamic URL as on rk_verification_reminder

```
Hello {{1}}, we still need a photo ID for every guest before your stay on {{2}}. IDs are checked as per West Bengal Government guidelines, and we need them before check-in.

Please upload them with the button below, or send clear photos of the front and back here in this chat.

Need a hand? Just reply here.
```

## rk_checkin_reminder_v3

- **Replaces:** rk_checkin_reminder_v2
- **Header:** None
- **Button:** Visit website, **Get directions** → https://maps.app.goo.gl/aEdaJaaeEy1DZ8Ps8

```
Hello {{1}}, we look forward to welcoming you tomorrow, {{2}}.

*Check-in:* from 12 noon
*Caretaker:* {{3}}, please let them know when you expect to arrive
*Security deposit:* ₹2,500, paid online when you arrive. We send you the link at check-in.

Directions are on the button below. To share your arrival time or ask anything, just reply here.
```

## rk_checkin_v3

- **Replaces:** rk_deposit_due_v2
- **Header:** None
- **Button:** Visit website, **Check in** → https://rajkuthirhomestays.casa/deposit/{{1}}

```
Hello {{1}}, to complete your check-in at Raj Kuthir Homestays – Sobuj Potro, please open *Check in* below. Add a photo ID for every guest if you haven't yet, then pay the refundable security deposit of *₹2,500*.

Your Wi-Fi details and contacts open on the same page once both are done. Our caretaker is on {{2}} if you need anything meanwhile.

The deposit is refunded after check-out, once the villa is checked. Any trouble? Just reply here.
```

## rk_stay_details_v3

- **Replaces:** rk_stay_details_v2
- **Header:** None
- **Button:** Visit website, **Stay details** → https://rajkuthirhomestays.casa/deposit/{{1}}

```
Hello {{1}}, thank you, your security deposit is received. Welcome to Raj Kuthir Homestays – Sobuj Potro!

Your Wi-Fi details, important contacts and check-in details are on the button below. They stay available until check-out at 11 am.

For anything during your stay, just message us here.
```

## rk_checkout_v3

- **Replaces:** rk_checkout_v2
- **Header:** None
- **Button:** None

```
Hello {{1}}, check-out is at 11 am today.

Before you leave, please call our caretaker on {{2}} so the villa can be checked together. Once it is checked, we refund your ₹2,500 security deposit.

Any questions about check-out? Just reply here. Thank you for staying with us, and safe travels!
```

## rk_deposit_refunded_plain_v1

Not `_v3`: that name is already at Meta with 4 variables. Leave it there.

- **Replaces:** rk_deposit_refunded_v2
- **Header:** None
- **Button:** None

```
Hello {{1}}, your ₹2,500 security deposit has been refunded (refund ref {{2}}).

Refunds to UPI usually arrive the same day. Card and bank refunds can take 5 to 7 working days to show.

Any questions about the refund? Just reply here. Thank you for staying with us.
```

## rk_id_request_v1

- **Replaces:** nothing. The first ID request after the confirmation; rk_id_reminder stays for repeats.
- **Header:** None
- **Button:** Visit website, **Upload IDs** → same dynamic URL as on rk_verification_reminder

```
Hello {{1}}, please add a photo ID for every guest staying with us on {{2}}. IDs are checked as per West Bengal Government guidelines, and we need them before check-in.

Use the button below, or send clear photos of the front and back here in this chat.

Need a hand? Just reply here.
```

## rk_checkin_v4

- **Replaces:** rk_checkin_v3 (no photo ID line: the ask goes after the IDs pass)
- **Header:** None
- **Button:** Visit website, **Check in** → https://rajkuthirhomestays.casa/deposit/{{1}}

```
Hello {{1}}, to complete your check-in at Raj Kuthir Homestays – Sobuj Potro, please open *Check in* below and pay the refundable security deposit of *₹2,500*.

Your Wi-Fi details and contacts open on the same page once you're done. Our caretaker is on {{2}} if you need anything meanwhile.

The deposit is refunded after check-out, once the villa is checked. Any trouble? Just reply here.
```
