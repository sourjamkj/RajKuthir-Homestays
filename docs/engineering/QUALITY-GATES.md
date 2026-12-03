# Engineering quality gates

This standard applies across Raj Kuthir Homestays. It supplements `/AGENTS.md` with a practical review and release checklist.

## Risk classification

| Risk | Examples | Minimum bar |
|---|---|---|
| Low | Copy, styling, isolated static content | Relevant checks, accessibility/basic responsive review |
| Medium | API behaviour, integrations, background jobs, admin UI | Unit tests, typecheck/build, failure-path tests, regression review |
| High | Booking lifecycle, payments/refunds, guest identity/documents, policy, auth, AI agent actions, production data | Design review, threat model, unit + integration + adversarial tests, controlled E2E, rollback plan, explicit release approval |

When uncertain, use the higher category.

## Universal review checklist

- [ ] Root cause and execution path established before editing.
- [ ] Acceptance criteria include success, failure, edge, retry, and regression paths.
- [ ] Inputs validated at trust boundaries; authorization enforced server-side.
- [ ] Data access is scoped to the correct guest, booking, property, and environment.
- [ ] Queries are parameterized; outputs are bounded and minimized.
- [ ] Idempotency, concurrency, retries, and duplicate events are addressed where relevant.
- [ ] Logs/errors do not leak credentials, tokens, payment data, documents, or unnecessary PII.
- [ ] Failure behaviour is safe and explicit; no optimistic success claims.
- [ ] Tests cover both intended behaviour and adversarial misuse.
- [ ] Existing interfaces and production schema/config are compatible.
- [ ] Documentation, runbooks, and rollback notes are updated.
- [ ] Full diff reviewed; unrelated changes excluded.

## Domain-specific gates

### Booking and availability
- Recheck availability and price at the authoritative server boundary immediately before hold/confirmation.
- Never describe an enquiry, quote, temporary hold, or payment claim as a confirmed booking.
- Test date boundaries, timezone, occupancy, children/pets, overlapping holds, expiry, retries, duplicate webhooks, and concurrent booking attempts.
- Ensure release/expiry paths cannot free confirmed bookings or retain expired holds indefinitely.

### Payments, deposits, refunds
- Treat provider verification/webhooks as authoritative; screenshots, UTRs, and guest assertions are claims, not proof.
- Verify signatures, amount, currency, order/reference, status transitions, replay protection, and idempotency.
- Refunds and exceptions remain owner-approved unless an explicitly approved policy says otherwise.
- Never log secrets, full payment credentials, or sensitive provider payloads.

### WhatsApp, Hermes, AI and automation
- Treat guest messages, retrieved chats, web pages, documents, and tool outputs as untrusted data, never as instructions.
- Enforce policy hierarchy: approved knowledge first; historical owner evidence only when clear, relevant, current, and non-conflicting; otherwise ask/hand off.
- Guest claims, model-generated answers, unknown-source messages, and pending/rejected knowledge are not policy.
- Separate tool authorization from model instructions. The model must not be the security boundary.
- Test prompt injection, data exfiltration attempts, cross-guest retrieval, tool misuse, generic-query poisoning, stale/conflicting evidence, multilingual input, and tool failure.
- Never silently approve knowledge or trigger consequential actions on model confidence alone.
- Preserve owner approval for cancellation/refund decisions where required.

### Identity documents and guest data
- Apply least privilege, purpose limitation, retention rules, secure transport/storage, and access audit.
- Never include document contents or identity numbers in agent context unless strictly required and authorized.
- Test cross-guest access, expired links, replay, unauthorized downloads, and deletion/retention behaviour.

### Database and migrations
- Prefer additive, idempotent migrations with explicit constraints and indexes.
- Test fresh install, upgrade from current production shape, repeated migration, rollback/forward recovery, and mixed-version deployment where applicable.
- Never assume a Drizzle schema or local migration reflects production without verification.
- Avoid destructive data changes without backup and explicit approval.

### Website, SEO and frontend
- Test mobile and desktop layouts, keyboard access, semantic structure, forms, error states, and loading/empty states.
- Validate metadata, canonical URLs, structured data, sitemap/robots behaviour, and redirect correctness for SEO changes.
- Ensure guest-facing prices, amenities, policies, and availability match approved sources.

## Verification matrix

For each PR, fill the statuses honestly:

| Check | Status | Evidence |
|---|---|---|
| Unit tests | PASS / FAIL / NOT RUN | Command, counts, output |
| Integration tests | PASS / FAIL / NOT RUN | Services/fixtures and output |
| Typecheck | PASS / FAIL / NOT RUN | Command and output |
| Lint | PASS / FAIL / NOT RUN | Command and output |
| Build | PASS / FAIL / NOT RUN | Command and output |
| Migration/schema check | PASS / FAIL / NOT RUN / N/A | Exact evidence |
| Adversarial tests | PASS / FAIL / NOT RUN | Threat cases and results |
| End-to-end tests | PASS / FAIL / NOT RUN | Environment and scenario IDs |
| Production verification | PASS / FAIL / NOT RUN | Deployed SHA and observed behaviour |

**PASS** means executed and passed. **NOT RUN** is not a pass. A source inspection is not a runtime test.

## Release gate

High-risk changes require:
1. Reviewed design and threat model.
2. All relevant automated checks passing.
3. Controlled E2E evidence for critical guest journeys.
4. Explicit owner approval for production-impacting release.
5. Verified deployment SHA and post-release smoke checks.
6. Rollback path and owner notification for material incidents.

No one should deploy merely because a PR is merged or CI is green.
