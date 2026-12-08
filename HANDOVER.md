# HANDOVER.md — live state for whoever works on this next

**Last updated by:** Claude (Meta setup thread) · **Date:** 8 Dec 2026 ~18:40 UTC · **Main at:** 9793d49 (#177 merged)
Rules: see AGENTS.md and CLAUDE.md. Update this file after every change; if usage/credits run low, update it FIRST.

## What is live (on `main`, auto-deployed by Railway)
- Site + API at rajkuthirhomestays.casa (`@workspace/api-server`), Hermes (WhatsApp guest agent, own service), Agent Ryan (Telegram ops agent, own service), Postgres. Razorpay is live. The site has no free-form discount field except collaborator codes at checkout.
- Guest WhatsApp flow (#148–151, #164, #175–176): confirmation, ₹2,500 deposit, ID upload every 18 h, day-before, check-in deposit message, Wi-Fi pack gated on paid deposit, checkout, refund-processed notice (with refund reference, #175), review ask (#176 fallback fix). `WHATSAPP_DEPOSIT_TEMPLATES=on` and `WHATSAPP_VERIFICATION_TEMPLATE` are set; all 7 Meta deposit templates are now approved, and the owner still needs to tick new kinds in the console. Unapproved template = send fails, owner alerted.
- Staff WhatsApp inbox (#174): logs caretaker/management sends with sent, delivered and seen times.
- Telegram approvals as inline buttons (#155, #158): knowledge review ("Still true / No longer true"), merge approvals. Handoff relay (#157): guest handoffs show on Telegram; owner replies there go to WhatsApp.
- Hermes learning: knowledge mining, review dates, metrics, autonomy switches (#152–155, #162, #166). Console switches `hermesHold` and `hermesOffers` default ON; everything new defaults OFF.
- Nemotron router (#165, #167–169, #171, #179): Nemotron only for enquiry small talk; Claude for anything risky or once a quote/payment link/booking exists. Switch is the console toggle `hermesNemotron` (default off, now ON in prod); env `HERMES_NEMOTRON_ROUTING=off` is a hard kill. Logs: `RK_ROUTE` / `RK_SWITCH` (no guest text). Status 8 Dec: deployed, NVIDIA key accepted, but Nemotron has not yet answered a real chat: unseen chats were pinned to Claude by `unknown_history:digits` (wamid fixed in #171, Hermes timestamp prefix fixed in #179). Next: Sourja sends `/reset` + "hi"; read `RK_ROUTE` for his test chat (hash 2002c9aa01b8) to confirm `route: nemotron`.
- Collaborator codes (#159–161, #163): ₹0 bookings, coupon store + rules, admin screen, checkout applies codes. Free stay auto-confirms.
- #172: Hermes collab replies must not reveal terms; creator deals never mined into knowledge.
- Instagram DMs (#170 ingest, #177 data-deletion page and IG/AI privacy wording, #178 owner inbox API + new-DM alert, #180 console toggle + `/admin/instagram` page; all merged, deployed): DMs are stored; nothing is sent automatically. Console switch `instagram` is OFF by default (alert says only "New Instagram message", no text, no sender). Meta app "Raj Kuthir Messaging" is in dev mode with the two messaging permissions; in Railway (names only) `INSTAGRAM_APP_SECRET`, `INSTAGRAM_VERIFY_TOKEN`, `INSTAGRAM_ACCOUNT_ID` are set; `INSTAGRAM_ACCESS_TOKEN` is NOT yet (owner generates it; never in chat). Webhook verified and subscribed to `messages`; only tester-account DMs arrive until Live mode + App Review.
- Instagram owner-sent replies (#181, merged): admin-only reply endpoint (24 h window, 1000-byte limit, 1 send/s, audit entry), off unless the `instagram` switch is on and the token is set. Open PR: console reply box on `/admin/instagram` (#184).
- **Meta app "Raj Kuthir Messaging" (ID 1102118502865956, dev mode, not Live):** use cases Instagram (Unified Login) and Marketing API. Permissions added, all "Ready for testing": `instagram_business_basic`, `_manage_messages`, `_content_publish`, `_manage_comments`, `_manage_insights`, `ads_management`, `ads_read`, `business_management`. Verified portfolio "Raj Kuthir Homestays | Sobuj Potro" connected; ad account 1133064312913937 linked to the app (no payment methods or campaigns touched by Claude). Webhook `https://rajkuthirhomestays.casa/webhooks/instagram` verified, subscribed to `messages`. Basic settings saved: privacy `/privacy-policy`, terms `/terms`, data deletion `/data-deletion`, icon uploaded, category Lifestyle. Tester @rajkuthirhomestays (id 17841412431316306) accepted and listed.
- **Railway api-server variables set (names only):** `INSTAGRAM_VERIFY_TOKEN`, `INSTAGRAM_ACCOUNT_ID`, `INSTAGRAM_APP_SECRET`. Not yet set: `INSTAGRAM_ACCESS_TOKEN` (owner must click Generate token in Meta, which does not respond under Chrome automation, then paste it into Railway himself; token must include all five instagram_business_* scopes). Unified Login has no separate Instagram secret; the app-level secret signs webhooks.
- App Review draft justifications: project files `instagram/app-review-justifications.md`. Posting and ads are configuration only; no code, and each post/campaign needs his explicit approval.
- Hermes SOUL.md (collab rule, 8 Dec, Sourja): never decline a creator or enquirer outright; if pitched as a café, clarify we are a private villa homestay with an attached café on campus; terms still never revealed.
- Hermes Instagram bridge (PR open): `lib/ig-bridge.ts` calls Hermes api_server (`HERMES_API_URL`, `HERMES_API_KEY`; Hermes `API_SERVER_KEY`, `API_SERVER_HOST=::`), Claude-only, guest tools only. Replies only when console switches `instagram` AND `hermesInstagram` are on, the chat state is `bot` (new chats; owner reply from console or the Instagram app hands it to a human), inside the 24 h window. Plain text, links stripped; the intro + plain site name go once per chat (again after 24 h silence). Max 10 bot sends/hour/chat. Failures alert the owner (no text). Not yet: handoff to Telegram, collab offers.
- Closed unmerged: #119, #123, #140, #154, #156.

## Decisions taken and why
- **Deposit is compulsory for everyone, no exceptions** (a guest dodged it, another claimed he was never told). Website tick + timestamp, WhatsApp delivered/read status kept.
- **No raw links to guests**: buttons only.
- **Collab terms are secret**; Hermes leaked them once. Offer text is server-templated and sent only after his Approve tap. Terms of an offer: automated booking system, direct-booking site, EMI only once confirmed live in Razorpay, pet-friendliness if pets allowed, deposit, paid-partnership label.
- **Hermes negotiates collabs itself** (analyses creator insights, no fixed follower minimum, scales offer to fill empty nights within console ceilings) but **he approves every one**.
- **Coupon design**: discount on whole bill; conditions per code (pets y/n, min nights default 2, date window, weekday-only, never peak); kinds percent / fixed nightly / free; per-code UTM tracking.
- **Instagram replies** show the plain site name, no link. Instagram is Claude-only (Nemotron router not applied).
- **Nemotron** only for low-risk enquiry chat; NVIDIA removed from fallbacks.
- **Telegram**: approvals are buttons that never expire, re-check state at tap, single-use, money moves need a Confirm step, reminders every 3 h (max 8, quiet 11 pm–7 am IST). He replies to guests only from the website console, never the phone app.
- **Smart lock** (PIN revoke if deposit unpaid 2 h after check-in): admin toggle, default OFF, adapter empty.
- **Policies & data-deletion wording (#177):** replaced Cashfree with Razorpay on public policy pages (`Policies.tsx`). Guest messages stay on our messaging server with no automatic expiry; on explicit deletion request, personal IG/WA message data and identifiers are deleted or anonymised within 30 days (Meta-safe Option A). Owner's preference to keep full guest messages for reference even on deletion requests is parked for later.

## Awaiting his approval / action (only he can do)
- Tick the newly approved WhatsApp deposit message kinds in the console when ready (all 7 Meta templates — `rk_checkin_deposit`, `rk_checkin_reminder_deposit`, `rk_checkin_welcome_deposit`, `rk_deposit_refunded`, `rk_booking_received`, `rk_verification_reminder_deposit`, `rk_checkout_deposit` — are approved at Meta).
- **Instagram / Meta app:** click Generate token for @rajkuthirhomestays (Use cases > Instagram API > API setup with Unified login), paste the token into Railway `INSTAGRAM_ACCESS_TOKEN` on api-server; then say "submit review" for one App Review covering all 8 permissions (needs screencasts), then the Live switch. Then say "merge #181" when ready to allow owner replies.
- Say "on" before enabling `HERMES_NEMOTRON_ROUTING` (also needs NVIDIA_API_KEY on hermes).
- Confirm whether EMI is live in Razorpay (until then Hermes must not mention EMI).
- Phones missing on some MakeMyTrip bookings.

## Next steps, in order (one PR at a time, drafts, he says "merge #N")
0. Meta app: token, App Review submission (only on his say), Live mode; switch `instagram` on once the token is set.
1. Booking-form PR: coupon code field on the public form + deposit acknowledgement tick.
2. Hermes collab PR: collab offers + `/mcp/collab` + ceilings, switch `hermesCollab`, Ryan `cb:` Approve card creates the coupon and sends the templated offer (EXTERNAL text never shows terms before approval). Per-code UTM tracking + monthly summary.
3. Deposit enforcement PR: check-in cards (Telegram button to him + WhatsApp quick-reply to the caretaker, no links), first "Checked In" press starts hourly deposit reminders, warning at +1.5 h, PIN revoke at +2 h (toggle, default off), new PIN after payment.
4. Instagram chain, remaining: token refresh/expiry alerts (token lasts 60 days), Hermes bridge (built, see above; Railway vars HERMES_API_KEY/API_SERVER_KEY then switch on), intro + site-name line sent ONCE per conversation (per-conversation flag; repeat only after 24 h+ silence), never on every message (Sourja 8 Dec), IG handoff relay, collab offers + Ryan Approve card on IG, digest. Creator outreach itself is owned by the "Negotiate influencer collab stay" thread.
5. Remove raw-link lines from Hermes SOUL.md (WhatsApp) per the no-links rule; audit enquiry-quote template bodies.
6. After every merge: wait for the Railway deploy, check `https://rajkuthirhomestays.casa/api/healthz` returns `{"status":"ok"}`.

## Gotchas
- Cloud env: run `pnpm install --frozen-lockfile` before typecheck/tests.
- Never run `pip download` inside the repo (wheels get committed). Force-push is blocked; use merge commits.
- Railway does not wait for CI; CI runs only on PRs. Merging = deploying.

## Handover prompt (paste into ChatGPT / Antigravity / Nemotron)
```
You are taking over engineering work on the public repo sourjamkj/RajKuthir-Homestays (Raj Kuthir Homestays, owner Sourja) from Claude, who has run out of usage. Before anything else, read HANDOVER.md, then AGENTS.md, then CLAUDE.md at the repo root. Continue exactly from "Next steps" in HANDOVER.md under the same rules and the same decisions already taken; do not re-run audits or re-ask what those files answer. Hard rules: never merge, deploy or message guests without Sourja's explicit go-ahead ("merge #N"); one draft PR at a time off main; the ₹2,500 deposit is compulsory for every entrant; no raw links in guest WhatsApp (buttons only); never reveal collab terms; every collab is finalised only after his Approve tap on Telegram; every approval request to him is an inline button; enquiry replies include rajkuthirhomestays.casa and WhatsApp +91 84201 13934. Never put secrets, keys, personal phone numbers or guest data in any file, PR or chat. Run `pnpm run typecheck` and `cd artifacts/api-server && pnpm test` before each PR. After EVERY change or decision, update HANDOVER.md (what changed and why, PRs, what is live, what awaits his approval, next steps, "Last updated by / date") so Claude can resume. If your own usage is nearly out, update HANDOVER.md first. Start by replying with a 5-line summary of the current state and the next step you will take.
```
