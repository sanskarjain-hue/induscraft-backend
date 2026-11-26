const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Order = require("../models/Order");
const Deal = require("../models/Deal");
const Visit = require("../models/Visit");
const User = require("../models/User");
const Setting = require("../models/Setting");
const Payout = require("../models/Payout");
const C = require("../utils/commission");

const CONFIG_KEY = "commissionConfig";
const OPEN_STAGES = ["New Inquiry", "Warm", "Cold", "Negotiation"];
const COLD_DAYS = 7;
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

router.use(auth, (req, res, next) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  next();
});

async function loadConfig() {
  const doc = await Setting.findOne({ key: CONFIG_KEY });
  try { return C.cleanConfig(doc && doc.value); } catch (e) { return C.DEFAULT_CONFIG; }
}

// Revenue counts every channel (Wholesale included) and every salesperson, but not an archived
// order that never reached delivery. Order value includes GST.
const countsAsRevenue = o => Number(o.value) > 0 && !(o.status === "archived" && !C.isDelivered(o));

function revenueFor(orders, month) {
  const mine = orders.filter(o => C.orderMonth(o) === month && countsAsRevenue(o));
  const byChannel = new Map();
  let total = 0, delivered = 0;
  for (const o of mine) {
    const v = Number(o.value);
    total += v;
    if (C.isDelivered(o)) delivered += v;
    const ch = o.channel || "Other";
    const c = byChannel.get(ch) || { channel: ch, value: 0, orders: 0 };
    c.value += v; c.orders += 1; byChannel.set(ch, c);
  }
  return { total: round2(total), delivered: round2(delivered), inProgress: round2(total - delivered), orders: mine.length, byChannel };
}

// GET /api/overview?month=YYYY-MM  (default: this month)
router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const month = req.query.month === undefined ? C.currentMonth(now) : req.query.month;
    if (!C.isMonth(month)) return res.status(400).json({ error: "month must look like 2026-11" });
    const prev = C.shiftMonth(month, -1);
    const cfg = await loadConfig();

    const lo = new Date(C.monthBounds(prev).start.getTime() - 86400000);
    const hi = new Date(C.monthBounds(month).end.getTime() + 86400000);
    const orders = await Order.find({
      $or: [{ date: { $regex: `^(${prev}|${month})` } }, { createdAt: { $gte: lo, $lt: hi } }],
    }).select("id channel date createdAt salesperson value status customer.name items.stageIndex").lean();

    const b = C.monthBounds(month);
    const [users, deals, visits, openDeals, lostDeals, payoutsNow, payoutsPrev] = await Promise.all([
      User.find({ role: { $in: ["admin", "sales"] } }).select("name").lean(),
      Deal.find({ createdAt: { $gte: b.start, $lt: b.end } }).select("salesperson stage source visitId channel").lean(),
      Visit.find({ visitedAt: { $gte: b.start, $lt: b.end } }).select("channel level interests dealId").lean(),
      Deal.find({ stage: { $in: OPEN_STAGES } }).select("stage estimatedValue lastContacted createdAt").lean(),
      Deal.find({ stage: "Lost", updatedAt: { $gte: b.start, $lt: b.end } }).select("lostReason").lean(),
      Payout.find({ month, voided: { $ne: true } }),
      Payout.find({ month: prev, voided: { $ne: true } }),
    ]);
    const names = users.map(u => u.name);

    // ── revenue ──
    const cur = revenueFor(orders, month), before = revenueFor(orders, prev);
    const prevByCh = new Map([...before.byChannel.values()].map(c => [c.channel, c.value]));
    const channels = [...cur.byChannel.values()]
      .map(c => ({ channel: c.channel, value: round2(c.value), orders: c.orders, share: pct(c.value, cur.total), prev: round2(prevByCh.get(c.channel) || 0) }))
      .sort((a, z) => z.value - a.value);

    // ── commission (showrooms + website, the agreed rules) ──
    const comp = C.computeMonth(orders, month, cfg, names);
    const compPrev = C.computeMonth(orders, prev, cfg, names);
    const sumP = (list, f) => round2(list.reduce((s, p) => s + f(p), 0));
    const paid = sumP(payoutsNow, p => p.amount);
    const earned = sumP(comp.people, p => p.earned);
    const prevEarned = sumP(compPrev.people, p => p.earned), prevPaid = sumP(payoutsPrev, p => p.amount);
    const people = comp.people.map(p => ({ key: p.key, name: p.name, sales: p.sales, rate: p.rate, commission: p.commission, orders: p.orderCount }));

    // ── enquiries & funnel (everything that started this month) ──
    const direct = deals.filter(d => !d.visitId);
    const enquiries = visits.length + direct.length;
    const inPipeline = deals.length;
    const negotiationPlus = deals.filter(d => d.stage === "Negotiation" || d.stage === "Won").length;
    const won = deals.filter(d => d.stage === "Won").length;
    const lost = deals.filter(d => d.stage === "Lost").length;

    const bySource = new Map();
    for (const d of deals) {
      const s = d.source || "Not recorded";
      const r = bySource.get(s) || { source: s, deals: 0, won: 0, lost: 0 };
      r.deals++; if (d.stage === "Won") r.won++; if (d.stage === "Lost") r.lost++; bySource.set(s, r);
    }
    const byPerson = new Map();
    for (const d of deals) {
      const key = C.normName(d.salesperson);
      const r = byPerson.get(key) || { name: String(d.salesperson || "").trim(), deals: 0, won: 0 };
      r.deals++; if (d.stage === "Won") r.won++; byPerson.set(key, r);
    }
    const levels = { Hot: 0, Interested: 0, Browsing: 0 };
    const interestCount = new Map();
    for (const v of visits) {
      if (levels[v.level] !== undefined) levels[v.level]++;
      for (const i of v.interests || []) interestCount.set(i, (interestCount.get(i) || 0) + 1);
    }
    const lostReasons = new Map();
    for (const d of lostDeals) { const r = d.lostReason || "Not recorded"; lostReasons.set(r, (lostReasons.get(r) || 0) + 1); }

    // ── attention (right now, regardless of month) ──
    const cold = openDeals.filter(d => {
      const last = d.lastContacted || d.createdAt;
      return last && Math.floor((now - new Date(last)) / 86400000) >= COLD_DAYS;
    });
    const sumVal = list => round2(list.reduce((s, d) => s + (Number(d.estimatedValue) || 0), 0));

    res.json({
      month, prev, closed: month < C.currentMonth(now),
      revenue: {
        total: cur.total, prevTotal: before.total, change: before.total > 0 ? pct(cur.total - before.total, before.total) : null,
        orders: cur.orders, prevOrders: before.orders, average: cur.orders ? round2(cur.total / cur.orders) : 0,
        delivered: cur.delivered, inProgress: cur.inProgress, channels,
      },
      commission: { earned, pending: sumP(comp.people, p => p.pending), paid, unpaid: round2(Math.max(0, earned - paid)), prevUnpaid: round2(Math.max(0, prevEarned - prevPaid)), people },
      unmatched: comp.unmatched,
      enquiries: {
        total: enquiries, walkIns: visits.length, direct: direct.length,
        funnel: { enquiries, inPipeline, negotiationPlus, won, lost },
        walkInsNotAdded: visits.filter(v => !v.dealId).length,
        levels,
        topInterests: [...interestCount.entries()].map(([name, count]) => ({ name, count })).sort((a, z) => z.count - a.count).slice(0, 5),
        bySource: [...bySource.values()].sort((a, z) => z.deals - a.deals),
        byPerson: [...byPerson.values()].sort((a, z) => z.deals - a.deals),
        lostReasons: [...lostReasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, z) => z.count - a.count),
      },
      attention: {
        openDeals: openDeals.length, openValue: sumVal(openDeals),
        negotiationValue: sumVal(openDeals.filter(d => d.stage === "Negotiation")),
        goingCold: { count: cold.length, value: sumVal(cold), days: COLD_DAYS },
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
