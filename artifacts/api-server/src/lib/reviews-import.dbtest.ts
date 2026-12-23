import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

// Needs a real Postgres (CI starts one). Google is faked: no request leaves the machine.
const url = process.env["TEST_DATABASE_URL"];

if (!url) {
  test("Google review import (database)", { skip: "TEST_DATABASE_URL not set" }, () => {});
} else {
  process.env["DATABASE_URL"] = url;
  process.env["MAIL_ENCRYPTION_KEY"] = randomBytes(32).toString("base64");
  const { pool } = await import("@workspace/db");
  const { REVIEWS_MIGRATION_SQL } = await import("./reviews-migrate");
  const { completeGbpConnect } = await import("./gbp-connect");
  const { pollReviews, approveReply } = await import("./reviews-service");
  const { getReviewSource } = await import("./review-source");

  await pool.query(REVIEWS_MIGRATION_SQL);
  await pool.query("CREATE TABLE IF NOT EXISTS app_settings (key text PRIMARY KEY, value text, updated_at timestamptz NOT NULL DEFAULT now())");
  await pool.query("CREATE TABLE IF NOT EXISTS bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid())");
  for (const column of ["guest_name text", "check_out date", "pets integer", "status text"]) {
    await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS ${column}`);
  }
  await pool.query("DELETE FROM google_reviews");
  await pool.query("DELETE FROM bookings WHERE guest_name = 'Answered Guest'");
  await pool.query("DELETE FROM app_settings WHERE key = 'gbp.connection'");
  const realFetch = globalThis.fetch;
  after(async () => {
    globalThis.fetch = realFetch;
    await pool.end();
  });

  const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString();
  type Fake = { reviewId: string; reviewer: { displayName: string }; starRating: string; comment: string; createTime: string; reviewReply?: { comment: string } };
  const onGoogle: Fake[] = [
    { reviewId: "g1", reviewer: { displayName: "Answered Guest" }, starRating: "FIVE", comment: "Lovely", createTime: day(40), reviewReply: { comment: "Thank you" } },
    { reviewId: "g2", reviewer: { displayName: "Pasted Guest" }, starRating: "FOUR", comment: "The full text from Google", createTime: day(30) },
  ];
  const replies: string[] = [];
  let tokenDead = false;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const at = String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (at.startsWith("https://oauth2.googleapis.com/token")) {
      return tokenDead ? json({ error: "invalid_grant" }, 400) : json({ access_token: "a", refresh_token: "super-secret-refresh", expires_in: 3600 });
    }
    if (at.includes("mybusinessaccountmanagement")) return json({ accounts: [{ name: "accounts/11" }] });
    if (at.includes("mybusinessbusinessinformation")) {
      return json({ locations: [{ name: "locations/99", title: "Another Guest House" }, { name: "locations/22", title: "Raj Kuthir Homestays" }] });
    }
    if (at.startsWith("https://mybusiness.googleapis.com/v4/accounts/11/locations/22/reviews")) {
      if (init?.method === "PUT") {
        replies.push(at);
        return json({});
      }
      return json({ reviews: onGoogle });
    }
    throw new Error(`Unexpected request: ${at}`);
  }) as typeof fetch;

  const rows = async () =>
    (await pool.query("SELECT review_id, source, text, reply_status, reply_text, matched_booking_id FROM google_reviews ORDER BY review_id")).rows;

  test("without the owner's sign-in, reviews stay manual", async () => {
    assert.equal((await getReviewSource()).kind, "manual");
  });

  test("connecting finds Raj Kuthir and never stores the token in the clear", async () => {
    process.env["GBP_CLIENT_ID"] = "id";
    process.env["GBP_CLIENT_SECRET"] = "secret";
    await completeGbpConnect({ clientId: "id", clientSecret: "secret" }, "code");
    const { rows: saved } = await pool.query("SELECT value FROM app_settings WHERE key = 'gbp.connection'");
    assert.ok(!saved[0].value.includes("super-secret-refresh"));
    assert.equal((await getReviewSource()).kind, "gbp");
  });

  test("first import: pasted review adopted, answered review matched to its stay", async () => {
    const { rows: stay } = await pool.query(
      "INSERT INTO bookings (guest_name, check_out, pets, status) VALUES ('Answered Guest', $1, 0, 'confirmed') RETURNING id",
      [day(42).slice(0, 10)],
    );
    await pool.query(
      "INSERT INTO google_reviews (review_id, source, reviewer_name, rating, text, created_at, reply_text, reply_status) VALUES ('manual-1', 'manual', 'Pasted Guest', 4, 'The full…', $1, 'My draft', 'draft')",
      [day(28)],
    );
    const result = await pollReviews();
    assert.equal(result.error, undefined);
    assert.equal(result.added, 1);
    const [answered, pasted, ...rest] = await rows();
    assert.equal(rest.length, 0);
    assert.deepEqual([answered.review_id, answered.reply_status, answered.matched_booking_id], ["g1", "posted", stay[0].id]);
    assert.deepEqual([pasted.review_id, pasted.source, pasted.text, pasted.reply_text], ["g2", "gbp", "The full text from Google", "My draft"]);
  });

  test("a reply written in the Google app closes the draft, and cannot be overwritten", async () => {
    onGoogle[1]!.reviewReply = { comment: "Replied on my phone" };
    await pollReviews();
    const { rows: found } = await pool.query("SELECT id, reply_status, reply_text FROM google_reviews WHERE review_id = 'g2'");
    assert.deepEqual([found[0].reply_status, found[0].reply_text], ["posted", "Replied on my phone"]);
    assert.equal((await approveReply(found[0].id, "Something else")).ok, false);
    assert.equal(replies.length, 0);
  });

  test("when Google ends the sign-in, the poll says so", async () => {
    tokenDead = true;
    process.env["GBP_CLIENT_ID"] = "id2"; // a new client means a new, uncached token
    assert.match((await pollReviews()).error ?? "", /invalid_grant/);
  });
}
