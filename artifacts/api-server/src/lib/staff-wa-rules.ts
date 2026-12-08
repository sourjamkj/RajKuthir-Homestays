/** Which WhatsApp numbers belong to staff (caretaker, Sobuj Potro management). Pure; staff-wa.ts supplies the numbers. */
export type StaffRole = "caretaker" | "management";
export type StaffContact = { role: StaffRole; phone: string };

const tail = (p: string): string => p.replace(/\D/g, "").slice(-10);

export function staffRoleOf(phone: string, contacts: StaffContact[]): StaffRole | null {
  const t = tail(phone);
  return t.length === 10 ? (contacts.find((c) => tail(c.phone) === t)?.role ?? null) : null;
}

/** What the staff inbox shows for a template send: the filled-in values, one per line. */
export function staffSendText(templateName: string, params: string[], note?: string): string {
  return [note, ...params].filter(Boolean).join("\n") || `[template ${templateName}]`;
}
