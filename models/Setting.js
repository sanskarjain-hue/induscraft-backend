const mongoose = require("mongoose");

// Small key/value store for app-wide settings that aren't tied to an order or user
// (currently: the per-channel payment account details printed on the Customer Copy, the company
// details printed on quotations, and the quotation number counter).
const settingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: mongoose.Schema.Types.Mixed, default: {} },
  updatedBy: String,
  updatedAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model("Setting", settingSchema);
