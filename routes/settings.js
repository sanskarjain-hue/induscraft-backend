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

// ── Company details printed on quotations (one set for the whole business) ──
const COMPANY_KEY = "company";
const COMPANY_FIELDS = { legalName: 200, gstin: 20, address: 1000, phone: 100, email: 200, website: 200, terms: 4000 };

function cleanCompany(src) {
  src = src || {};
  const out = {};
  for (const [k, max] of Object.entries(COMPANY_FIELDS)) out[k] = typeof src[k] === "string" ? src[k].trim().slice(0, max) : "";
  out.gstin = out.gstin.toUpperCase();
  const days = Number(src.validDays);
  out.validDays = src.validDays === "" || src.validDays === undefined || !Number.isFinite(days) ? 15 : Math.min(365, Math.max(0, Math.round(days)));
  return out;
}

// GET /api/settings/company — anyone who can build or print a quote
router.get("/company", auth, async (req, res) => {
  try {
    if (!["admin", "sales", "accountant"].includes(req.user.role))
      return res.status(403).json({ error: "Not authorized" });
    const doc = await Setting.findOne({ key: COMPANY_KEY });
    res.json({ company: cleanCompany(doc && doc.value) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/company — admin only
router.put("/company", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
    const company = cleanCompany(req.body && req.body.company);
    const doc = await Setting.findOneAndUpdate(
      { key: COMPANY_KEY },
      { value: company, updatedBy: req.user.id, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    res.json({ company: cleanCompany(doc.value) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
