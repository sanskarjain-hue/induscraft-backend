const mongoose = require("mongoose");

// A showroom walk-in, logged by the salesperson in a few taps.
// Deliberately light: most visitors leave no contact details, and that is fine —
// they still count toward footfall and what people are asking for.
// Website enquiries do NOT create a Visit; they go straight into the pipeline as a Deal
// (see routes/visits.js -> POST /website-enquiry).
const visitSchema = new mongoose.Schema({
  salesperson: { type: String, required: true }, // display name, same convention as Deal.salesperson
  userId: String, // who logged it; used to scope what a salesperson can see
  channel: { type: String, enum: ["Bangalore", "Pune", "Jodhpur"], required: true }, // which showroom
  interests: [String], // product categories they looked at
  level: { type: String, enum: ["Browsing", "Interested", "Hot"], default: "Browsing" },
  customerName: String,
  customerPhone: String,
  note: String,
  dealId: String, // set once the visit has been added to the pipeline
  visitedAt: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now },
});

visitSchema.index({ visitedAt: -1 });
visitSchema.index({ userId: 1, visitedAt: -1 });
visitSchema.index({ customerPhone: 1 });

module.exports = mongoose.model("Visit", visitSchema);
