// models/TelecallerEntry.js
// Telecaller kudukkura lead / entry. Job sheet-ku touch illa.
// Real JS number billing person job sheet SAVE pannumbodhu mattum varum (Phase 2).
const mongoose = require("mongoose");

const entrySchema = new mongoose.Schema(
  {
    serialNo: Number,                                   // telecaller-wise 1, 2, 3...
    telecallerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    telecallerName: { type: String, default: "" },
    storeId: { type: mongoose.Schema.Types.ObjectId, ref: "Store" },
    fromStoreId: { type: mongoose.Schema.Types.ObjectId, ref: "Store", default: null },   // telecaller's original store, set only when transferred 

    customer: {
      name: String, contact: String, district: String, taluk: String, email: { type: String, default: "" },
    },
    device: { make: { type: String, default: "" }, model: { type: String, default: "" } },
    visualIssues: { type: [String], default: [] },
    approxAmount: { type: Number, default: 0 },

    deliveryMode: { type: String, enum: ["courier", "walkin"], default: "courier" },
    expectedDate: { type: Date, default: null },        // walk-in

    courierName: { type: String, default: "" },         // courier
    awb: { type: String, default: "" },
    pod: { url: String, public_id: String },
    podAt: Date,

    status: {
      type: String,
      enum: ["draft", "awaiting", "taken", "completed", "expired", "cancelled"],
      default: "draft",
    },

    // ---- Phase 2 (billing side) - ippove schema-la vechiruken, migration venaam ----
    receivedAt: Date,
    receivedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    receivedByName: { type: String, default: "" },
    takenBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    takenByName: { type: String, default: "" },
    takenAt: Date,
    jobSheetId: { type: mongoose.Schema.Types.ObjectId, ref: "JobSheet", default: null },
    jobSheetNo: { type: String, default: "" },
    completedAt: Date,
    cancelledAt: Date,
  },
  { timestamps: true }
);

entrySchema.index({ storeId: 1, status: 1, deliveryMode: 1 });
entrySchema.index({ "customer.contact": 1 });

// Telecaller-wise serial counter (atomic)
const counterSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
  last: { type: Number, default: 0 },
});

const Entry = mongoose.model("TelecallerEntry", entrySchema);
Entry.Counter = mongoose.model("TelecallerCounter", counterSchema);

module.exports = Entry;