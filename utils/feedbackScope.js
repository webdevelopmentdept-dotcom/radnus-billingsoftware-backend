// utils/feedbackScope.js
// Phase 3C — "All stores" feedback person (User.feedbackStores === "all") ku feedback routes-la ella store paakka vidum.
// storeScope-kku APRAM, jobGuard-kku MUNNAADI run aaganum. Admin / "own" person-ku ethuvum maaradhu.
module.exports = function feedbackScope(req, res, next) {
  if (
    req.user?.role !== "admin" &&
    req.dbUser?.feedbackStores === "all" &&
    req.scope &&
    !req.scope.legacy
  ) {
    req.scope = { ...req.scope, all: true, storeId: null, isMain: false };
  }
  next();
};