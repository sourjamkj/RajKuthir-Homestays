# HANDOVER.md — live state for whoever works on this next

**Last updated by:** Claude (Sonnet 5.5) · **Date:** 13 Dec 2026 · **Main at:** 39edfdd (#238) — added missing deposit_refunded manual refund flaw to Entry 31
Rules: see AGENTS.md and CLAUDE.md. Update this file after every change; if usage/credits run low, update it FIRST.

## What is live (on `main`, auto-deployed by Railway)
- Site + API at rajkuthirhomestays.casa (`@workspace/api-server`), Hermes (WhatsApp guest agent, own service), Agent Ryan (Telegram ops agent, own service), Postgres. Razorpay is live. The site has no free-form discount field except collaborator codes at checkout.
- Guest WhatsApp flow (#148–151, #164, #175–176, `2.1` button twin upgrade 9 Dec): confirmation, ₹2,500 deposit, ID upload every 18 h, day-before, check-in deposit message, Wi-Fi pack gated on paid deposit, checkout, refund-processed notice (with refund reference, #175), review ask (#176 fallback fix). `WHATSAPP_DEPOSIT_TEMPLATES=on`, `WHATSAPP_VERIFICATION_TEMPLATE`, and `WHATSAPP_BUTTON_TEMPLATES=on` are set on Railway; all 7 Meta deposit templates AND all 4 `_btn` quick-reply templates (`rk_checkin_reminder_btn`, `rk_review_general_btn`, `rk_review_pet_btn`, `rk_review_short_btn`) are `Active - Quality pending` (`English`) on Meta. New kinds now start ticked (auto-send) for the owner: console list + `whatsappAutoSendKnown`; the 3 deposit-flow kinds go on at deploy. Unapproved template = send fails, owner alerted.
- Staff WhatsApp inbox (#174): logs caretaker/management sends with sent, delivered and seen times.
- Telegram approvals as inline buttons (#155, #158): knowledge review ("Still true / No longer true"), merge approvals. Handoff relay (#157): guest handoffs show on Telegram; owner replies there go to WhatsApp.
- Hermes learning: knowledge mining, review dates, metrics, autonomy switches (#152–155, #162, #166). Console switches `hermesHold` and `hermesOffers` default ON; everything new defaults OFF.
- Nemotron router (#165, #167–169, #171, #179, draft PR #219): Nemotron is default for small talk and guest queries (with `[clarify, raj-kuthir-guest]` tools enabled and `redact_wa_text` PII scrubbing); secured details (`refund`, `payment`, `id`, `pii`, `handoff`, `collab`, `injection`, `media`) stay Claude-only. On Nemotron provider failure, Claude acts as failover and triggers a **30-minute global Nemotron cooldown** (`_nemotron_down_until`), probing Nemotron again every 30 min until healthy (per-chat `ESCALATE` also cools down for 30 min); Claude failures on non-secured turns fail over immediately to Nemotron when healthy. Logs: `RK_ROUTE` / `RK_SWITCH` (no guest text).
- Collaborator codes (#159–161, #163): ₹0 bookings, coupon store + rules, admin screen, checkout applies codes. Free stay auto-confirms.
- #172: Hermes collab replies must not reveal terms; creator deals never mined into knowledge.
- Instagram DMs (#170 ingest, #177 data-deletion page and IG/AI privacy wording, #178 owner inbox API + new-DM alert, #180 console toggle + `/admin/instagram` page; all merged, deployed): DMs are stored; nothing is sent automatically. Console switch `instagram` is OFF by default (alert says only "New Instagram message", no text, no sender). Meta app "Raj Kuthir Messaging" is in dev mode with the two messaging permissions; in Railway (names only) `INSTAGRAM_APP_SECRET`, `INSTAGRAM_VERIFY_TOKEN`, `INSTAGRAM_ACCOUNT_ID` are set; `INSTAGRAM_ACCESS_TOKEN` is NOT yet (owner generates it; never in chat). Webhook verified and subscribed to `messages`; only tester-account DMs arrive until Live mode + App Review.
- Instagram owner-sent replies (#181, merged): admin-only reply endpoint (24 h window, 1000-byte limit, 1 send/s, audit entry), off unless the `instagram` switch is on and the token is set. Open PR: console reply box on `/admin/instagram` (#184).
- **Meta app "Raj Kuthir Messaging" (ID 1102118502865956, Published / Live):** published 9 Dec on Sourja's instruction (`Publish` -> `Published`, bottom-right `Unpublish`). Use cases: Marketing API and Manage messaging & content on Instagram (Unified Login). Verified portfolio "Raj Kuthir Homestays | Sobuj Potro" connected; ad account 1133064312913937 linked. Webhook `https://rajkuthirhomestays.casa/webhooks/instagram` subscribed to `messages` (`v27.0`), connected account `@rajkuthirhomestays` (`17841412431316306`). App Review (`4. Complete App Review`) still pending for Advanced Access to external users' live data; tester/connected account `@rajkuthirhomestays` active. Basic settings saved: privacy `/privacy-policy`, terms `/terms`, data deletion `/data-deletion`, icon uploaded, category Lifestyle.
- **Railway api-server variables set (names only):** `INSTAGRAM_VERIFY_TOKEN`, `INSTAGRAM_ACCOUNT_ID`, `INSTAGRAM_APP_SECRET`, `INSTAGRAM_ACCESS_TOKEN` (set by Sourja, `EAA...` Unified Login token), `HERMES_API_KEY` / `HERMES_API_URL` (and `API_SERVER_KEY` / `API_SERVER_HOST` on `hermes`). Unified Login has no separate Instagram secret; the app-level secret signs webhooks.
- Instagram hand-off (PR #256): an owner-handled chat (state `human`) returns to Hermes when the guest writes again 24 h after the owner's last echo; "Resume bot" in `/admin/instagram` works any time.
- App Review draft justifications: project files `instagram/app-review-justifications.md`. Posting and ads are configuration only; no code, and each post/campaign needs his explicit approval.
- Hermes SOUL.md (collab rule, 8 Dec, Sourja): never decline a creator or enquirer outright; if pitched as a café, clarify we are a private villa homestay with an attached café on campus; terms still never revealed.
- Hermes Instagram bridge (#187 merged; Railway set: Hermes `API_SERVER_HOST`, api-server `HERMES_API_URL`, `API_SERVER_KEY` / `HERMES_API_KEY` present): `lib/ig-bridge.ts` calls Hermes api_server, Claude-only, guest tools only. Replies only when console switches `instagram` AND `hermesInstagram` are on, the chat state is `bot` (new chats; owner reply from console, Telegram, or the Instagram app hands it to a human), inside the 24 h window. Plain text, links stripped; the intro + plain site name go once per chat (again after 24 h silence). Max 10 bot sends/hour/chat. IG handoff to Telegram + reply relay (`Ref #CODE`, shared `lib/ig-owner-reply.ts` across `/admin/instagram` and `/ops/handoff/reply`, `"resume"` hands chat back to Hermes). Not yet: collab offers + Ryan Approve card on IG.
- Instagram token & handoff relay (#192, #193 merged): `INSTAGRAM_ACCESS_TOKEN` set in Railway is a Meta Unified Login `EAA...` token (`ig-client.ts` routes `EAA...` tokens to `https://graph.facebook.com/v25.0/${accountId}/messages` and `ig-token.ts` verifies them via `GET graph.facebook.com/v25.0/${accountId}?fields=id`). `#193` wired IG handoff alerts to Telegram, `Ref #CODE` reply relay + `"resume"` command, and webhook diagnostics. Live webhook confirmed receiving Reels at `06:52Z`; `#194` fixed auto-replies for `attachment`/`story_reply`/non-URL Reel captions. `instagram` and `hermesInstagram` console toggles default `false`.
- Raj Kuthir MCP (`2.3`): `"rajkuthir"` configured in local Antigravity `mcp_config.json` (`https://rajkuthirhomestays.casa/mcp`, OAuth discovery verified `200`/`201`, awaiting owner clicking Authenticate in Antigravity UI).
- Closed unmerged: #119, #123, #140, #154, #156.
- **PR #194 (`feat/ig-nemotron-autoreply`, merged, deployed on `main` b4775a6):** switches Instagram DMs strictly onto `ig-nemotron` (`nvidia/nemotron-3-ultra-550b-a55b` via `patch_ig_router.py` — `fallback_model=None`, `raj-kuthir-guest` tools enabled with sensitive IDs scrubbed via `rk_router.redact_ig_chat`, model-name leaks blocked), adds `quote_stay` + `start_ig_stay_booking` holds (`bookUrl` / `payUrl` + Generic Template CTA card, keeping external links stripped), adds password-protected `hermesInstagramClaudeFailover` (default OFF), fixes auto-replies for attachments/`story_reply`/non-URL Reel captions, and adds `Bot active` / `Host mode` + `Resume bot` button on `/admin/instagram`. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
- **PR #197 (`feat/whatsapp-inbox-fixes`, merged, deployed on `main` 443bdf7):** drops WhatsApp reaction noise (`[reaction message]`), mirrors outbound template sends into `wa_inbound_messages`/`wa_conversations`, and links assigned bookings. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
- **PR #198 (`feat/collab-inbox-convert`, merged, deployed on `main` 8dc4d03):** Option 2 Creator Collab Negotiation + Multi-Inbox Backfill & Safe Auto-Convert. Consolidates **all Hermes + Instagram settings into one card (`AdminHermesPowers`) with a single admin password prompt** — toggle any switch (hold, offers, auto-convert, collab, nemotron, instagram, hermesInstagram, hermesInstagramClaudeFailover) and click Save once. Reads Instagram (incl. historical Graph API backfill), WhatsApp (non-staff), and unconverted Enquiries; categorizes converted/collab/lead/other with category pills, filters, Sync button, suggested drafts in `/admin/whatsapp` and `/admin/instagram`. `collab_offers` table, `/mcp/collab` + `/mcp/guest submit_collab_proposal` (zero terms leaked pre-approval), `hermesCollab` & `hermesAutoConvert` switches (both default OFF, unticked), `collabCeilings` editor, Ryan inline Telegram Approve card (`cl:a:<id>`/`cl:r:<id>`), single-use `RK-` coupon creation + server-templated offer strictly after Approve tap (₹2,500 compulsory deposit stated, zero raw links on WhatsApp).
- **PR #199 (`feat/outbox-hide-sent`, merged, deployed on `main` 9f5a100):** hides sent messages from the All outbox filter (they appear in Conversations).
- **PR #200 (`feat/staff-whatsapp-booking-context`, merged, deployed on `main` de3cae9):** links caretaker/management messages to bookings in the staff WhatsApp inbox. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
- **PR #203 (`feat/fix-notification-leakages`, merged, deployed on `main` abf4dea):** fixes five guest messaging leakages: (1) auto-creates onboarding + queues verification reminders at booking confirmation (no manual "Send link" needed); (2) queues booking_received for direct bookings; (3) sends owner Telegram alert when guest submits IDs; (4) queues verification reminders for pending bookings with phone; (5) triggers scheduling immediately when OTA guest provides WhatsApp number via pre-arrival form. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
- **PR #205 (`feat/ig-multimodal-collab-negotiation`, merged, deployed on `main` 03a8b35):** Autonomous IG collab negotiation loop (multi-turn, owner Approve gate) + Multimodal IG DM analysis for collab negotiation using `minimaxai/minimax-m3.1-flash` (`IG_MULTIMODAL_MODEL` set on Railway by Sourja). Analyses Reels, images, Insights screenshots in IG DMs for creator signals (@handle, followers, avg views, theme, stay mentions). Feeds collab negotiation via existing `hermesCollab` flow + Ryan Approve card. **Single admin password for all settings toggles in one save transaction** (pending changes show "(pending)" until "Save changes" is clicked). Everything ships OFF — nothing sends until `instagram` + `hermesInstagram` switches are ON and you say `"merge #204"`. **Also includes WhatsApp API fixes:** Added `/api/admin/whatsapp/send-template` endpoint for template sends; AdminGuests now uses WhatsApp Business API for verification reminders and check-in messages when API enabled (falls back to wa.me); verification cancelled can now be retriggered via API. typecheck passes, 777 api-server tests pass. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
- **PR #221 (`hotfix/whatsapp-verification-p1`, merged, deployed on `main` 850e640):** P1 hotfix for two live WhatsApp failures: (1) **Missing verification token** — `/api/admin/whatsapp/send-template` now auto-generates onboarding token for `rk_verification_reminder` / `rk_verification_reminder_deposit` templates by looking up confirmed booking via phone and calling `createOrRefreshOnboarding`, fixing Meta `#131008` "Required parameter is missing". (2) **Silent fake-send in manual mode** — `POST /api/notifications/:id/approve` now returns `409` with code `WHATSAPP_MANUAL_MODE` when WhatsApp mode is `"manual"`, preventing silent fake-send that left messages stuck at `"Queued — sending shortly"`. Owner must switch to API mode or send from personal WhatsApp. typecheck passes, 802 api-server tests pass. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
- **PR #215 (`fix/ig-collab-negotiation-auto-detect`, merged, deployed on `main` 9f10ac1):** Instagram collab negotiation now auto-detects Instagram handle from Reel URLs/mentions in DMs, extracts `@handle`, and pre-fills creator profile for Ryan approval card (`cl:a:<id>` / `cl:r:<id>`). No more manual handle entry — creator just shares Reel and Hermes extracts `@handle`. typecheck passes, 805 api-server tests pass. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
- **PR #222 (`feat/separate-staff-categories`, merged, deployed on `main` 631fdc1):** WhatsApp CRM now classifies caretaker and management separately instead of a single "staff" category. Added `caretaker` and `management` categories with distinct labels. `ScrapeCrmInput` accepts separate `caretakerPhones` and `managementPhones` from `staffContacts()`. `classifyGuestCategory()` returns `"caretaker"` or `"management"` based on role. Admin CRM UI now shows separate filter pills for caretaker/management. typecheck passes, 802 api-server tests pass. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
- **PR #224 (`fix/reaction-filter-safety-net`, merged, deployed on `main` 98e4722):** Added defense-in-depth filtering for WhatsApp reaction messages (emoji reactions). `parseWebhookPayload` already drops reactions; now `dispatchNewMessages` (wa-webhook.ts) and `filterWebhookForHermes` (wa-webhook-rules.ts) also explicitly filter `msg.type === "reaction"` as a safety net. Prevents Hermes from replying ambiguously to emoji reactions. typecheck passes, 802 api-server tests pass. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.

## Faults by category and priority (13 Dec 2026, Claude Sonnet 5.5)
Severity: **P0** guest harm or total outage now; **P1** will bite soon / wrong behaviour; **P2** hardening; **P3** hygiene. Owner: **Claude** = code or Railway change I can make; **Sourja** = only he can (money, logins, Meta, approvals). "Checked" = re-read in code or logs on 13 Dec; "Audit claim" = from the 13 Dec DeepSeek audits (entries 31, 33, 35), not yet re-verified, and the first one I tested (timezone) was wrong, so treat the rest as leads.
His priority order: **A (WhatsApp scheduling)** first, **B (one shared brain)** second, C and D after.

### A. Guest WhatsApp scheduling (his top priority)
| # | Sev | Fault | Owner | Status |
|---|---|---|---|---|
| A1 | P0 | Checked: `claimDueMessages` is a plain SELECT with no claim or lease, and the only guard is an in-process promise. Two replicas, a restart mid-run, or a crash after Meta accepts but before `markSent` leaves the row `pending` and the guest gets the message twice. | Claude | Planned, scheduler PR 1 |
| A2 | P0 | Checked: `drainOutbox` passes `retryable=false` for every failure, so a 429, 5xx or timeout is terminal. The send client already classifies these as retryable; the guest simply never gets the message until the owner retries by hand. | Claude | Planned, PR 1 |
| A3 | P1 | Checked: nothing in the drain looks at chat takeover or a per-booking pause. Owner-only controls today are approve, cancel and "sent manually". No reschedule, edit, resend or skip for a single message, and the unique (booking, kind) index blocks any legitimate re-queue (for example an ID rejected after verification). | Claude | Planned, PRs 3 and 4 |
| A4 | P1 | Checked: failed rows alert once per attempt count but there is no dead-letter list, no Meta error classification (template missing, param mismatch, window closed, undeliverable, rate limit) and no circuit breaker when Meta is down. | Claude | Planned, PR 2 |
| A5 | P1 | Checked: `verification_reminder` is scheduled now plus 1 minute then every 18 h, not from T-48h as specified. | Claude | Planned, PR 5 |
| A6 | P1 | Checked: `verification_reminder` can be queued with an empty `to_phone` (OTA booking, no number yet) and is claimable, so it is sent to "" and fails at Meta. | Claude | Planned, PR 1 |
| A7 | P1 | Audit claim, partly fixed 13 Dec: `deposit_refunded` was never queued for a manual Razorpay refund (no local refund row). Verify the adoption path is live. | Claude | To verify |
| A8 | P2 | Audit claim: `queueMessage` upsert can leave a stale verification link; deposit-gate SQL blocks the welcome for bookings with no deposit row; `scheduleForBooking` can create onboarding twice under concurrent runs; N+1 queries in the review scheduler; `promoteDrafts` hardcodes kinds; no template-parameter check before send; no FK on `booking_id`; no correlation id or queue metrics. | Claude | To verify, then fold into PRs 1 to 6 |
| A9 | P2 | Audit claim, **WRONG**: "`expireArrivalMessages` shifts 12:00 to 06:30 IST". `(date + time '12:00') AT TIME ZONE 'Asia/Kolkata'` is correct IST. Also disputed: manual Approve does not bypass the ID gate, because the gate is inside the claim query. No action. | n/a | Closed |
| A10 | P2 | Checked: test cover for the scheduler is one tiny file (`notifications-repeat.test.ts`). | Claude | Planned, tests ship inside every PR |

### B. Hermes and Instagram brain (his second requirement)
| # | Sev | Fault | Owner | Status |
|---|---|---|---|---|
| B1 | **P0** | Checked in Hermes logs at 08:58 UTC today: every `claude-opus-5-5` call fails with "workspace API usage limits ... regain access on 2027-01-01". Nemotron turns still work; Claude-only turns (refund, payment, ID, handoff, collab, media) fail. | **Sourja** (raise the Anthropic workspace limit or add credits) | Open. PR #249 (Nemotron failover after 30 min of Claude failures) is on Hold by him |
| B2 | P1 | Checked: WhatsApp (Hermes SOUL.md and `rk_router.py`) and Instagram (`igSystemPromptWithFacts` in `ig-bridge-rules.ts`, own routing and collab detection) are two brains with two prompts. | Claude | Planned, brain PRs |
| B3 | P1 | Checked in docs and code: Nemotron/Claude health and cooldown state lives in Hermes process memory and is lost on restart. | Claude | Planned, brain PR |
| B4 | P1 | Checked: Instagram `busy` lock is an in-memory Set, so a second replica or a restart can answer one burst twice. | Claude | Planned, brain PR |
| B5 | P1 | Checked: SOUL.md still pastes raw links to WhatsApp guests (payment link template, `/#booking`, Maps, gallery, rates, house rules). Breaks his no-raw-links rule. Needs a button path before the lines can go. | Claude | Planned, brain PR |
| B6 | P1 | Audit claim: retry-queue upsert overwrites the original payload; mixed staff-and-guest webhook batch re-signs and Hermes rejects it; `completeAiRetriesForTarget` completes every in-flight item for a phone; Instagram failover order inverted; IG 24 h window measured from last inbound; "café" triggers collab detection. | Claude | To verify one by one inside the brain PRs |

### C. Agent Ryan, Telegram and collab (COO)
| # | Sev | Fault | Owner | Status |
|---|---|---|---|---|
| C1 | P1 | Audit claim: owner Telegram send has a single 10 s attempt (no retry on 429/5xx), no lock on the pending-alert flush, no dead-letter for alerts after 10 attempts, callback taps not idempotent, collab Approve works on an expired offer, handoff ticket window only 1 h. | Claude | To verify, then PR |
| C2 | P1 | Checked: PR #248 "Ryan: cron messages keep inline buttons" is open, mergeable, not merged. | Claude to review, Sourja decides if he wants it first | Open |
| C3 | P2 | Checked in git log: `collab_negotiations` column mismatch fixed in #241 (merged). | n/a | Closed |

### D. Data, config and approvals (mostly only Sourja)
| # | Sev | Item | Owner | Status |
|---|---|---|---|---|
| D1 | P1 | Phones missing on some MakeMyTrip bookings (no number means no WhatsApp flow at all). | **Sourja** | Open |
| D2 | P2 | `rk_verification_reminder_deposit` says "payable before check-in" and later "paid at check-in". Editing an approved template re-triggers Meta review. | **Sourja** (approve the wording), Claude drafts it | Open |
| D3 | P2 | HANDOVER says `main` after #233 was not yet deployed to `@workspace/api-server` and `@workspace/raj-kuthir`; confirm in Railway that the live deploy is current (main is now 805711b, #247). | Claude (check), **Sourja** if a dashboard click is needed | To check |
| D4 | P2 | Confirm whether EMI is live in Razorpay; until then Hermes must not mention it. | **Sourja** | Open |
| D5 | P3 | Gmail variables unset, so Book & Pay email times out on SMTP; WhatsApp, push and Telegram still work. | **Sourja** (credentials) | Open |
| D6 | P2 | Instagram App Review for Advanced Access still to submit (screencasts, his own account). | **Sourja** | Open |

### E. Process hygiene
| # | Sev | Item | Owner | Status |
|---|---|---|---|---|
| E1 | P3 | HANDOVER.md was UTF-16 with garbled dashes and rupee signs; converted to UTF-8 on 13 Dec. Entries 32, 34 and 36 repeat the same "NEXT deploy" text. | Claude | Fixed encoding; entries left as they are |

## Plan: bullet-proof WhatsApp scheduling, one shared brain, Hermes (CEO) and Ryan (COO) (13 Dec 2026)
Opus planned, Sonnet verified in code. One PR at a time off `main`; everything that changes guest-facing behaviour ships OFF behind a console switch.

**More faults the plan found (checked in code):** Railway deploys overlap the old and new container, so double-sends are possible even with one replica; a Meta failure after acceptance sets `delivery_status='failed'` on a `sent` row and `owner-alerts-watch` only looks at `status='failed'`, so nobody is told; a booking whose dates or phone change keeps its old queued reminders (only `verification_reminder` refreshes); a per-message "pause to draft" would be undone by `promoteDrafts` within 2 minutes; an unsendable review ask is marked `failed` and fires a false alert; `/notifications/:id/cancel` has no status guard so it can flip a `sent` row; CI has no Postgres so no SQL is tested.
**Hard-rule breaches live today:** Instagram collab texts ask creators for a "budget range per night or percentage discount" and "propose the best rates" (`collab-negotiation-rules.ts`), which reveals terms; Hermes SOUL.md sends raw booking, payment, Maps and gallery links on WhatsApp; the Instagram prompt sends `bookUrl`/`payUrl` and URL button cards.

### Scheduler PRs (S1 to S6)
- **S1 lease (no duplicates):** columns `claim_token`, `claimed_until`, `last_attempt_at`; `claimDueMessages` becomes `UPDATE ... FOR UPDATE SKIP LOCKED ... RETURNING`; `markSent/markFailed/requeue` check the token; a row whose lease expired after an attempt becomes `failed: outcome unknown, check chat then Retry or Mark sent` and is never auto-resent; empty `to_phone` is never claimed; drain takes an injectable send function for tests; Postgres added to CI.
- **S2 retries and circuit breaker:** `outbox-rules.ts nextAction()` maps Meta codes (429/5xx/130429/131056 retry with backoff 1,2,4,8,16,32 min and never past the kind's expiry; 131049 one retry after 24 h; 131026/131021/100 guest unreachable; 132000/132001/132015/132016 template circuit; 190/131031/131005 global circuit); `outbox_circuit` table holds messages pending while open and lets one probe through; console switch `outboxAutoRetry` default OFF; unsendable review ask becomes `cancelled`.
- **S3 visibility:** alerts for delivery-failed, unknown-outcome, circuit-open and caretaker alerts that ran out of attempts; Telegram inline buttons Retry / Cancel / Mark sent (`wm:` callbacks, Ryan patch, `/api/ops/outbox/:id/...`); digest counts; stuck-queue threshold 45 to 15 min.
- **S4 console controls:** per-message pause/resume, reschedule, edit parameters, resend; per-booking pause (`booking_message_pauses`); cancel limited to unsent rows; `promoteDrafts` and the claim skip paused; queue refresh extends to every unsent kind unless owner-edited.
- **S5 takeover and window:** switch `holdScheduledOnTakeover` (default OFF) holds messages for chats in `human` state, with a due-soon Telegram card [Send now] [Keep holding] [Resume Hermes]; 131047 on a free-form reply sends a Telegram note with a reopen-template button only if `WHATSAPP_REOPEN_TEMPLATE` is Meta-approved. Scheduled kinds are all templates so the 24 h window does not block them.
- **S6 fault drill:** `scripts/outbox-fault-drill.ts` (two runners, kill mid-send, 500 then success, template paused, token expired, unreachable, delivery-failed webhook, cancel while claimed, dates moved, takeover hold/resume, cold restart).
- Also folded in: verification cadence from T-48h (A5), manual-refund `deposit_refunded` check (A7).

### Shared brain PRs (B0 to B4)
- **B0 (urgent):** collab state machine stops at handle + Insights, then owner card; delete the rate/discount/date asks; test that no creator-facing string mentions rate, discount, %, free or budget.
- **B1 one prompt:** split SOUL.md into `brain/core.md` + `whatsapp.md` + `instagram.md`; `IG_SYSTEM_PROMPT` shrinks to live context; drift test. First verify that Hermes `api_server` loads SOUL.md (fallback: api-server reads the brain files).
- **B2 one routing and failover:** `ai_provider_health` table via `/mcp/guest/routing`; `rk_router.py` reads and writes it instead of memory; Instagram calls the same router alias; delete `selectIgModelOrder`.
- **B3 channel adapters for links:** WhatsApp send guard turns site URLs into `cta_url` buttons and strips others (switch `waLinkButtons`); Instagram strips URLs to the plain site name (switch `igPlainSiteOnly`). Instagram guests then cannot get a pay link: needs his decision.
- **B4 one idempotency scheme:** Postgres advisory lock replaces the in-memory `busy` Set; keys `wa:<wamid>`, `ig:<mid>`, `wm:<rowId>:<attempt>`.

### CEO / COO contract
| Area | Hermes (CEO) alone | Ryan (COO) executes | His tap |
|---|---|---|---|
| Quotes, FAQs, availability | Yes, tools only | | |
| Direct offer steps 1 and 2, date holds | Only if console switches allow | | |
| Confirming a booking | Never (provider-verified only) | Reports UPI claims | Verify UPI |
| Refunds, deposits, money moves | Never | Lists them | Refund, then Confirm |
| Collab | Asks handle + Insights, submits | Approve card | Approve / Reject |
| Scheduled messages | | Retry cards, digest | Tick new kinds, Retry / Cancel |
| Complaints, changes, cancellations | Hand-off line | Alert with ticket, relays his reply | His reply |
| Takeover | Stops while chat is `human` | Due-soon held card | Resume |
| Bugs | Logs `RK_GUEST_ERROR` | Opens `ryan/*` PR | "merge #N" |
| Model failover | Automatic via shared health table | Alerts if down over 30 min | Console switch |
Escalation: Hermes, then `/mcp/guest/handoff`, then Ryan on Telegram, then Sourja. Push and email are the fallback when Telegram is down. No logic is duplicated: Hermes decides and calls tools; Ryan only executes and relays through the same API routes.

### Status (update after each PR)
S1 lease: MERGED (#251, deployed, server healthy 09:22 UTC). S2 retries and circuit breaker: draft PR #253 (switch `WHATSAPP_AUTO_RETRY`, unset = old behaviour). S3 to S6, B0 to B4: not started.

### Instagram to WhatsApp handoff (his meaning of "transfer to WhatsApp", 13 Dec)
Instagram handles the enquiry and the booking discussion with the same brain. Once a guest is ready to book, everything confidential or secured moves to WhatsApp: confirmation, payment and deposit, ID upload, phone and personal details, house rules, Wi-Fi pack, check-in, refund and review. Instagram never carries a pay link or these details, and every scheduled message runs on WhatsApp only. Design (inside B3, built after the WhatsApp PRs): link the Instagram chat to the WhatsApp guest, carry the enquiry summary to the WhatsApp agent (+91 84201 13934), the guest taps into WhatsApp (no raw links), then the normal WhatsApp flow takes over.

## Code conventions (his order, 13 Dec 2026: "maintain code consistency, STRICT ORDER")
Every model follows these, in every PR, for WhatsApp and Instagram alike.
1. **Layers:** pure decisions in `lib/*-rules.ts` with `*-rules.test.ts` beside them; database in `*-repo.ts`; routes thin; schedulers in `*-cron.ts`. Tests use `node:test` and import with the `.ts` extension. SQL behaviour is tested in `lib/*.dbtest.ts` (`pnpm run test:db`, needs `TEST_DATABASE_URL`; CI runs a Postgres service).
2. **Switches:** every new behaviour ships OFF. Owner-facing powers are console switches in `owner-settings-rules.ts` (and the `AdminHermesPowers` card); infrastructure behaviour is an env var named `WHATSAPP_*` / `HERMES_*` / `INSTAGRAM_*` read through one named accessor, never `process.env` scattered in logic.
3. **Errors:** senders return result objects (`{ ok, error, retryable, unknownOutcome, code }`), never throw inside cron; cron wraps and logs with `logger`; no guest text in logs (hash the id). A send whose outcome is unknown is never resent automatically.
4. **Idempotency keys:** inbound `wa:<wamid>` / `ig:<mid>`; outbound `wm:<rowId>:<attempt>`; AI retry keeps `aiRetryDedupeKey`. Duplicate input must produce one reply.
5. **Migrations:** additive, idempotent (`IF NOT EXISTS`), mirrored byte-for-byte in the `.sql` file and the `*_MIGRATION_SQL` constant, plus the Drizzle schema.
6. **One brain, no copies:** policy and wording live only in `services/hermes/brain/*` (core, whatsapp, instagram) and in shared TypeScript rule files. Channel code is a thin adapter: WhatsApp = templates and buttons, no raw links; Instagram = plain site name, no pay link, no confidential data. A policy sentence found in a channel file is a bug.
7. **Order and PR shape:** S1 to S6, then B0 to B4, one PR at a time off `main`, each with Why / What / Checks / what he must do. Update this file in the PR.

## Decisions taken and why
- **Deposit is compulsory for everyone, no exceptions** (a guest dodged it, another claimed he was never told). Website tick + timestamp, WhatsApp delivered/read status kept.
- **No raw links to guests**: buttons only.
- **Collab terms are secret**; Hermes leaked them once. Offer text is server-templated and sent only after his Approve tap. Terms of an offer: automated booking system, direct-booking site, EMI only once confirmed live in Razorpay, pet-friendliness if pets allowed, deposit, paid-partnership label.
- **Hermes negotiates collabs itself** (analyses creator insights, no fixed follower minimum, scales offer to fill empty nights within console ceilings) but **he approves every one**.
- **Coupon design**: discount on whole bill; conditions per code (pets y/n, min nights default 2, date window, weekday-only, never peak); kinds percent / fixed nightly / free; per-code UTM tracking.
- **Instagram replies (updated 9 Dec, Sourja):** live quoting (`quote_stay` + `offerStep` + `bookUrl`) and direct booking holds (`start_ig_stay_booking` + `payUrl` + Generic Template CTA card) just like WhatsApp; third-party/unverified links remain stripped. Runs **strictly on NVIDIA Nemotron** (`ig-nemotron`) by default; fails over to Claude API only if owner switches on `hermesInstagramClaudeFailover`. Owner-sent Reels (`INSTAGRAM_OWNER_IGSIDS`, PR B next) will inspect full audio + video/caption strictly on Nemotron and propose pending `owner_strategy` knowledge isolated from guest-facing `approvedKnowledgeText()`.
- **Nemotron** only for low-risk enquiry chat; NVIDIA removed from fallbacks.
- **Telegram**: approvals are buttons that never expire, re-check state at tap, single-use, money moves need a Confirm step, reminders every 3 h (max 8, quiet 11 pm–7 am IST). He replies to guests only from the website console, never the phone app.
- **Smart lock** (PIN revoke if deposit unpaid 2 h after check-in): admin toggle, default OFF, adapter empty.
- **Policies & data-deletion wording (#177):** replaced Cashfree with Razorpay on public policy pages (`Policies.tsx`). Guest messages stay on our messaging server with no automatic expiry; on explicit deletion request, personal IG/WA message data and identifiers are deleted or anonymised within 30 days (Meta-safe Option A). Owner's preference to keep full guest messages for reference even on deletion requests is parked for later.

## Awaiting his approval / action (only he can do)
- Tick the newly approved WhatsApp deposit message kinds in the console when ready (all 7 Meta templates — `rk_checkin_deposit`, `rk_checkin_reminder_deposit`, `rk_checkin_welcome_deposit`, `rk_deposit_refunded`, `rk_booking_received`, `rk_verification_reminder_deposit`, `rk_checkout_deposit` — are approved at Meta).
- **Instagram / Meta app:** PR #194 merged and deployed (healthz ok). Enter admin password in `/admin` Settings to flip `instagram` + `hermesInstagram` ON (keeping `hermesInstagramClaudeFailover` OFF); test DM from tester IG account; film App Review screencasts and say `"submit review"` when ready for Advanced Access to external users.
- **PR #195 (PR B Owner Reel Nemotron Pipeline) MERGED and deployed** on `main` 8f46836, `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`. `scope: "owner_strategy"` knowledge field isolated from guest `approvedKnowledgeText()` (DONE), Knowledge Centre scope filter (DONE), `INSTAGRAM_OWNER_IGSIDS` allowlist + owner-Reel detection proposing pending owner_strategy candidates (DONE, dormant until both Instagram switches are on and allowlist is populated), review via existing `kn:` Telegram Approve/Reject buttons. NOT wired: full Reel MP4 audio/video analysis — `nvidia/nemotron-3-ultra-550b-a55b` is text-only so the pipeline proposes the Reel caption text; full AV analysis needs a multimodal model decision from Sourja before populating `INSTAGRAM_OWNER_IGSIDS`.
- **Nemotron router test:** send `hi` on WhatsApp after `/reset` so `RK_ROUTE` logs `route: nemotron`.
- **Optional email notifications:** `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` / `GMAIL_REFRESH_TOKEN` are unset on `@workspace/api-server`, so SMTP port 465 falls back and times out on Railway (`Book & Pay email failed`); WhatsApp/push/Telegram alerts still work.
- Say "on" before enabling `HERMES_NEMOTRON_ROUTING` (also needs NVIDIA_API_KEY on hermes).
- **Set `IG_MULTIMODAL_MODEL=minimaxai/minimax-m3.1-flash` on Railway api-server** (done by Sourja). PR #205 merged & deployed.
- **Set `INSTAGRAM_ACCESS_TOKEN` and `INSTAGRAM_ACCOUNT_ID` on Railway api-server** (owner generates from Meta App Dashboard — never paste into chat). Without these, Instagram backfill cannot retrieve old chats.
- **PR #206 (`fix/ig-backfill-cron`)** merged & deployed on `main` 728fa2a: cron now calls `runInboxConvert({ fetchIgGraph: true })` so old IG DMs are retrieved; returns clear error when `INSTAGRAM_ACCESS_TOKEN`/`INSTAGRAM_ACCOUNT_ID` missing on Railway.
- Confirm whether EMI is live in Razorpay (until then Hermes must not mention EMI).
- Phones missing on some MakeMyTrip bookings.
- **URGENT — Anthropic usage limit hit (11 Dec):** Hermes logs `400 You have reached your specified workspace API usage limits … regain access on 2027-01-01 at 00:00 UTC` for every `claude-opus-5-5` call. Nemotron turns still work (`RK_ROUTE nemotron`), but Claude-only WhatsApp turns (media, refunds/payments/ID, handoffs, collab) fail until Sourja raises the limit or adds credits on the Anthropic account.
- **Console template sends fail with Meta #131008 (11 Dec):** live logs show `POST /api/admin/whatsapp/send-template` → `400/131008` three times today (11:04, 11:38 ×2). Root cause: the `/admin/whatsapp` composer sends the ID-verification template with no URL-button token, because the booking lookup compares `guest_phone` exactly while guests store `+91…` / `0…` forms. Fix drafted on `fix/wa-verification-phone-match`; waits for his "merge #N".

## Next steps, in order (one PR at a time, drafts, he says "merge #N")
0. DONE — PR #194 (`feat/ig-nemotron-autoreply`) merged by Sourja 9 Dec 15:12 IST, deployed on `main` b4775a6, healthz ok.
1. DONE — PR #195 (`feat/pr-b-owner-reel-nemotron-pipeline`) & PR #196 merged 9 Dec, deployed on `main` b5a2d22.
2. DONE — PR #197 (`feat/whatsapp-inbox-fixes`) merged & deployed 9 Dec on `main` 443bdf7 (`https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`).
3. DONE — PR #198 (`feat/collab-inbox-convert`) merged & deployed 9 Dec on `main` 8dc4d03. **Grouped Hermes + Instagram settings with one admin password prompt is now live.** All switches (hold, offers, auto-convert, collab, nemotron, instagram, hermesInstagram, hermesInstagramClaudeFailover) are in one `AdminHermesPowers` card — toggle any, enter admin password once, click Save once. `hermesAutoConvert` and `hermesCollab` ship OFF until you switch them ON with the admin password.
4. DONE — PR #199 (`feat/outbox-hide-sent`) merged & deployed on `main` 9f5a100.
5. DONE — PR #200 (`feat/staff-whatsapp-booking-context`) merged & deployed on `main` de3cae9.
6. DONE — PR #203 (`feat/fix-notification-leakages`) merged & deployed 9 Dec on `main` abf4dea. Fixes five guest messaging leakages: auto-onboarding + verification reminders, booking_received for direct bookings, owner Telegram alert on ID submission, pending bookings with phone get reminders, scheduling triggered when OTA guest provides phone.
7. DONE — PR #205 (`feat/ig-multimodal-collab-negotiation`) merged & deployed on `main` 03a8b35. Autonomous IG collab negotiation + multimodal IG DM analysis using `minimaxai/minimax-m3.1-flash`. `IG_MULTIMODAL_MODEL` set on Railway. typecheck passes, 777 api-server tests pass.
8. DONE — PR #206 (`fix/ig-backfill-cron`) merged & deployed on `main` 728fa2a. Instagram backfill now runs via cron (`runInboxConvert({ fetchIgGraph: true })`) — old IG DMs are retrieved and categorized. Set `INSTAGRAM_ACCESS_TOKEN` + `INSTAGRAM_ACCOUNT_ID` on Railway api-server to enable.
9. DONE — PR #208 (`fded711`) merged & deployed: fixed IG `media_json` column migration & `POST /api/admin/whatsapp/send-template` route registration.
10. DONE — PR #209 (`a9082d2`) merged & deployed: stores & displays full guest-facing message copy in WhatsApp inbox when templates are sent.
11. DONE — PR #210 (`fix/ig-attachments-and-collab-reply`) merged & deployed on `main` fd42b1a: IG DM attachment URLs/metadata stored outside `IgEvent` logs, attachments rendered in `/admin/instagram`, `ig-bridge.ts` no longer drops `collabAwaitingOwner` replies when `submitted === true`.
12. DONE — PR #211 (`fix/wa-api-no-silent-fallback`) merged on `main` ae22c35: admin WhatsApp buttons never fall back to personal WhatsApp in API mode; surfaces server errors instead of swallowing them.
13. DONE — PR #212 (`feat/inbox-convert-concurrent`): converts `syncAndCategorizeInboxes` and `runInboxConvert` in `inbox-convert.ts` to concurrent multi-thread processing (`INBOX_CONCURRENCY = 5`) + logs `skipReasons` per cycle.
14. DONE — PR #213 (`d5c6020`) & PR #214 (`a0935ff`) merged & deployed: collab negotiation never negotiates terms; settings toggles clickable & show pending state.
15. DONE — PR #215/#216 (`14bf791`) merged & deployed: 2-minute outbox polling (`POLL_INTERVAL_MS = 2 * 60 * 1000`) and fixed `AdminWhatsAppOutbox` false `Held: waiting for the ID check` label for non-ID-gated past-due messages.
16. DONE — PR #217 (`73aefc4`) & PR #218 (`6cc887f`) merged & deployed: outbox immediate drain, Send now buttons/UX, sidebar status.
17. DONE — PR #215 (`fix/ig-collab-negotiation-auto-detect`) merged & deployed on `main` 9f10ac1. IG collab auto-detects `@handle` from Reel URLs/mentions in DMs; feeds Ryan approval card.
18. DONE — PR #219 (`b1db60a`) merged & deployed: Nemotron default on WhatsApp with 30-min Nemotron/Claude failover cycle, durable `ai_retry_queue`, and 3-pane Chatwoot-class `/admin/whatsapp` CRM. Pre-PR-#219 backup saved on `backup/main-pre-pr219` / tag `backup-main-2026-12-11` (`6cc887f`).
19. DONE — PR #222 (`feat/separate-staff-categories`) merged & deployed on `main` 631fdc1. WhatsApp CRM now classifies caretaker and management separately instead of a single "staff" category. Added `caretaker` and `management` categories with distinct labels. `ScrapeCrmInput` accepts separate `caretakerPhones` and `managementPhones` from `staffContacts()`. `classifyGuestCategory()` returns `"caretaker"` or `"management"` based on role. Admin CRM UI now shows separate filter pills for caretaker/management. typecheck passes, 802 api-server tests pass. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
20. DONE — PR #224 (`fix/reaction-filter-safety-net`, merged, deployed on `main` c9e8a23): Added defense-in-depth filtering for WhatsApp reaction messages (emoji reactions). `parseWebhookPayload` already drops reactions; now `dispatchNewMessages` (wa-webhook.ts) and `filterWebhookForHermes` (wa-webhook-rules.ts) also explicitly filter `msg.type === "reaction"` as a safety net. Prevents Hermes from replying ambiguously to emoji reactions. typecheck passes, 802 api-server tests pass. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
21. Booking-form PR: coupon code field on the public form + deposit acknowledgement tick.
22. DONE — PR #225 (`fix/wa-verification-phone-match`, merged, deployed on `main` 606d649): ID-request sends from the console no longer fail with Meta #131008. Matches the booking on the last ten phone digits (as `handoff-repo.ts` already does) instead of exact `guest_phone` equality, and returns a clear `422` when no confirmed booking matches instead of letting Meta reject the template for a missing button parameter. Adds `wa-inbox-verification-button.test.ts`. typecheck passes, 804 api-server tests pass. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
23. DONE — PR #227 (`feat/crm-all-whatsapp-templates`, merged, deployed on `main` dac525b): All enabled WhatsApp templates (Booking Confirmation + House Rules PDF, Guest Invoice PDF, Check-in Welcome + Wi-Fi PDF, ID verification reminder, Booking Received, Day-before Arrival Reminder, Deposit Pay Link, Check-out Reminder, Deposit Refunded, Review Requests) added to `/api/admin/whatsapp/templates`, `POST /api/admin/whatsapp/send-template` (auto-building PDFs/onboarding/deposit links and recording `whatsapp_sent_at` on `guest_invoices`), and `AdminWhatsAppInbox.tsx` reply suggestions + template drawer — available **both within and beyond the 24h session window**.
   - **Hotfix in PR #227 (12 Dec)**: `getWaCrmContext` now filters `assigned_booking_id` lookup by `status = 'confirmed'`; `send-template` double-checks CRM context booking status before generating verification tokens. Fixes guest Arpita's broken link — CRM context was returning a cancelled booking, token created but lookup rejected it (404). typecheck passes, 804 api-server tests pass.
   - **Hotfix in PR #227 (12 Dec)**: Added `forceFreshToken` toggle in AdminGuests UI and API (`forceFreshToken: true` forces `createOrRefreshOnboarding` to issue a brand-new link even if one was already provided). Ensures guests always receive a fresh verification link.
   Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
24. DONE — PR #229 (`feat/send-to-new-number`, merged, deployed on `main` 64c1dc7): Added "Send to new number" drawer in AdminWhatsAppInbox. Owner can now send any approved WhatsApp template to **any phone number** (not just existing conversations) via a manual button. Includes phone input (E.164), template dropdown, param fields, send button. Works inside & outside 24h window. typecheck passes, 804 api-server tests pass. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
25. DONE — PR #231 (`feat/manual-document-upload`, merged, deployed on `main` 2f0fd49): Admin can manually upload ID documents on behalf of guests from AdminGuests panel. New `POST /admin/guest-stays/:bookingId/documents/upload` endpoint accepts multipart form with file + metadata (documentType, documentNumber, guestName, guestAge, idType, side). Document marked verified immediately (admin upload = pre-verified). Links to guest slot if guestName provided. UI: toggleable manual upload form in each stay's document panel with fields for documentType, documentNumber, guestName, guestAge, idType, side, file picker (PDF/JPG/PNG, max 15MB). typecheck passes, 804 api-server tests pass, 17 raj-kuthir tests pass. Verified `https://rajkuthirhomestays.casa/api/healthz` = `{"status":"ok"}`.
26. DONE — PR #233 (`fix/manual-upload-reachable`, merged 12 Dec on `main` 57f8367, **not yet deployed** — needs one dashboard deploy of latest `main` to `@workspace/raj-kuthir`): the #231 upload form was nested inside the documents panel, which only opens from a "View N files" button that is hidden when `filed === 0` — so a stay with zero documents (the exact case an admin upload is for) had no way to reach the form. Now an always-visible **Upload ID** button sits in each stay's action cell (next to Send ID PDF / Mgmt Email / Both) and opens the form in its own table row (`row-manual-upload-<id>`) with inline success/error lines and a Close button. New `artifacts/raj-kuthir/src/lib/admin-manual-upload.test.ts` pins the button **before** `{isOpen && (` so it can never hide behind the panel again. typecheck passes, 804 api-server tests pass, 19 raj-kuthir tests pass. Railway CLI is **unauthenticated** on this machine (device-code login expired; `railway up` fails), so deploys must be done from the Railway dashboard until `RAILWAY_API_TOKEN` is set.
27. DONE — PR #235 (`feat/stack-upload-auto-sort`, merged 12 Dec on `main` 79cda8b, **not yet deployed** — same single dashboard deploy of `@workspace/raj-kuthir` covers #233 + #235): the owner drops a whole stack of IDs for one stay and the server sorts it. New pure module `artifacts/api-server/src/lib/stack-sort.ts` (`sortStack(files, guests)`): guest from `guest_2`/`g2` in the filename, else a token match on the stay's guest names, else the guest who still needs that side; side from `back`/`reverse`/`pichhe`, a two-sided PDF for a guest with nothing filed becomes `Front and back (PDF)`, passport is `Photo page`; ID type guessed (aadhaar/passport/dl/voter/school/birth); label via `documentLabel()`. New `POST /admin/guest-stays/:bookingId/documents/stack` (requireAdmin, multipart, max 24 files `MAX_FILES_PER_SUBMIT`, 15MB each, PDF/JPG/PNG) → `adminUploadStack()` stores every file `verified` (`source: admin_stack`), writes slot rows, one Telegram summary, returns `{ uploaded, assignments }`. Console: the Upload ID row takes `multiple`, button reads "Upload N files and auto-sort", then lists `Guest 1 · Aadhaar · Front – Riya Sen — riya-front.jpg` per file. Single-file route untouched. typecheck passes, api-server **813** tests (9 new in `stack-sort.test.ts`), raj-kuthir **19** tests. **Next: email auto-file** — owner confirmed IDs arrive as email attachments, one email per booking, and wants them filed automatically **verified**; needs his mailbox address (and an account under Mailboxes) before building on `mail-runner.ts` / `ota-documents.ts`.
28. DONE — PR #236 (`fix/guest-lookup-upload`, merged 12 Dec on `main` 783c15b, **not yet deployed**): P1 — uploading an ID answered **"Guest not found"**. Cause: the upload looked the guest up with `eq(guests.phone, booking.guestPhone)`, the booking's raw string, while `guests.phone` stores the last ten digits *and* the row only exists once the guest fills the pre-arrival form (an OTA stay with a phone but no submission had no row at all). Fix: new `guestForBooking(booking)` in `guest-onboarding-repo.ts`, used by both `adminUploadDocument` and `adminUploadStack`; it tries every stored shape of the number (`guestLookupPhones()` in `phone-format.ts`, pure and tested: ten digits, channel digits, `+91…`, raw) and **creates** the guest row from the booking when none matches. A phone-less booking now says "This booking has no phone number yet. Add one with Edit details, then upload." New `guest-upload-lookup.test.ts` pins both upload paths to the helper and bans the raw-string lookup. typecheck passes, api-server **819** tests, raj-kuthir 19 tests.
29. DONE — PR #237 (`feat/email-id-autofile`, merged 12 Dec on `main` a9e2bc2, **not yet deployed**): guest IDs that arrive by email are now filed automatically, verified, on the mailbox the site already parses (owner: "It's the same email, our website already parses"; one email per booking). `guest-id-mail-rules.ts` (+10 tests) matches a message to a stay by **sender address** (the guest's own `guests.email`) → **our `RK-…` reference** in subject/body/filename (normalised to letters+digits) → **channel `externalRef`** (5-char floor so a short number is not matched inside a date); requires an ID keyword in the subject or a filename (`aadhaar/adhaar/uidai/kyc/id/ids/documents/id proof/photo id/passport/driving licence/voter/epic/birth certificate/school id/guest id`); accepts PDF/JPG/PNG between 5KB and 15MB. `guest-id-mail.ts` loads confirmed stays (check-out within 30 days, guests joined on the **last ten digits** of the phone — the #236 lesson), dedupes by file SHA-256 in a first-use table `guest_document_mail` (same pattern as `guest_document_slots`; duplicates inside one email are folded too), calls `adminUploadStack` so guest/side guessing is identical to a manual stack, and Telegram-alerts the owner when a matched email cannot be filed. The stack upload's Telegram line now says "IDs filed from email — N files" with the sender when `uploadedBy` starts with `email:`, and `adminUploadStack` returns `documentId` per assignment so the hash can be remembered. `mail-imap.ts` keeps JPG/PNG up to 15MB and drops parts with a `cid` (inline logos/body images); `ota-documents.ts` now files **PDFs only** (`isOtaPdf()`), so an ID photo can never land in the OTA store; `mail-runner.ts` calls `fileGuestIdEmails()` after `saveOtaDocuments()` and never throws. `guest-id-mail-wiring.test.ts` (3) pins the order, the 15MB image keep and the PDF-only OTA store. typecheck passes, api-server **833** tests, raj-kuthir 19 tests. **Runs every 15 minutes** from `mail-cron.ts` — no switch to tick, no mailbox to configure beyond the one already under Mailboxes.
30. DONE — PR #238 (`fix/verification-state`, merged 12 Dec on `main` 39edfdd, **not yet deployed** — same single dashboard deploy of both services covers #233–#238): the management pack and the console both said **"Guest ID verification is not complete yet"** for a stay whose every ID the owner had just uploaded and marked verified. Root cause: an admin upload creates `guest_documents` rows with `status = 'verified'`, but an OTA stay often has no `guest_onboarding` row (the row is created when the guest fills the pre-arrival form). The pack route and the console table read `onboarding === "verified"` only, so the row was `pending` (or null) and the stay looked unverified. Fix: new pure module `verification-state.ts` — `documentsSayVerified(documents)` is true when **every live document is `verified` and none is `rejected`**; `effectiveOnboardingStatus(rowStatus, documents)` upgrades `pending`/`null` to `verified` when the documents prove it, never downgrades `verified`, and never lifts a deliberate `blocked`. Used in `listAdminGuestStays` (the console table), `buildAdminIdPack` / `runManagementPack` (the management PDF), and `GET /management-pack/schedule` (the schedule panel). After every admin upload (single and stack) the repo calls `markStayVerifiedFromDocuments()` so the row catches up — creates the row when missing, flips to `verified` when the files are, leaves a `blocked` row alone. `verification-state.test.ts` (5) pins the rules. typecheck passes, api-server **838** tests, raj-kuthir 19 tests.
31. DONE -- **WhatsApp Scheduling Full Audit (13 Dec, not a PR, architectural review)**: senior-architect audit of the entire WhatsApp scheduling system (`notifications*.ts`, `whatsapp-client.ts`, `review-requests.ts`, `deposit-*`, `wa-webhook*.ts`). Found **6 critical bugs (P0)**, **6 logic faults**, and **6 architectural concerns**. No PR yet -- fixes tracked as individual items below.

**P0 Critical Bugs (will cause production incidents):**
- `queueMessage` race on `verification_reminder` upsert: concurrent scheduler runs can leave stale `sendAfter`/params because `ON CONFLICT DO UPDATE` has a `WHERE` guard that fails after a send (`attempts > 0`). Guest gets stale verification link.
- `claimDueMessages` deposit gate SQL wrong: inner join on `security_deposit_payments` fails for pre-Dec-4 bookings (no `booking_security_deposits` row), incorrectly blocking `checkin_welcome` for paid deposits.
- `scheduleForBooking` creates onboarding row twice under concurrent cron runs (no locking between `scheduleUpcoming` loop and `createOrRefreshOnboarding`).
- `expireArrivalMessages` timezone comparison broken: `b.check_in` is DATE, `(b.check_in + time '12:00') AT TIME ZONE 'Asia/Kolkata'` treats 12:00 as UTC -> shifts to 06:30 IST, cancels `checkin_reminder` 5.5h early.
- `drainOutbox` no idempotency key on `sendTemplate`: network failure after Meta accepts but before response -> duplicate message sent on retry.
- `scheduleReviewRequests` N+1 query explosion: 3 queries per ended stay (opt-out, last sent, open request) -- 50 stays = 150+ queries per cron tick, blocks outbox drain.

**Logic Faults (wrong behaviour):**
- Verification reminder cadence wrong: spec says "first at T-48h, then every 18h"; actual schedules from `now+1min` then every 18h from send time, not from check-in boundaries.
- `booking_confirmed` manual approve bypasses ID-verification gate: `/notifications/:id/approve` sets `pending` + `sendAfter=now`; next drain ignores `claimDueMessages` gate because manual approve doesn't re-check onboarding.
- `verification_reminder` queued with empty `toPhone` for OTA bookings without phone -> claimed by `claimDueMessages` -> `sendTemplate(to: "")` -> Meta 400 -> marked failed -> owner alerted.
- Quiet hours code commented out but comment says "no guest quiet hours" -- if re-enabled, nothing enforces it.
- `deposit_refunded` scheduling skips manual Razorpay refunds: `depositRefundReference()` returns `null` when no local `security_deposit_refunds` row exists (manual dashboard refund), so the message is never queued and guest never notified. No adoption endpoint existed until 13 Dec fix.
- Review 180-day suppression uses `sentAt`; manual sends (`providerMessageId: "manual:web"`) count, cancelled drafts don't -- correct but undocumented.

**Architectural Concerns:**
- Single-process `inFlight`/`again` lock -- not distributed safe; Railway can run 2+ replicas -> double sends.
- No dead letter queue: failed messages sit forever, no alert aggregation, no retry-after-fix, Meta error codes truncated to 500 chars.
- No template param schema validation: template approved with 3 params, code sends 4 -> Meta 400 at send time, no build-time catch.
- No circuit breaker on `sendTemplate`: Meta down -> every cron tick hammers it, only per-message backoff.
- `promoteDrafts` SQL hardcodes kind list -- new kinds won't be promoted.
- Unique index `(booking_id, kind)` prevents legitimate re-queues (e.g., ID rejected after verification); only `verification_reminder` has upsert workaround.
- `toPhone` NOT NULL but empty string inserted for `verification_reminder` -- FK violates intent, `claimDueMessages` doesn't filter.
- No FK from `whatsapp_messages.booking_id` to `bookings.id` -- orphaned rows on booking delete.
- Observability gaps: no correlation ID across schedule->queue->send->status, no metrics (queue depth, latency, failure rate), `providerMessageId` not linked to status events.

**Test Coverage: 2 tests total** (`notifications-repeat.test.ts` only) for the entire WhatsApp scheduling system.

**Priority Fix List (ready for PRs):**
| Priority | Issue | Effort |
|----------|-------|--------|
| P0 | `queueMessage` race fix | 1h |
| P0 | Deposit gate SQL fix | 1h |
| P0 | Timezone bug in `expireArrivalMessages` | 30m |
| P0 | Idempotency key on `sendTemplate` | 2h |
| P1 | Advisory lock for `runNotifications` | 2h |
| P1 | Batch review scheduler queries | 1h |
| P1 | Verification cadence from check-in | 1h |
| P2 | Circuit breaker for Meta | 2h |
| P2 | Template param validation (Zod) | 4h |
| P2 | Dead letter queue + reconciler | 2h |
| P3 | FK + cascade on `booking_id` | 30m |

32. NEXT -- deploy latest `main` (`39edfdd`) from the Railway dashboard to **both** `@workspace/api-server` (guest lookup #236, stack route #235, email auto-file #237, verification-state #238) and `@workspace/raj-kuthir` (Upload ID button #233, multi-file picker #235). Railway CLI is unauthenticated on this machine. After the deploy: the upload bug is gone, emailed IDs file themselves, **and the management pack / console agree that a stay whose IDs the owner uploaded is verified**. **Then**: create PRs for the P0 WhatsApp scheduling fixes above (one PR at a time, drafts, "merge #N"). Still outstanding from earlier: the Sobuj Potro management-pack **schedule status** panel on `/admin/guests` using `GET /api/admin/guest-stays/management-pack/schedule`, with an Overdue badge.
33. DONE -- **Hermes Replying Agent Full Audit (13 Dec, not a PR, architectural review)**: senior-architect audit of the entire Hermes/AI system (`wa-bot.ts`, `wa-webhook.ts`, `ai-retry-queue.ts`, `ai-retry-rules.ts`, `ig-bridge.ts`, `inbox-convert.ts`, `inbox-categorize-rules.ts`, `wa-hermes-sync.ts`, `hermes-metrics.ts`, `owner-settings-state.ts`). Found **6 critical bugs (P0)**, **5 logic faults**, **5 architectural concerns**, and **~5 tests total** for the entire system.

**P0 Critical Bugs (will cause production incidents):**
- `ig-bridge.ts` in-memory `busy` Set not distributed-safe: Railway runs 2+ replicas -> duplicate Instagram replies, stuck conversations on crash/restart, no lock expiry.
- `ai-retry-queue.ts` ON CONFLICT overwrites `payload` on retry: concurrent enqueue/demote loses original message content, Hermes receives malformed webhook.
- `wa-webhook.ts` mixed batch signature bug: batch with staff+guest messages takes mixed path, re-signs filtered body but Hermes expects original signature -> HTTP 401 -> infinite re-queue until 24h expiry.
- `ig-bridge.ts` `maybeAutoReply` has no idempotency key: called from cron drain, inbox-convert, manual trigger -> 3x duplicate Instagram replies to same guest.
- `ai-retry-queue.ts` `completeAiRetriesForTarget` marks ALL inflights completed for a phone: new message arriving during AI reply window gets silently dropped.
- `wa-webhook.ts` Flow forwarding uses wrong dedupe key: keyed by `waId` but processor looks up by `target_key` (phone) -> second flow overwrites first.

**Logic Faults (wrong behaviour):**
- Failover logic inverted in `ig-bridge.ts`: toggle OFF should be Nemotron-only, but code tries both models; toggle ON inverts priority (Claude first then Nemotron).
- Verification reminder cadence not aligned to check-in: schedules from `now+1min` then every 18h from send time, not from T-48h boundaries.
- `shouldAutoReply` ignores conversation state: test numbers bypass human-handoff check entirely.
- Collab detection false positives on "café" mentions: guest asking "Do you have a café?" categorized as collab, gets handle+Insights request.
- Instagram 24h window uses last inbound not last outbound: business-initiated messages sent outside window -> API rejects -> re-queue loop.

**Architectural Concerns:**
- No circuit breaker on Hermes calls: every cron tick hammers downed service, only per-item backoff.
- Template/button handling channel-divergent: WhatsApp needs templates outside 24h, Instagram has no template API; lead drafts lack buttons.
- `ai-retry-queue` has no dead letter queue: dropped messages (after 24h) lost forever, no alert, no replay UI.
- Conversation state race: webhook forwards to Hermes, new message arrives before mirror completes -> Hermes replies to stale context.
- No idempotency keys on Hermes calls: network blip after processing -> duplicate guest reply.
- Observability gaps: no correlation IDs, no latency histograms, no error rates, `busy` set not exposed.

**Test Coverage: ~5 tests total** for entire Hermes system (only `hermes-metrics-rules.test.ts` has tests).

**Priority Fix List (ready for PRs):**
| Priority | Issue | Effort |
|----------|-------|--------|
| P0 | `busy` set distributed lock (ig-bridge) | 2h |
| P0 | ON CONFLICT not overwrite payload (ai-retry-queue) | 1h |
| P0 | Mixed batch always re-sign (wa-webhook) | 1h |
| P0 | Idempotency key on `maybeAutoReply` (ig-bridge) | 1h |
| P0 | `completeAiRetriesForTarget` only specific keys | 1h |
| P1 | Failover logic fix (ig-bridge) | 1h |
| P1 | Circuit breaker on Hermes calls | 2h |
| P1 | Collab regex remove café terms | 30m |
| P1 | IG 24h window from last outbound | 1h |
| P2 | Idempotency keys on all Hermes calls | 2h |
| P2 | Dead letter queue + replay UI | 3h |
| P2 | Conversation state race (awaiting_ai) | 3h |
| P3 | Distributed lock for drainAiRetryQueue | 2h |
| P3 | Template/button handling for WA outside 24h | 2h |
| P3 | Correlation IDs + latency histograms | 4h |

34. NEXT -- deploy latest `main` (`39edfdd`) from the Railway dashboard to **both** `@workspace/api-server` (guest lookup #236, stack route #235, email auto-file #237, verification-state #238) and `@workspace/raj-kuthir` (Upload ID button #233, multi-file picker #235). Railway CLI is unauthenticated on this machine. After the deploy: the upload bug is gone, emailed IDs file themselves, **and the management pack / console agree that a stay whose IDs the owner uploaded is verified**. **Then**: create PRs for the P0 Hermes scheduling fixes above (one PR at a time, drafts, "merge #N"). Still outstanding from earlier: the Sobuj Potro management-pack **schedule status** panel on `/admin/guests` using `GET /api/admin/guest-stays/management-pack/schedule`, with an Overdue badge.
35. DONE -- **Agent Ryan (Telegram Operations Agent) Full Audit (13 Dec, not a PR, architectural review)**: senior-architect audit of the entire Agent Ryan system (`telegram-owner.ts`, `telegram-owner-rules.ts`, `owner-alerts.ts`, `owner-alerts-watch.ts`, `collab-service.ts`, `collab-negotiate.ts`, `collab-repo.ts`, `collab-rules.ts`, `ops-handoff.ts`, `handoff-repo.ts`, `handoff-rules.ts`, `wa-owner-reply.ts`, `ig-owner-reply.ts`, `ig-bridge.ts`). Found **6 critical bugs (P0)**, **5 logic faults**, **5 architectural concerns**, and **~7 tests total** for the entire system.

**P0 Critical Bugs (will cause production incidents):**
- `sendOwnerTelegramMessage` no retry on transient failure: single 10s attempt, 429/5xx/network error -> alert dropped silently; owner never receives collab cards, ID alerts, failed message alerts, check-in tomorrow alerts.
- `deliverOwnerTelegramAlert` race condition on claim: two watcher ticks can claim same alert; first fails after claiming -> alert stuck with attempts=1, skipped for 2+ minutes.
- `flushPendingOwnerTelegramAlerts` no concurrency control: cron tick + immediate notifyOwner both select same pending alerts -> duplicate Telegram sends.
- `claimPendingCollabOffer` no idempotency on Approve tap: user double-taps button -> second tap fails with "not found" confusing UX; callback timeout + retry = silent failure.
- `ops-handoff.ts` no rate limit on owner replies: owner can spam replies to same guest; WhatsApp free-form inside 24h delivers all; Instagram only limited by Meta.
- `handoff-repo.ts` ticket code reuse window too short (1 hour): owner replies at 10:30, guest messages again at 11:30 -> new ticket; owner's "resume" references old code -> 404, bot stuck in human state.

**Logic Faults (wrong behaviour):**
- Collab Telegram card buttons never expire: owner can tap "Approve" on 30-day-old card; confusing "not found" error if already handled.
- `notifyOwner` sends Telegram before push/email: Telegram 10s timeout delays push/email; Telegram failure doesn't block others but still returns success.
- `handoffContext` loads all unanswered messages unfiltered: includes reactions, Flow submissions, template button clicks -> noisy Telegram alerts.
- `igHandoffContext` no reaction/attachment filtering: Instagram emoji reactions counted as questions; attachment captions with newlines treated as questions.
- Collab offer expiry not enforced at approval: owner can approve expired offer (past `expiresOn`) -> coupon created with past expiry -> creator gets invalid code.

**Architectural Concerns:**
- No circuit breaker on Telegram API: every 2-min cron tick hammers downed service; 20 alerts x 10s timeout = 200s blocked; no "Telegram unhealthy" alert.
- No dead letter queue for failed Telegram alerts: after 10 attempts, alert rots in DB with `telegram_sent = false`, `telegram_attempts = 10`; never retried, never alerted, never visible in UI.
- `RYAN_TOKEN` single static token, no rotation: token in Railway env never rotated; if leaked, anyone can trigger handoff replies, approve collabs; no audit of token usage.
- Conversation state race: handoff vs auto-reply: guest messages -> Hermes auto-replies; owner taps handoff -> sets state='human'; next cron tick `maybeAutoReply` sees state='bot' (race) -> replies again.
- No idempotency on Telegram callbacks: Telegram can deliver same callback_query twice; user double-tap sends two callbacks -> double-approve collab, double-reject knowledge, double-send handoff reply.

**Test Coverage: ~7 tests total** for entire Agent Ryan system (only `telegram-owner-rules.test.ts` and `collab-rules.test.ts` have tests).

**Priority Fix List (ready for PRs):**
| Priority | Issue | Effort |
|----------|-------|--------|
| P0 | `sendOwnerTelegramMessage` add retry (3x, backoff) | 1h |
| P0 | `deliverOwnerTelegramAlert` fix race (reset on failure) | 1h |
| P0 | `flushPendingOwnerTelegramAlerts` advisory lock | 1h |
| P0 | `claimPendingCollabOffer` idempotent approve | 1h |
| P0 | `ops-handoff` rate limit on replies | 1h |
| P0 | Handoff ticket window 1h -> 24h | 30m |
| P1 | Collab button expiry in callback data | 2h |
| P1 | Circuit breaker on Telegram API | 2h |
| P1 | Dead letter queue for failed alerts | 2h |
| P1 | Reaction/attachment filtering in handoff context | 1h |
| P2 | `RYAN_TOKEN` rotation + usage logging | 3h |
| P2 | Idempotency on Telegram callbacks | 2h |
| P2 | Conversation state atomic handoff | 2h |
| P3 | Correlation IDs + latency histograms | 4h |
| P3 | Collab offer expiry enforcement at approve | 1h |

36. NEXT -- deploy latest `main` (`39edfdd`) from the Railway dashboard to **both** `@workspace/api-server` (guest lookup #236, stack route #235, email auto-file #237, verification-state #238) and `@workspace/raj-kuthir` (Upload ID button #233, multi-file picker #235). Railway CLI is unauthenticated on this machine. After the deploy: the upload bug is gone, emailed IDs file themselves, **and the management pack / console agree that a stay whose IDs the owner uploaded is verified**. **Then**: create PRs for the P0 Agent Ryan fixes above (one PR at a time, drafts, "merge #N"). Still outstanding from earlier: the Sobuj Potro management-pack **schedule status** panel on `/admin/guests` using `GET /api/admin/guest-stays/management-pack/schedule`, with an Overdue badge.
36. NEXT — deploy latest `main` (`39edfdd`) from the Railway dashboard to **both** `@workspace/api-server` (guest lookup #236, stack route #235, email auto-file #237, verification-state #238) and `@workspace/raj-kuthir` (Upload ID button #233, multi-file picker #235). Railway CLI is unauthenticated on this machine. After the deploy: the upload bug is gone, emailed IDs file themselves, **and the management pack / console agree that a stay whose IDs the owner uploaded is verified**. Still outstanding from earlier: the Sobuj Potro management-pack **schedule status** panel on `/admin/guests` using `GET /api/admin/guest-stays/management-pack/schedule`, with an Overdue badge.

## Gotchas
- **Repo location (11 Dec):** the working copy is `D:\Personal Projects\Rajkuthir Homestays` (C: ran out of space). The old `C:\Users\User\.gemini\antigravity\scratch\RajKuthir-Homestays` lost its `.git` during a server restart; origin has everything (`main` `98e4722`), so a fresh clone restores it. Treat the empty C: directory as dead.
- Cloud env: run `pnpm install --frozen-lockfile` before typecheck/tests.
- Never run `pip download` inside the repo (wheels get committed). Force-push is blocked; use merge commits.
- Railway does not wait for CI; CI runs only on PRs. Merging = deploying.
- Railway access (11 Dec): the `railway` MCP server is authenticated and worked for live logs via `get-logs` / `railql-query` (project `creative-tenderness` `209579d7-bf82-4d64-a700-b3d19129e403`, `@workspace/api-server` `85507d28-afd1-44c6-ac0e-e65810b85617`, environment `production` `9770cd0e-b4b3-49cc-8229-2e930ffbc96e`). If the tools are not in the catalog, the CLI honours `RAILWAY_TOKEN` (project token) / `RAILWAY_API_TOKEN` (workspace token) — never write either to the repo.
- Meta error codes seen live: `131008` = required parameter missing (a template component the approved template expects was not sent, e.g. the ID-request URL button); it is **not** an auth problem.
- The WhatsApp Cloud API send path needs ALL of: `WHATSAPP_ENABLED=true`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN` on Railway, AND the owner's console setting WhatsApp mode = `api`. Missing any one of them leaves the console in manual mode, where messages wait in the outbox for the owner to send from their own WhatsApp.

## Handover prompt (paste into ChatGPT / Antigravity / Nemotron)
```
You are taking over engineering work on the public repo sourjamkj/RajKuthir-Homestays (Raj Kuthir Homestays, owner Sourja) from Claude, who has run out of usage. Before anything else, read HANDOVER.md, then AGENTS.md, then CLAUDE.md at the repo root. Continue exactly from "Next steps" in HANDOVER.md under the same rules and the same decisions already taken; do not re-run audits or re-ask what those files answer. Hard rules: never merge, deploy or message guests without Sourja's explicit go-ahead ("merge #N"); one draft PR at a time off main; the ₹2,500 deposit is compulsory for every entrant; no raw links in guest WhatsApp (buttons only); never reveal collab terms; every collab is finalised only after his Approve tap on Telegram; every approval request to him is an inline button; enquiry replies include rajkuthirhomestays.casa and WhatsApp +91 84201 13934. Never put secrets, keys, personal phone numbers or guest data in any file, PR or chat. Run `pnpm run typecheck` and `cd artifacts/api-server && pnpm test` before each PR. After EVERY change or decision, update HANDOVER.md (what changed and why, PRs, what is live, what awaits his approval, next steps, "Last updated by / date") so Claude can resume. If your own usage is nearly out, update HANDOVER.md first. Start by replying with a 5-line summary of the current state and the next step you will take.
```

## 13 Dec 2026: Ryan cron buttons (Claude, Sonnet 5.5)
- Cause: Hermes cron wraps output in a 'Cronjob Response' header and a 'To stop or manage this job' footer, so the `@@rk-buttons` line was no longer last and was shown as text. Fix (PR claude/ryan-cron-buttons): `cron.wrap_response: false` in services/ryan/config.yaml, and `_rk_split_buttons` now finds the line anywhere and never leaves it in the text. Affects rk-refunds, rk-refund-reminder, knowledge nudge. Effective after the Ryan service redeploys.
