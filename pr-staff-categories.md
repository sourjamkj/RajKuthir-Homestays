## Separate Caretaker and Management Categories in WhatsApp CRM

### Why
Currently, all staff (caretaker and management) are grouped under a single "staff" category in the WhatsApp CRM. This makes it difficult to distinguish between caretaker messages and management messages in the CRM UI and filters.

### What
- Split the "staff" category into two distinct categories: "caretaker" and "management"
- Updated `ScrapeCrmInput` to accept separate `caretakerPhones` and `managementPhones` arrays
- Updated categorization logic to classify phone numbers as "caretaker" or "management" based on their role
- Added distinct labels: "Caretaker" and "Management"
- Updated sync function to pass separate phone arrays from `staffContacts()`
- Updated tests to expect new categories

### Changes
- `guest-crm-rules.ts`: New categories "caretaker" and "management", separate phone sets, updated classification logic
- `guest-crm-sync.ts`: Pass separate `caretakerPhones` and `managementPhones` from `staffContacts()`
- `guest-crm-rules.test.ts`: Updated tests to expect "caretaker" category

### Checks
- `pnpm run typecheck`: ✅ pass
- `pnpm test`: ✅ 802 tests pass

### Before Merge
Set WhatsApp mode to "api" in admin settings to enable API sends.