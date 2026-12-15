/**
 * orderNumber.js
 *
 * Order IDs are given by the server when an order is created. Nobody types them.
 *
 *  - Each store has its own running number with its own prefix: BL-0937 follows BL-0936.
 *  - The running number is kept in the Setting "orderCounter" ({ BL: 942, PU: 118, ... }) and taken
 *    with an atomic $inc, so two orders saved at the same moment never get the same number.
 *  - The counter only ever goes up. Deleting or archiving an order never frees its number.
 *  - Before each new number the counter is raised (with $max, never lowered) to the highest number
 *    already used by an order of that store, archived ones included. So on the first deploy it
 *    starts after the existing orders without any migration, and an order renamed to a higher
 *    number is never handed out again.
 *  - Old or odd IDs are read safely: only the digits right after "BL-" count, so "BL-0942/936"
 *    counts as 942, and an ID with no number (e.g. "BL-OLD") is ignored.
 *
 *  - A store can be given a starting number in START_AT (Bangalore starts at BL-0951, Dec 14 2026).
 *    It only ever pushes the counter up: once orders pass it, it does nothing. No database script.
 *
 * An ID can be typed on the New Order form (Dec 15 2026). A typed ID can't take an ID or a number
 * another order already has (routes/orders.js), and a typed number above the counter pushes the counter
 * past it (step 1 of takeOrderId), so auto IDs never collide. Once an order is saved its ID can NEVER
 * change, for anyone (iron-clad rule, Sanskar Dec 15 2026; PUT refuses it).
 */
const PREFIX = { Bangalore: "BL", Pune: "PU", Jodhpur: "JD", Website: "WB", Wholesale: "WS" };
const COUNTER_KEY = "orderCounter";

// The next new order of a store is at least this number (Sanskar, Dec 14 2026: Bangalore continues
// from BL-0951). Has no effect once a store's orders are past it.
const START_AT = { BL: 951 };
const floorOf = prefix => Math.max(0, (Number(START_AT[prefix]) || 0) - 1);

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The number in an ID of this prefix ("BL-0942/936" -> 942), or 0 if it has none. */
function numberOf(id, prefix) {
  const m = new RegExp(`^${escapeRe(prefix)}-(\\d+)`).exec(String(id || ""));
  return m ? parseInt(m[1], 10) : 0;
}

const format = (prefix, n) => `${prefix}-${String(n).padStart(4, "0")}`;

/** Highest number used by any order of this prefix still in the database (archived included). */
async function highestUsed(prefix) {
  const Order = require("../models/Order");
  const rows = await Order.find({ id: new RegExp(`^${escapeRe(prefix)}-`) }, { id: 1 }).lean();
  return rows.reduce((max, o) => Math.max(max, numberOf(o.id, prefix)), 0);
}

async function counterValue(prefix) {
  const Setting = require("../models/Setting");
  const c = await Setting.findOne({ key: COUNTER_KEY }).lean();
  return Number(c && c.value && c.value[prefix]) || 0;
}

// The very first write creates the counter document; two first writes at the same moment can both
// try to create it, and one fails on the unique key. Running it again then simply updates it.
async function upsertCounter(update) {
  const Setting = require("../models/Setting");
  const run = () => Setting.findOneAndUpdate({ key: COUNTER_KEY }, update, { upsert: true, new: true, setDefaultsOnInsert: false });
  try { return await run(); } catch (e) { if (e && e.code === 11000) return run(); throw e; }
}

/** Takes the next order ID for a store, e.g. "BL-0937". Never returns the same ID twice. */
async function takeOrderId(channel) {
  const prefix = PREFIX[channel];
  if (!prefix) throw Object.assign(new Error("Pick a valid store for the order."), { status: 400 });
  const path = "value." + prefix;
  // 1) raise the counter to the highest ID already used (no-op once it is past it)
  const used = Math.max(await highestUsed(prefix), floorOf(prefix));
  await upsertCounter({ $max: { [path]: used }, $set: { updatedAt: new Date() } });
  // 2) take the next number in one atomic step
  const doc = await upsertCounter({ $inc: { [path]: 1 }, $set: { updatedAt: new Date() } });
  return format(prefix, Number(doc && doc.value && doc.value[prefix]) || used + 1);
}

/** What the next ID for a store will probably be (shown on the New Order form; takes nothing). */
async function previewOrderId(channel) {
  const prefix = PREFIX[channel];
  if (!prefix) return null;
  const [used, counter] = await Promise.all([highestUsed(prefix), counterValue(prefix)]);
  return format(prefix, Math.max(used, counter, floorOf(prefix)) + 1);
}

/**
 * Another order (not `exceptId`) that already uses the same store number as `newId`, written any way
 * ("BL-951" and "BL-0951" are the same number). null when the number is free or newId has none.
 */
async function sameNumberOrder(newId, exceptId) {
  const Order = require("../models/Order");
  const prefix = Object.values(PREFIX).find(p => String(newId || "").startsWith(p + "-"));
  const n = prefix ? numberOf(newId, prefix) : 0;
  if (!n) return null;
  const rows = await Order.find({ id: new RegExp(`^${escapeRe(prefix)}-0*${n}(?!\\d)`) }, { id: 1 }).lean();
  return rows.find(o => o.id !== exceptId && numberOf(o.id, prefix) === n) || null;
}

module.exports = { PREFIX, START_AT, numberOf, takeOrderId, previewOrderId, sameNumberOrder };
