# rk_id_rejected: Meta template to submit

Tells a guest which ID was turned down and why, right after the check, when their 24-hour window is closed.
Inside the window the site sends a chat message with an **Upload again** button instead, so this template is only
needed for guests who haven't written in the last 24 hours. Until it is approved, those guests get the approved
ID reminder (`rk_id_reminder_v2`) at once: it has the upload link but not the reason, which the page it opens shows.

- **Name:** `rk_id_rejected`
- **Category:** Utility
- **Language:** English (`en`)
- **Footer:** `Raj Kuthir Homestays – Sobuj Potro`

**Body**

```
Hello {{1}}, we checked the IDs for your stay on {{2}}, and we need a new photo for:

{{3}}

Please send what is named above again with the button below, or send clear photos of the front and back here in this chat. Good light and all four corners in the picture help most.

Need a hand? Tap *ID HELP* below, or just reply here.
```

Samples for Meta: {{1}} `Asha`, {{2}} `26 Dec 2026`, {{3}} `Guest 2 (Rahul Sen): The back is blurred or too dark to read.`

**Buttons**, in this order:

1. Visit website, dynamic URL. Text `Upload IDs`, URL the same as on `rk_id_reminder_v2`.
2. Quick reply `ID HELP`

**Not submitted yet.** Once Meta approves it, set `WHATSAPP_ID_REJECTED_TEMPLATE=rk_id_rejected` on the api-server.
