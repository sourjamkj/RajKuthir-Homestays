import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";
import { isStale, pickNudges, reviewByFrom } from "./wa-knowledge-rules";
import { ensureWaInboundTables } from "./wa-webhook";
import { ensureIgTables } from "./ig-repo";
import type { Gap } from "./wa-knowledge-gaps-rules";
import { buildProposals, mergeMinedCandidates, pairOwnerAnswers, type MineRow } from "./wa-knowledge-mine-rules";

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
  /** Missing means manual. Mined entries are only ever proposed as pending. */
  /** Hermes stops seeing an approved fact after this date until the owner reconfirms it. */
  reviewBy?: string;
  /** Last time the owner was prompted about this entry on Telegram. */
  nudgedAt?: string;
  nudgeCount?: number;
  kind?: "manual" | "mined";
  evidenceCount?: number;
  minedKey?: string;
  /** Where a proposed answer came from. Unset on an entry with an empty fact: the owner still has to answer it. */
  answerFrom?: string;
  /** "guest" facts feed Hermes guest replies; "owner_strategy" facts come from owner Reels and are reviewed separately, never leaked to guests. Defaults to "guest". */
  scope?: "guest" | "owner_strategy";
};
type Store = { entries: KnowledgeEntry[]; version: number };
const empty: Store = { entries: [], version: 1 };

const initialCandidates: KnowledgeEntry[] = [
  { id: "rk-pet-policy-v1", topic: "Pet policy", fact: "Only permitted domestic pets such as dogs, cats, rabbits and mice are allowed. Cows and livestock are not permitted.", status: "pending", source: "Owner correction in WhatsApp conversation reviewed 3 Dec 2026", createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" },
  { id: "rk-checkin-policy-v1", topic: "Early check-in and late checkout", fact: "Early check-in and late checkout can be facilitated subject to at least seven days' prior intimation. Without that notice, standard timings apply strictly. The host must still confirm the request.", status: "pending", source: "Owner correction in WhatsApp conversation reviewed 3 Dec 2026", createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" },
  { id: "rk-breakfast-policy-v1", topic: "Breakfast", fact: "Breakfast is not included in the accommodation tariff. It can be ordered from the in-house Cafe Soi and delivered to the villa on request.", status: "pending", source: "Owner correction in WhatsApp conversation reviewed 3 Dec 2026", createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" },
  { id: "rk-occupancy-policy-v1", topic: "Occupancy", fact: "Any number of guests can stay. The nightly price covers up to five; each guest above five is charged extra per night, included in the quote.", status: "pending", source: "Existing property policy; owner approval required before publication", createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" },
];

function parseStore(value: unknown): Store {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    if (!parsed || !Array.isArray((parsed as Store).entries)) return empty;
    return {
      version: Number.isInteger((parsed as Store).version) ? (parsed as Store).version : 1,
      entries: (parsed as Store).entries.filter((e: any) =>
        e && typeof e.id === "string" && typeof e.topic === "string" &&
        typeof e.fact === "string" && ["pending", "approved", "rejected"].includes(e.status)
      ),
    };
  } catch {
    return empty;
  }
}

async function readStore(): Promise<Store> {
  const { rows } = await pool.query<{ value: string | null }>(
    "SELECT value FROM app_settings WHERE key = $1",
    [KEY],
  );
  if (rows[0]?.value) return parseStore(rows[0].value);
  return mutateStore((store) => store);
}

/**
 * Serialize every knowledge write across API instances. The transaction-scoped
 * advisory lock also covers the first-write/seed case where no row exists yet;
 * SELECT FOR UPDATE alone would not protect that absent-row race.
 */
async function mutateStore<T>(mutate: (store: Store) => T | Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [KEY]);
    const { rows } = await client.query<{ value: string | null }>(
      "SELECT value FROM app_settings WHERE key = $1 FOR UPDATE",
      [KEY],
    );
    const store = rows[0]?.value
      ? parseStore(rows[0].value)
      : { version: 1, entries: initialCandidates };
    const result = await mutate(store);
    await client.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [KEY, JSON.stringify(store)],
    );
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function listBusinessKnowledge(status?: KnowledgeStatus, scope?: "guest" | "owner_strategy"): Promise<KnowledgeEntry[]> {
  const store = await readStore();
  return store.entries.filter(e => !status || e.status === status).filter(e => !scope || e.scope === scope).sort((a, b) => a.topic.localeCompare(b.topic));
}

export async function addKnowledgeCandidate(input: { topic: string; fact: string; source: string; scope?: "guest" | "owner_strategy" }): Promise<KnowledgeEntry> {
  const topic = input.topic.trim().slice(0, 100);
  const fact = input.fact.trim().slice(0, 2000);
  if (!topic || !fact) throw new Error("Topic and fact are required.");
  const scope = input.scope === "owner_strategy" ? "owner_strategy" : "guest";
  return mutateStore((store) => {
    const existing = store.entries.find(e => e.status === "pending" && e.topic.toLowerCase() === topic.toLowerCase() && e.fact === fact && e.scope === scope);
    if (existing) return existing;
    const now = new Date().toISOString();
    const entry: KnowledgeEntry = {
      id: randomUUID(), topic, fact, status: "pending", scope,
      source: input.source.trim().slice(0, 300), createdAt: now, updatedAt: now,
    };
    store.entries.push(entry);
    return entry;
  });
}

export async function reviewKnowledgeCandidate(id: string, decision: "approve" | "reject" | "reconfirm" | "retire", reviewer: string, answer?: string): Promise<KnowledgeEntry | null> {
  return mutateStore((store) => {
    const entry = store.entries.find(e => e.id === id);
    if (!entry) return null;
    const now = new Date().toISOString();
    if (decision === "retire") {
      if (entry.status === "approved") { entry.status = "rejected"; entry.updatedAt = now; delete entry.approvedAt; delete entry.approvedBy; delete entry.reviewBy; }
      return entry;
    }
    if (decision === "reconfirm") {
      if (entry.status === "approved") { entry.reviewBy = reviewByFrom(now); entry.updatedAt = now; delete entry.nudgedAt; delete entry.nudgeCount; }
      return entry;
    }
    if (entry.status !== "pending") return entry;
    if (decision === "approve") {
      if (answer) { entry.fact = answer.slice(0, 2000); entry.source = "Owner's own answer."; delete entry.answerFrom; }
      if (!entry.fact) return entry; // nothing to approve until the owner answers it
    }
    entry.status = decision === "approve" ? "approved" : "rejected";
    entry.updatedAt = now;
    if (decision === "approve") {
      entry.approvedAt = now;
      entry.approvedBy = reviewer.slice(0, 100);
      entry.reviewBy = reviewByFrom(now);
      delete entry.nudgedAt; delete entry.nudgeCount;
      // One current fact per topic: a newer approval retires the older one so Hermes never sees two answers.
      for (const other of store.entries) {
        if (other !== entry && other.status === "approved" && other.topic.toLowerCase() === entry.topic.toLowerCase()) {
          other.status = "rejected"; other.updatedAt = now; delete other.approvedAt; delete other.approvedBy; delete other.reviewBy;
        }
      }
    } else {
      delete entry.approvedAt;
      delete entry.approvedBy;
    }
    return entry;
  });
}

export async function approvedKnowledgeText(): Promise<string> {
  const now = new Date();
  const entries = (await listBusinessKnowledge("approved")).filter(
    e => !isStale(e, now) && (e.scope ?? "guest") === "guest",
  );
  return entries.map(e => `[${e.topic}] ${e.fact}`).join("\n");
}

/** Every WhatsApp and Instagram message of the last year, ordered by guest, then time. */
export async function chatRows(): Promise<MineRow[]> {
  await ensureWaInboundTables();
  await ensureIgTables();
  // shortcut: 1-year/20k-row window per channel, add a watermark when volume outgrows it
  const wa = await pool.query<{ phone: string; direction: string; source: string | null; body_text: string; created_at: Date }>(
    `SELECT phone, direction, payload->>'source' AS source, body_text, created_at FROM wa_inbound_messages
     WHERE created_at > now() - interval '365 days' AND body_text IS NOT NULL ORDER BY phone, created_at LIMIT 20000`,
  );
  // An Instagram echo is the owner's unless Hermes sent it (or it may have, see ig-repo sent_by).
  const ig = await pool.query<{ phone: string; direction: string; source: string | null; body_text: string; created_at: Date }>(
    `SELECT 'ig:' || igsid AS phone, CASE WHEN direction = 'in' THEN 'inbound' ELSE 'outbound' END AS direction,
            CASE WHEN direction = 'in' THEN NULL WHEN sent_by IS NULL OR sent_by = 'owner' THEN 'owner_inbox' ELSE 'hermes' END AS source,
            body_text, created_at FROM ig_messages
     WHERE created_at > now() - interval '365 days' AND body_text IS NOT NULL ORDER BY igsid, created_at LIMIT 20000`,
  );
  const rows = [...wa.rows, ...ig.rows];
  return rows.map((r) => ({ phone: r.phone, direction: r.direction, source: r.source, body: r.body_text, at: r.created_at }));
}

/** Proposes PENDING candidates from owner replies on WhatsApp and Instagram. Never approves; raw guest text stays in memory. */
export async function mineKnowledgeCandidates() {
  const rows = await chatRows();
  const pairs = pairOwnerAnswers(rows);
  const proposals = buildProposals(pairs);
  const result = await mutateStore((store) => mergeMinedCandidates(store.entries, proposals, new Date().toISOString(), randomUUID));
  return { scanned: rows.length, pairs: pairs.length, ...result };
}

/** Lists questions Hermes couldn't answer as PENDING, once per question. Never approves. */
export async function addKnowledgeGaps(gaps: Gap[]): Promise<number> {
  return mutateStore((store) => {
    let added = 0;
    for (const g of gaps) {
      if (store.entries.some((e) => e.minedKey === g.key)) continue;
      const now = new Date().toISOString();
      store.entries.push({
        id: randomUUID(), topic: g.topic, fact: g.fact, status: "pending", createdAt: now, updatedAt: now,
        kind: "mined", evidenceCount: 0, minedKey: g.key, ...(g.answerFrom ? { answerFrom: g.answerFrom } : {}),
        source: `Hermes couldn't answer this on ${g.at.toISOString().slice(0, 10)}. ${g.answerFrom ? `Proposed answer from ${g.answerFrom}.` : "Needs your answer."}`,
      });
      added++;
    }
    return added;
  });
}

export async function knowledgeToNudge(): Promise<KnowledgeEntry[]> {
  return pickNudges((await readStore()).entries, new Date());
}

export async function markNudged(id: string): Promise<void> {
  // shortcut: two API instances could both prompt once in the same minute, at most a duplicate message
  await mutateStore((store) => {
    const e = store.entries.find((x) => x.id === id);
    if (!e) return;
    const fresh = !e.nudgedAt || Date.now() - Date.parse(e.nudgedAt) >= 7 * 86_400_000;
    e.nudgeCount = fresh ? 1 : (e.nudgeCount ?? 0) + 1;
    e.nudgedAt = new Date().toISOString();
  });
}
