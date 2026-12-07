const mongoose = require("mongoose");

const userSchema = new mongoose.Schema({
  name: String,
  username: { type: String, unique: true },
  password: String,
  role: { type: String, default: "user" },

  feedbackAccess: {
    type: String,
    enum: ["none", "with_billing", "only"],
    default: "none"
  },
  linkedRep: { type: String, default: "" },   // SalesRep name (Service Rep link)
  feedbackStores: { type: String, enum: ["own", "all"], default: "own" },   // Phase 3C: feedback person own store mattum / ella stores
  storeId: { type: mongoose.Schema.Types.ObjectId, ref: "Store" },
  active: { type: Boolean, default: true },      // false = relieved (login block)
  deactivatedAt: Date,
  deactivatedBy: String
});

module.exports = mongoose.model("User", userSchema);