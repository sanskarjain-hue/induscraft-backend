/**
 * dues.js
 *
 * What an order with an amount due can't do (Sanskar, Dec 25 2026). Holds for every login.
 *
 *  - IRON-CLAD: nothing is marked "Delivered to customer" until the order is fully paid.
 *  - An order with any amount due can't be archived, whatever its delivery status.
 *  - Cancelling is the one way to put an order with a due away: status "archived" plus `cancelled`
 *    { reason, by, at }. A reason is required. A cancelled order never counts in revenue or
 *    commission, even if it was delivered.
 *  - Only an admin can archive, cancel or restore.
 *
 * Orders archived or delivered before these rules stay as they are, due or not, and still save
 * normally: only a CHANGE of status or stage is checked. Orders archived earlier have no `cancelled`
 * and show as plain "Archived".
 *
 * Amount due = order value - logged payments, or - the stored advance when no payment rows exist
 * (older orders). Same rule as orderBalance() in the frontend's ui.jsx: keep the two in step.
 */
const { sumPayments, inr } = require("./payments");

const MAX_REASON = 300;
const DELIVERED = 8; // "Delivered to customer"
const SEES_AMOUNTS = ["admin", "sales", "accountant"];

function amountDue(order) {
  const value = Number(order && order.value);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const pays = Array.isArray(order.payments) ? order.payments : [];
  const paid = pays.length ? sumPayments(pays) : Number(order.advance) || 0;
  return Math.max(0, Math.round(value - paid));
}

/** The order's amount due once updateData is saved on top of it. */
function dueAfter(updateData, storedOrder) {
  const pick = k => (updateData[k] !== undefined ? updateData[k] : storedOrder[k]);
  return amountDue({ value: pick("value"), payments: pick("payments"), advance: pick("advance") });
}

/** The error for delivering with `due` still to pay. QC and operations never see amounts. */
const deliveryError = (due, role) => ({
  status: 409,
  error: `This can't be marked delivered to the customer: ${SEES_AMOUNTS.includes(role) ? `${inr(due)} is still due` : "the order isn't fully paid"}.`,
});

/** For one item going from stage `from` to stage `to`: { error, status }, or null if it may. */
function deliveryBlock(order, from, to, role) {
  if (!(Number(to) >= DELIVERED && !(Number(from) >= DELIVERED))) return null;
  const due = amountDue(order);
  return due > 0 ? deliveryError(due, role) : null;
}

/** Save guard for the items in PUT /orders/:id (and in a new order, with storedOrder {}). */
function guardDelivery(updateData, storedOrder, user) {
  if (!Array.isArray(updateData.items)) return {};
  const key = v => (v == null ? "" : String(v));
  const stored = storedOrder.items || [];
  const delivers = updateData.items.some(it => {
    if (!it || !(Number(it.stageIndex) >= DELIVERED)) return false;
    const before = stored.find(s => (it._id && key(s._id) === key(it._id)) || (it.id && s.id === it.id));
    return !before || !(Number(before.stageIndex) >= DELIVERED);
  });
  if (!delivers) return {};
  const due = dueAfter(updateData, storedOrder);
  return due > 0 ? deliveryError(due, user.role) : {};
}

/**
 * Save guard for PUT /orders/:id. Runs after mergePayments, so a payment added or a value changed in
 * the same save is taken into account. Mutates updateData. Returns {} or { error, status }.
 */
function guardArchive(updateData, storedOrder, user) {
  const cancel = updateData.cancelled;
  delete updateData.cancelled; // only ever set below, together with a change of status
  const from = storedOrder.status || "active";
  const to = updateData.status === undefined ? from : updateData.status;
  if (to === from) {
    if (cancel && !storedOrder.cancelled) return { error: "To cancel an order, archive it with a reason in the same step.", status: 400 };
    return {};
  }
  if (user.role !== "admin") return { error: "Only an admin can archive, cancel or restore an order.", status: 403 };

  if (to !== "archived") {
    updateData.cancelled = undefined; // restored: Object.assign + save removes the stored value
    return {};
  }
  if (cancel) {
    const reason = typeof cancel.reason === "string" ? cancel.reason.trim() : "";
    if (!reason) return { error: "Give a reason for cancelling this order.", status: 400 };
    if (reason.length > MAX_REASON) return { error: `Keep the reason under ${MAX_REASON} characters.`, status: 400 };
    updateData.cancelled = { reason, by: user.name || "Unknown", at: new Date() };
    return {};
  }
  const due = dueAfter(updateData, storedOrder);
  if (due > 0) return { error: `This order can't be archived: ${inr(due)} is still due.`, status: 409 };
  return {};
}

module.exports = { amountDue, guardArchive, guardDelivery, deliveryBlock };
