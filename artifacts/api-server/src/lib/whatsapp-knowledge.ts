import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { appSettings, db } from "@workspace/db";

const KEY = "whatsapp_business_knowledge_v1";
export type KnowledgeStatus = "pending" | "approved" | "rejected";
export type KnowledgeEntry = {
  id: string;
  topic: string;
  fact: string;
  status: KnowledgeStatus;
  source: string;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  approvedBy?: string;
};
type Store = { entries: KnowledgeEntry[]; version: number };
const empty: Store = { entries: [], version: 1 };

const initialCandidates: KnowledgeEntry[] = [
  { id: "rk-pet-policy-v1", topic: "Pet policy", fact: "Only permitted domestic pets such as dogs, cats, rabbits and mice are allowed. Cows and livestock are not permitted.", status: "pending", source: "Owner correction in WhatsApp conversation reviewed 3 Dec 2026", createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" },
  { id: "rk-checkin-policy-v1", topic: "Early check-in and late checkout", fact: "Early check-in and late checkout can be facilitated subject to at least seven days' prior intimation. Without that notice, standard timings apply strictly. The host must still confirm the request.", status: "pending", source: "Owner correction in WhatsApp conversation reviewed 3 Dec 2026", createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" },
  { id: "rk-breakfast-policy-v1", topic: "Breakfast", fact: "Breakfast is not included in the accommodation tariff. It can be ordered from the in-house Cafe Soi and delivered to the villa on request.", status: "pending", source: "Owner correction in WhatsApp conversation reviewed 3 Dec 2026", createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" },
  { id: "rk-occupancy-policy-v1", topic: "Occupancy", fact: "Standard maximum occupancy is five guests. Larger groups require prior approval from the host.", status: "pending", source: "Existing property policy; owner approval required before publication", createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" },
];

async function readStore(): Promise<Store> {
  const [row] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, KEY));
  if (!row?.value) { const seeded = { version: 1, entries: initialCandidates }; await writeStore(seeded); return seeded; }
  try {
    const parsed = typeof row.value === "string" ? JSON.parse(row.value) : row.value;
    if (!parsed || !Array.isArray(parsed.entries)) return empty;
    return { version: 1, entries: parsed.entries.filter((e: any) =>
      e && typeof e.id === "string" && typeof e.topic === "string" &&
      typeof e.fact === "string" && ["pending", "approved", "rejected"].includes(e.status)
    ) };
  } catch { return empty; }
}

async function writeStore(store: Store): Promise<void> {
  const value = JSON.stringify(store);
  await db.insert(appSettings).values({ key: KEY, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
}

export async function listBusinessKnowledge(status?: KnowledgeStatus): Promise<KnowledgeEntry[]> {
  const store = await readStore();
  return store.entries.filter(e => !status || e.status === status).sort((a,b) => a.topic.localeCompare(b.topic));
}

export async function addKnowledgeCandidate(input: { topic: string; fact: string; source: string }): Promise<KnowledgeEntry> {
  const topic = input.topic.trim().slice(0, 100);
  const fact = input.fact.trim().slice(0, 2000);
  if (!topic || !fact) throw new Error("Topic and fact are required.");
  const store = await readStore();
  const existing = store.entries.find(e => e.status === "pending" && e.topic.toLowerCase() === topic.toLowerCase() && e.fact === fact);
  if (existing) return existing;
  const now = new Date().toISOString();
  const entry: KnowledgeEntry = {
    id: randomUUID(), topic, fact, status: "pending",
    source: input.source.trim().slice(0, 300), createdAt: now, updatedAt: now,
  };
  store.entries.push(entry);
  await writeStore(store);
  return entry;
}

export async function reviewKnowledgeCandidate(id: string, decision: "approve" | "reject", reviewer: string): Promise<KnowledgeEntry | null> {
  const store = await readStore();
  const entry = store.entries.find(e => e.id === id);
  if (!entry) return null;
  const now = new Date().toISOString();
  entry.status = decision === "approve" ? "approved" : "rejected";
  entry.updatedAt = now;
  if (decision === "approve") {
    entry.approvedAt = now;
    entry.approvedBy = reviewer.slice(0, 100);
  } else {
    delete entry.approvedAt;
    delete entry.approvedBy;
  }
  await writeStore(store);
  return entry;
}

export async function approvedKnowledgeText(): Promise<string> {
  const entries = await listBusinessKnowledge("approved");
  return entries.map(e => `[${e.topic}] ${e.fact}`).join("\n");
}
