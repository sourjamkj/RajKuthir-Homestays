## Problem and expected behaviour
<!-- Describe the user-visible problem and acceptance criteria. -->

## Root cause and design
<!-- Trace the execution path and explain why this change is correct. Include relevant data/API/schema boundaries. -->

## Risk classification
- [ ] Low
- [ ] Medium
- [ ] High

## Changes
<!-- List exact behaviour and files changed. -->

## Verification evidence

| Check | Status (PASS / FAIL / NOT RUN / N/A) | Exact command / evidence |
|---|---|---|
| Unit tests | NOT RUN | |
| Integration tests | NOT RUN | |
| Typecheck | NOT RUN | |
| Lint | NOT RUN | |
| Build | NOT RUN | |
| Migration/schema checks | NOT RUN | |
| Adversarial/security tests | NOT RUN | |
| End-to-end tests | NOT RUN | |
| Production verification | NOT RUN | |

Do not mark a check PASS unless it was executed and the result was observed.

## Red-team review
- [ ] Unauthorized access and privilege escalation
- [ ] Malformed, oversized, duplicate, replayed, and out-of-order input
- [ ] Race conditions, retries, and partial failures
- [ ] Cross-guest / cross-booking / cross-environment isolation
- [ ] PII, secrets, and internal data exposure
- [ ] Prompt injection / untrusted content (if AI is involved)
- [ ] Stale, conflicting, missing, and ambiguous source data
- [ ] Backward compatibility and migration drift

**Threats tested and results:**

**Threats not tested / residual risk:**

## Data, privacy and operations
- [ ] No secrets or unnecessary PII added to logs/responses/prompts
- [ ] Authorization enforced server-side
- [ ] Idempotency and concurrency considered
- [ ] Documentation/runbooks updated
- [ ] Rollback/recovery path documented
- [ ] Human approval gates preserved

## Release state
- Deployment required? Yes / No
- Production touched? Yes / No
- Explicit approval obtained? Yes / No / N/A
- Deployed commit SHA (if applicable):
- Post-deploy evidence (if applicable):

## Known limitations and follow-up
<!-- Be explicit. Do not hide unverified work. -->
