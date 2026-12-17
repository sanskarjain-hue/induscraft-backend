const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Order = require("../models/Order");
const Deal = require("../models/Deal");
const User = require("../models/User");
const Visit = require("../models/Visit");
const { STORE_CHANNELS, getStores } = require("../utils/access");

// ── DAILY REPORT ────────────────────────────────────────────
// GET /api/reports/daily?channel=Bangalore   (or channel=all)
//
// What happened today (IST, from midnight up to now) in one store channel:
//   enquiries - Leads deals created today
//   payments  - every payment logged today (by when it was entered, loggedAt), on any order of the
//               channel, old or new, archived included
//   orders    - orders created today, archived included
//   walkIns   - showroom walk-ins logged today (by visit time): how many, how many left a phone
//               number, and how many are in Leads (added to the pipeline). Only showroom channels.
//
// Who can ask for what:
//   admin, accountant - any channel, or "all"
//   sales             - only the channels on their user record (User.stores); "all" = all of them
//   qc                - refused (QC never receives amounts)
//
// A deal saved without a channel (the field is optional on the Leads form) counts under its
// salesperson's store when that person has exactly one store; otherwise it only shows under "all"
// for admin / accountant.

const IST_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 86400000;

/** Today's IST date (YYYY-MM-DD) and its start/end as real instants. */
function istToday(now = new Date()) {
  const date = new Date(now.getTime() + IST_MS).toISOString().slice(0, 10);
  const start = new Date(Date.parse(date + "T00:00:00.000Z") - IST_MS);
  return { date, start, end: new Date(start.getTime() + DAY_MS) };
}

const inDay = (t, day) => {
  if (!t) return false;
  const ms = new Date(t).getTime();
  return Number.isFinite(ms) && ms >= day.start.getTime() && ms < day.end.getTime();
};
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);

router.get("/daily", auth, async (req, res) => {
  try {
    const role = req.user.role;
    if (!["admin", "accountant", "sales"].includes(role)) {
      return res.status(403).json({ error: "The daily report isn't available for your role." });
    }

    // Channels this user may report on.
    const stores = await getStores(req); // null = unrestricted
    const allowed = stores === null ? STORE_CHANNELS : STORE_CHANNELS.filter(c => stores.includes(c));
    if (allowed.length === 0) return res.status(403).json({ error: "You have no store assigned." });

    const asked = String(req.query.channel || "all");
    let channels;
    if (asked === "all") channels = allowed;
    else if (allowed.includes(asked)) channels = [asked];
    else return res.status(403).json({ error: "That store isn't one of yours." });
    const isAll = asked === "all";
    // Channel-less deals: only an unrestricted user's "all" report may include the ones we can't place.
    const includeUnplaced = isAll && stores === null;

    const day = istToday();

    // ── Enquiries ──
    const dealRows = await Deal.find({ createdAt: { $gte: day.start, $lt: day.end } })
      .select("number customerName channel salesperson source enquiry stage estimatedValue createdAt").lean();
    const todaysDeals = dealRows.filter(d => inDay(d.createdAt, day));

    // Fallback store for deals saved without a channel: the salesperson's only store.
    let soleStore = new Map();
    if (todaysDeals.some(d => !d.channel)) {
      const reps = await User.find({ role: "sales" }).select("name stores").lean();
      for (const u of reps) {
        const s = (u.stores || []).filter(c => STORE_CHANNELS.includes(c));
        if (s.length === 1) soleStore.set(String(u.name || "").trim().toLowerCase(), s[0]);
      }
    }
    const dealChannel = d => d.channel || soleStore.get(String(d.salesperson || "").trim().toLowerCase()) || "";

    const enquiries = todaysDeals
      .map(d => ({ ...d, channel: dealChannel(d) }))
      .filter(d => (d.channel ? channels.includes(d.channel) : includeUnplaced))
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
      .map(d => ({
        _id: d._id,
        number: d.number || "",
        customerName: d.customerName,
        channel: d.channel,
        salesperson: d.salesperson,
        source: d.source || "",
        enquiry: d.enquiry || "",
        createdAt: d.createdAt,
      }));

    // ── Orders and payments ── (only the fields the report needs: orders can be large)
    const orderRows = await Order.find({
      channel: { $in: channels },
      $or: [
        { createdAt: { $gte: day.start, $lt: day.end } },
        { "payments.loggedAt": { $gte: day.start, $lt: day.end } },
      ],
    }).select("id channel customer value payments createdAt salesperson status").lean();
    const mine = orderRows.filter(o => channels.includes(o.channel));

    const orders = mine
      .filter(o => inDay(o.createdAt, day))
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
      .map(o => ({
        id: o.id,
        channel: o.channel,
        customerName: (o.customer && o.customer.name) || "",
        value: num(o.value),
        salesperson: o.salesperson || "",
        status: o.status,
        createdAt: o.createdAt,
      }));

    const payments = [];
    for (const o of mine) {
      for (const p of o.payments || []) {
        if (!inDay(p.loggedAt, day)) continue;
        payments.push({
          orderId: o.id,
          channel: o.channel,
          customerName: (o.customer && o.customer.name) || "",
          amount: num(p.amount),
          mode: p.mode || "",
          date: p.date || "",
          by: p.by || "",
          loggedAt: p.loggedAt,
        });
      }
    }
    payments.sort((a, b) => new Date(a.loggedAt) - new Date(b.loggedAt));

    // ── Walk-ins ──
    const visitRows = await Visit.find({ visitedAt: { $gte: day.start, $lt: day.end } })
      .select("channel customerPhone dealId visitedAt").lean();
    const walk = { count: 0, withPhone: 0, toLeads: 0, byChannel: [] };
    const byCh = new Map();
    for (const v of visitRows) {
      if (!inDay(v.visitedAt, day) || !channels.includes(v.channel)) continue;
      const row = byCh.get(v.channel) || { channel: v.channel, count: 0, withPhone: 0, toLeads: 0 };
      const phone = String(v.customerPhone || "").replace(/\D/g, "").length >= 6;
      for (const r of [walk, row]) { r.count++; if (phone) r.withPhone++; if (v.dealId) r.toLeads++; }
      byCh.set(v.channel, row);
    }
    walk.byChannel = channels.filter(c => byCh.has(c)).map(c => byCh.get(c));

    res.json({
      date: day.date,
      generatedAt: new Date(),
      channel: isAll ? "all" : asked,
      channels,
      allowedChannels: allowed,
      enquiries: { count: enquiries.length, list: enquiries },
      payments: { count: payments.length, total: payments.reduce((s, p) => s + p.amount, 0), list: payments },
      orders: { count: orders.length, total: orders.reduce((s, o) => s + o.value, 0), list: orders },
      walkIns: walk,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.istToday = istToday;
