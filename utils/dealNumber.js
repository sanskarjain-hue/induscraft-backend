/**
 * dealNumber.js
 *
 * Enquiry numbers for Leads deals, per store, like order numbers: BL-E-0001, PU-E-0001, ...
 * Given on the first save that can place the deal in a store (every way a deal is created: Leads
 * form, walk-in convert, website enquiry; or a later edit that adds the store). Never changed after.
 * Each store has its own running count, kept in the Setting "dealCounter" ({ BL: 12, PU: 3, ... })
 * and taken with an atomic $inc, so two leads saved at the same moment never get the same number.
 *
 * A deal saved without a store takes its salesperson's store when they have exactly one; otherwise
 * it gets no number (until an edit gives it a store).
 *
 * Deals saved before numbers existed are numbered, and the number stored on them, by
 * backfillDealNumbers(). server.js runs it once the database is connected and BEFORE the server
 * takes requests: per store, oldest first (by createdAt), so on the first deploy the old leads take
 * BL-E-0001... and every new lead continues after them. It only touches deals that still have no
 * number, so after the first start it finds nothing to do. scripts/number-old-leads.js shows the
 * same plan without changing anything (dry run).
 */
const PREFIX = { Bangalore: "BL", Pune: "PU", Jodhpur: "JD", Website: "WB", Wholesale: "WS" };
const COUNTER_KEY = "dealCounter";

// name (lowercased) -> that sales rep's only store, for deals saved without a store.
async function soleStores() {
  const User = require("../models/User");
  const reps = await User.find({ role: "sales" }).select("name stores").lean();
  const m = new Map();
  for (const u of reps) {
    const stores = (u.stores || []).filter(s => PREFIX[s]);
    if (stores.length === 1) m.set(String(u.name || "").trim().toLowerCase(), stores[0]);
  }
  return m;
}

async function storeFor(deal, sole) {
  if (PREFIX[deal.channel]) return deal.channel;
  if (!deal.salesperson) return "";
  const m = sole || (await soleStores());
  return m.get(String(deal.salesperson).trim().toLowerCase()) || "";
}

/** Takes `count` numbers for a store in one atomic step; returns the first sequence number. */
async function reserve(store, count) {
  const Setting = require("../models/Setting");
  const p = PREFIX[store];
  const doc = await Setting.findOneAndUpdate(
    { key: COUNTER_KEY },
    { $inc: { ["value." + p]: count }, $set: { updatedAt: new Date() } },
    { upsert: true, new: true, setDefaultsOnInsert: false }
  );
  const last = (doc && doc.value && doc.value[p]) || count;
  return last - count + 1;
}
const format = (store, seq) => `${PREFIX[store]}-E-${String(seq).padStart(4, "0")}`;

/** Next number for a store, e.g. "BL-E-0012". */
async function nextNumber(store) {
  return format(store, await reserve(store, 1));
}

/** Gives a new deal its number (no-op for a deal that has one, or can't be placed in a store). */
async function assignDealNumber(deal) {
  if (deal.number) return;
  const store = await storeFor(deal);
  if (store) deal.number = await nextNumber(store);
}

const NO_NUMBER = { $or: [{ number: { $exists: false } }, { number: null }, { number: "" }] };

/** Numbers every deal that has none yet, oldest first, per store. Returns { numbered, skipped, plan }.
 *  dryRun: work out the numbers (continuing after the current counters) but change nothing. */
async function backfillDealNumbers({ dryRun = false } = {}) {
  const Deal = require("../models/Deal");
  const rows = await Deal.find(NO_NUMBER).select("_id number channel salesperson customerName createdAt").lean();
  const todo = rows.filter(d => !d.number);
  if (todo.length === 0) return { numbered: 0, skipped: 0, plan: [], unplaced: [] };
  const t = d => { const ms = new Date(d.createdAt).getTime(); return Number.isFinite(ms) ? ms : 0; };
  todo.sort((a, b) => t(a) - t(b) || String(a._id).localeCompare(String(b._id))); // ObjectIds sort by creation

  const sole = await soleStores();
  const byStore = new Map();
  const unplaced = [];
  for (const d of todo) {
    const store = await storeFor(d, sole);
    if (!store) { unplaced.push(d); continue; }
    if (!byStore.has(store)) byStore.set(store, []);
    byStore.get(store).push(d);
  }
  const writes = [];
  let counters = {};
  if (dryRun) {
    const Setting = require("../models/Setting");
    const c = await Setting.findOne({ key: COUNTER_KEY }).lean();
    counters = (c && c.value) || {};
  }
  for (const [store, deals] of byStore) {
    // one block per store, in date order
    const first = dryRun ? (Number(counters[PREFIX[store]]) || 0) + 1 : await reserve(store, deals.length);
    deals.forEach((d, i) => writes.push({ _id: d._id, number: format(store, first + i), deal: d }));
  }
  const plan = writes.map(w => ({ number: w.number, _id: w._id, customerName: w.deal.customerName, createdAt: w.deal.createdAt }));
  if (dryRun) return { numbered: 0, skipped: unplaced.length, plan, unplaced };
  // Only if it still has none (a save in the meantime may have numbered it). Written directly, so an
  // old deal with some other out-of-date field can't block its number.
  for (let i = 0; i < writes.length; i += 50) {
    await Promise.all(writes.slice(i, i + 50).map(w => Deal.updateOne({ _id: w._id, ...NO_NUMBER }, { $set: { number: w.number } })));
  }
  return { numbered: writes.length, skipped: unplaced.length, plan, unplaced };
}

module.exports = { PREFIX, assignDealNumber, nextNumber, backfillDealNumbers };
