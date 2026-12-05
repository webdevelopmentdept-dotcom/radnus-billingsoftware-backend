// utils/jobGuard.js
// Phase 3C — Feedback POST requests-la vara jobSheetId / jobSheetIds-la vera store job irundha thookidum.
// (storeScope-kku apram run aaganum.) Admin ALL = ellame allowed, so avanga-ku ethuvum maaradhu.
const mongoose = require("mongoose");
const JobSheet = require("../models/JobSheet");
const storeScope = require("../middleware/storeScope");

module.exports = async function jobGuard(req, res, next) {
  try {
    if (req.method !== "POST" || !req.body) return next();
    const list = Array.isArray(req.body.jobSheetIds) ? req.body.jobSheetIds : null;
    const one = req.body.jobSheetId;
    const ids = [...(list || []), ...(one ? [one] : [])]
      .map(String)
      .filter((id) => mongoose.isValidObjectId(id));
    if (!ids.length) return next();

    const docs = await JobSheet.find({ _id: { $in: ids } }).select("storeId").lean();
    const ok = new Set(docs.filter((d) => storeScope.canAccess(req, d)).map((d) => String(d._id)));

    if (list) req.body.jobSheetIds = list.filter((id) => ok.has(String(id)));   // vera store job-a ozhichidum
    if (one && !ok.has(String(one))) return res.status(404).json({ message: "Job not found" });
    next();
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
};