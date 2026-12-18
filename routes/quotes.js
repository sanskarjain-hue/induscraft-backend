const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Quote = require("../models/Quote");
const Deal = require("../models/Deal");
const Order = require("../models/Order");
const Setting = require("../models/Setting");
const { quoteTotals, round2 } = require("../utils/quoteMath");
const { companyFor } = require("./settings");
const { getStores, canTouchChannel } = require("../utils/access");

// Quotations: made from a lead (Deal) in the sales pipeline, or on their own from the Quotes page.
// Who can see / change a quote:
//   on a lead    -> who can see / change its lead (admin, or the lead's salesperson)
//   without lead -> admin, or the salesperson named on the quote
//   QC / accountant -> none.

const CHANNELS = ["Bangalore", "Pune", "Jodhpur", "Website", "Wholesale"];
const EDITABLE_STATUS = ["Draft", "Sent", "Lost"]; // "Accepted" is only set by converting to an order
const MAX_ITEMS = 100;
const sameName = (a, b) => String(a || "").trim().replace(/\s+/g, " ").toLowerCase() === String(b || "").trim().replace(/\s+/g, " ").toLowerCase();
const IST_MS = 5.5 * 60 * 60 * 1000;
const istToday = () => new Date(Date.now() + IST_MS).toISOString().slice(0, 10);

const str = (v, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const numIn = (v, min, max, dflt) => {
  const n = Number(v);
  if (v === "" || v === null || v === undefined || !Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
};

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function requireRole(req) {
  if (req.user.role !== "admin" && req.user.role !== "sales") throw httpError(403, "Not authorized");
}

function canUseDeal(user, deal) {
  return user.role === "admin" || (user.role === "sales" && sameName(deal.salesperson, user.name));
}

async function dealFor(req, dealId) {
  if (!dealId || !/^[a-f0-9]{24}$/i.test(String(dealId))) throw httpError(400, "A valid lead is required");
  const deal = await Deal.findById(dealId);
  if (!deal) throw httpError(404, "Lead not found");
  if (!canUseDeal(req.user, deal)) throw httpError(403, "Not authorized");
  return deal;
}

async function quoteFor(req, id) {
  if (!/^[a-f0-9]{24}$/i.test(String(id))) throw httpError(404, "Quote not found");
  const quote = await Quote.findById(id);
  if (!quote) throw httpError(404, "Quote not found");
  // A quote made without a lead belongs to the salesperson named on it.
  if (!quote.dealId) {
    if (req.user.role === "admin" || sameName(quote.salesperson, req.user.name)) return { quote, deal: null };
    throw httpError(403, "Not authorized");
  }
  const deal = await Deal.findById(quote.dealId);
  // A quote whose lead was deleted stays visible to admin only.
  if (!deal) { if (req.user.role !== "admin") throw httpError(403, "Not authorized"); return { quote, deal: null }; }
  if (!canUseDeal(req.user, deal)) throw httpError(403, "Not authorized");
  return { quote, deal };
}

function cleanPhoto(p) {
  if (!p || typeof p !== "object") return null;
  const url = str(p.url, 1000);
  if (!/^https?:\/\//i.test(url)) return null; // only finished uploads, never base64
  return { url, name: str(p.name, 200), type: str(p.type, 60), publicId: str(p.publicId, 300) };
}

function cleanItem(it) {
  it = it && typeof it === "object" ? it : {};
  return {
    name: str(it.name, 300),
    wood: str(it.wood, 200),
    size: str(it.size, 200),
    notes: str(it.notes, 2000),
    qty: numIn(it.qty, 0, 100000, 1),
    rate: round2(numIn(it.rate, 0, 1e9, 0)),
    discountPct: numIn(it.discountPct, 0, 100, 0),
    photo: cleanPhoto(it.photo),
  };
}

// Copies only the fields a client may set. Missing fields are left unchanged on update.
function applyBody(quote, body) {
  body = body || {};
  if (body.customer && typeof body.customer === "object") {
    quote.customer = {
      name: str(body.customer.name, 200),
      phone: str(body.customer.phone, 40),
      email: str(body.customer.email, 200),
      address: str(body.customer.address, 1000),
    };
  }
  if (body.channel !== undefined && CHANNELS.includes(body.channel)) quote.channel = body.channel;
  if (body.date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(body.date))) quote.date = body.date;
  if (body.validDays !== undefined) quote.validDays = Math.round(numIn(body.validDays, 0, 365, 15));
  if (Array.isArray(body.items)) quote.items = body.items.slice(0, MAX_ITEMS).map(cleanItem);
  if (body.discountType !== undefined) quote.discountType = body.discountType === "percent" ? "percent" : "amount";
  if (body.discountValue !== undefined) quote.discountValue = round2(numIn(body.discountValue, 0, 1e9, 0));
  if (body.taxIncluded !== undefined) quote.taxIncluded = !!body.taxIncluded;
  if (body.shippingIncluded !== undefined) quote.shippingIncluded = !!body.shippingIncluded;
  if (body.terms !== undefined) quote.terms = str(body.terms, 4000);
  if (body.notes !== undefined) quote.notes = str(body.notes, 2000);
  if (body.status !== undefined && EDITABLE_STATUS.includes(body.status)) quote.status = body.status;
  const t = quoteTotals(quote);
  quote.subtotal = t.subtotal;
  quote.discount = t.discount;
  quote.total = t.total;
}

// QT-0001, QT-0002, ... from an atomic counter kept in the settings collection.
async function nextNumber() {
  const doc = await Setting.findOneAndUpdate(
    { key: "quoteCounter" },
    { $inc: { "value.seq": 1 }, $set: { updatedAt: new Date() } },
    { upsert: true, new: true, setDefaultsOnInsert: false }
  );
  const seq = (doc && doc.value && doc.value.seq) || 1;
  return `QT-${String(seq).padStart(4, "0")}`;
}

// Saves a new quote, taking the next free number (retries if a number is somehow already used).
async function saveNew(quote) {
  for (let attempt = 0; attempt < 5; attempt++) {
    quote.number = await nextNumber();
    try { return await quote.save(); }
    catch (err) { if (!(err && err.code === 11000)) throw err; }
  }
  throw new Error("Could not assign a quote number, please try again");
}

// Keeps the lead's estimated value in step with its latest quote, and notes it in the lead's log.
async function touchDeal(deal, quote, logText, user) {
  if (!deal) return;
  const set = { updatedAt: new Date() };
  if (quote && quote.status !== "Lost") set.estimatedValue = quote.total;
  const update = { $set: set };
  if (logText) update.$push = { logs: { text: logText, author: user.name, createdAt: new Date() } };
  await Deal.updateOne({ _id: deal._id }, update);
}

const inr = n => "₹" + Math.round(Number(n) || 0).toLocaleString("en-IN");

function send(res, err) {
  res.status(err.status || 500).json({ error: err.message });
}

// GET /api/quotes?dealId=...  — quotes on one lead; without dealId: admin all, sales their own
router.get("/", auth, async (req, res) => {
  try {
    requireRole(req);
    let filter;
    if (req.query.dealId) {
      await dealFor(req, req.query.dealId);
      filter = { dealId: req.query.dealId };
    } else {
      filter = req.user.role === "admin" ? {} : { salesperson: req.user.name };
    }
    const quotes = await Quote.find(filter).sort({ createdAt: -1 }).lean();
    res.json(quotes);
  } catch (err) { send(res, err); }
});

// GET /api/quotes/:id
router.get("/:id", auth, async (req, res) => {
  try {
    requireRole(req);
    const { quote } = await quoteFor(req, req.params.id);
    res.json(quote);
  } catch (err) { send(res, err); }
});

// POST /api/quotes  { dealId?, ...quote fields }
//   with dealId    -> customer, store and salesperson default to the lead's (as before)
//   without dealId -> a quote on its own: store is required; salesperson = the sales user,
//                     or for an admin the name sent in body.salesperson (else the admin's own)
router.post("/", auth, async (req, res) => {
  try {
    requireRole(req);
    const body = req.body || {};
    const deal = body.dealId ? await dealFor(req, body.dealId) : null;
    let channel, salesperson;
    if (deal) {
      channel = CHANNELS.includes(body.channel) ? body.channel : CHANNELS.includes(deal.channel) ? deal.channel : "Jodhpur";
      salesperson = deal.salesperson;
    } else {
      if (!CHANNELS.includes(body.channel)) throw httpError(400, "Pick a store for this quote");
      channel = body.channel;
      if (!canTouchChannel(await getStores(req), channel)) throw httpError(403, "You aren't set up for this store");
      salesperson = req.user.role === "admin" ? (str(body.salesperson, 100) || req.user.name) : req.user.name;
    }
    const c = await companyFor(channel); // this store's default terms and validity
    const quote = new Quote({
      dealId: deal ? deal._id : null,
      salesperson,
      channel,
      customer: deal
        ? { name: deal.customerName || "", phone: deal.customerPhone || "", email: deal.customerEmail || "", address: "" }
        : { name: "", phone: "", email: "", address: "" },
      date: istToday(),
      validDays: Number.isFinite(Number(c.validDays)) && c.validDays !== "" ? Number(c.validDays) : 15,
      terms: typeof c.terms === "string" ? c.terms : "",
      items: [],
      createdBy: req.user.id,
      createdByName: req.user.name,
    });
    applyBody(quote, body);
    await saveNew(quote);
    await touchDeal(deal, quote, `Quote ${quote.number} created (${inr(quote.total)})`, req.user);
    res.status(201).json(quote);
  } catch (err) { send(res, err); }
});

// PUT /api/quotes/:id — edit. Number, lead, order link and creator can't be changed here.
router.put("/:id", auth, async (req, res) => {
  try {
    requireRole(req);
    const { quote, deal } = await quoteFor(req, req.params.id);
    const before = quote.total;
    const beforeStatus = quote.status;
    applyBody(quote, req.body);
    if (quote.status === "Sent" && beforeStatus !== "Sent") quote.sentAt = new Date(); // starts the follow-up clock
    await quote.save();
    const changes = [];
    if (quote.total !== before) changes.push(`total ${inr(before)} → ${inr(quote.total)}`);
    if (quote.status !== beforeStatus) changes.push(`marked ${quote.status}`);
    await touchDeal(deal, quote, changes.length ? `Quote ${quote.number} updated: ${changes.join(", ")}` : "", req.user);
    res.json(quote);
  } catch (err) { send(res, err); }
});

// POST /api/quotes/:id/followed-up — "Followed up" on a quote reminder (Leads > Today > Needs action).
// Resets the quote's no-reply clock and clears its "expiring" reminder; noted in the lead's log.
router.post("/:id/followed-up", auth, async (req, res) => {
  try {
    requireRole(req);
    const { quote, deal } = await quoteFor(req, req.params.id);
    if (quote.status !== "Sent" || quote.orderId) throw httpError(409, `Quote ${quote.number} is ${quote.orderId ? "already an order" : quote.status}`);
    await Quote.updateOne({ _id: quote._id }, { $set: { followUpAt: new Date() } });
    if (deal) {
      await Deal.updateOne({ _id: deal._id }, {
        $set: { lastContacted: istToday(), updatedAt: new Date() },
        $push: { logs: { text: `Followed up on quote ${quote.number}`, author: req.user.name, createdAt: new Date() } },
      });
    }
    res.json({ ok: true });
  } catch (err) { send(res, err); }
});

// POST /api/quotes/:id/duplicate — a fresh Draft copy (on the same lead, if it has one)
router.post("/:id/duplicate", auth, async (req, res) => {
  try {
    requireRole(req);
    const { quote: src, deal } = await quoteFor(req, req.params.id);
    if (src.dealId && !deal) throw httpError(409, "This quote's lead was deleted, so it can't be copied");
    const plain = src.toObject();
    const copy = new Quote({
      dealId: plain.dealId || null,
      salesperson: deal ? deal.salesperson : plain.salesperson,
      channel: plain.channel,
      customer: plain.customer,
      date: istToday(),
      validDays: plain.validDays,
      items: (plain.items || []).map(({ _id, ...it }) => it),
      discountType: plain.discountType,
      discountValue: plain.discountValue,
      taxIncluded: plain.taxIncluded,
      shippingIncluded: plain.shippingIncluded,
      terms: plain.terms,
      notes: plain.notes,
      status: "Draft",
      subtotal: plain.subtotal,
      discount: plain.discount,
      total: plain.total,
      createdBy: req.user.id,
      createdByName: req.user.name,
    });
    await saveNew(copy);
    await touchDeal(deal, copy, `Quote ${copy.number} created as a copy of ${src.number}`, req.user);
    res.status(201).json(copy);
  } catch (err) { send(res, err); }
});

// POST /api/quotes/:id/accept { orderId } — called after the order made from this quote is saved.
// Marks the quote Accepted, links the order to it and to the lead, and marks the lead Won.
router.post("/:id/accept", auth, async (req, res) => {
  try {
    requireRole(req);
    const orderId = str(req.body && req.body.orderId, 40);
    if (!orderId) throw httpError(400, "orderId is required");
    const { quote, deal } = await quoteFor(req, req.params.id);
    const order = await Order.findOne({ id: orderId }).select("id").lean();
    if (!order) throw httpError(404, `Order ${orderId} not found`);
    quote.status = "Accepted";
    quote.orderId = orderId;
    await quote.save();
    if (deal) {
      await Deal.updateOne({ _id: deal._id }, {
        $set: { linkedOrderId: orderId, stage: "Won", updatedAt: new Date() },
        $push: { logs: { text: `Quote ${quote.number} converted to order ${orderId}`, author: req.user.name, createdAt: new Date() } },
      });
    }
    res.json(quote);
  } catch (err) { send(res, err); }
});

// DELETE /api/quotes/:id — admin, or the quote's salesperson for a quote not yet converted
router.delete("/:id", auth, async (req, res) => {
  try {
    requireRole(req);
    const { quote, deal } = await quoteFor(req, req.params.id);
    if (quote.status === "Accepted" && req.user.role !== "admin")
      throw httpError(403, "This quote became an order. Only an admin can delete it.");
    await Quote.deleteOne({ _id: quote._id });
    if (deal) await Deal.updateOne({ _id: deal._id }, { $push: { logs: { text: `Quote ${quote.number} deleted`, author: req.user.name, createdAt: new Date() } } });
    res.json({ success: true });
  } catch (err) { send(res, err); }
});

module.exports = router;
