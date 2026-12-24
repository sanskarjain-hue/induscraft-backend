const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Deal = require("../models/Deal");
const Quote = require("../models/Quote");
const User = require("../models/User");
const { STORE_CHANNELS } = require("../utils/access");
const { withLegacy, normalizeStage } = require("../utils/dealStages");
const { OPEN_STAGES, lastActivityDay, todayIst } = require("../utils/staleDeals");

// ── STORE MANAGER: LEADS ────────────────────────────────────
// GET /api/stores/leads
//
// The open leads (New Inquiry, Warm, Cold, Negotiation) of every store the signed-in user manages
// (User.manages), whoever the salesperson is. An admin gets every store (available) so they can
// switch between stores on Home; manages is still their default selection. The Home "My stores" panel works out from these which
// follow-ups are due or overdue and which high-value leads have gone quiet. Orders don't need a route:
// the app already has them (a sales user's managed stores are part of their order access).
//
// A lead saved without a store counts under its salesperson's store when that person has exactly
// one store, as in the daily report. Old stage names are read as the new ones (dealStages.js).
//
// Who can call it: anyone who manages at least one store. QC and operations never see amounts, so they are refused.
// canOpen tells the app whether this user can open the lead in Leads (admin: all; others: their own).

router.get("/leads", auth, async (req, res) => {
  try {
    if (["qc", "operations"].includes(req.user.role)) return res.status(403).json({ error: "Not available for your role." });
    const me = await User.findById(req.user.id).select("name manages").lean();
    const manages = ((me && me.manages) || []).filter(c => STORE_CHANNELS.includes(c));
    const isAdmin = req.user.role === "admin";
    // An admin can look at any store (their own managed ones are just the default); everyone else
    // only the stores they manage.
    const available = isAdmin ? STORE_CHANNELS : manages;
    if (!available.length) return res.json({ today: todayIst(), manages: [], available: [], leads: [] });

    const rows = await Deal.find({ stage: { $in: withLegacy(OPEN_STAGES) } })
      .select("number customerName customerPhone channel salesperson stage estimatedValue nextFollowUp lastContacted logs createdAt updatedAt")
      .lean();

    let sole = new Map();
    if (rows.some(d => !d.channel)) {
      const reps = await User.find({ role: "sales" }).select("name stores").lean();
      for (const u of reps) {
        const s = (u.stores || []).filter(c => STORE_CHANNELS.includes(c));
        if (s.length === 1) sole.set(String(u.name || "").trim().toLowerCase(), s[0]);
      }
    }
    const storeOf = d => d.channel || sole.get(String(d.salesperson || "").trim().toLowerCase()) || "";
    const mine = rows.map(d => ({ d, store: storeOf(d) })).filter(x => available.includes(x.store));

    const quotes = mine.length
      ? await Quote.find({ dealId: { $in: mine.map(x => x.d._id) } }).select("dealId createdAt updatedAt").lean()
      : [];
    const byDeal = {};
    for (const q of quotes) (byDeal[String(q.dealId)] = byDeal[String(q.dealId)] || []).push(q);

    const myName = String((me && me.name) || "").trim().toLowerCase();
    const leads = mine.map(({ d, store }) => ({
      _id: d._id,
      number: d.number || "",
      customerName: d.customerName || "",
      customerPhone: d.customerPhone || "",
      store,
      salesperson: d.salesperson || "",
      stage: normalizeStage(d.stage),
      estimatedValue: Number(d.estimatedValue) || 0,
      nextFollowUp: d.nextFollowUp || "",
      lastContacted: d.lastContacted || "",
      createdAt: d.createdAt,
      lastActivity: lastActivityDay(d, byDeal[String(d._id)] || []),
      canOpen: isAdmin || String(d.salesperson || "").trim().toLowerCase() === myName,
    }));

    res.json({ today: todayIst(), manages, available, leads });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
