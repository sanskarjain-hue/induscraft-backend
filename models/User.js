const mongoose = require("mongoose");

const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, lowercase: true },
  password: { type: String, required: true },
  name: { type: String, required: true },
  initials: { type: String, required: true },
  role: {
    type: String,
    enum: ["admin", "sales", "qc", "accountant"],
    required: true,
  },
  // Sales only: the store channels this person works in (e.g. ["Bangalore"]). They can see and
  // edit only orders from these channels. Ignored for every other role. Empty = sees nothing.
  stores: { type: [String], default: [] },
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model("User", userSchema);
