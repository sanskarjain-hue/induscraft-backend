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

// ── Company details printed on quotations, one set per store ──
// Stored as { Bangalore: {...}, Pune: {...}, ... } under key "company".
// Fallback for data saved before details were per store: a single flat set (it has legalName /
// gstin / ... at the top level) is used for every store until each store is saved on its own.
const COMPANY_KEY = "company";
const COMPANY_FIELDS = { legalName: 200, gstin: 20, address: 1000, phone: 100, email: 200, website: 200, terms: 4000 };
// Default terms for a store that has none saved (Sanskar, Dec 2026). A store's own terms replace it.
const DEFAULT_TERMS = "No cancellation or refunds on customized orders.";

function cleanCompany(src) {
  src = src && typeof src === "object" ? src : {};
  const out = {};
  for (const [k, max] of Object.entries(COMPANY_FIELDS)) out[k] = typeof src[k] === "string" ? src[k].trim().slice(0, max) : "";
  out.gstin = out.gstin.toUpperCase();
  if (!out.terms) out.terms = DEFAULT_TERMS;
  const days = Number(src.validDays);
  out.validDays = src.validDays === "" || src.validDays === undefined || src.validDays === null || !Number.isFinite(days) ? 15 : Math.min(365, Math.max(0, Math.round(days)));
  return out;
}

const isFlatCompany = v => !!v && typeof v === "object" && ["legalName", "gstin", "address", "phone", "email", "website", "terms", "validDays"].some(k => k in v);

/** Every store's company details from whatever is stored (per-store, or the older single set). */
function cleanCompanies(value) {
  const flat = isFlatCompany(value) ? value : null;
  const out = {};
  for (const ch of CHANNELS) out[ch] = cleanCompany(flat || (value && value[ch]));
  return out;
}

// GET /api/settings/company — anyone who can build or print a quote. { companies: { <store>: {...} } }
router.get("/company", auth, async (req, res) => {
  try {
    if (!["admin", "sales", "accountant"].includes(req.user.role))
      return res.status(403).json({ error: "Not authorized" });
    const doc = await Setting.findOne({ key: COMPANY_KEY });
    res.json({ companies: cleanCompanies(doc && doc.value) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/company { companies: { <store>: {...} } } — admin only. Saves every store.
router.put("/company", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
    const body = req.body || {};
    // An older client sends { company } (one set): apply it to every store.
    const companies = cleanCompanies(body.companies || body.company);
    const doc = await Setting.findOneAndUpdate(
      { key: COMPANY_KEY },
      { value: companies, updatedBy: req.user.id, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    res.json({ companies: cleanCompanies(doc.value) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** One store's company details (used for a new quote's default terms and validity). */
async function companyFor(channel) {
  const doc = await Setting.findOne({ key: COMPANY_KEY }).lean();
  const all = cleanCompanies(doc && doc.value);
  return all[channel] || cleanCompany(null);
}

module.exports = router;
module.exports.companyFor = companyFor;
