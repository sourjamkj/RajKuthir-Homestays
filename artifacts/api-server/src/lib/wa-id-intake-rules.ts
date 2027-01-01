/**
 * Pure rules for an ID a guest sends in the WhatsApp chat (photo or PDF).
 * The file is filed to the guest's stay and checked like an upload; Hermes is
 * told only that it was received, never what is on it. No DB, network or logger.
 */

export type ChatIdOutcome = "filed" | "duplicate" | "complete" | "unmatched" | "failed" | "unclear" | "waiting";

/** Mime types the stay's ID store takes, from what WhatsApp reports; null for anything else. */
export function idMime(mime: string | null | undefined): "image/jpeg" | "image/png" | "application/pdf" | null {
  const m = (mime ?? "").split(";")[0]!.trim().toLowerCase();
  if (m === "image/jpeg" || m === "image/jpg") return "image/jpeg";
  if (m === "image/png") return "image/png";
  if (m === "application/pdf") return "application/pdf";
  return null;
}

/** A file name for the stored copy: the guest's own name for a PDF when it is plain, else a neutral one. */
export function chatIdFilename(mime: "image/jpeg" | "image/png" | "application/pdf", sent: string | null | undefined, waId: string): string {
  const ext = mime === "application/pdf" ? "pdf" : mime === "image/png" ? "png" : "jpg";
  const plain = (sent ?? "").trim().replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 80);
  if (plain && plain.toLowerCase().endsWith("." + ext)) return plain;
  return `whatsapp-id-${waId.replace(/[^A-Za-z0-9]/g, "").slice(-8)}.${ext}`;
}

/** The note Hermes gets in place of the file. Never the contents; never a hand-off; never "send it again". */
export function chatIdNote(outcome: ChatIdOutcome): string {
  switch (outcome) {
    // Only reached if Meta redelivers an image that is still waiting for the reader.
    case "waiting":
      return "[Image note: the guest's image is received and will be read shortly. Thank them. Do not ask them to send it again and do not hand off.]";
    case "filed":
      return "[Image note: do not ask for the security deposit; it opens only after every ID has passed. The guest sent an ID document in the chat. It has been filed to their stay and is being checked under the West Bengal Government guidelines. Thank the guest and say the ID is received; if anything else is needed they will get a message with a link. Do not discuss what is on it, do not ask them to upload it again, and do not hand off.]";
    case "duplicate":
      return "[Image note: the guest sent an ID document that is already on their stay. Thank them and say it is already received. Do not discuss what is on it and do not hand off.]";
    case "complete":
      return "[Image note: the guest sent an ID document, but every ID for their stay is already verified. Thank them and say their IDs are already done. Do not discuss what is on it and do not hand off.]";
    case "unmatched":
      return "[Image note: the guest sent an ID document in the chat, but no booking was found for this number yet. Thank them, say it is received, and ask for their booking reference or the name the booking is under so it can be matched. Do not discuss what is on it and do not hand off.]";
    case "failed":
      return "[Image note: the guest sent an ID document in the chat. It is received and the host will file it. Thank them and say it is received. Do not discuss what is on it, do not ask them to upload it again, and do not hand off.]";
    // The one case where the guest is asked to send again (owner's rule, 14 Dec 2026): nothing on the
    // file says whose it is, so it is neither filed nor rejected.
    case "unclear":
      return "[Image note: the guest sent one side of an ID in the chat, and it could not be matched to a guest on the booking (no name on that side). It has not been filed and it is not rejected. Thank them, and politely ask them to send the front and the back of that ID together, one right after the other, or as one photo or PDF showing both sides, so it can be matched to the right guest. Do not discuss what is on it and do not hand off.]";
  }
}

/** The note once the check has already answered: what Hermes tells the guest in this very reply. */
export function checkedIdNote(turnedDown: number, owed: string[], verified: boolean): string {
  const end = " Do not discuss what is on the document, do not hand off, and do not ask for the security deposit.]";
  if (turnedDown) return "[Image note: the ID was checked just now and not accepted. A message with the reason and an upload button has already been sent. In one short line ask them to send it again as that message says; do not repeat the reason." + end;
  if (verified) return "[Image note: the ID was checked just now and every ID for the stay is accepted. Thank them and say their IDs are done." + end;
  return `[Image note: the ID was checked just now and accepted. Thank them and say what is still needed: ${owed.join("; ") || "the remaining IDs"}. A photo showing both sides is fine.` + end;
}

/**
 * The guest place a nameless side belongs to: the only place filed from this chat in the last few
 * minutes with the same ID type that has the other side but not this one. Null when none or more
 * than one fits, so the file is held, not guessed.
 */
export function pairSlot(
  lone: { idType: string; side: string },
  recent: ReadonlyArray<{ slot: number; idType: string }>,
  sidesBySlot: ReadonlyMap<number, ReadonlySet<string>>,
): number | null {
  const fits = new Set(
    recent
      .filter((filed) => {
        const sides = sidesBySlot.get(filed.slot);
        return filed.idType === lone.idType && sides && sides.size > 0 && !sides.has(lone.side);
      })
      .map((filed) => filed.slot),
  );
  return fits.size === 1 ? [...fits][0]! : null;
}

/** The owner's card for an ID the site could not file by itself. Null when nothing needs the owner. */
export function chatIdCard(outcome: ChatIdOutcome, reason: string | null): { title: string; body: string } | null {
  if (outcome === "unmatched") {
    return { title: "ID sent on WhatsApp, no booking found", body: "A guest sent an ID in the WhatsApp chat, but their number matches no current or upcoming stay. It is on your Needs you list: link the chat to the booking, then upload the ID from the console." };
  }
  if (outcome === "failed") {
    return { title: "ID sent on WhatsApp could not be filed", body: `A guest sent an ID in the WhatsApp chat and it matched their stay, but it could not be filed${reason ? `: ${reason}` : ""}. It is on your Needs you list.` };
  }
  if (outcome === "waiting") {
    return { title: "A guest photo is waiting to be read", body: "The daily photo-reading limit is used up, so a photo in the WhatsApp chat has not been read or filed yet. It is tried again every 15 minutes for 3 days. If it is an ID and check-in is near, upload it from the console." };
  }
  return null;
}
