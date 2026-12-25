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
  // Language of the WhatsApp messages to this vendor: hi (Hindi script), hl (Hindi in English letters)
  // or en. Vendors saved before this have none and get Hindi script.
  lang: { type: String, enum: ["", "hi", "hl", "en"] },
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model("Vendor", vendorSchema);