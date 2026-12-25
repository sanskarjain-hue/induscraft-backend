const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Order = require("../models/Order");
const User = require("../models/User");
const Setting = require("../models/Setting");
const Payout = require("../models/Payout");
const Flag = require("../models/CommissionFlag");
const C = require("../utils/commission");

const CONFIG_KEY = "commissionConfig";
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Admin only: this is where money is recorded as paid.
router.use(auth, (req, res, next) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  next();
});

async function loadConfig() {
  const doc = await Setting.findOne({ key: CONFIG_KEY });
  try { return C.cleanConfig(doc && doc.value); } catch (e) { return C.DEFAULT_CONFIG; }
}

// A month can be paid once it is over (India time).
const isClosed = (month, now = new Date()) => month < C.currentMonth(now);

async function loadMonth(month) {
  const cfg = await loadConfig();
  const lo = new Date(C.monthBounds(month).start.getTime() - 86400000);
  const hi = new Date(C.monthBounds(month).end.getTime() + 86400000);
  const orders = await Order.find({
    channel: { $in: cfg.channels },
    $or: [{ date: { $regex: `^${month}` } }, { createdAt: { $gte: lo, $lt: hi } }],
  }).select("id channel date createdAt salesperson value status cancelled customer.name items.stageIndex").lean();
  const users = await User.find({ role: { $in: ["admin", "sales"] } }).select("name").lean();
  const computed = C.computeMonth(orders, month, cfg, users.map(u => u.name));
  const payouts = await Payout.find({ month, voided: { $ne: true } });
  const ids = computed.people.flatMap(p => p.orders.map(o => o.id));
  const flagList = ids.length ? await Flag.find({ active: true, orderId: { $in: ids } }) : [];
  const flags = new Map(flagList.map(f => [f.orderId, f]));
  return { cfg, computed, payouts, flags };
}

// The order fields the Payouts screen and its detail panel need.
const brief = o => ({ id: o.id, customer: o.customer, date: o.date, value: o.value, commission: o.commission });

// What can be paid to one person right now: delivered orders of the month that no live payout covers.
function figures(person, payouts, flags = new Map()) {
  const mine = payouts.filter(p => p.key === person.key);
  const paidIds = new Set(mine.flatMap(p => p.orders.map(o => o.id)));
  const readyOrders = person.orders.filter(o => o.delivered && !paidIds.has(o.id) && o.commission > 0);
  // A flagged order is held back until an admin clears it.
  const payableOrders = readyOrders.filter(o => !flags.has(o.id));
  const heldOrders = readyOrders.filter(o => flags.has(o.id));
  const waitingOrders = person.orders.filter(o => !o.delivered && o.commission > 0);
  return {
    key: person.key, name: person.name, rate: person.rate, sales: person.sales, orderCount: person.orderCount,
    payable: { amount: round2(payableOrders.reduce((s, o) => s + o.commission, 0)), orders: payableOrders.map(brief) },
    waiting: { amount: round2(waitingOrders.reduce((s, o) => s + o.commission, 0)), count: waitingOrders.length, orders: waitingOrders.map(brief) },
    held: { amount: round2(heldOrders.reduce((s, o) => s + o.commission, 0)), count: heldOrders.length, orders: heldOrders.map(o => ({ ...brief(o), reason: (flags.get(o.id) || {}).reason || "" })) },
    paid: {
      amount: round2(mine.reduce((s, p) => s + p.amount, 0)),
      payouts: mine.sort((a, b) => a.batch - b.batch).map(p => ({ id: String(p._id), batch: p.batch, amount: p.amount, paidAt: p.paidAt, paidBy: p.paidBy, reference: p.reference || "", orderCount: p.orders.length })),
    },
  };
}

// ── GET /api/payouts?month=YYYY-MM  (default: last month) ──
router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const month = req.query.month === undefined ? C.shiftMonth(C.currentMonth(now), -1) : req.query.month;
    if (!C.isMonth(month)) return res.status(400).json({ error: "month must look like 2026-11" });

    const { computed, payouts, flags } = await loadMonth(month);
    const people = computed.people.map(p => figures(p, payouts, flags));
    // Someone who was paid but no longer has counting orders (an order was edited afterwards) must still show.
    for (const key of new Set(payouts.map(p => p.key))) {
      if (people.some(p => p.key === key)) continue;
      const mine = payouts.filter(p => p.key === key);
      people.push({ ...figures({ key, name: mine[0].name, rate: mine[0].rate || 0, sales: 0, orderCount: 0, orders: [] }, payouts) });
    }
    const sum = f => round2(people.reduce((s, p) => s + f(p), 0));
    res.json({
      month, closed: isClosed(month, now), currentMonth: C.currentMonth(now),
      people, unmatched: computed.unmatched,
      totals: { payable: sum(p => p.payable.amount), waiting: sum(p => p.waiting.amount), paid: sum(p => p.paid.amount), held: sum(p => p.held.amount) },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/payouts  { month, key, expectedAmount, reference? } ──
// Pays everything that is payable for that person right now. expectedAmount is what the admin was
// looking at; if the figure has moved since (a delivery, an edited order) nothing is paid and the new
// figure is returned, so money is never recorded against a number nobody saw.
router.post("/", async (req, res) => {
  try {
    const { month, key, expectedAmount } = req.body || {};
    const reference = typeof req.body.reference === "string" ? req.body.reference.trim().slice(0, 200) : "";
    if (!C.isMonth(month)) return res.status(400).json({ error: "month must look like 2026-11" });
    if (typeof key !== "string" || !key) return res.status(400).json({ error: "Pick who is being paid" });
    if (typeof expectedAmount !== "number" || !isFinite(expectedAmount)) return res.status(400).json({ error: "expectedAmount is required" });
    if (!isClosed(month)) return res.status(400).json({ error: "This month is still open. Payouts start once it has ended." });

    const { computed, payouts, flags } = await loadMonth(month);
    const person = computed.people.find(p => p.key === key);
    if (!person) return res.status(404).json({ error: "No commission found for that person this month" });
    const f = figures(person, payouts, flags);
    if (f.payable.orders.length === 0 || f.payable.amount <= 0) {
      const why = f.held.count > 0 ? `Nothing left to pay. ${f.held.count} flagged ${f.held.count === 1 ? "order is" : "orders are"} on hold.` : "Nothing left to pay for this person";
      return res.status(409).json({ error: why, payable: f.payable.amount });
    }
    if (Math.abs(f.payable.amount - expectedAmount) > 0.005)
      return res.status(409).json({ error: `The amount changed to ₹${f.payable.amount.toLocaleString("en-IN")}. Review it and try again.`, payable: f.payable.amount });

    // batch counts voided ones too, so a number is never reused.
    const all = await Payout.find({ month, key });
    const batch = all.reduce((m, p) => Math.max(m, p.batch), 0) + 1;
    try {
      const doc = await Payout.create({
        month, key, name: person.name, batch, amount: f.payable.amount, rate: person.rate,
        orders: f.payable.orders.map(o => ({ id: o.id, commission: o.commission })),
        reference, paidBy: req.user.name, paidAt: new Date(),
      });
      res.status(201).json({ id: String(doc._id), batch, amount: doc.amount });
    } catch (e) {
      if (e && e.code === 11000) return res.status(409).json({ error: "Someone just recorded a payout for this person. Reload to see it." });
      throw e;
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/payouts/person?month=YYYY-MM&key=name — every order behind one person's commission ──
// status per order: paid (in a payout), held (flagged, ready to pay), payable (ready to pay),
// waiting (not delivered yet), none (earns nothing yet, below the first slab).
router.get("/person", async (req, res) => {
  try {
    const { month, key } = req.query;
    if (!C.isMonth(month)) return res.status(400).json({ error: "month must look like 2026-11" });
    if (typeof key !== "string" || !key) return res.status(400).json({ error: "key is required" });
    const { computed, payouts, flags } = await loadMonth(month);
    const person = computed.people.find(p => p.key === key);
    if (!person) return res.status(404).json({ error: "No orders counted toward commission for that person this month" });
    const paidIds = new Set(payouts.filter(p => p.key === key).flatMap(p => p.orders.map(o => o.id)));
    const orders = person.orders.map(o => {
      const f = flags.get(o.id);
      let status = "none";
      if (paidIds.has(o.id)) status = "paid";
      else if (o.delivered && o.commission > 0) status = f ? "held" : "payable";
      else if (!o.delivered && o.commission > 0) status = "waiting";
      return { ...o, status, flag: f ? { reason: f.reason || "", by: f.flaggedBy || "", at: f.flaggedAt || null } : null };
    });
    const fig = figures(person, payouts, flags);
    res.json({
      month, closed: isClosed(month), key, name: person.name, rate: person.rate, sales: person.sales,
      commission: person.commission, earned: person.earned, pending: person.pending,
      payable: fig.payable.amount, held: fig.held.amount, paid: fig.paid.amount, orders,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/payouts/flags  { orderId, reason } — hold an order's commission for review ──
router.post("/flags", async (req, res) => {
  try {
    const orderId = typeof (req.body || {}).orderId === "string" ? req.body.orderId.trim() : "";
    const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
    if (!orderId) return res.status(400).json({ error: "orderId is required" });
    if (reason.length < 3) return res.status(400).json({ error: "Add a short reason so you remember why it was flagged" });
    if (reason.length > 300) return res.status(400).json({ error: "Keep the reason under 300 characters" });
    if (!(await Order.findOne({ id: orderId }))) return res.status(404).json({ error: "Order not found" });

    const now = new Date();
    const entry = { action: "flag", by: req.user.name, at: now, note: reason };
    let doc = await Flag.findOne({ orderId });
    if (doc && doc.active) return res.status(409).json({ error: "This order is already flagged" });
    if (doc) {
      doc.active = true; doc.reason = reason; doc.flaggedBy = req.user.name; doc.flaggedAt = now; doc.clearedBy = undefined; doc.clearedAt = undefined;
      doc.history.push(entry);
      await doc.save();
    } else {
      try { doc = await Flag.create({ orderId, active: true, reason, flaggedBy: req.user.name, flaggedAt: now, history: [entry] }); }
      catch (e) { if (e && e.code === 11000) return res.status(409).json({ error: "This order is already flagged" }); throw e; }
    }
    res.status(201).json({ orderId, active: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/payouts/flags/:orderId  { note? } — clear a flag; the order is payable again ──
router.delete("/flags/:orderId", async (req, res) => {
  try {
    const doc = await Flag.findOne({ orderId: req.params.orderId });
    if (!doc || !doc.active) return res.status(404).json({ error: "This order isn't flagged" });
    const note = typeof (req.body || {}).note === "string" ? req.body.note.trim().slice(0, 300) : "";
    doc.active = false; doc.clearedBy = req.user.name; doc.clearedAt = new Date();
    doc.history.push({ action: "clear", by: req.user.name, at: doc.clearedAt, note });
    await doc.save();
    res.json({ orderId: doc.orderId, active: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/payouts/:id  { reason? } — void a payout recorded by mistake ──
// Kept on file (voided), and its orders become payable again.
router.delete("/:id", async (req, res) => {
  try {
    const p = await Payout.findById(req.params.id);
    if (!p) return res.status(404).json({ error: "Payout not found" });
    if (p.voided) return res.status(409).json({ error: "Already voided" });
    p.voided = true; p.voidedAt = new Date(); p.voidedBy = req.user.name;
    p.voidReason = typeof (req.body || {}).reason === "string" ? req.body.reason.trim().slice(0, 200) : "";
    await p.save();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
