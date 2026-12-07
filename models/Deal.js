const mongoose = require("mongoose");
const { LEGACY } = require("../utils/dealStages");

const logSchema = new mongoose.Schema({
  text: String,
  author: String,
  createdAt: { type: Date, default: Date.now },
});

const dealSchema = new mongoose.Schema({
  customerName: { type: String, required: true },
  customerPhone: String,
  customerEmail: String,
  channel: { type: String, enum: ["Bangalore", "Pune", "Jodhpur", "Website", "Wholesale"] },
  enquiry: String,
  estimatedValue: Number,
  salesperson: { type: String, required: true },
  stage: {
    type: String,
    enum: ["New Inquiry", "Warm", "Cold", "Negotiation", "Won", "Lost"],
    default: "New Inquiry",
  },
  lastContacted: String,
  // YYYY-MM-DD. When the salesperson planned to follow up next. Optional: deals saved before this
  // field existed have none, and the app falls back to lastContacted + 3 days for them.
  nextFollowUp: String,
  lostReason: String,
  linkedOrderId: String,
  // Where the lead came from, e.g. "Walk-in", "Shopify", "WhatsApp", "Instagram". Optional:
  // deals created before this field existed simply have none.
  source: String,
  // Set when the deal was created from a logged showroom visit (see models/Visit.js).
  visitId: String,
  logs: [logSchema],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

// Deals saved before the June 2026 rename carry an old stage name: read and save them as the new one.
dealSchema.post("init", function () {
  if (LEGACY[this.stage]) this.stage = LEGACY[this.stage];
});
dealSchema.pre("validate", function (next) {
  if (LEGACY[this.stage]) this.stage = LEGACY[this.stage];
  next();
});

dealSchema.pre("save", function (next) {
  this.updatedAt = new Date();
  next();
});

module.exports = mongoose.model("Deal", dealSchema);
