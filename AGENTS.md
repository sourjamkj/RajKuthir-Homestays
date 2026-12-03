# Engineering operating standard

This repository operates under a production-minded, evidence-first engineering bar. These rules apply to every workstream: website, API, database, booking and payment flows, WhatsApp/Hermes, integrations, infrastructure, analytics, and operational tooling.

## Non-negotiable principles

1. **Understand before changing.** Trace the real execution path, data model, callers, side effects, deployment path, and existing tests before editing. Read the relevant implementation and adjacent code; do not patch from symptoms alone.
2. **Evidence over confidence.** Distinguish verified facts, hypotheses, assumptions, and unknowns. Never claim a command, test, deployment, migration, or runtime check succeeded unless it actually ran and its result was observed.
3. **Fail closed on guest, money, identity, and access boundaries.** When evidence is missing, ambiguous, stale, contradictory, unauthenticated, or malformed, do not guess. Preserve human approval gates for refunds, policy publication, payment disputes, and other consequential actions.
4. **Adversarial review is standard.** Review every material change as both its author and an attacker/operator trying to break it. Include abuse cases, malformed input, race conditions, retries, duplicate delivery, stale state, cross-tenant leakage, prompt injection, and partial failures where relevant.
5. **Small, reversible changes.** Prefer focused changes with explicit rollback paths. Do not mix unrelated refactors into incident fixes. Avoid destructive migrations and irreversible production actions without explicit approval.
6. **No silent policy invention.** Business policy must come from an approved source or clearly attributable, current, non-conflicting owner evidence. Pending/rejected drafts, guest claims, model output, and generic industry knowledge are not policy.
7. **Security and privacy by design.** Minimize data returned to clients and agents. Never expose credentials, tokens, guest phone numbers, identity documents, internal notes, payment secrets, or unrelated guest records. Enforce authorization server-side.
8. **Operational truth.** Separate code-level confidence from production verification. A merged commit is not proof of runtime correctness; a green unit suite is not proof of end-to-end behaviour.

## Required workflow for every non-trivial change

### 1. Establish context
- State the user-visible problem and expected behaviour.
- Identify affected services, files, APIs, schemas, integrations, jobs, and owners.
- Trace the data flow from entry point to persistence and external side effects.
- Check current production version/configuration only through authorized read-only means.
- Record assumptions and unknowns before relying on them.

### 2. Define acceptance criteria
- Specify normal, boundary, failure, retry, concurrency, security, and regression behaviour.
- Define what must never happen (for example: false booking confirmation, unverified payment acceptance, policy inferred from a guest message, cross-guest data exposure).
- Identify human approval gates and keep them intact.
- Define observable evidence needed to call the work complete.

### 3. Implement
- Follow established repository patterns and types.
- Validate inputs at trust boundaries; use parameterized queries and least privilege.
- Make operations idempotent where retries or webhook redelivery are possible.
- Handle timeouts, partial failures, duplicate events, and race conditions deliberately.
- Keep logs structured and useful while excluding secrets and unnecessary PII.
- Add tests alongside the change, not as a later promise.
- Update documentation, runbooks, and examples when behaviour or interfaces change.

### 4. Red-team review
Challenge the change with:
- unauthenticated and unauthorized callers;
- malicious, malformed, oversized, duplicated, replayed, and out-of-order input;
- prompt injection or untrusted content where AI/LLM components are involved;
- stale, contradictory, missing, and low-quality source data;
- cross-guest, cross-booking, and cross-environment isolation;
- concurrent requests, race conditions, retries, and partial service outages;
- secrets/PII leakage through API responses, logs, errors, prompts, and exports;
- misuse of admin, owner, caretaker, guest, and service identities;
- backward compatibility, migration drift, and rollback failure.

Record each material threat and the test or mitigation that addresses it. Do not claim “red-team passed” without executed evidence.

### 5. Verify
Run the narrowest relevant tests first, then the full affected package suite, typecheck, lint, build, migration checks, and integration/e2e tests where available. Record exact commands, environment, counts, and failures. If a test cannot run, mark it **NOT RUN** and explain why. Do not convert skipped checks into passes.

### 6. Review and release
- Review the complete diff, not only the edited lines.
- Check compatibility with current production schema, API consumers, provider versions, and configuration.
- Use a draft PR for material or risky work until evidence is complete.
- Require review for security, payments, booking state, policy, and data migrations.
- Never deploy, restart services, mutate production data, approve business policy, or change secrets without explicit authorization.
- After release, verify the exact deployed commit and observable runtime behaviour; prepare rollback instructions.

## Definition of done

A change is done only when:
- acceptance criteria are met;
- relevant automated tests exist and have actually run;
- typecheck/build and required integration checks are evidenced;
- adversarial cases are addressed or explicitly listed as residual risks;
- documentation and operational notes are updated;
- security/privacy and approval boundaries remain intact;
- PR reports exact results and limitations;
- deployment status is stated separately from code status.

## Required reporting format

Every substantial engineering update must include:
- **Changed:** exact files/behaviour changed.
- **Why:** root cause or engineering rationale.
- **Verification:** exact commands and observed results.
- **Red-team:** threats tested, outcomes, and untested threats.
- **Risk/limitations:** known gaps and follow-up.
- **Release state:** branch/commit/PR and whether production was touched.

Avoid vague statements such as “should work”, “fully tested”, “production-ready”, or “fixed” without supporting evidence.
