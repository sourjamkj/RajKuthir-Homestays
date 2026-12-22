// Rewrites the house rules PDF from stay-pack-rules.ts: run after changing HOUSE_RULES or NOTICES.
import { writeFileSync } from "node:fs";
import { renderHouseRulesPdf } from "../src/lib/house-rules-pdf.ts";

const bytes = await renderHouseRulesPdf();
for (const file of ["assets/house-rules.pdf", "../raj-kuthir/public/raj-kuthir-house-rules.pdf"]) writeFileSync(new URL(`../${file}`, import.meta.url), bytes);
console.log(`house rules PDF written (${bytes.length} bytes)`);
