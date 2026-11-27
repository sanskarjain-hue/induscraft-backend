/**
 * access.js
 *
 * Who may see what on an order.
 *
 *  - Rows:    a "sales" user sees only orders from the store channels listed on their user record
 *             (User.stores). Admin, QC and accountant see every order.
 *  - Columns: money fields are removed from what the server sends, not just hidden on screen.
 *               sales -> vendor cost (item vendorCost, order costs)
 *               qc    -> every amount (value, advance, payments, costs, item price, item vendorCost)
 *             admin and accountant get everything.
 *
 * Because the client saves an order by sending the whole thing back (PUT /orders/:id), a role that
 * never received a field must not be able to erase or overwrite it by saving. restoreHidden() puts
 * the stored value back for hidden fields on every save, the same way the photo guard does.
 */
const User = require("../models/User");

const STORE_CHANNELS = ["Bangalore", "Pune", "Jodhpur", "Website", "Wholesale"];

// Fields each role must never receive (and must never be able to write).
const HIDDEN = {
  sales: { order: ["costs"], item: ["vendorCost"] },
  qc: { order: ["value", "advance", "payments", "costs"], item: ["price", "vendorCost"] },
};

/** null = unrestricted (not a sales user); otherwise the array of channels this user may touch. */
async function getStores(req) {
  if (req.user.role !== "sales") return null;
  if (req._stores !== undefined) return req._stores;
  // Read from the database on every request so an admin's change applies without a re-login.
  const u = await User.findById(req.user.id).select("stores").lean();
  req._stores = Array.isArray(u && u.stores) ? u.stores : [];
  return req._stores;
}

/** Mongo filter for the orders this user may see. */
function channelFilter(stores) {
  return stores === null ? {} : { channel: { $in: stores } };
}

const canTouchChannel = (stores, channel) => stores === null || stores.includes(channel);

/** Deletes the hidden fields from a plain order object, in place. Returns it. */
function redactOrder(obj, role) {
  const h = HIDDEN[role];
  if (!h || !obj) return obj;
  for (const k of h.order) delete obj[k];
  if (Array.isArray(obj.items)) for (const it of obj.items) for (const k of h.item) delete it[k];
  return obj;
}

/** What to send a client for an order (a mongoose doc or a plain object). */
function viewFor(req, order) {
  const role = req.user.role;
  if (!HIDDEN[role]) return order; // admin / accountant: untouched
  const plain = typeof order.toJSON === "function" ? order.toJSON() : JSON.parse(JSON.stringify(order));
  return redactOrder(plain, role);
}

/**
 * Save guard. For a role with hidden fields: drop any hidden order-level field from the incoming
 * update, and put back each item's stored hidden values (matched by _id, then id). An item with no
 * stored match is new, so it simply gets no value for the hidden field (schema default).
 */
function restoreHidden(updateData, storedOrder, role) {
  const h = HIDDEN[role];
  if (!h) return;
  for (const k of h.order) delete updateData[k];
  if (!Array.isArray(updateData.items)) return;
  const byKey = new Map();
  for (const it of storedOrder.items || []) {
    const kept = {};
    for (const k of h.item) if (it[k] !== undefined) kept[k] = it[k];
    byKey.set("_" + String(it._id), kept);
    if (it.id) byKey.set("i" + it.id, kept);
  }
  for (const it of updateData.items) {
    if (!it || typeof it !== "object") continue;
    for (const k of h.item) delete it[k];
    const kept = byKey.get("_" + String(it._id)) || (it.id && byKey.get("i" + it.id));
    if (kept) Object.assign(it, kept);
  }
}

/** Order ids a sales user may see (used to scope after-sales records). */
async function visibleOrderIds(stores) {
  const Order = require("../models/Order");
  const rows = await Order.find(channelFilter(stores), { id: 1 }).lean();
  return rows.map(r => r.id);
}

module.exports = { STORE_CHANNELS, HIDDEN, getStores, channelFilter, canTouchChannel, redactOrder, viewFor, restoreHidden, visibleOrderIds };
