import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from "pdf-lib";

import { pdfSafe } from "./invoice-pdf.ts";
import { BUSINESS } from "./invoice-rules.ts";
import { DEFAULT_CARETAKER_WHATSAPP } from "./owner-settings-rules.ts";
import { HOUSE_RULES, NOTICES } from "./stay-pack-rules.ts";

/**
 * The house rules PDF, drawn from HOUSE_RULES and NOTICES so it can never fall
 * behind the stay page again (the old poster PDF missed the heater, 16A and
 * caretaker-hours rules). `pnpm house-rules-pdf` writes it to
 * assets/house-rules.pdf and the website's raj-kuthir-house-rules.pdf; a test
 * fails when the committed file no longer matches.
 */
const GREEN = rgb(0x2d / 255, 0x66 / 255, 0x58 / 255);
const INK = rgb(0.13, 0.15, 0.14);
const MUTED = rgb(0.42, 0.45, 0.43);
const TERRACOTTA = rgb(0xb8 / 255, 0x34 / 255, 0x1c / 255);
const PAPER = rgb(0.97, 0.95, 0.91);
const W = 595.28;
const H = 841.89;
const M = 40;

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of pdfSafe(text).split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (line && font.widthOfTextAtSize(next, size) > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

function centre(page: PDFPage, text: string, y: number, size: number, font: PDFFont, color = INK) {
  const safe = pdfSafe(text);
  page.drawText(safe, { x: (W - font.widthOfTextAtSize(safe, size)) / 2, y, size, font, color });
}

export async function renderHouseRulesPdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  // Fixed metadata, so the same rules always give the same bytes (the drift test compares them).
  const fixed = new Date("2026-12-22T00:00:00Z");
  pdf.setTitle("House rules · Raj Kuthir Homestays");
  pdf.setCreator(BUSINESS.website);
  pdf.setProducer(BUSINESS.website);
  pdf.setCreationDate(fixed);
  pdf.setModificationDate(fixed);
  const page = pdf.addPage([W, H]);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  page.drawRectangle({ x: 0, y: H - 92, width: W, height: 92, color: GREEN });
  centre(page, "RAJ KUTHIR HOMESTAYS · SOBUJ POTRO", H - 34, 10, bold, PAPER);
  centre(page, "House rules & guest guidelines", H - 60, 20, bold, rgb(1, 1, 1));
  centre(page, "Smoke, celebrate and bring your pets. In return, please treat our home with care.", H - 80, 9, regular, PAPER);

  // Two columns, filled row by row so each pair of rules lines up.
  const gap = 18;
  const colW = (W - 2 * M - gap) / 2;
  let y = H - 112;
  for (let i = 0; i < HOUSE_RULES.length; i += 2) {
    let rowBottom = y;
    for (const [col, rule] of [HOUSE_RULES[i], HOUSE_RULES[i + 1]].entries()) {
      if (!rule) continue;
      const x = M + col * (colW + gap);
      let ly = y;
      page.drawText(pdfSafe(rule.title), { x, y: ly, size: 9.5, font: bold, color: GREEN });
      ly -= 11.5;
      for (const line of wrap(rule.text, regular, 8, colW)) {
        page.drawText(line, { x, y: ly, size: 8, font: regular, color: INK });
        ly -= 10;
      }
      if (rule.charge) {
        for (const line of wrap(rule.charge, bold, 8, colW)) {
          page.drawText(line, { x, y: ly, size: 8, font: bold, color: TERRACOTTA });
          ly -= 10;
        }
      }
      rowBottom = Math.min(rowBottom, ly);
    }
    y = rowBottom - 8;
  }

  page.drawRectangle({ x: M, y: y - 4, width: W - 2 * M, height: 0.6, color: MUTED });
  y -= 18;
  page.drawText("Please note", { x: M, y, size: 10, font: bold, color: TERRACOTTA });
  y -= 13;
  for (const notice of NOTICES) {
    for (const [n, line] of wrap(notice, regular, 8.5, W - 2 * M - 10).entries()) {
      page.drawText(n === 0 ? `• ${line}` : `  ${line}`, { x: M, y, size: 8.5, font: regular, color: INK });
      y -= 11;
    }
    y -= 2;
  }

  // Footer: deposit, then who to reach and where to find us.
  const box = 74;
  page.drawRectangle({ x: 0, y: 0, width: W, height: box, color: PAPER });
  centre(page, "Refundable security deposit · ₹2,500", box - 20, 10, bold, GREEN);
  centre(page, "Paid online before check-in, returned after check-out and the amenities check, less any damage charges above.", box - 33, 8, regular, MUTED);
  centre(page, `Host ${BUSINESS.phone}  ·  WhatsApp bookings ${BUSINESS.whatsapp}  ·  Caretaker ${DEFAULT_CARETAKER_WHATSAPP}`, box - 49, 8.5, bold, INK);
  centre(page, `${BUSINESS.website}  ·  Instagram ${BUSINESS.instagram}  ·  By staying with us, you agree to these rules.`, box - 62, 8, regular, MUTED);
  return pdf.save({ useObjectStreams: false });
}
