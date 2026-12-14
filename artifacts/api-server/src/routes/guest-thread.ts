import { Router, type IRouter } from "express";
import { requireAdmin } from "../lib/admin-auth";
import { guestKeyFromPhone } from "../lib/guest-requests-rules";
import { guestKeyForIg, listGuestRequests, listGuestThread } from "../lib/guest-requests";

const router: IRouter = Router();

router.use("/admin/guest-thread", requireAdmin);

/**
 * Owner-only: one guest's whole conversation across WhatsApp and Instagram, each message labelled by channel and
 * sender (guest, owner, hermes, automatic), plus their request threads. For the CRM's guest page. Read-only.
 * Pass ?phone=<digits> or ?igsid=<id>; an Instagram account linked to a mobile number returns the shared thread.
 */
router.get("/admin/guest-thread", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const phone = typeof req.query.phone === "string" ? req.query.phone : "";
  const igsid = typeof req.query.igsid === "string" ? req.query.igsid : "";
  const key = phone ? guestKeyFromPhone(phone) : /^\d{1,32}$/.test(igsid) ? await guestKeyForIg(igsid) : null;
  if (!key) {
    res.status(400).json({ error: "Give a phone number (10 digits or more) or an Instagram account id." });
    return;
  }
  const [messages, requests] = await Promise.all([listGuestThread(key), listGuestRequests(key, true)]);
  res.json({ guestKey: key, messages, requests });
});

export default router;
