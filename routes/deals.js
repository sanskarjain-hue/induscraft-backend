const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const auth = require("../middleware/auth");
const Deal = require("../models/Deal");
const Quote = require("../models/Quote");
const { staleInfo, STALE_DAYS } = require("../utils/staleDeals");
const { withLegacy, normalizeStage } = require("../utils/dealStages");
const { quoteNudge, reviveNudge, dueStep, lostDay, REVIVE_REASONS, REVIVE_STEPS } = require("../utils/nudges");

// Keep in step with LOST_REASONS in the frontend (Pipeline.jsx).
const LOST_REASONS = ["Price", "Bought elsewhere", "Still planning", "No response", "Budget cut", "Other"];
const OPEN_STAGES = ["New Inquiry", "Warm", "Cold", "Negotiation"];
const IST_MS = 5.5 * 60 * 60 * 1000;
const istDate = (offsetDays = 0) => new Date(Date.now() + IST_MS + offsetDays * 86400000).toISOString().slice(0, 10);
const sameName = (a, b) => String(a || "").trim().replace(/\s+/g, " ").toLowerCase() === String(b || "").trim().replace(/\s+/g, " ").toLowerCase();

// Lost date and lost-lead reminders (see utils/nudges.js). A deal that is lost again starts its
// reminders afresh; a deal that is reopened drops both.
function markLost(deal) {
  deal.lostAt = new Date();
  deal.revival = undefined;
}
function clearLost(deal) {
  deal.lostAt = undefined;
  deal.revival = undefined;
}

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
      markLost(deal);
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

// ── FOLLOW-UP REMINDERS ("Needs action") ──────────────────
// GET /api/deals/nudges — quotes to chase and lost leads worth another call (rules: utils/nudges.js).
// A salesperson gets only their own (leads by salesperson; quotes by their lead's salesperson, or the
// salesperson on a quote without a lead). Admin gets everyone's. QC / accountant: refused.
router.get("/nudges", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin" && req.user.role !== "sales") return res.status(403).json({ error: "Not authorized" });
    const admin = req.user.role === "admin";
    const mine = name => admin || sameName(name, req.user.name);
    const now = new Date();

    const sentQuotes = await Quote.find({ status: "Sent", $or: [{ orderId: "" }, { orderId: null }, { orderId: { $exists: false } }] })
      .select("number dealId salesperson channel customer date validDays status orderId total sentAt followUpAt createdAt updatedAt").lean();
    const dealIds = [...new Set(sentQuotes.filter(q => q.dealId).map(q => String(q.dealId)))];
    const quoteDeals = dealIds.length ? await Deal.find({ _id: { $in: dealIds } }).lean() : [];
    const dealById = new Map(quoteDeals.map(d => [String(d._id), d]));
    const otherQuotes = dealIds.length ? await Quote.find({ dealId: { $in: dealIds } }).select("dealId createdAt updatedAt").lean() : [];
    const quotesByDeal = {};
    for (const q of otherQuotes) (quotesByDeal[String(q.dealId)] = quotesByDeal[String(q.dealId)] || []).push(q);

    const quotes = [];
    for (const q of sentQuotes) {
      const deal = q.dealId ? dealById.get(String(q.dealId)) : null;
      if (q.dealId && !deal) continue; // its lead was deleted
      if (deal) deal.stage = normalizeStage(deal.stage); // old stage names (lean query)
      const owner = deal ? deal.salesperson : q.salesperson;
      if (!mine(owner)) continue;
      const n = quoteNudge(q, deal, deal ? quotesByDeal[String(deal._id)] || [] : [], now);
      if (!n) continue;
      const cust = q.customer || {};
      quotes.push({
        ...n,
        quoteId: q._id, number: q.number, total: q.total || 0, channel: q.channel || (deal && deal.channel) || "",
        customerName: cust.name || (deal && deal.customerName) || "", customerPhone: cust.phone || (deal && deal.customerPhone) || "",
        dealId: deal ? deal._id : null, dealNumber: deal ? deal.number || "" : "", enquiry: deal ? deal.enquiry || "" : "",
        salesperson: owner || "",
      });
    }
    // Expiring first (soonest first), then the longest quiet, then biggest.
    quotes.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "expiring" ? -1 : 1)
      || (a.kind === "expiring" ? a.daysLeft - b.daysLeft : b.daysQuiet - a.daysQuiet) || b.total - a.total);

    const lostDeals = await Deal.find({ stage: "Lost", lostReason: { $in: REVIVE_REASONS }, "revival.dismissed": { $ne: true } }).lean();
    const revive = [];
    for (const d of lostDeals) {
      if (!mine(d.salesperson)) continue;
      const n = reviveNudge(d, now);
      if (!n) continue;
      revive.push({
        ...n, dealId: d._id, number: d.number || "", customerName: d.customerName, customerPhone: d.customerPhone || "",
        channel: d.channel || "", lostReason: d.lostReason, enquiry: d.enquiry || "", estimatedValue: d.estimatedValue || 0,
        salesperson: d.salesperson,
      });
    }
    revive.sort((a, b) => b.estimatedValue - a.estimatedValue || b.daysLost - a.daysLost);

    res.json({ quotes, revive, count: quotes.length + revive.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/deals/:id/revival { action } — answer a lost-lead reminder (sales on own deals, admin any).
//   "reopen"  -> back to Warm, follow-up today, lost reason / date cleared
//   "later"   -> called, still not ready: this reminder is done; the 60-day one can still come
//   "dismiss" -> not interested: no more reminders for this lead
const REVIVAL_ACTIONS = ["reopen", "later", "dismiss"];
router.post("/:id/revival", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin" && req.user.role !== "sales") return res.status(403).json({ error: "Not authorized" });
    const action = req.body && req.body.action;
    if (!REVIVAL_ACTIONS.includes(action)) return res.status(400).json({ error: "Unknown action" });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Deal not found" });
    const deal = await Deal.findById(req.params.id);
    if (!deal) return res.status(404).json({ error: "Deal not found" });
    if (req.user.role !== "admin" && !sameName(deal.salesperson, req.user.name)) return res.status(403).json({ error: "Not authorized" });
    if (deal.stage !== "Lost") return res.status(409).json({ error: `This lead is already ${deal.stage}` });

    const was = deal.lostReason || "";
    deal.lastContacted = istDate(0);
    if (action === "reopen") {
      deal.stage = "Warm";
      deal.lostReason = undefined;
      clearLost(deal);
      deal.nextFollowUp = istDate(0);
      deal.logs.push({ text: `Reopened from lost${was ? ` (was: ${was})` : ""}`, author: req.user.name });
    } else {
      const lost = lostDay(deal);
      const daysLost = lost ? Math.round((Date.parse(istDate(0)) - Date.parse(lost)) / 86400000) : REVIVE_STEPS[0];
      const step = Math.max(dueStep(daysLost), 1);
      if (!deal.lostAt && lost) deal.lostAt = new Date(Date.parse(lost + "T06:30:00.000Z")); // keep the date it was counted from
      if (action === "later") {
        deal.revival = { step: Math.max(step, Number(deal.revival && deal.revival.step) || 0), dismissed: false };
        deal.logs.push({ text: `Followed up on lost lead${was ? ` (${was})` : ""}: still not ready`, author: req.user.name });
      } else {
        deal.revival = { step: Math.max(step, Number(deal.revival && deal.revival.step) || 0), dismissed: true };
        deal.logs.push({ text: "Lost lead: not interested, no more reminders", author: req.user.name });
      }
    }
    deal.updatedAt = new Date();
    await deal.save();
    res.json(deal);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/deals/:id/whatsapp { template } — notes a WhatsApp message sent from the app (the message
// itself is sent from the person's own WhatsApp). Counts as contact today, any stage.
const WA_TEMPLATES = {
  visit: "Thanks for visiting",
  quote: "Quote sent",
  expiring: "Quote reminder",
  arrivals: "New arrivals",
  checkin: "Checking in",
  custom: "Message",
};
router.post("/:id/whatsapp", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin" && req.user.role !== "sales") return res.status(403).json({ error: "Not authorized" });
    const label = WA_TEMPLATES[req.body && req.body.template];
    if (!label) return res.status(400).json({ error: "Unknown message" });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Deal not found" });
    const deal = await Deal.findById(req.params.id);
    if (!deal) return res.status(404).json({ error: "Deal not found" });
    if (req.user.role !== "admin" && !sameName(deal.salesperson, req.user.name)) return res.status(403).json({ error: "Not authorized" });
    deal.lastContacted = istDate(0);
    deal.logs.push({ text: `WhatsApp sent: ${label}`, author: req.user.name });
    deal.updatedAt = new Date();
    await deal.save();
    res.json(deal);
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
    // The enquiry number can't be changed; the lost date and reminder state are kept by the server.
    const { number, lostAt, revival, ...changes } = req.body || {};
    const wasLost = deal.stage === "Lost";
    Object.assign(deal, changes);
    if (deal.stage === "Lost" && !wasLost) markLost(deal);
    else if (deal.stage !== "Lost" && wasLost) clearLost(deal);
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
      markLost(deal);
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
