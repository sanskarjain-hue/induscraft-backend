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
const { withLegacy, normalizeDeals } = require("../utils/dealStages");

const CONFIG_KEY = "commissionConfig";
const OPEN_STAGES = ["New Inquiry", "Warm", "Cold", "Negotiation"];
const COLD_DAYS = 7;
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
// Figures the detail panel can open (see build() below for what each one lists).
const METRICS = new Set(["revenue", "delivered", "inProgress", "enquiries", "pipeline", "negotiationPlus", "won", "lostStarted",
  "source", "person", "level", "interest", "walkInsNotAdded", "lostReason", "cold", "open", "openNegotiation",
  "commission", "commissionPrev", "unmatched"]);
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
// order that never reached delivery, or a cancelled one. Order value includes GST.
const countsAsRevenue = o => Number(o.value) > 0 && !o.cancelled && !(o.status === "archived" && !C.isDelivered(o));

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

// ── row shapes for the detail panel ──
const orderRow = o => ({
  key: o.id, id: o.id, customer: (o.customer && o.customer.name) || "", channel: o.channel || "Other",
  date: o.date || (o.createdAt ? new Date(o.createdAt).toISOString().slice(0, 10) : ""),
  salesperson: String(o.salesperson || "").trim(), value: round2(Number(o.value) || 0),
  status: C.isDelivered(o) ? "Delivered" : "In progress",
});
const dealRow = d => ({
  key: String(d._id), dealId: String(d._id), customer: d.customerName || "", salesperson: String(d.salesperson || "").trim(),
  stage: d.stage, source: d.source || "Not recorded", channel: d.channel || "", value: round2(Number(d.estimatedValue) || 0),
  created: d.createdAt ? new Date(d.createdAt).toISOString().slice(0, 10) : "", lastContacted: d.lastContacted || "",
  lostReason: d.lostReason || "",
});
const visitRow = v => ({
  key: String(v._id), kind: "Walk-in", date: v.visitedAt ? new Date(v.visitedAt).toISOString().slice(0, 10) : "",
  channel: v.channel || "", salesperson: v.salesperson || "", customer: v.customerName || "", level: v.level || "",
  interests: (v.interests || []).join(", "), inPipeline: v.dealId ? "Yes" : "No", dealId: v.dealId || null,
});

// Everything the overview shows, plus the rows behind each figure. The summary and the
// detail panel both come from here, so a list always adds up to the number it came from.
async function build(month, now) {
  const prev = C.shiftMonth(month, -1);
  const cfg = await loadConfig();

  const lo = new Date(C.monthBounds(prev).start.getTime() - 86400000);
  const hi = new Date(C.monthBounds(month).end.getTime() + 86400000);
  const orders = await Order.find({
    $or: [{ date: { $regex: `^(${prev}|${month})` } }, { createdAt: { $gte: lo, $lt: hi } }],
  }).select("id channel date createdAt salesperson value status cancelled customer.name items.stageIndex").lean();

  const b = C.monthBounds(month);
  const inMonth = (d, field) => { const t = d[field] ? new Date(d[field]) : null; return !!t && t >= b.start && t < b.end; };
  const DEAL_FIELDS = "customerName salesperson stage source visitId channel estimatedValue lastContacted lostReason createdAt updatedAt";
  const [users, dealsRaw, visitsRaw, openRaw, lostRaw, payoutsNow, payoutsPrev] = await Promise.all([
    User.find({ role: { $in: ["admin", "sales"] } }).select("name").lean(),
    Deal.find({ createdAt: { $gte: b.start, $lt: b.end } }).select(DEAL_FIELDS).lean(),
    Visit.find({ visitedAt: { $gte: b.start, $lt: b.end } }).select("channel level interests dealId customerName salesperson visitedAt").lean(),
    Deal.find({ stage: { $in: withLegacy(OPEN_STAGES) } }).select(DEAL_FIELDS).lean(),
    Deal.find({ stage: "Lost", updatedAt: { $gte: b.start, $lt: b.end } }).select(DEAL_FIELDS).lean(),
    Payout.find({ month, voided: { $ne: true } }),
    Payout.find({ month: prev, voided: { $ne: true } }),
  ]);
  // The queries already filter by date and stage; filtering again here costs nothing and keeps
  // the counts and the rows on exactly the same list.
  // Old stage names (before the June 2026 rename) count as their new ones.
  [dealsRaw, openRaw, lostRaw].forEach(normalizeDeals);
  const deals = dealsRaw.filter(d => inMonth(d, "createdAt"));
  const visits = visitsRaw.filter(v => inMonth(v, "visitedAt"));
  const openDeals = openRaw.filter(d => OPEN_STAGES.includes(d.stage));
  const lostDeals = lostRaw.filter(d => d.stage === "Lost" && inMonth(d, "updatedAt"));
  const names = users.map(u => u.name);

  // ── revenue ──
  const cur = revenueFor(orders, month), before = revenueFor(orders, prev);
  const prevByCh = new Map([...before.byChannel.values()].map(c => [c.channel, c.value]));
  const channels = [...cur.byChannel.values()]
    .map(c => ({ channel: c.channel, value: round2(c.value), orders: c.orders, share: pct(c.value, cur.total), prev: round2(prevByCh.get(c.channel) || 0) }))
    .sort((a, z) => z.value - a.value);
  const revenueOrders = orders.filter(o => C.orderMonth(o) === month && countsAsRevenue(o));

  // ── commission (showrooms + website, the agreed rules) ──
  const comp = C.computeMonth(orders, month, cfg, names);
  const compPrev = C.computeMonth(orders, prev, cfg, names);
  const sumP = (list, f) => round2(list.reduce((s, p) => s + f(p), 0));
  const paid = sumP(payoutsNow, p => p.amount);
  const earned = sumP(comp.people, p => p.earned);
  const prevEarned = sumP(compPrev.people, p => p.earned), prevPaid = sumP(payoutsPrev, p => p.amount);
  const people = comp.people.map(p => ({ key: p.key, name: p.name, sales: p.sales, rate: p.rate, commission: p.commission, orders: p.orderCount }));
  // Per person: earned, paid, unpaid. The tile's "unpaid" is total earned minus total paid.
  const commissionRows = (compM, payouts) => {
    const keys = new Set([...compM.people.map(p => p.key), ...payouts.map(p => p.key)]);
    return [...keys].map(k => {
      const p = compM.people.find(x => x.key === k);
      const e = p ? p.earned : 0, pd = sumP(payouts.filter(x => x.key === k), x => x.amount);
      const name = p ? p.name : ((payouts.find(x => x.key === k) || {}).name || k);
      return { key: k, personKey: k, name, earned: e, paid: pd, unpaid: round2(e - pd), pending: p ? p.pending : 0 };
    }).sort((a, z) => z.earned - a.earned);
  };

  // ── enquiries & funnel (everything that started this month) ──
  const direct = deals.filter(d => !d.visitId);
  const negPlus = deals.filter(d => d.stage === "Negotiation" || d.stage === "Won");
  const wonDeals = deals.filter(d => d.stage === "Won");
  const lostStarted = deals.filter(d => d.stage === "Lost");

  const bySource = new Map();
  for (const d of deals) {
    const s = d.source || "Not recorded";
    const r = bySource.get(s) || { source: s, deals: 0, won: 0, lost: 0 };
    r.deals++; if (d.stage === "Won") r.won++; if (d.stage === "Lost") r.lost++; bySource.set(s, r);
  }
  const byPerson = new Map();
  for (const d of deals) {
    const key = C.normName(d.salesperson);
    const r = byPerson.get(key) || { key, name: String(d.salesperson || "").trim(), deals: 0, won: 0 };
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

  const summary = {
    month, prev, closed: month < C.currentMonth(now),
    revenue: {
      total: cur.total, prevTotal: before.total, change: before.total > 0 ? pct(cur.total - before.total, before.total) : null,
      orders: cur.orders, prevOrders: before.orders, average: cur.orders ? round2(cur.total / cur.orders) : 0,
      delivered: cur.delivered, inProgress: cur.inProgress, channels,
    },
    commission: { earned, pending: sumP(comp.people, p => p.pending), paid, unpaid: round2(Math.max(0, earned - paid)), prevUnpaid: round2(Math.max(0, prevEarned - prevPaid)), people },
    unmatched: comp.unmatched,
    enquiries: {
      total: visits.length + direct.length, walkIns: visits.length, direct: direct.length,
      funnel: { enquiries: visits.length + direct.length, inPipeline: deals.length, negotiationPlus: negPlus.length, won: wonDeals.length, lost: lostStarted.length },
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
  };

  // metric (+ key) -> { kind, rows }. kind tells the panel which columns to show.
  const byDate = f => (a, z) => String(z[f]).localeCompare(String(a[f]));
  const O = list => ({ kind: "orders", rows: list.map(orderRow).sort(byDate("date")) });
  const D = list => ({ kind: "deals", rows: list.map(dealRow).sort(byDate("created")) });
  const V = list => ({ kind: "visits", rows: list.map(visitRow).sort(byDate("date")) });
  const metrics = {
    revenue: key => O(key ? revenueOrders.filter(o => (o.channel || "Other") === key) : revenueOrders),
    delivered: () => O(revenueOrders.filter(C.isDelivered)),
    inProgress: () => O(revenueOrders.filter(o => !C.isDelivered(o))),
    enquiries: key => {
      const v = key === "direct" ? [] : visits, d = key === "walkin" ? [] : direct;
      const rows = [...V(v).rows, ...D(d).rows.map(r => ({ ...r, kind: "Enquiry", date: r.created, level: "", interests: "", inPipeline: "Yes" }))];
      return { kind: "enquiries", rows: rows.sort(byDate("date")) };
    },
    pipeline: () => D(deals),
    negotiationPlus: () => D(negPlus),
    won: () => D(wonDeals),
    lostStarted: () => D(lostStarted),
    source: key => D(deals.filter(d => (d.source || "Not recorded") === key)),
    person: key => D(deals.filter(d => C.normName(d.salesperson) === key)),
    level: key => V(visits.filter(v => v.level === key)),
    interest: key => V(visits.filter(v => (v.interests || []).includes(key))),
    walkInsNotAdded: () => V(visits.filter(v => !v.dealId)),
    lostReason: key => D(lostDeals.filter(d => (d.lostReason || "Not recorded") === key)),
    cold: () => D(cold),
    open: () => D(openDeals),
    openNegotiation: () => D(openDeals.filter(d => d.stage === "Negotiation")),
    commission: () => ({ kind: "commission", rows: commissionRows(comp, payoutsNow) }),
    commissionPrev: () => ({ kind: "commission", rows: commissionRows(compPrev, payoutsPrev) }),
    unmatched: key => O(orders.filter(o => C.orderMonth(o) === month && C.countsForCommission(o, cfg) && C.normName(o.salesperson) === C.normName(key))),
  };
  return { summary, metrics };
}

function parseMonth(req, now) {
  const month = req.query.month === undefined || req.query.month === "" ? C.currentMonth(now) : req.query.month;
  return C.isMonth(month) ? month : null;
}

// GET /api/overview?month=YYYY-MM  (default: this month)
router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const month = parseMonth(req, now);
    if (!month) return res.status(400).json({ error: "month must look like 2026-11" });
    res.json((await build(month, now)).summary);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/overview/detail?month=YYYY-MM&metric=revenue&key=Bangalore — the rows behind one figure.
router.get("/detail", async (req, res) => {
  try {
    const now = new Date();
    const month = parseMonth(req, now);
    if (!month) return res.status(400).json({ error: "month must look like 2026-11" });
    const metric = String(req.query.metric || "");
    if (!METRICS.has(metric)) return res.status(400).json({ error: "Unknown figure" });
    const { metrics } = await build(month, now);
    const key = typeof req.query.key === "string" ? req.query.key : "";
    res.json({ month, metric, key, ...metrics[metric](key) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
