const mongoose = require("mongoose");

// One payment of commission to one salesperson for orders from one month.
// A month can have several payouts per person: the first run after the month closes, then a
// small follow-up run when more of that month's orders get delivered. An order is only ever in
// one non-voided payout (the route checks that); `batch` is 1, 2, 3 ... per person per month and
// the unique index below stops two simultaneous "Mark paid" taps from both succeeding.
const payoutSchema = new mongoose.Schema({
  month: { type: String, required: true },            // "YYYY-MM" the orders belong to
  key: { type: String, required: true },              // normalised salesperson name
  name: { type: String, required: true },             // display name at the time of payment
  batch: { type: Number, required: true },
  amount: { type: Number, required: true },           // sum of orders[].commission, rupees
  rate: Number,                                       // the month's final slab rate (%)
  orders: [{ _id: false, id: String, commission: Number }],
  reference: String,                                  // e.g. UPI / bank ref, free text
  paidBy: String,
  paidAt: { type: Date, default: Date.now },
  voided: { type: Boolean, default: false },
  voidedAt: Date,
  voidedBy: String,
  voidReason: String,
});

payoutSchema.index({ month: 1, key: 1, batch: 1 }, { unique: true });

module.exports = mongoose.model("Payout", payoutSchema);
