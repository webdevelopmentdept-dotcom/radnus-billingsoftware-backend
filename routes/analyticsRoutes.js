// routes/analyticsRoutes.js
const express = require("express");
const router  = express.Router();
const protect = require("../middleware/authMiddleware");
const { adminOnly } = require("../middleware/roleMiddleware");
const { getOverview } = require("../controllers/analyticsController");
const { getStoreComparison } = require("../controllers/storeAnalyticsController");   // Phase 4
const storeScope = require("../middleware/storeScope");                              // Phase 4

// login + admin only
router.use(protect, adminOnly, storeScope); 

router.get("/overview", getOverview);
router.get("/stores", getStoreComparison); 

module.exports = router;