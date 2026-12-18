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
const DEFAULT_TERMS = [
  "1. This quotation is valid until the date shown above. Prices may change after that date.",
  "2. An advance payment is required to confirm the order. The balance is payable before dispatch.",
  "3. No cancellation or refunds on customized orders.",
  "4. Delivery timelines are estimates counted from order confirmation and receipt of the advance. Delays caused by circumstances beyond our control may occur.",
  "5. Solid wood is a natural material. Variations in grain, colour, knots and texture are natural and are not defects. Minor differences in size, colour or finish from samples, photographs or screens may occur.",
  "6. Wood may expand or contract slightly with changes in humidity and temperature. Keep furniture away from direct sunlight, heat sources and water.",
  "7. Please inspect the goods at delivery. Any transit damage must be reported within 48 hours of delivery, with photographs.",
  "8. Warranty covers manufacturing defects only. It does not cover misuse, water or moisture damage, direct sunlight, or normal wear and tear.",
  "9. The customer must ensure the furniture can be moved in (doors, lifts, staircases). Any extra handling, hoisting or carpentry needed at site is charged extra.",
  "10. Orders that the customer asks us to hold after they are ready may attract storage charges.",
].join("\n");
const OLD_DEFAULT_TERMS = "No cancellation or refunds on customized orders.";

function cleanCompany(src) {
  src = src && typeof src === "object" ? src : {};
  const out = {};
  for (const [k, max] of Object.entries(COMPANY_FIELDS)) out[k] = typeof src[k] === "string" ? src[k].trim().slice(0, max) : "";
  out.gstin = out.gstin.toUpperCase();
  // Blank, or the one-line default that was briefly in use (saved as-is if Settings was saved then):
  // use the full default set.
  if (!out.terms || out.terms === OLD_DEFAULT_TERMS) out.terms = DEFAULT_TERMS;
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

// ── COSTING (internal margin maths, admin) ──
// Order values include GST. The Costs tab takes the GST owed on the sale out of the order value
// before working out the margin: GST = value x rate / (100 + rate). One rate for every store.
const COSTING_KEY = "costing";
const DEFAULT_GST_RATE = 18;
function cleanCosting(v) {
  const raw = v && v.gstRate;
  const r = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
  return { gstRate: Number.isFinite(r) && r >= 0 && r <= 100 ? r : DEFAULT_GST_RATE };
}

// GET /api/settings/costing — admin and accountant (the roles that see margins). { costing: { gstRate } }
router.get("/costing", auth, async (req, res) => {
  try {
    if (!["admin", "accountant"].includes(req.user.role)) return res.status(403).json({ error: "Not authorized" });
    const doc = await Setting.findOne({ key: COSTING_KEY });
    res.json({ costing: cleanCosting(doc && doc.value), defaults: { gstRate: DEFAULT_GST_RATE } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/costing { costing: { gstRate } } — admin only.
router.put("/costing", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
    const raw = req.body && req.body.costing && req.body.costing.gstRate;
    const r = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
    if (!Number.isFinite(r) || r < 0 || r > 100) return res.status(400).json({ error: "GST rate must be between 0 and 100." });
    const doc = await Setting.findOneAndUpdate(
      { key: COSTING_KEY },
      { value: { gstRate: r }, updatedBy: req.user.id, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    res.json({ costing: cleanCosting(doc.value), defaults: { gstRate: DEFAULT_GST_RATE } });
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
