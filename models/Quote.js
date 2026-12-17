const mongoose = require("mongoose");

// A quotation. It can be made from a lead (Deal) in the sales pipeline — a deal can have several
// (e.g. a revised quote after negotiation) — or on its own from the Quotes page, with no lead
// (dealId null). Quotes saved before Dec 2026 all have a lead.
// Amounts: see utils/quoteMath.js. subtotal / discount / total are recomputed by the server on
// every save, never taken from the client.

const photoSchema = new mongoose.Schema({
  name: String,
  type: String,
  url: String,
  publicId: String,
}, { _id: false });

const quoteItemSchema = new mongoose.Schema({
  name: { type: String, default: "" },
  wood: { type: String, default: "" },   // wood / finish
  size: { type: String, default: "" },   // dimensions
  notes: { type: String, default: "" },
  qty: { type: Number, default: 1 },
  rate: { type: Number, default: 0 },    // per unit
  discountPct: { type: Number, default: 0 },
  photo: { type: photoSchema, default: null },
});

const quoteSchema = new mongoose.Schema({
  number: { type: String, required: true, unique: true }, // QT-0001
  dealId: { type: mongoose.Schema.Types.ObjectId, ref: "Deal", default: null, index: true },
  salesperson: String,
  channel: String,
  customer: {
    name: { type: String, default: "" },
    phone: { type: String, default: "" },
    email: { type: String, default: "" },
    address: { type: String, default: "" },
  },
  date: String,                              // YYYY-MM-DD
  validDays: { type: Number, default: 15 },
  items: [quoteItemSchema],
  discountType: { type: String, enum: ["amount", "percent"], default: "amount" },
  discountValue: { type: Number, default: 0 },
  taxIncluded: { type: Boolean, default: true },
  shippingIncluded: { type: Boolean, default: true },
  terms: { type: String, default: "" },
  notes: { type: String, default: "" },
  status: { type: String, enum: ["Draft", "Sent", "Accepted", "Lost"], default: "Draft" },
  orderId: { type: String, default: "" },   // set when converted into an order
  // Follow-up reminders (utils/nudges.js). sentAt: when it was last marked Sent (older quotes have
  // none; updatedAt is used instead). followUpAt: last "Followed up" tap on a reminder.
  sentAt: Date,
  followUpAt: Date,
  subtotal: { type: Number, default: 0 },
  discount: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  createdBy: String,
  createdByName: String,
}, { timestamps: true });

module.exports = mongoose.model("Quote", quoteSchema);
