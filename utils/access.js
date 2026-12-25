/**
 * access.js
 *
 * Who may see what on an order.
 *
 *  - Rows:    a "sales" user sees only orders from the store channels listed on their user record
 *             (User.stores, plus any store they manage, User.manages). Admin, QC and accountant
 *             see every order.
 *  - Columns: money fields are removed from what the server sends, not just hidden on screen.
 *               sales -> internal costs (item vendorCost and polishCost, order costs)
 *               qc    -> every amount (value, advance, payments, costs, item price, vendorCost, polishCost)
 *               operations -> the same amounts as qc (they run the vendor side, without costs)
 *             None of these three receive the repair cost or deduction on a problem (flag.amount).
 *             admin and accountant get everything.
 *  - Local expenses: a sales user receives only the lines they added themselves; QC and operations receive none.
 *
 * Because the client saves an order by sending the whole thing back (PUT /orders/:id), a role that
 * never received a field must not be able to erase or overwrite it by saving. restoreHidden() puts
 * the stored value back for hidden fields on every save, the same way the photo guard does.
 */
const User = require("../models/User");

const STORE_CHANNELS = ["Bangalore", "Pune", "Jodhpur", "Website", "Wholesale"];

// Fields each role must never receive (and must never be able to write).
const HIDDEN = {
  sales: { order: ["costs"], item: ["vendorCost", "polishCost"] },
  qc: { order: ["value", "advance", "payments", "costs", "localExpenses"], item: ["price", "vendorCost", "polishCost"] },
  operations: { order: ["value", "advance", "payments", "costs", "localExpenses"], item: ["price", "vendorCost", "polishCost"] },
};

/** null = unrestricted (not a sales user); otherwise the array of channels this user may touch. */
async function getStores(req) {
  if (req.user.role !== "sales") return null;
  if (req._stores !== undefined) return req._stores;
  // Read from the database on every request so an admin's change applies without a re-login.
  // A store this person manages counts as one of their stores too.
  const u = await User.findById(req.user.id).select("stores manages").lean();
  const own = Array.isArray(u && u.stores) ? u.stores : [];
  const managed = Array.isArray(u && u.manages) ? u.manages : [];
  req._stores = [...new Set([...own, ...managed])];
  return req._stores;
}

/** Mongo filter for the orders this user may see. */
function channelFilter(stores) {
  return stores === null ? {} : { channel: { $in: stores } };
}

const canTouchChannel = (stores, channel) => stores === null || stores.includes(channel);

/** Deletes the hidden fields from a plain order object, in place. Returns it.
 *  For sales, also cuts local expenses down to the ones this user added (userId). */
function redactOrder(obj, role, userId) {
  const h = HIDDEN[role];
  if (!h || !obj) return obj;
  for (const k of h.order) delete obj[k];
  if (Array.isArray(obj.items)) for (const it of obj.items) for (const k of h.item) delete it[k];
  if (Array.isArray(obj.items)) for (const it of obj.items) for (const f of it.flags || []) delete f.amount; // repair cost or deduction
  if (role === "sales") {
    obj.localExpenses = (obj.localExpenses || []).filter(e => e && String(e.addedBy) === String(userId));
  }
  return obj;
}

/** What to send a client for an order (a mongoose doc or a plain object). */
function viewFor(req, order) {
  const role = req.user.role;
  if (!HIDDEN[role]) return order; // admin / accountant: untouched
  const plain = typeof order.toJSON === "function" ? order.toJSON() : JSON.parse(JSON.stringify(order));
  return redactOrder(plain, role, req.user.id);
}

/**
 * Save guard. For a role with hidden fields: drop any hidden order-level field from the incoming
 * update, and put back each item's stored hidden values (matched by _id, then id). An item with no
 * stored match is new, so it simply gets no value for the hidden field (schema default).
 *
 * Operations can move an item to another vendor without seeing costs. The stored vendor cost was the
 * old vendor's price, so it is cleared then (as it is when an admin presses Change), not carried over.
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
    const entry = { kept, vendorId: it.vendorId ? String(it.vendorId) : "" };
    byKey.set("_" + String(it._id), entry);
    if (it.id) byKey.set("i" + it.id, entry);
  }
  for (const it of updateData.items) {
    if (!it || typeof it !== "object") continue;
    for (const k of h.item) delete it[k];
    const entry = byKey.get("_" + String(it._id)) || (it.id && byKey.get("i" + it.id));
    if (!entry) continue;
    Object.assign(it, entry.kept);
    if (role === "operations" && it.vendorId !== undefined && entry.vendorId && String(it.vendorId || "") !== entry.vendorId) it.vendorCost = 0;
  }
}

const LOCAL_EXPENSE_CATEGORIES = ["lastMile", "polishing", "localVendor", "other"];
const leKey = e => (e && (e.id || (e._id != null ? String(e._id) : ""))) || "";
const plainOf = e => (e && typeof e.toObject === "function" ? e.toObject() : e);

/**
 * Local-expense guard for PUT / POST. Mutates updateData.localExpenses. Returns {} or { error, status }.
 *  - admin:      the incoming list is the whole list (they see every line). Who-added/when is kept from
 *                the stored line; new lines are stamped with this user.
 *  - sales:      they only ever received their own lines, so the incoming list is "my lines". Everyone
 *                else's stored lines are kept untouched, and an incoming line that reuses someone else's
 *                key is ignored (can't overwrite another person's line).
 *  - other roles can't write local expenses: the field is dropped.
 */
function mergeLocalExpenses(updateData, storedOrder, user) {
  if (updateData.localExpenses === undefined) return {};
  const role = user.role;
  if (role !== "admin" && role !== "sales") { delete updateData.localExpenses; return {}; }
  const incoming = updateData.localExpenses;
  if (!Array.isArray(incoming)) return { error: "Invalid local expense.", status: 400 };

  const cleaned = [];
  for (const e of incoming) {
    if (!e || typeof e !== "object") return { error: "Invalid local expense.", status: 400 };
    const amount = Number(e.amount);
    const note = e.note == null ? "" : e.note;
    if (!LOCAL_EXPENSE_CATEGORIES.includes(e.category) || !Number.isFinite(amount) || amount < 0 ||
        typeof note !== "string" || note.length > 300) {
      return { error: "Invalid local expense.", status: 400 };
    }
    const c = { category: e.category, note, amount, itemId: e.itemId ? String(e.itemId) : "" };
    if (e.id) c.id = String(e.id);
    if (e._id) c._id = e._id;
    cleaned.push(c);
  }

  const stored = ((storedOrder && storedOrder.localExpenses) || []).map(plainOf);
  const storedByKey = new Map();
  for (const s of stored) {
    if (s.id) storedByKey.set(s.id, s);
    if (s._id != null) storedByKey.set(String(s._id), s);
  }
  const findStored = c => (c.id && storedByKey.get(c.id)) || (c._id != null && storedByKey.get(String(c._id))) || null;
  const now = new Date();
  const resolve = (c, prev) => {
    if (!prev) {
      if (!c.id) c.id = "le_" + now.getTime() + "_" + Math.random().toString(36).slice(2, 7);
      return { ...c, addedBy: user.id, addedByName: user.name || "", addedAt: now };
    }
    const changed = prev.amount !== c.amount || (prev.note || "") !== c.note ||
      prev.category !== c.category || (prev.itemId || "") !== c.itemId;
    return {
      ...c, id: prev.id || c.id, _id: prev._id,
      addedBy: prev.addedBy, addedByName: prev.addedByName, addedAt: prev.addedAt,
      updatedAt: changed ? now : prev.updatedAt,
    };
  };

  if (role === "admin") {
    updateData.localExpenses = cleaned.map(c => resolve(c, findStored(c)));
    return {};
  }

  // sales
  const mine = s => String(s.addedBy) === String(user.id);
  const others = stored.filter(s => !mine(s));
  const othersKeys = new Set();
  for (const s of others) { if (s.id) othersKeys.add(s.id); if (s._id != null) othersKeys.add(String(s._id)); }
  const mineResolved = cleaned
    .filter(c => !(c.id && othersKeys.has(c.id)) && !(c._id != null && othersKeys.has(String(c._id))))
    .map(c => { const prev = findStored(c); return resolve(c, prev && mine(prev) ? prev : null); });
  updateData.localExpenses = [...others, ...mineResolved];
  return {};
}

/** Order ids a sales user may see (used to scope after-sales records). */
async function visibleOrderIds(stores) {
  const Order = require("../models/Order");
  const rows = await Order.find(channelFilter(stores), { id: 1 }).lean();
  return rows.map(r => r.id);
}

module.exports = { STORE_CHANNELS, HIDDEN, getStores, channelFilter, canTouchChannel, redactOrder, viewFor, restoreHidden, mergeLocalExpenses, visibleOrderIds };
