const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Deal = require("../models/Deal");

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
    const deal = new Deal({ ...req.body, salesperson: req.body.salesperson || req.user.name });
    await deal.save();
    res.status(201).json(deal);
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
    Object.assign(deal, req.body);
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
