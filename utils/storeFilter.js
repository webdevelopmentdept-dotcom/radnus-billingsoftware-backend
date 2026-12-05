// utils/storeFilter.js
// Phase 3C — oru record-oda storeId vachu, "andha store-oda users" filter (User query-ku).
// Main Store = vera entha store-kum sondham illaadhadhu (storeScope.cond maariye).
const Store = require("../models/Store");

async function userStoreFilter(storeId) {
  const all = await Store.find().select("_id isDefault").lean();
  const main = all.find((s) => s.isDefault);
  if (!main) return {};                                              // legacy (seed illa) -> filter illa
  const others = all.filter((s) => !s.isDefault).map((s) => s._id);
  const sid = storeId ? String(storeId) : String(main._id);
  const isOther = others.some((o) => String(o) === sid);
  return isOther ? { storeId } : { storeId: { $nin: others } };
}

module.exports = { userStoreFilter };