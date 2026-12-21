# rk_extra_payment — Meta template to submit

Used by the console's **Ask to pay on WhatsApp** when the guest's 24-hour window is closed.
Inside the window the site sends a chat message with a Pay button instead, so this template is only
needed for guests who haven't written in the last 24 hours.

- **Name:** `rk_extra_payment`
- **Category:** Utility
- **Language:** English (`en`)

**Body**

```
Hello {{1}}, the change to your stay at Raj Kuthir Homestays – Sobuj Potro (ref {{2}}) comes to *₹{{3}}*, payable directly to us. Tap Pay now below to complete it securely. If you have already paid, please reply with the payment screenshot. Thank you! Team Raj Kuthir Homestays – Sobuj Potro
```

Samples for Meta: {{1}} `Asha`, {{2}} `RK-26DEC-AB12C`, {{3}} `2,450`.

Submitted in WhatsApp Manager on 21 Dec 2026 (Utility, English); in review.

**Button:** Visit website, dynamic URL

- Text: `Pay now`
- URL: `https://rajkuthirhomestays.casa/deposit/{{1}}`
- Sample: `https://rajkuthirhomestays.casa/deposit/abc123?pay=balance`

The site fills the button with `<stay token>?pay=balance`, which opens the stay's payment page showing
exactly what is still due, with Pay online (Razorpay, when `RYAN_PAYLINKS=on`) and the UPI QR.
