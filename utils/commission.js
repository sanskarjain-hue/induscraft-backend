// Commission rules in one place. Pure functions only (no database, no Express), so the
// maths can be tested on its own and the route stays thin.
//
// The rules (agreed with Sanskar):
//  - An order counts toward the month in its order date, for the salesperson named on it.
//  - Each person's slab comes from THEIR OWN month total (GST-inclusive order values):
//      >= 7.15L -> 1%,  >= 10L -> 1.5%,  >= 15.75L -> 2%   (below 7.15L -> 0%)
//  - The slab rate applies to ALL of that month's ex-GST sales, not just the part above the
//    threshold, so crossing a slab makes the commission jump.
//  - Ex-GST sales = GST-inclusive value x gstFactor (0.82, as in the commission sheet).
//  - Only the configured channels earn commission (showrooms + Website; not Wholesale/B2B).
//  - An archived order that was never fully delivered does not count (treated as cancelled).
//  - An order cancelled with "Cancel order" never counts, delivered or not.
//  - "Earned" = commission on fully delivered orders. "Pending" = the rest. Paying it out
//    is a separate step (after the month closes) and is not handled here.

const STAGE_DELIVERED = 8; // keep in step with STAGES in the frontend data.js ("Delivered to customer")

const DEFAULT_CONFIG = {
  gstFactor: 0.82,
  slabs: [
    { from: 715000, rate: 1 },
    { from: 1000000, rate: 1.5 },
    { from: 1575000, rate: 2 },
  ],
  channels: ["Bangalore", "Pune", "Jodhpur", "Website"],
};

const ALL_CHANNELS = ["Bangalore", "Pune", "Jodhpur", "Website", "Wholesale"];
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const round2 = n => Math.round(n * 100) / 100;
const normName = s => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();

// ── config ────────────────────────────────────────────────
// Accepts anything (the stored setting or an admin's edit) and returns a safe config, or
// throws an Error with a message that can be shown to the admin.
function cleanConfig(input) {
  const src = input && typeof input === "object" ? input : {};
  const gstFactor = src.gstFactor === undefined ? DEFAULT_CONFIG.gstFactor : Number(src.gstFactor);
  if (!Number.isFinite(gstFactor) || gstFactor < 0.5 || gstFactor > 1) throw new Error("GST factor must be between 0.5 and 1.");

  const rawSlabs = src.slabs === undefined ? DEFAULT_CONFIG.slabs : src.slabs;
  if (!Array.isArray(rawSlabs) || rawSlabs.length === 0 || rawSlabs.length > 8) throw new Error("Add between 1 and 8 slabs.");
  const slabs = rawSlabs.map(s => ({ from: Number(s && s.from), rate: Number(s && s.rate) }));
  slabs.forEach(s => {
    if (!Number.isFinite(s.from) || s.from <= 0) throw new Error("Each slab needs a sales amount above 0.");
    if (!Number.isFinite(s.rate) || s.rate <= 0 || s.rate > 50) throw new Error("Each slab rate must be above 0% and at most 50%.");
  });
  for (let i = 1; i < slabs.length; i++) {
    if (slabs[i].from <= slabs[i - 1].from) throw new Error("Slab amounts must increase from one slab to the next.");
    if (slabs[i].rate <= slabs[i - 1].rate) throw new Error("Slab rates must increase from one slab to the next.");
  }

  const rawChannels = src.channels === undefined ? DEFAULT_CONFIG.channels : src.channels;
  if (!Array.isArray(rawChannels) || rawChannels.some(c => !ALL_CHANNELS.includes(c))) throw new Error("Unknown channel in the list.");
  const channels = ALL_CHANNELS.filter(c => rawChannels.includes(c));
  if (channels.length === 0) throw new Error("Pick at least one channel that earns commission.");

  return { gstFactor, slabs: slabs.map(s => ({ from: Math.round(s.from), rate: s.rate })), channels };
}

// ── months (always India time) ────────────────────────────
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const isMonth = m => typeof m === "string" && MONTH_RE.test(m);

function currentMonth(now = new Date()) {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 7);
}

function shiftMonth(month, delta) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

// First instant of the month and of the next month, as real Dates in India time.
function monthBounds(month) {
  const [y, m] = month.split("-").map(Number);
  return {
    start: new Date(Date.UTC(y, m - 1, 1) - IST_OFFSET_MS),
    end: new Date(Date.UTC(y, m, 1) - IST_OFFSET_MS),
  };
}

// The month an order belongs to: its order date if it has a valid one, else when it was created.
function orderMonth(order) {
  const d = order && order.date;
  if (typeof d === "string" && /^\d{4}-(0[1-9]|1[0-2])-\d{2}/.test(d)) return d.slice(0, 7);
  const created = order && order.createdAt ? new Date(order.createdAt) : null;
  if (created && !isNaN(created)) return new Date(created.getTime() + IST_OFFSET_MS).toISOString().slice(0, 7);
  return null;
}

// ── order facts ───────────────────────────────────────────
function isDelivered(order) {
  const items = (order && order.items) || [];
  return items.length > 0 && items.every(i => i && i.stageIndex === STAGE_DELIVERED);
}

function countsForCommission(order, cfg) {
  if (!order || !order.salesperson || !normName(order.salesperson)) return false;
  if (!cfg.channels.includes(order.channel)) return false;
  if (!(Number(order.value) > 0)) return false;
  if (order.cancelled) return false;
  if (order.status === "archived" && !isDelivered(order)) return false;
  return true;
}

// ── the ladder ────────────────────────────────────────────
// The slab a month total reaches (null below the first slab).
function slabFor(total, cfg) {
  let hit = null;
  for (const s of cfg.slabs) if (total >= s.from) hit = s;
  return hit;
}

function nextSlabAfter(total, cfg) {
  return cfg.slabs.find(s => s.from > total) || null;
}

// Commission for a month total (GST-inclusive) if every order were counted at that total's rate.
function commissionAt(total, cfg) {
  const slab = slabFor(total, cfg);
  return slab ? round2(total * cfg.gstFactor * slab.rate / 100) : 0;
}

// "What if these deals closed?" Used for the money-on-the-table line.
function whatIf(total, extra, cfg) {
  const before = commissionAt(total, cfg);
  const after = commissionAt(total + extra, cfg);
  const rateBefore = (slabFor(total, cfg) || { rate: 0 }).rate;
  const slab = slabFor(total + extra, cfg);
  return { gain: round2(after - before), newRate: slab ? slab.rate : 0, crossesSlab: (slab ? slab.rate : 0) > rateBefore };
}

// ── one person's month ────────────────────────────────────
function summarise(orders, cfg) {
  const sales = orders.reduce((s, o) => s + Number(o.value), 0);
  const slab = slabFor(sales, cfg);
  const rate = slab ? slab.rate : 0;
  const next = nextSlabAfter(sales, cfg);
  const commission = commissionAt(sales, cfg);

  const deliveredValue = orders.filter(isDelivered).reduce((s, o) => s + Number(o.value), 0);
  const earned = Math.min(commission, round2(deliveredValue * cfg.gstFactor * rate / 100));
  const pending = round2(commission - earned);

  const top = cfg.slabs[cfg.slabs.length - 1];
  return {
    sales: round2(sales),
    exGst: round2(sales * cfg.gstFactor),
    orderCount: orders.length,
    rate,
    commission,
    earned,
    pending,
    deliveredSales: round2(deliveredValue),
    next: next ? {
      from: next.from,
      rate: next.rate,
      remaining: round2(next.from - sales),
      commissionAtNext: commissionAt(next.from, cfg),
      // What the commission jumps by at the instant the next slab is crossed.
      jump: round2(next.from * cfg.gstFactor * (next.rate - rate) / 100),
    } : null,
    topSlabReached: sales >= top.from,
    orders: orders
      .map(o => ({
        id: o.id,
        customer: (o.customer && o.customer.name) || "",
        channel: o.channel,
        date: o.date || null,
        value: round2(Number(o.value)),
        delivered: isDelivered(o),
        commission: round2(Number(o.value) * cfg.gstFactor * rate / 100),
      }))
      .sort((a, b) => String(b.date).localeCompare(String(a.date))),
  };
}

// All people for one month. `orders` may include other months and ineligible orders; they are
// filtered here. `knownNames` are the names of real users, used to flag orders whose salesperson
// matches nobody (a typo or old name would otherwise silently earn nothing).
function computeMonth(orders, month, cfg, knownNames = []) {
  const byPerson = new Map();
  const unmatched = new Map();
  const known = new Set(knownNames.map(normName));

  for (const o of orders) {
    if (orderMonth(o) !== month || !countsForCommission(o, cfg)) continue;
    const key = normName(o.salesperson);
    if (!byPerson.has(key)) byPerson.set(key, { name: String(o.salesperson).trim().replace(/\s+/g, " "), orders: [] });
    byPerson.get(key).orders.push(o);
    if (known.size && !known.has(key)) unmatched.set(key, (unmatched.get(key) || 0) + 1);
  }

  const people = [...byPerson.entries()]
    .map(([key, p]) => ({ key, name: p.name, ...summarise(p.orders, cfg) }))
    .sort((a, b) => b.sales - a.sales);

  return {
    month,
    people,
    unmatched: [...unmatched.entries()].map(([key, count]) => ({ name: byPerson.get(key).name, orders: count })),
  };
}

module.exports = {
  DEFAULT_CONFIG, ALL_CHANNELS, STAGE_DELIVERED,
  cleanConfig, isMonth, currentMonth, shiftMonth, monthBounds, orderMonth,
  isDelivered, countsForCommission, slabFor, nextSlabAfter, commissionAt, whatIf,
  summarise, computeMonth, normName,
};
