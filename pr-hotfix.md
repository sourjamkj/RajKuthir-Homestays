## P1 Hotfix: Verification Token Generation + Manual Mode Approval Guard

### Root Cause (from Railway logs)
1. **Missing verification token**: `/api/admin/whatsapp/send-template` was called for `rk_verification_reminder` without `urlButtonParam` → Meta returned `#131008` "Required parameter is missing"
2. **Silent fake-send in manual mode**: `POST /api/notifications/:id/approve` returned `200` + `"Message sent."` but WhatsApp mode was `"manual"`, so `drainOutbox()` never ran → message stuck at `"Queued — sending shortly"`

### Fixes

**Fix 1: Auto-generate verification token in `/api/admin/whatsapp/send-template`**
- When template is `rk_verification_reminder` (or resolved via `verificationTemplateName()`) and no `urlButtonParam` provided
- Look up confirmed booking by phone number
- Call `createOrRefreshOnboarding(bookingId)` to get fresh token
- Use token as `urlButtonParam` for the "Upload ID" button

**Fix 2: Reject approval in manual mode**
- `POST /api/notifications/:id/approve` now checks `whatsappMode()`
- Returns `409 Conflict` with code `WHATSAPP_MANUAL_MODE` when mode is `"manual"`
- Error message tells owner to send from their own WhatsApp and mark sent

### Testing
- Typecheck: ✅ pass
- Tests: 802 pass (28 new tests added for verification template preview)

### Deployment
After merge, the next Railway deploy will:
1. Auto-generate verification tokens for `rk_verification_reminder` / `rk_verification_reminder_deposit` templates
2. Block approval in manual mode with clear error message
3. Allow verification to be retriggered via API from AdminGuests