# Agent Ryan: Raj Kuthir ops agent

[Hermes Agent](https://hermes-agent.nousresearch.com/docs) (same framework as `services/hermes`) running as the site's reliability and bugfix agent. Its own Railway service; the owner talks to it on **Telegram**.

## How it works

```
every 5 min  watchdog.py (no AI)  ──GET /api/ops/digest (Bearer RYAN_TOKEN)──▶ api-server
                │ nothing new → {"wakeAgent": false}: Hermes skips the AI, costs nothing
                ▼ new incident / new error shape / site down (max 6 wake-ups a day)
                  + GET /api/ops/diagnose (same token, read-only): job runs, outbox messages
                    that have not gone and why each waits, template holds → added to the wake-up
             Ryan (Claude): classify → app defect? → bugfix team in /data/repo:
                branch → failing test → minimal fix → typecheck + tests → reviewer subagent
                → gh pr create → Telegram message to the owner with the PR link
owner        Telegram: "status", "fix #N", "prs", "merge #N" (→ you tap Approve; deploys)
             /diagnose → the same read-only readout on demand (no AI)
             /prices → market check (no AI); every Monday 08:47 IST the same report arrives by itself
             reply to a "Guest wants to talk to you" alert (Ref #CODE) → your text goes to the guest on WhatsApp, no AI (patch_handoff.py, handoff_reply.py); reply "resume" hands the guest back to Hermes
             /phone <booking ID or RK ref> <mobile> → adds a guest's number to that one stay (no AI)
             /booking + a channel PDF, photo, screenshot or typed change → the before and after, then Save (no AI; api-server RYAN_BOOKING_UPDATES=on)
             /paylink <booking ID or RK ref> <₹> <what for> → a Razorpay payment link for an extra charge, for you to forward (no AI; api-server RYAN_PAYLINKS=on)
             "check @handle" → a creator's followers, typical Reel views, likes, promo posts and the gain, from Meta's lookup (scripts/creator.py; read-only)
             /refunds → deposits due back, one Refund button each, then Confirm (no AI); /refundok = typed fallback; 12:13 IST daily list
             /deduct <RK ref> <₹ to keep> <reason> → part refund: a card with the refund, the amount kept and the reason, then Confirm (no AI)
```

The digest (`/api/ops/digest`) holds open incidents and the last warnings/errors, already sanitised by the site (no secrets, emails, phone numbers); 404 without the token.

The diagnose readout (`/api/ops/diagnose`, same token) adds what a cause needs: each watched job's last good run and last error, WhatsApp switches (configured / guest sending on), open template holds, message counts by status and kind (7 days), and up to 25 outbox messages that are overdue, failed in the last 48 h or held as drafts, each with the reason it waits (same holds as the drain). It runs in a `READ ONLY` database transaction with a 5 s timeout. It never returns phone numbers, message text, template variables, names, booking ids, guest IDs or payment details.

## What it can and cannot do

| Can | Cannot (and why) |
|---|---|
| Read the digest, the diagnose readout and public health | Railway: no Railway token → cannot deploy, change variables or read Railway's own logs (Railway has no read-only token; a workspace token could also deploy) |
| Clone the repo, run typecheck/tests, push `ryan/*` branches, open PRs | Push to `main` (deny rules + branch protection). Merge on its own: `patch_merge.py` makes `gh pr merge` wait for the owner's **Approve** tap on Telegram, and scheduled runs refuse it. Ryan merges only when you say "merge #N" to it and CI is green |
| Message the owner on Telegram | Talk to anyone else: `TELEGRAM_ALLOWED_USERS` is the owner only |
| | Database, payments, guest IDs: never given any access. Outbox state comes only through the read-only readout above |
| | Use the site token itself: the AI is denied any command with `RYAN_TOKEN` or `Bearer`; only the scripts (watchdog, buttons, quick commands) send it |
| | Change its tools: `config.yaml` is write-protected by Hermes and re-copied on every boot. Its watchdog job and script are also recreated on every boot (it *could* edit them on the volume until the next restart). |

Deny rules (`approvals.deny`) are glob matches on commands, so they're a second line only. The real locks are no Railway token, a GitHub token limited to this repo, and branch protection.

**Honest limit:** Hermes strips `GH_TOKEN`, the Anthropic key and the Telegram token from Ryan's terminal. Git still needs GitHub access, so `start.sh` signs `gh` in once and stores the login in `/data/gh`, which the agent can read. A prompt-injected Ryan could misuse that token, but only within its scope: push branches and open PRs on this public repo.

## Railway setup (owner)

1. Branch protection first: GitHub → Settings → Branches → rule for `main`: require a PR, require status check **Typecheck and tests**, block force pushes.
2. Telegram: message **@BotFather** → `/newbot` → copy the token. Message **@userinfobot** to get your numeric user ID.
3. GitHub token: Settings → Developer settings → Fine-grained tokens → **Only select repositories: RajKuthir-Homestays**. Permissions: Contents **Read and write**, Pull requests **Read and write**, Issues **Read**, Metadata Read. Expiry 90 days.
4. Railway → New service from this repo, **Root Directory** `services/ryan`, a **volume** at `/data`, no public domain.

| Variable | Value | Secret? |
|---|---|---|
| `ANTHROPIC_API_KEY` | `${{<hermes>.ANTHROPIC_API_KEY}}` (reference to the Hermes service's key) | reference |
| `TELEGRAM_BOT_TOKEN` | from BotFather | **yes, owner enters** |
| `TELEGRAM_ALLOWED_USERS` | your numeric Telegram ID | no |
| `TELEGRAM_HOME_CHANNEL` | the same ID (where alerts go) | no |
| `GH_TOKEN` | the fine-grained token (without it Ryan only watches and reports) | **yes, owner enters** |
| `RYAN_TOKEN` | a long random string (32+ chars) | **yes, owner enters** |

On the **api-server**, add Railway variable references to the three existing variables on Ryan's service (use Railway's reference picker so the service name is exact):
- `TELEGRAM_BOT_TOKEN` → Ryan's `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_ALLOWED_USERS` → Ryan's `TELEGRAM_ALLOWED_USERS`
- `TELEGRAM_HOME_CHANNEL` → Ryan's `TELEGRAM_HOME_CHANNEL`

The API uses this same bot only for outbound `sendMessage` alerts to the allow-listed positive numeric owner ID. It does not poll Telegram updates, create another bot, expose Telegram commands to caretakers or guests, or touch Ryan's incoming update loop. The owner alert outbox retries transient failures. Do not copy the token into source code.

Also on the **api-server**: `RYAN_TOKEN` (the same value). That switches on `/api/ops/digest`.

**Channel boundary:** Telegram is owner-only. WhatsApp is for guests, caretaker and Sobuj Potro Management. The caretaker alert job sends only to the caretaker's WhatsApp number; owner operational alerts are routed to Telegram and the owner app.

5. Message the bot "status". A first-run "digest unreachable" message means the two `RYAN_TOKEN` values differ.

**Pause it:** Railway → ryan → Settings → remove the service's deployment (or scale to 0). Nothing on the site depends on it.

## Market check (no AI, no Anthropic tokens)

`scripts/market.py`: for the next weekday, weekend and peak night (4 guests, 1 night) it reads similar whole homes near Santiniketan from trivago's public MCP server (`https://mcp.trivago.com/mcp`, prices from Booking.com, Agoda, Airbnb…), compares the median and range with our direct price (`/api/book/quote`), and adds a fixed-rule hint. Runs as a Hermes `--no-agent` cron job (Mon 08:47 IST) and as the `/prices` quick command; neither wakes the AI. Read-only.

Optional: set `RK_GEMINI_KEY` (your paid Gemini API key, secret, Railway dashboard) on agent-ryan and the weekly report adds two lines of Gemini advice (`RK_GEMINI_MODEL`, default `gemini-2.5-flash`). `/prices` skips Gemini (30-second limit). The name is not `GEMINI_API_KEY` on purpose: Hermes would treat that as a model key and strip it.

## Models

Haiku (`config.yaml`) does the work, to keep cost down (1 Dec 2026). The Opus advisor (`patch_advisor.py`) is off: Railway variable `ADVISOR_MODEL` is empty; set it to a model id to switch it back on. The watchdog wakes the AI at most `RYAN_WAKE_CAP` times a day (2). Telegram chats reset after 2 idle hours (`session_reset`).

## Cost

AI runs only when the watchdog finds something new (at most 6 times a day) or you message it. Estimated ₹100–500/month at normal error rates; not measured yet. Shares Hermes's Anthropic key and limit.

## Upgrading Hermes

After changing the pinned version in the Dockerfile, re-check that `telegram` and `cron` still resolve to exactly `clarify, delegation, file, terminal, todo` (cron without `clarify`), and that the deny rules still block `git push origin main` and `gh pr merge`.

## Payment links

`/paylink <booking ID or RK reference> <amount in ₹> <what it is for>` (e.g. `/paylink RK-26DEC-A9JDH 1500 4th guest`): the site makes a Razorpay Payment Link with its own keys (`POST /api/ops/payments/link`, Bearer `RYAN_TOKEN`) and Ryan replies with the link, the stay and the amount. Off until the api-server has `RYAN_PAYLINKS=on`. Only a confirmed stay that has not ended, ₹1 to ₹50,000, valid 7 days. Razorpay sends no SMS or email and Ryan sends nothing to the guest: you forward the link. The RK reference is in the link's description and notes, so the mail sync files the payment on that stay (if it can't, it waits in Needs you). `patch_paylink.py` hands the typed text to `scripts/paylink.py`. The AI is blocked from the endpoint and the script (`approvals.deny`).

## Booking updates

Send a channel PDF, a photo or a screenshot with the caption `/booking`, or type `/booking RK-26DEC-A9JDH 4 guests, total 17040`. A PDF sent with no caption counts too. `patch_bookingupdate.py` hands the caption and the files Telegram saved to `scripts/booking_update.py`, which posts them to `POST /api/ops/bookings/update-preview` (Bearer `RYAN_TOKEN`). The site reads the file (its own parser for a Booking.com printout, otherwise Claude, `BOOKING_READER_MODEL`, default Sonnet), finds the stay by the RK reference or the channel's booking ID, and answers with the before and after: guest, dates, guests, total, the channel's fees and the payout. Nothing changes until you tap **Save** (`bu:` buttons, `POST /api/ops/bookings/update-apply`); **Cancel** drops it. Save works once, within a day, only while the stay still shows the "before" values, and refuses dates that clash with another stay. Every save is in the booking's edit history as **Ryan**. It never cancels a stay. Off unless the api-server has `RYAN_BOOKING_UPDATES=on`. The AI is blocked from the endpoint and the script (`approvals.deny`).

## Guest stay changes

When a guest asks Hermes for more nights, guests or pets, the site sends a card here with **Approve & send link** and **Reject** (`sc:` buttons, `scripts/stay_change.py`, `POST /api/ops/stay-changes/review`). Approve holds any added nights and makes a 30-minute Razorpay link, and sends it to the guest as a WhatsApp Pay button; the booking changes only once it is paid, and you get a line here when it is. Reject sends the guest nothing. If a guest pays but the change can no longer be made, the alert has a **Refund** button: tap it, then **Confirm refund**, and the site refunds exactly that payment through Razorpay, once (Sourja, 21 Dec: refunds wait for their tap). Off unless the api-server has `HERMES_STAY_CHANGES=on`. The AI is blocked from the endpoint and the script (`approvals.deny`).

## Deposit refunds

Part refunds: `/deduct RK-26DEC-A9JDH 500 broken vase` (the amount is what you KEEP; "Keep part for damages" in `/refunds` shows the line to send). `patch_deduct.py` hands the text to `deposit.py --deduct`, which answers with a card: guest, refund, amount kept, reason. **Confirm refund** sends the rest through Razorpay; **I already paid back ₹…** only records it (the only choice for a deposit recorded as UPI). Both go to `POST /api/ops/deposits/refund/partial` and store the deduction and reason on the refund row. A card stops working if you send `/deduct` again with another amount or reason, and `/refundok` refuses a deposit with a `/deduct` waiting. If Razorpay already shows a different refund on the payment, nothing is sent and the reply says what to record. The guest gets no WhatsApp for a part refund, from Ryan or the console: the approved template says ₹2,500.

`scripts/deposit.py`: `/refunds` (and the `rk-refunds` cron, 12:13 IST, silent when nothing is due) lists paid ₹2,500 deposits whose guests have checked out (or whose stay was cancelled) from `GET /api/ops/deposits/due`, with one **Refund** button per deposit. Tapping it asks **Confirm / Cancel**; Confirm refunds exactly that deposit via `POST /api/ops/deposits/refund` (Razorpay, full amount, `speed=optimum`, each captured payment at most once; a refund already made in the Razorpay dashboard is recorded, not repeated). Buttons are single-use (the listed deposit's state file is unlinked as the claim, so a double tap refunds once) and never expire: every tap re-checks the site, so a deposit refunded meanwhile is skipped. A deposit still waiting gets its buttons again every 3 hours (cron `rk-refund-reminder`, max 8 times each, none between 11 pm and 7 am IST, then only the daily 12:13 list; Cancel does not stop reminders). `patch_buttons.py` accepts taps only from `TELEGRAM_HOME_CHANNEL` in a private chat. A timeout shows "status unknown", never "failed". Typed `/refundok` still refunds the oldest listed deposit. The AI is blocked from the endpoint and the script (`approvals.deny`).

**Tap buttons for any owner approval:** a script's output may end with a line `@@rk-buttons [[["label","rk:<action>:<id>"]]]`; `patch_buttons.py` (build-time, fails the build if Hermes moves) sends it as inline buttons and routes `rk:` taps to `deposit.py --tap`. New approvals reuse this. The `gh pr merge` Approve/Deny buttons are Hermes' own (`patch_merge.py`).

## Guest phone numbers

`/phone <booking ID or RK reference> <mobile>` (e.g. `/phone NH24124530531044 98765 43210`): MakeMyTrip shows a guest's number only 24 hours before check-in, and the site's mail sync does not read numbers, so the owner adds it here. `patch_phone.py` hands the typed text to `scripts/guestphone.py` (Hermes quick commands get no arguments), which posts it to `POST /api/ops/bookings/phone` (Bearer `RYAN_TOKEN`). The site parses and checks it and makes the one write: the number, on a confirmed stay that has not ended and has no other number (a different existing number is refused; change it in the console). The booking ID is the channel's (MakeMyTrip `NH…`, Booking.com digits, Airbnb `HM…`) or our `RK-…` reference. The reply names the stay (first name, dates, channel, RK reference) and only the number's last four digits; the ID request then goes out on WhatsApp by itself. This and `/depositpaid` are Ryan's only booking writes. The AI is blocked from the endpoint and the script (`approvals.deny`).

`/depositpaid <booking ID or RK reference> <Razorpay pay_ id or UPI reference>` (e.g. `/depositpaid NH73097536926144 pay_AbCdEf123456`): records a ₹2,500 deposit that came in outside the deposit page, the same as the console's **Deposit paid** button. `patch_depositpaid.py` hands the typed text to `scripts/depositpaid.py`, which posts it to `POST /api/ops/deposits/paid` (Bearer `RYAN_TOKEN`). The site checks a `pay_` id with Razorpay first (it must be on this account, captured or since refunded, and ₹2,500) and refuses a stay that is not confirmed or already has its deposit. The reply names the stay. After check-out the deposit appears in `/refunds` (Refund, or "Already refunded outside Razorpay"). The AI is blocked from the endpoint and the script (`approvals.deny`). Razorpay link and QR payments are usually recorded by the site's mail sync before you need this: it reads Razorpay's "Payment successful" and "Refund successful" emails and checks each with Razorpay.
