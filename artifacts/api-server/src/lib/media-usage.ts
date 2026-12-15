import { pool } from "@workspace/db";
import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { budgetState, DEFAULT_MONTHLY_MAX, monthKey } from "./media-read-rules";

/** Counts screenshot reads per month so the reader pauses itself at the budget ceiling and the owner is told. */
let migrated = false;

/** True when this read may go ahead. A database problem pauses the reader (fail closed). */
export async function takeMediaBudget(now = new Date()): Promise<boolean> {
  const max = Number(process.env["MEDIA_READER_MONTHLY_MAX"]) || DEFAULT_MONTHLY_MAX;
  const month = monthKey(now);
  try {
    if (!migrated) {
      // Two reads at once can both try to create the table; the loser's "duplicate" error means it now exists.
      await pool
        .query("CREATE TABLE IF NOT EXISTS media_read_usage (month text PRIMARY KEY, reads integer NOT NULL DEFAULT 0)")
        .catch((e: { code?: string }) => {
          if (e?.code !== "23505" && e?.code !== "42P07") throw e;
        });
      migrated = true;
    }
    const { rows } = await pool.query<{ reads: number }>(
      "INSERT INTO media_read_usage (month, reads) VALUES ($1, 1) ON CONFLICT (month) DO UPDATE SET reads = media_read_usage.reads + 1 RETURNING reads",
      [month],
    );
    const state = budgetState(rows[0]?.reads ?? max + 1, max);
    if (state !== "ok") {
      const paused = state === "paused";
      void notifyOwner({
        event: "guest_wants_host",
        title: paused ? "Image reading paused" : "Image reading at 80% of the month's limit",
        body: paused ? `Hermes has used all ${max} image reads allowed this month, so it stopped reading images. Guests are told a person will look. It restarts next month, or raise MEDIA_READER_MONTHLY_MAX.` : `${rows[0]?.reads} of ${max} image reads used this month.`,
        href: "/admin/whatsapp",
        dedupeKey: `media-budget:${month}:${state}`,
      }).catch(() => undefined);
    }
    return state !== "paused";
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Image read budget check failed; reader paused");
    return false;
  }
}
