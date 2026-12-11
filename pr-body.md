# Fix: WhatsApp verification template sends failing with Meta #131008

## Problem
Live logs show three failed `POST /api/admin/whatsapp/send-template` calls today (11:04, 11:38x2) Meta `400` code **131008** ("Required parameter is missing").

Root cause: the `/admin/whatsapp` composer preselects the ID-verification template, which requires an "Upload ID" URL button. The server tries to build that button's token by looking up the guest's booking:

```sql
WHERE b.guest_phone = $1
```

But bookings store the phone **as typed** (`+91...`, `0...`, bare 10 digits). The exact equality misses `+919876543210` vs `919876543210` no token no button 131008.

This happened **after** #221 was deployed (11:34Z), proving #221's exact-match fix doesn't cover formatted numbers.

## Fix
- Match on the **last 10 digits** (same pattern `handoff-repo.ts:170` already uses):
  ```sql
  right(regexp_replace(COALESCE(b.guest_phone, ''), '\D', '', 'g'), 10) = right($1, 10)
  ```
- If no confirmed booking matches, return `422` with a clear message:
  "No confirmed booking matches this number, so the ID verification link could not be created. Open Guests Send verification for this booking, or link the guest's booking to this chat first."

## Testing
- `pnpm run typecheck` passes (all 4 workspaces)
- `cd artifacts/api-server && pnpm test` 804 pass
- New test `wa-inbox-verification-button.test.ts` (source assertions) verifies the SQL pattern and the `422` guard.

## Related
- HANDOVER.md updated with #131008 entry, Anthropic credit warning, repo-location note.