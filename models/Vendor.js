const mongoose = require("mongoose");

const vendorSchema = new mongoose.Schema({
  name: { type: String, required: true },
  initials: String,
  color: { type: String, default: "teal" },
  phone: String,
  contact: String, // Person of correspondence
  location: { type: String, default: "Jodhpur" },
  email: String,
  notes: String,
  makes: String, // What they make, e.g. "Beds, dining tables". Vendors saved before this have none.
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model("Vendor", vendorSchema);