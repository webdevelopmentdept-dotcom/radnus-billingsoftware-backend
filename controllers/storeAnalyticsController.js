// controllers/storeAnalyticsController.js
// Phase 4 — Store / City / State comparison (franchise-wise revenue).
// Read-only. Nothing in the existing collections is changed.
// Admin selector-a ignore pannum: eppovum ELLA store-um compare pannum.
const JobSheet = require("../models/JobSheet");
const Feedback = require("../models/Feedback");
const Store    = require("../models/Store");
const { _h }   = require("./analyticsController");

const { DAY, rng, createdMatch, cancelledMatch, deliveredMatch, openMatch, tatDays, tatOk, parseRange } = _h;

const blank = () => ({
  bookings: 0, delivered: 0, cancelled: 0, open: 0, stale7: 0,
  income: 0, profit: 0, tatSum: 0, tatN: 0, fbDone: 0, fbRs: 0, fbRn: 0, low: 0,
});

/* storeId illa / theriyaadha id = Main Store (storeScope maariye) */
async function perStore(from, to, mainId, knownIds, withOpen) {
  const R = rng(from, to);
  const KEY = { $ifNull: ["$storeId", mainId] };
  const grp = (match, more = {}) => JobSheet.aggregate([
    { $match: match },
    { $group: { _id: KEY, n: { $sum: 1 }, ...more } },
  ]);
  const d7 = new Date(Date.now() - 7 * DAY);

  const [created, delivered, cancelled, open, revenue, fb] = await Promise.all([
    grp(createdMatch(R)),
    grp(deliveredMatch(R), {
      tatSum: { $sum: { $cond: [tatOk, tatDays, 0] } },
      tatN:   { $sum: { $cond: [tatOk, 1, 0] } },
    }),
    grp(cancelledMatch(R)),
    withOpen
      ? grp(openMatch, { stale7: { $sum: { $cond: [{ $lte: ["$createdAt", d7] }, 1, 0] } } })
      : Promise.resolve([]),
    JobSheet.aggregate([
      { $match: { "service.revenueEntries.date": R } },
      { $unwind: "$service.revenueEntries" },
      { $match: { "service.revenueEntries.date": R } },
      { $group: {
          _id: KEY,
          income: { $sum: "$service.revenueEntries.income" },
          profit: { $sum: "$service.revenueEntries.service" },
      } },
    ]),
    Feedback.aggregate([
      { $match: { state: "done", collectedAt: R } },
      { $group: {
          _id: KEY, n: { $sum: 1 },
          rs:  { $sum: { $ifNull: ["$rating", 0] } },
          rn:  { $sum: { $cond: [{ $gt: ["$rating", 0] }, 1, 0] } },
          low: { $sum: { $cond: [{ $and: [{ $gt: ["$rating", 0] }, { $lte: ["$rating", 2] }] }, 1, 0] } },
      } },
    ]),
  ]);

  const map = new Map();
  const row = (id) => {
    let k = String(id);
    if (!knownIds.has(k)) k = String(mainId);              // theriyaadha store = Main
    if (!map.has(k)) map.set(k, blank());
    return map.get(k);
  };
  created.forEach((r)   => (row(r._id).bookings  += r.n));
  cancelled.forEach((r) => (row(r._id).cancelled += r.n));
  delivered.forEach((r) => { const o = row(r._id); o.delivered += r.n; o.tatSum += r.tatSum; o.tatN += r.tatN; });
  open.forEach((r)      => { const o = row(r._id); o.open += r.n; o.stale7 += r.stale7; });
  revenue.forEach((r)   => { const o = row(r._id); o.income += r.income; o.profit += r.profit; });
  fb.forEach((r)        => { const o = row(r._id); o.fbDone += r.n; o.fbRs += r.rs; o.fbRn += r.rn; o.low += r.low; });
  return map;
}

/* pure: store rows + city / state roll-ups (unit-testable) */
function buildComparison(stores, cur, prev) {
  const base = stores.map((s) => {
    const c = cur.get(String(s._id)) || blank();
    const p = prev.get(String(s._id)) || blank();
    return { s, c, p };
  });
  const totalIncome = base.reduce((t, x) => t + x.c.income, 0);

  const finish = (meta, c, p) => ({
    ...meta,
    bookings: c.bookings, delivered: c.delivered, cancelled: c.cancelled,
    open: c.open, stale7: c.stale7,
    income: Math.round(c.income), profit: Math.round(c.profit),
    margin: c.income ? +((c.profit / c.income) * 100).toFixed(1) : null,
    share: totalIncome ? +((c.income / totalIncome) * 100).toFixed(1) : 0,
    prevIncome: Math.round(p.income),
    growth: p.income > 0 ? +(((c.income - p.income) / p.income) * 100).toFixed(1) : null,
    avgTat: c.tatN ? +(c.tatSum / c.tatN).toFixed(1) : null,
    fbDone: c.fbDone,
    rating: c.fbRn ? +(c.fbRs / c.fbRn).toFixed(2) : null,
    low: c.low,
  });

  const storeRows = base.map(({ s, c, p }) =>
    finish({ id: String(s._id), name: s.name, code: s.code, city: s.city, state: s.state, active: s.active !== false, isDefault: !!s.isDefault }, c, p)
  );

  const rollup = (keyOf, metaOf) => {
    const m = new Map();
    base.forEach(({ s, c, p }) => {
      const k = keyOf(s);
      if (!m.has(k)) m.set(k, { meta: metaOf(s), c: blank(), p: blank(), stores: 0 });
      const g = m.get(k); g.stores += 1;
      for (const f of Object.keys(g.c)) { g.c[f] += c[f]; g.p[f] += p[f]; }
    });
    return [...m.values()].map((g) => ({ ...finish(g.meta, g.c, g.p), stores: g.stores }));
  };

  const cities = rollup((s) => `${s.state}|${s.city}`, (s) => ({ name: s.city, state: s.state }));
  const states = rollup((s) => `${s.state}`, (s) => ({ name: s.state }));
  const tot = blank(), ptot = blank();
  base.forEach(({ c, p }) => { for (const f of Object.keys(tot)) { tot[f] += c[f]; ptot[f] += p[f]; } });
  const totals = finish({ name: "Total" }, tot, ptot);
  totals.share = 100;

  const byIncome = (a, b) => b.income - a.income || b.bookings - a.bookings;
  return { stores: storeRows.sort(byIncome), cities: cities.sort(byIncome), states: states.sort(byIncome), totals };
}

/* ---------- GET /api/analytics/stores?from=YYYY-MM-DD&to=YYYY-MM-DD ---------- */
async function getStoreComparison(req, res) {
  try {
    const { from, to, fromStr, toStr } = parseRange(req.query);
    const span = Math.max(to - from, DAY);
    const prevTo = new Date(from.getTime() - 1);
    const prevFrom = new Date(prevTo.getTime() - span);

    const stores = await Store.find().select("name code city state active isDefault").lean();
    const main = stores.find((s) => s.isDefault);
    if (!main) {
      return res.json({ range: { from: fromStr, to: toStr }, legacy: true, stores: [], cities: [], states: [], totals: null });
    }
    const known = new Set(stores.map((s) => String(s._id)));
    const [cur, prev] = await Promise.all([
      perStore(from, to, main._id, known, true),
      perStore(prevFrom, prevTo, main._id, known, false),
    ]);

    res.json({
      range: { from: fromStr, to: toStr },
      prevRange: { from: prevFrom.toISOString().slice(0, 10), to: prevTo.toISOString().slice(0, 10) },
      ...buildComparison(stores, cur, prev),
    });
  } catch (err) {
    console.error("STORE ANALYTICS ERROR:", err);
    res.status(500).json({ message: err.message });
  }
}

module.exports = { getStoreComparison, buildComparison };