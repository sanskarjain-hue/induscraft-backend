const mongoose = require("mongoose");
const { LEGACY } = require("../utils/dealStages");

const logSchema = new mongoose.Schema({
  text: String,
  author: String,
  createdAt: { type: Date, default: Date.now },
});

const dealSchema = new mongoose.Schema({
  // Enquiry number per store, e.g. "BL-E-0012" (see utils/dealNumber.js). Given when the deal is
  // first saved; older deals are numbered at server start (backfillDealNumbers). A deal that can't be
  // placed in a store has none, and the app shows it without a number.
  number: String,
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
  // When the deal was marked Lost (set by the routes that close a deal). Deals lost before this field
  // existed have none: utils/nudges.js falls back to the "Marked lost" log entry, else updatedAt.
  lostAt: Date,
  // Lost-lead reminders (utils/nudges.js): step = how many of the 30 / 60 day reminders were handled,
  // dismissed = "Not interested", no more reminders. Absent on older deals = nothing handled yet.
  revival: {
    step: { type: Number, default: undefined },
    dismissed: { type: Boolean, default: undefined },
  },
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

// A deal gets its enquiry number on its first save that can place it in a store, whichever route
// saved it. A number, once given, never changes.
dealSchema.pre("validate", async function () {
  if (!this.number) {
    const { assignDealNumber } = require("../utils/dealNumber");
    await assignDealNumber(this);
  }
});

dealSchema.pre("save", function (next) {
  this.updatedAt = new Date();
  next();
});

module.exports = mongoose.model("Deal", dealSchema);
