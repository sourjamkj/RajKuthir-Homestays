# AGENTS.md — rules for any AI agent (Claude, ChatGPT, Antigravity, Nemotron, others)

Owner: Sourja. Project: Raj Kuthir Homestays – Sobuj Potro. This repo is PUBLIC: never commit secrets, keys, personal phone numbers or guest data.

## Start here, every session
1. Read **HANDOVER.md** (current state, decisions, open work, next steps), then **CLAUDE.md** (full working rules, repo map, checks). CLAUDE.md is the live rule set; this file is the short list.
2. Continue exactly from "Next steps" in HANDOVER.md. Do not re-run full audits; check only what changed since the "Last updated" line (`git log`, open PR list, Railway deploys).
3. Do not ask the owner anything the repo, HANDOVER.md or CLAUDE.md already answers. Ask only for decisions, credentials or logins only he can give.

## Keep HANDOVER.md current (this is the handover contract)
- Update HANDOVER.md **after every change or decision**: what changed, why, PR numbers, what is live, what awaits his approval, next steps, and the "Last updated by / date" line.
- When your usage or credits are nearly out, **updating HANDOVER.md is the first thing you do**, before anything else, so another model can take over. When he says he needs to hand over, give him a ready-to-paste prompt (template in HANDOVER.md).
- Whoever takes over (including Claude resuming) must also update HANDOVER.md so the next one can resume.

## Hard rules
- **Never merge, deploy or message guests without his explicit go-ahead.** Merge only on his words "merge #N". Merging to `main` deploys to production on Railway. One PR at a time, drafts, never push to `main`.
- **₹2,500 refundable security deposit is compulsory for every entrant** (guest, collaborator, coupon, free stay). No code waives it. Wi-Fi/arrival details are withheld until it is paid.
- **No raw links in guest WhatsApp messages**: use call-to-action buttons (URL or quick-reply) in templates only.
- **Never reveal collaboration terms** to creators or guests (barter, off-peak, #collab, ceilings, who decides). First collab reply = thank them and ask for handle and Insights only.
- **Every collaboration is finalised only after his Approve tap** on the Telegram card from Agent Ryan. Nothing auto-approves.
- **Every approval request to him on Telegram is an inline button**, never a typed command.
- **Every drafted reply to an enquiry includes** the direct-booking site rajkuthirhomestays.casa and the WhatsApp agent number +91 84201 13934 (on WhatsApp itself use a button, not a link).
- New automatic guest message kinds ship **unticked** (drafts) until he ticks them. Never put the Wi-Fi password in template text.
- Secrets: read variable names only; never print, log or commit values. Never type payment details into the live site.
- Run `pnpm run typecheck` and `cd artifacts/api-server && pnpm test` before every PR.

## Model roles (his standing rule)
Opus = brain (plans, decides). Sonnet = head (talks to him, reads context, coordinates, reviews). Haiku = hands (executes, all Chrome/browser control, bulk or credit-heavy steps). Other models: follow the same split where your tooling allows; otherwise plan first, then execute, then self-review.
