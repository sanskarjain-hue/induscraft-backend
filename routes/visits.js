const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const auth = require("../middleware/auth");
const Visit = require("../models/Visit");
const Deal = require("../models/Deal");

const STORES = ["Bangalore", "Pune", "Jodhpur"];
const LEVELS = ["Browsing", "Interested", "Hot"];
const WEB_SOURCES = ["Shopify", "WhatsApp", "Instagram", "Call", "Email", "Other"];

// Everything in this file is for the sales team and admin only.
router.use(auth, (req, res, next) => {
  if (!["admin", "sales"].includes(req.user.role)) return res.status(403).json({ error: "Not authorized" });
  next();
});

// ── helpers ───────────────────────────────────────────────
class BadRequest extends Error {}
const bad = msg => { throw new BadRequest(msg); };

const cleanStr = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

// Returns "" for empty input, a normalised number for valid input, throws otherwise.
// Indian numbers (+91 / 91 / 0 prefix) are reduced to the 10-digit mobile number so the
// same customer always matches. Other numbers are kept as digits (10–15 long).
function normalisePhone(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return "";
  let d = String(raw).replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length < 10 || d.length > 15) bad("Enter a valid phone number (10 digits).");
  return d;
}

function cleanInterests(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(x => cleanStr(x, 30)).filter(Boolean))].slice(0, 12);
}

function parseMoney(v) {
  if (v === undefined || v === null || v === "") return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) bad("Estimated value must be a positive number.");
  return Math.round(n);
}

const isoDay = d => new Date(d).toISOString().split("T")[0];

// Validates the fields shared by create and update. With partial = true only the
// fields that were actually sent are returned (PATCH).
function parseVisitFields(body, partial) {
  const out = {};
  const has = k => body[k] !== undefined;
  if (!partial || has("channel")) {
    if (!STORES.includes(body.channel)) bad("Choose which showroom.");
    out.channel = body.channel;
  }
  if (!partial || has("level")) {
    const level = body.level === undefined ? "Browsing" : body.level;
    if (!LEVELS.includes(level)) bad("Interest level must be Browsing, Interested or Hot.");
    out.level = level;
  }
  if (!partial || has("interests")) out.interests = cleanInterests(body.interests);
  if (!partial || has("note")) out.note = cleanStr(body.note, 500);
  if (!partial || has("customerName")) out.customerName = cleanStr(body.customerName, 80);
  if (!partial || has("customerPhone")) out.customerPhone = normalisePhone(body.customerPhone);
  return out;
}

function canTouch(req, visit) {
  return req.user.role === "admin" || String(visit.userId) === String(req.user.id);
}

async function loadVisit(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ error: "Visit not found" }); return null; }
  const visit = await Visit.findById(req.params.id);
  if (!visit) { res.status(404).json({ error: "Visit not found" }); return null; }
  if (!canTouch(req, visit)) { res.status(403).json({ error: "Not authorized" }); return null; }
  return visit;
}

function fail(res, err) {
  if (err instanceof BadRequest) return res.status(400).json({ error: err.message });
  res.status(500).json({ error: err.message });
}

// ── GET /api/visits?days=30 — salesperson sees own, admin sees all ──
router.get("/", async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 90);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const filter = { visitedAt: { $gte: since } };
    if (req.user.role !== "admin") filter.userId = String(req.user.id);
    const visits = await Visit.find(filter).sort({ visitedAt: -1 }).limit(500);
    res.json(visits);
  } catch (err) { fail(res, err); }
});

// ── POST /api/visits — log a showroom visit ──
router.post("/", async (req, res) => {
  try {
    const f = parseVisitFields(req.body || {}, false);
    if (f.interests.length === 0 && !f.note) bad("Pick what they looked at, or add a note.");
    const visit = await Visit.create({ ...f, salesperson: req.user.name, userId: String(req.user.id) });
    // A returning visitor (same phone seen before) is a strong buying signal worth showing.
    const previousVisits = f.customerPhone
      ? await Visit.countDocuments({ customerPhone: f.customerPhone, _id: { $ne: visit._id } })
      : 0;
    res.status(201).json({ ...visit.toObject(), previousVisits });
  } catch (err) { fail(res, err); }
});

// ── PATCH /api/visits/:id — fix details, add contact info, change interest level ──
router.patch("/:id", async (req, res) => {
  try {
    const visit = await loadVisit(req, res);
    if (!visit) return;
    const f = parseVisitFields(req.body || {}, true);
    Object.assign(visit, f);
    if (visit.interests.length === 0 && !visit.note) bad("Keep at least one product or a note.");
    await visit.save();
    res.json(visit);
  } catch (err) { fail(res, err); }
});

// ── POST /api/visits/:id/convert — add this visit to the pipeline as a Deal ──
router.post("/:id/convert", async (req, res) => {
  try {
    const visit = await loadVisit(req, res);
    if (!visit) return;
    if (visit.dealId) return res.status(409).json({ error: "Already in the pipeline", dealId: visit.dealId });
    if (!visit.customerName && !visit.customerPhone) bad("Add a name or phone number first.");

    const enquiry = [visit.interests.join(", "), visit.note].filter(Boolean).join(" — ");
    const deal = await Deal.create({
      customerName: visit.customerName || `Walk-in ${visit.customerPhone}`,
      customerPhone: visit.customerPhone || undefined,
      channel: visit.channel,
      enquiry,
      estimatedValue: parseMoney(req.body && req.body.estimatedValue),
      salesperson: visit.salesperson,
      stage: "New Inquiry",
      lastContacted: isoDay(visit.visitedAt),
      source: "Walk-in",
      visitId: String(visit._id),
      logs: [{ text: `Added from showroom visit (${visit.level})`, author: req.user.name }],
    });

    // Claim the visit atomically so a double-tap can never create two deals.
    const claimed = await Visit.findOneAndUpdate(
      { _id: visit._id, $or: [{ dealId: { $exists: false } }, { dealId: null }, { dealId: "" }] },
      { dealId: String(deal._id) },
      { new: true }
    );
    if (!claimed) {
      await Deal.findByIdAndDelete(deal._id);
      return res.status(409).json({ error: "Already in the pipeline" });
    }
    res.status(201).json({ visit: claimed, deal });
  } catch (err) { fail(res, err); }
});

// ── POST /api/visits/website-enquiry — website enquiry straight into the pipeline ──
// Staff enter these by hand (from Shopify, WhatsApp, Instagram, calls...). No Visit record:
// the Deal itself is the enquiry.
router.post("/website-enquiry", async (req, res) => {
  try {
    const b = req.body || {};
    const customerName = cleanStr(b.customerName, 80);
    if (!customerName) bad("Customer name is required.");
    const customerPhone = normalisePhone(b.customerPhone);
    const customerEmail = cleanStr(b.customerEmail, 120).toLowerCase();
    if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) bad("Enter a valid email address.");
    if (!customerPhone && !customerEmail) bad("Add a phone number or an email so we can follow up.");
    const enquiry = cleanStr(b.enquiry, 1000);
    if (!enquiry) bad("What are they asking about?");
    const source = WEB_SOURCES.includes(b.source) ? b.source : "Other";

    const deal = await Deal.create({
      customerName,
      customerPhone: customerPhone || undefined,
      customerEmail: customerEmail || undefined,
      channel: "Website",
      enquiry,
      estimatedValue: parseMoney(b.estimatedValue),
      salesperson: req.user.name,
      stage: "New Inquiry",
      lastContacted: isoDay(new Date()),
      source,
      logs: [{ text: `Website enquiry via ${source}`, author: req.user.name }],
    });
    res.status(201).json(deal);
  } catch (err) { fail(res, err); }
});

// ── DELETE /api/visits/:id — admin only ──
router.delete("/:id", async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Visit not found" });
    await Visit.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) { fail(res, err); }
});

module.exports = router;
