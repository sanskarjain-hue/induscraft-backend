const mongoose = require("mongoose");

const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, lowercase: true },
  password: { type: String, required: true },
  name: { type: String, required: true },
  initials: { type: String, required: true },
  role: {
    type: String,
    // operations: runs the vendor side (Vendors pages, vendor assignment and dates). Sees no amounts.
    enum: ["admin", "sales", "qc", "accountant", "operations"],
    required: true,
  },
  // Sales only: the store channels this person works in (e.g. ["Bangalore"]). They can see and
  // edit only orders from these channels. Ignored for every other role. Empty = sees nothing.
  stores: { type: [String], default: [] },
  // Store manager: the store channels this person looks after (any role). Their Home shows a
  // "My stores" panel with each store's critical items and today's report. For a sales user these
  // stores are also added to the stores they may open (see utils/access.js getStores). Users saved
  // before this field existed have none and see no panel.
  manages: { type: [String], default: [] },
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model("User", userSchema);
