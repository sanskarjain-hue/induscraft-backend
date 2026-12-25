const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Order = require("../models/Order");
const Deal = require("../models/Deal");
const User = require("../models/User");
const Setting = require("../models/Setting");
const Payout = require("../models/Payout");
const Flag = require("../models/CommissionFlag");
const C = require("../utils/commission");
const { withLegacy, normalizeDeals } = require("../utils/dealStages");

const CONFIG_KEY = "commissionConfig";
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const OPEN_STAGES = ["New Inquiry", "Warm", "Negotiation"]; // deals still being worked
const GOING_COLD_DAYS = 7;

// Sales team and admin only. Salespeople only ever receive their own numbers (see GET /).
router.use(auth, (req, res, next) => {
  if (!["admin", "sales"].includes(req.user.role)) return res.status(403).json({ error: "Not authorized" });
  next();
});

// A bad stored setting must never take the meter down: fall back to the agreed defaults.
async function loadConfig() {
  const doc = await Setting.findOne({ key: CONFIG_KEY });
  try { return C.cleanConfig(doc && doc.value); } catch (e) { return C.DEFAULT_CONFIG; }
}

const publicConfig = cfg => ({ gstFactor: cfg.gstFactor, slabs: cfg.slabs, channels: cfg.channels });

// Where we are in a calendar month, in India time.
function calendarFor(month, now = new Date()) {
  const [y, m] = month.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const isCurrent = C.currentMonth(now) === month;
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const dayOfMonth = isCurrent ? ist.getUTCDate() : (month < C.currentMonth(now) ? daysInMonth : 0);
  return { isCurrent, daysInMonth, dayOfMonth, daysLeft: isCurrent ? daysInMonth - dayOfMonth + 1 : 0 };
}

const daysSince = (dateStr, now) => Math.floor((now - new Date(dateStr)) / 86400000);

// What the person's open deals could add, and how much is going cold. Current month only.
async function pipelineFor(name, sales, cfg, now) {
  const key = C.normName(name);
  const deals = normalizeDeals(await Deal.find({ stage: { $in: withLegacy(OPEN_STAGES) } }).select("salesperson stage estimatedValue lastContacted createdAt").lean())
    .filter(d => C.normName(d.salesperson) === key);
  const sum = list => list.reduce((s, d) => s + (Number(d.estimatedValue) || 0), 0);

  const negotiation = deals.filter(d => d.stage === "Negotiation");
  const cooling = deals.filter(d => {
    const last = d.lastContacted || d.createdAt;
    const days = last ? daysSince(last, now) : 0;
    return days >= GOING_COLD_DAYS;
  });
  const nv = sum(negotiation), cv = sum(cooling);
  return {
    negotiation: { count: negotiation.length, value: nv, ...C.whatIf(sales, nv, cfg) },
    goingCold: { count: cooling.length, value: cv, days: GOING_COLD_DAYS, ...C.whatIf(sales, cv, cfg) },
  };
}

// What has already been paid to this person for the month (shown on their meter).
async function payoutsFor(month, key) {
  const rows = await Payout.find({ month, key, voided: { $ne: true } });
  return rows.sort((a, b) => a.batch - b.batch).map(p => ({ amount: p.amount, paidAt: p.paidAt, reference: p.reference || "" }));
}

// ── GET /api/commission?month=YYYY-MM ──
router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const month = req.query.month === undefined ? C.currentMonth(now) : req.query.month;
    if (!C.isMonth(month)) return res.status(400).json({ error: "month must look like 2026-11" });
    const prev = C.shiftMonth(month, -1);

    const cfg = await loadConfig();

    // Pull this month and last month. The date field is free text on older orders, so also
    // take anything created around then; orderMonth() makes the final call per order.
    const lo = new Date(C.monthBounds(prev).start.getTime() - 86400000);
    const hi = new Date(C.monthBounds(month).end.getTime() + 86400000);
    const orders = await Order.find({
      channel: { $in: cfg.channels },
      $or: [{ date: { $regex: `^(${prev}|${month})` } }, { createdAt: { $gte: lo, $lt: hi } }],
    }).select("id channel date createdAt salesperson value status cancelled customer.name items.stageIndex").lean();

    const users = await User.find({ role: { $in: ["admin", "sales"] } }).select("name role").lean();
    const names = users.map(u => u.name);

    const cur = C.computeMonth(orders, month, cfg, names);
    const before = C.computeMonth(orders, prev, cfg, names);
    const prevOf = key => { const p = before.people.find(x => x.key === key); return { sales: p ? p.sales : 0, commission: p ? p.commission : 0 }; };

    // Orders an admin has put on hold. Salespeople only learn THAT an order is under review, never why.
    const ids = cur.people.flatMap(p => p.orders.map(o => o.id));
    const flagged = new Set((ids.length ? await Flag.find({ active: true, orderId: { $in: ids } }) : []).map(f => f.orderId));
    const mark = p => ({ ...p, orders: p.orders.map(o => ({ ...o, underReview: flagged.has(o.id) })) });

    const myKey = C.normName(req.user.name);
    const mine = mark(cur.people.find(p => p.key === myKey) || { key: myKey, name: req.user.name, ...C.summarise([], cfg) });
    const cal = calendarFor(month, now);

    const body = {
      month,
      calendar: cal,
      config: publicConfig(cfg),
      me: { ...mine, payouts: await payoutsFor(month, myKey) },
      prev: { month: prev, ...prevOf(myKey) },
      pipeline: cal.isCurrent ? await pipelineFor(req.user.name, mine.sales, cfg, now) : null,
    };

    if (req.user.role === "admin") {
      // Every salesperson gets a row, even with no orders yet this month (a ₹0 row), so the
      // team list doesn't shrink to whoever happens to have sold so far.
      const listed = new Set(cur.people.map(p => p.key));
      const idle = [];
      for (const u of users) {
        const key = C.normName(u.name);
        if (u.role !== "sales" || !key || listed.has(key)) continue;
        listed.add(key);
        idle.push({ key, name: String(u.name).trim().replace(/\s+/g, " "), ...C.summarise([], cfg) });
      }
      idle.sort((a, b) => a.name.localeCompare(b.name));
      body.people = [...cur.people, ...idle].map(p => ({ ...mark(p), flagged: p.orders.filter(o => flagged.has(o.id)).length, prev: prevOf(p.key) }));
      body.unmatched = cur.unmatched;
    }
    res.json(body);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/commission/config — slabs and rules (needed to draw the meter) ──
router.get("/config", async (req, res) => {
  try {
    res.json({ config: publicConfig(await loadConfig()), defaults: publicConfig(C.DEFAULT_CONFIG) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /api/commission/config — admin only ──
router.put("/config", async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
    let cfg;
    try { cfg = C.cleanConfig(req.body && req.body.config); } catch (e) { return res.status(400).json({ error: e.message }); }
    await Setting.findOneAndUpdate(
      { key: CONFIG_KEY },
      { value: cfg, updatedBy: req.user.name, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    res.json({ config: publicConfig(cfg) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
