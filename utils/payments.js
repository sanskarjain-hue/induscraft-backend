/**
 * payments.js
 *
 * Rules for the payments logged on an order.
 *
 *  - Adding a payment: admin, sales and accountant (unchanged). The app adds payments by saving the
 *    order (PUT /orders/:id) with the new payment appended to the list. mergePayments() makes that
 *    save ADD-ONLY: every stored payment is kept exactly as it is, and only incoming payments that
 *    don't match a stored one are added, stamped with the real user's name and the time.
 *    So a save can no longer change, remove or duplicate an existing payment, whoever sends it.
 *  - Editing or deleting a payment: only the payment editor (the login "sanskar"), only through
 *    PUT/DELETE /orders/:id/payments/:paymentId. Checked on the server against the user record on
 *    every request, so hiding the buttons is not the only protection.
 *  - The order's stored `advance` is set to the sum of its payments whenever payments change
 *    (same rule as PATCH /orders/:id/payment).
 *
 * Payments are matched by Mongo _id, or by the app's own `id` (kept since Dec 2026, so a save
 * that is retried after it already went through can't add the same payment twice). Payments
 * saved before that only have _id, which is all they need.
 */
const User = require("../models/User");

const PAYMENT_EDITOR_USERNAME = "sanskar";
const PAYMENT_ROLES = ["admin", "sales", "accountant"];

/** True only for the payment editor's account. Read from the database, cached per request. */
async function isPaymentEditor(req) {
  if (req._paymentEditor !== undefined) return req._paymentEditor;
  const u = await User.findById(req.user.id).select("username").lean();
  req._paymentEditor = !!u && String(u.username || "").toLowerCase() === PAYMENT_EDITOR_USERNAME;
  return req._paymentEditor;
}

const sumPayments = list => (list || []).reduce((s, p) => s + (Number(p && p.amount) || 0), 0);
const inr = n => "₹" + (Number(n) || 0).toLocaleString("en-IN");
const plainOf = p => (p && typeof p.toObject === "function" ? p.toObject() : p);

/** Short text for one payment, used in the edit history: "₹48,500 (UPI, 2026-12-12)". */
function describePayment(p) {
  const bits = [p.mode, p.date].filter(Boolean).join(", ");
  return inr(p.amount) + (bits ? ` (${bits})` : "");
}

/**
 * Validates the editable fields of a payment. With partial=true only the fields present are
 * checked (edit). Returns { fields } or { error }.
 */
function cleanPaymentFields(src, { partial = false } = {}) {
  if (!src || typeof src !== "object") return { error: "Invalid payment." };
  const out = {};
  if (src.amount !== undefined || !partial) {
    const amount = Number(src.amount);
    if (!Number.isFinite(amount) || amount <= 0) return { error: "Amount must be more than 0." };
    out.amount = amount;
  }
  for (const k of ["date", "mode", "ref"]) {
    if (src[k] === undefined) continue;
    if (src[k] !== null && typeof src[k] !== "string") return { error: `Invalid ${k}.` };
    if (src[k] && src[k].length > 200) return { error: `${k} is too long.` };
    out[k] = src[k] || "";
  }
  if (!partial && !out.date) return { error: "Date is required." };
  return { fields: out };
}

/** Finds a stored payment by Mongo _id or the app's own id. */
function findPayment(list, key) {
  const k = String(key);
  return (list || []).find(p => (p._id != null && String(p._id) === k) || (p.id && p.id === k)) || null;
}

/**
 * Save guard for PUT /orders/:id. Mutates updateData.payments (and .advance).
 * Returns { added: [payments added] } or { error, status }.
 */
function mergePayments(updateData, storedOrder, user) {
  // The client never sets `advance` directly: it follows the payments.
  delete updateData.advance;
  if (updateData.payments === undefined) return { added: [] };
  if (!PAYMENT_ROLES.includes(user.role)) { delete updateData.payments; return { added: [] }; }
  const incoming = updateData.payments;
  if (!Array.isArray(incoming)) return { error: "Invalid payments.", status: 400 };

  const stored = ((storedOrder && storedOrder.payments) || []).map(plainOf);
  const now = new Date();
  const added = [];
  for (const e of incoming) {
    if (!e || typeof e !== "object") return { error: "Invalid payment.", status: 400 };
    if ((e._id != null && findPayment(stored, e._id)) || (e.id && findPayment(stored, e.id))) continue; // already saved: stored copy wins
    if (e._id != null) continue; // claims to be saved but isn't (deleted meanwhile): don't bring it back
    if (e.id && added.some(a => a.id === e.id)) continue;
    const c = cleanPaymentFields(e);
    if (c.error) return { error: c.error, status: 400 };
    added.push({
      ...c.fields,
      id: e.id ? String(e.id) : "p" + now.getTime() + Math.random().toString(36).slice(2, 6),
      by: user.name || "Unknown",
      loggedAt: now,
    });
  }
  updateData.payments = [...stored, ...added];
  if (added.length) updateData.advance = sumPayments(updateData.payments);
  else delete updateData.payments; // nothing new: leave the stored list untouched
  return { added };
}

module.exports = { PAYMENT_EDITOR_USERNAME, isPaymentEditor, sumPayments, describePayment, cleanPaymentFields, findPayment, mergePayments, inr };
