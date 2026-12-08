const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const auth = require("../middleware/auth");
const Deal = require("../models/Deal");
const Quote = require("../models/Quote");
const { staleInfo, STALE_DAYS } = require("../utils/staleDeals");
const { withLegacy } = require("../utils/dealStages");

// Keep in step with LOST_REASONS in the frontend (Pipeline.jsx).
const LOST_REASONS = ["Price", "Bought elsewhere", "Still planning", "No response", "Budget cut", "Other"];
const OPEN_STAGES = ["New Inquiry", "Warm", "Cold", "Negotiation"];
const IST_MS = 5.5 * 60 * 60 * 1000;
const istDate = (offsetDays = 0) => new Date(Date.now() + IST_MS + offsetDays * 86400000).toISOString().slice(0, 10);
const sameName = (a, b) => String(a || "").trim().replace(/\s+/g, " ").toLowerCase() === String(b || "").trim().replace(/\s+/g, " ").toLowerCase();

// GET /api/deals — salesperson sees own, admin sees all
router.get("/", auth, async (req, res) => {
  try {
    const filter = req.user.role === "admin" ? {} : { salesperson: req.user.name };
    const deals = await Deal.find(filter).sort({ updatedAt: -1 });
    res.json(deals);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/deals — create deal
router.post("/", auth, async (req, res) => {
  try {
    // The enquiry number is given by the server (utils/dealNumber.js), never taken from the client.
    const { number, ...body } = req.body || {};
    const deal = new Deal({ ...body, salesperson: body.salesperson || req.user.name });
    await deal.save();
    res.status(201).json(deal);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── STALE DEALS (admin) ─────────────────────────────────────
// Open deals with no activity in the last STALE_DAYS days and no follow-up date still ahead.
// See utils/staleDeals.js for what counts as activity.
const STALE_REASON = "No response";

async function findStale(ids) {
  const filter = { stage: { $in: withLegacy(OPEN_STAGES) } }; // old stage names too (renamed on load)
  if (ids) filter._id = { $in: ids };
  const deals = await Deal.find(filter);
  const quotes = deals.length
    ? await Quote.find({ dealId: { $in: deals.map(d => d._id) } }).select("dealId createdAt updatedAt").lean()
    : [];
  const byDeal = {};
  for (const q of quotes) (byDeal[String(q.dealId)] = byDeal[String(q.dealId)] || []).push(q);
  const now = new Date();
  const out = [];
  for (const d of deals) {
    const info = staleInfo(d, byDeal[String(d._id)] || [], now);
    if (info) out.push({ deal: d, ...info });
  }
  return out;
}

// GET /api/deals/stale — preview list for the admin. Changes nothing.
router.get("/stale", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
    const stale = await findStale();
    stale.sort((a, b) => b.daysQuiet - a.daysQuiet);
    res.json({
      days: STALE_DAYS,
      reason: STALE_REASON,
      deals: stale.map(({ deal, lastActivity, daysQuiet }) => ({
        _id: deal._id,
        customerName: deal.customerName,
        customerPhone: deal.customerPhone,
        salesperson: deal.salesperson,
        stage: deal.stage,
        channel: deal.channel,
        estimatedValue: deal.estimatedValue,
        nextFollowUp: deal.nextFollowUp,
        lastActivity,
        daysQuiet,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/deals/close-stale { ids: [...] } — admin only. Marks the given deals Lost ("No response"),
// but only those that are STILL stale right now; anything that got activity, a future follow-up
// or was closed since the preview is skipped and reported back.
router.post("/close-stale", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
    const ids = Array.isArray(req.body && req.body.ids) ? [...new Set(req.body.ids.map(String))] : [];
    if (!ids.length) return res.status(400).json({ error: "No deals selected" });
    if (ids.length > 1000) return res.status(400).json({ error: "Too many deals at once (max 1000)" });
    if (ids.some(id => !mongoose.isValidObjectId(id))) return res.status(400).json({ error: "Invalid deal id" });

    const stale = await findStale(ids);
    const staleIds = new Set(stale.map(s => String(s.deal._id)));
    const closed = [];
    for (const { deal, daysQuiet } of stale) {
      deal.stage = "Lost";
      deal.lostReason = STALE_REASON;
      deal.nextFollowUp = undefined;
      deal.logs.push({ text: `Auto-closed: no activity in ${daysQuiet} days. Marked lost: ${STALE_REASON}`, author: req.user.name });
      deal.updatedAt = new Date();
      await deal.save();
      closed.push(String(deal._id));
    }
    const skipped = ids.filter(id => !staleIds.has(id));
    res.json({ closed, skipped });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/deals/:id — update stage, lastContacted, lostReason, linkedOrderId
router.patch("/:id", auth, async (req, res) => {
  try {
    const deal = await Deal.findById(req.params.id);
    if (!deal) return res.status(404).json({ error: "Deal not found" });
    // Salesperson can only update their own deals
    if (req.user.role !== "admin" && deal.salesperson !== req.user.name)
      return res.status(403).json({ error: "Not authorized" });
    const { number, ...changes } = req.body || {}; // the enquiry number can't be changed
    Object.assign(deal, changes);
    deal.updatedAt = new Date();
    await deal.save();
    res.json(deal);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/deals/:id/called — one-tap "I called them".
//   { days: 1..90 }               -> sets lastContacted = today (IST) and nextFollowUp = today + days
//   { lost: true, reason: "..." } -> closes the deal as Lost with a reason (reason must be one of LOST_REASONS)
//   { note: "..." }               -> optional, added to the activity log (max 500 chars)
// Sales and admin only; a salesperson can only do this on their own deals. Won/Lost deals are refused.
router.post("/:id/called", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin" && req.user.role !== "sales") return res.status(403).json({ error: "Not authorized" });
    const body = req.body || {};
    const lost = body.lost === true;
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
    if (lost) {
      if (!LOST_REASONS.includes(body.reason)) return res.status(400).json({ error: "Pick a reason the deal was lost" });
    } else if (!Number.isInteger(body.days) || body.days < 1 || body.days > 90) {
      return res.status(400).json({ error: "days must be a whole number from 1 to 90" });
    }

    const deal = await Deal.findById(req.params.id);
    if (!deal) return res.status(404).json({ error: "Deal not found" });
    if (req.user.role !== "admin" && !sameName(deal.salesperson, req.user.name))
      return res.status(403).json({ error: "Not authorized" });
    if (!OPEN_STAGES.includes(deal.stage)) return res.status(409).json({ error: `This deal is already ${deal.stage}` });

    deal.lastContacted = istDate(0);
    if (lost) {
      deal.stage = "Lost";
      deal.lostReason = body.reason;
      deal.nextFollowUp = undefined;
      deal.logs.push({ text: `Marked lost: ${body.reason}${note ? `. ${note}` : ""}`, author: req.user.name });
    } else {
      deal.nextFollowUp = istDate(body.days);
      deal.logs.push({ text: note ? `Called. ${note}` : "Called", author: req.user.name });
    }
    deal.updatedAt = new Date();
    await deal.save();
    res.json(deal);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/deals/:id/log — append a log entry
router.post("/:id/log", auth, async (req, res) => {
  try {
    const deal = await Deal.findById(req.params.id);
    if (!deal) return res.status(404).json({ error: "Deal not found" });
    deal.logs.push({ text: req.body.text, author: req.user.name });
    deal.updatedAt = new Date();
    await deal.save();
    res.json(deal);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/deals/:id — admin only
router.delete("/:id", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
    await Deal.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
