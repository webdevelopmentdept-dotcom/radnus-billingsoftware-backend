// billing-backend/routes/integrationRoutes.js   (NEW FILE)
// HRMS backend-oda server-to-server call-ku mattum. User JWT illa, API key dhaan.
const express = require("express");
const crypto = require("crypto");
const mongoose = require("mongoose");
const router = express.Router();

const Entry = require("../models/TelecallerEntry");
const User = require("../models/User");

/* ---------- API key guard ---------- */
router.use((req, res, next) => {
  const expected = process.env.HRMS_INTEGRATION_KEY || "";
  const got = String(req.headers["x-api-key"] || "");
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  if (!expected || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ message: "Invalid integration key" });
  }
  next();
});

/* ---------- IST helpers (telecallerRoutes-la irukkura maadhiri) ---------- */
const IST = 5.5 * 60 * 60 * 1000;
const isYmd = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const istStart = (ymd) => new Date(`${ymd}T00:00:00+05:30`);
const istEnd = (ymd) => new Date(`${ymd}T23:59:59.999+05:30`);
const istMonthStart = () => {
  const d = new Date(Date.now() + IST);
  d.setUTCDate(1);
  d.setUTCHours(0, 0, 0, 0);
  return new Date(d.getTime() - IST);
};
const range = (q) => ({
  $gte: isYmd(q.from) ? istStart(q.from) : istMonthStart(),
  $lte: isYmd(q.to) ? istEnd(q.to) : new Date(),
});
const pct = (a, b) => (b ? Math.round((a * 1000) / b) / 10 : 0);

// Admin = ella stores. Venumna ?storeId= kuduthu oru store mattum filter pannalaam.
const storeFilter = (q) =>
  mongoose.isValidObjectId(q.storeId)
    ? { $or: [{ storeId: q.storeId }, { fromStoreId: q.storeId }] }
    : {};

// Team Lead scope: ?usernames=RAD001,9876543210  -> andha username-ulla telecallers mattum.
// Param illa na = ella telecallers (admin).
const escapeRegex = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
async function allowedTelecallerIds(q) {
  if (q.usernames === undefined) return null;              // no restriction
  const names = String(q.usernames).split(",").map((x) => x.trim()).filter(Boolean).slice(0, 200);
  if (!names.length) return [];
  const users = await User.find({
    role: "telecaller",
    $or: names.map((n) => ({ username: new RegExp(`^${escapeRegex(n)}$`, "i") })),
  }).select("_id").lean();
  return users.map((u) => u._id);
}

/* ================= SUMMARY (telecaller-wise) ================= */
router.get("/telecaller-report", async (req, res) => {
  try {
    const ids = await allowedTelecallerIds(req.query);
    const scope = ids ? { telecallerId: { $in: ids } } : {};
    const rows = await Entry.find({ ...storeFilter(req.query), ...scope, createdAt: range(req.query) })
      .select("telecallerId telecallerName status createdAt completedAt")
      .limit(20000)
      .lean();

    const map = new Map();
    for (const e of rows) {
      const k = String(e.telecallerId);
      const r = map.get(k) || {
        telecallerId: k, telecaller: e.telecallerName || "—",
        entries: 0, draft: 0, awaiting: 0, completed: 0, cancelled: 0, totalDays: 0,
      };
      r.entries++;
      if (e.status === "draft") r.draft++;
      else if (e.status === "awaiting" || e.status === "taken") r.awaiting++;
      else if (e.status === "completed") {
        r.completed++;
        if (e.completedAt) r.totalDays += (new Date(e.completedAt) - new Date(e.createdAt)) / 86400000;
      } else r.cancelled++;
      map.set(k, r);
    }

    const list = [...map.values()]
      .map((r) => ({
        telecallerId: r.telecallerId, telecaller: r.telecaller, entries: r.entries,
        draft: r.draft, awaiting: r.awaiting, completed: r.completed, cancelled: r.cancelled,
        conversion: pct(r.completed, r.entries),
        avgDays: r.completed ? Math.round((r.totalDays / r.completed) * 10) / 10 : 0,
      }))
      .sort((a, b) => b.completed - a.completed);

    const totals = list.reduce(
      (t, r) => ({
        entries: t.entries + r.entries, draft: t.draft + r.draft, awaiting: t.awaiting + r.awaiting,
        completed: t.completed + r.completed, cancelled: t.cancelled + r.cancelled,
      }),
      { entries: 0, draft: 0, awaiting: 0, completed: 0, cancelled: 0 }
    );
    totals.conversion = pct(totals.completed, totals.entries);

    res.json({ rows: list, totals });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/* ================= DETAIL (oru telecaller-oda entries) ================= */
router.get("/telecaller-report/entries", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.query.telecallerId))
      return res.status(400).json({ message: "Invalid telecaller" });
    const ids = await allowedTelecallerIds(req.query);
    if (ids && !ids.some((i) => String(i) === String(req.query.telecallerId)))
      return res.status(403).json({ message: "Not in your team" });

    const items = await Entry.find({
      ...storeFilter(req.query),
      telecallerId: req.query.telecallerId,
      createdAt: range(req.query),
    })
      .select("serialNo customer device deliveryMode status createdAt jobSheetNo")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();

    res.json({ items });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;