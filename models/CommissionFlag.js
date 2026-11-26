const mongoose = require("mongoose");

// An admin's "hold on, check this one" marker on an order's commission.
// A flagged order still counts toward the salesperson's sales and slab, but it is held out of
// payouts until the flag is cleared. One document per order (orderId is unique); flagging again
// after a clear reuses it, and `history` keeps every flag and clear with who, when and why.
const flagSchema = new mongoose.Schema({
  orderId: { type: String, required: true, unique: true }, // Order.id, e.g. "BL-0084"
  active: { type: Boolean, default: true },
  reason: String,                                          // why it was flagged (admin only)
  flaggedBy: String,
  flaggedAt: Date,
  clearedBy: String,
  clearedAt: Date,
  history: [{ _id: false, action: { type: String, enum: ["flag", "clear"] }, by: String, at: Date, note: String }],
});

module.exports = mongoose.model("CommissionFlag", flagSchema);
