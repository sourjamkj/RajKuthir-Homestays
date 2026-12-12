# feat: drop a whole stack of IDs, sorted by guest and side

## Why

Uploading IDs one form at a time meant eight dropdowns for a four-guest stay. The owner drops
everything he has for a booking at once — two phone photos per guest, sometimes a single two-sided
e-Aadhaar PDF — so the console should take that stack and file it.

## What changed

### Sorting rules — `artifacts/api-server/src/lib/stack-sort.ts` (new, pure)

`sortStack(files, guests)` decides, per file:

- **Guest** — a slot in the filename (`guest_2`, `g2`) wins; otherwise a token match on the guest
  names already on the stay (`riya-front.jpg` → Riya); otherwise the guest who still needs that side.
- **Side** — `back` / `reverse` / `pichhe` → Back; a two-sided PDF for a guest with nothing filed yet
  becomes `Front and back (PDF)`; a passport is `Photo page`; otherwise the type's first side.
- **ID type** — aadhaar / passport / driving licence / voter / school / birth from the filename,
  defaulting to Aadhaar.
- **Label** — reuses `documentLabel()`, so a filed photo reads `Guest 2 · Aadhaar · Back – Arnab Sen`.

Anonymous photos still pair correctly: with two guests and four `IMG_*.jpg`, the first front goes to
Guest 1, the second to Guest 2, and the two backs fill the guests that are still missing one.

### API

- `POST /api/admin/guest-stays/:bookingId/documents/stack` (`requireAdmin`, multipart)
  - up to 24 files (`MAX_FILES_PER_SUBMIT`), 15MB each, PDF/JPG/PNG only
  - sorts with `sortStack` against the guests already on the stay, or the booked guest count when
    nothing is filed yet
  - stores every file `verified` (`source: admin_stack`), links the slot row, and answers
    `{ uploaded, assignments: [{ filename, slot, side, guestName, documentType }] }`
  - one Telegram line to the owner summarising how many files went to how many guests
- `adminUploadStack()` beside the existing single `adminUploadDocument()`; the single-file route is
  untouched.

### Console — `AdminGuests.tsx`

The "Upload ID" row now takes **multiple files** and one button:
"Upload 6 files and auto-sort". It lists the chosen files (name + KB), then, after upload, prints
exactly where each one landed (`Guest 1 · Aadhaar · Front – Riya Sen — riya-front.jpg`). The helper
text says what the sorting uses and that the list should be checked.

## Tests

- `stack-sort.test.ts` — 9 tests: named files, anonymous pairing, two-sided PDF, `guest_2` override,
  passport, empty guest list, more files than guests, child age, driving licence.
- `admin-manual-upload.test.ts` — still pins the button outside the documents panel; now also checks
  `multiple`, the stack endpoint and the printed assignments.
- `pnpm run typecheck` ✓ · api-server **813** tests ✓ · raj-kuthir **19** tests ✓

## Not changed

Refundable ₹2,500 deposit, Wi-Fi withholding, template gating, the single-file upload. No secrets,
phone numbers or guest data added. Management-pack builder still fails closed unless every live file
is verified — stack uploads are verified, so they count.
