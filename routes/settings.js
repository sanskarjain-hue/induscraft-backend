const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Setting = require("../models/Setting");

const CHANNELS = ["Bangalore", "Pune", "Jodhpur", "Website", "Wholesale"];
const FIELDS = ["accountName", "bankName", "accountNumber", "ifsc", "upi", "notes"];
const KEY = "paymentAccounts";

// Keep only known channels and known fields, as trimmed strings.
function clean(accounts) {
  const out = {};
  for (const ch of CHANNELS) {
    const src = (accounts && accounts[ch]) || {};
    out[ch] = Object.fromEntries(FIELDS.map(f => [f, typeof src[f] === "string" ? src[f].trim() : ""]));
  }
  return out;
}

// GET /api/settings/payment-accounts — anyone who can print a Customer Copy
router.get("/payment-accounts", auth, async (req, res) => {
  try {
    if (!["admin", "sales", "accountant"].includes(req.user.role))
      return res.status(403).json({ error: "Not authorized" });
    const doc = await Setting.findOne({ key: KEY });
    res.json({ accounts: clean(doc && doc.value) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/payment-accounts — admin only
router.put("/payment-accounts", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
    const accounts = clean(req.body && req.body.accounts);
    const doc = await Setting.findOneAndUpdate(
      { key: KEY },
      { value: accounts, updatedBy: req.user.id, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    res.json({ accounts: clean(doc.value) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
