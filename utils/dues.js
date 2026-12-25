/**
 * dues.js
 *
 * What an order with an amount due can't do (Sanskar, Dec 25 2026). Holds for every login.
 *
 *  - IRON-CLAD: an order is never fully delivered until it is fully paid. Some items of an order may
 *    go to "Delivered to customer" with a due, but not the last one.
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

const isDelivered = items => Array.isArray(items) && items.length > 0 && items.every(i => i && Number(i.stageIndex) >= DELIVERED);

/**
 * { error, status } if going from itemsBefore to itemsAfter completes the delivery of the order while
 * `due` is still to pay, else {}. Part deliveries are fine: only the last item waits for payment.
 * QC and operations never see amounts, so their message has none.
 */
function deliveryCheck(itemsBefore, itemsAfter, due, role) {
  if (!(due > 0) || !isDelivered(itemsAfter) || isDelivered(itemsBefore)) return {};
  const why = SEES_AMOUNTS.includes(role) ? `${inr(due)} is still due` : "the order isn't fully paid";
  return { status: 409, error: `This would complete the delivery of the order, but ${why}. Log the payment first.` };
}

/** Save guard for the items in PUT /orders/:id (and in a new order, with storedOrder {}). */
function guardDelivery(updateData, storedOrder, user) {
  if (!Array.isArray(updateData.items)) return {};
  return deliveryCheck(storedOrder.items, updateData.items, dueAfter(updateData, storedOrder), user.role);
}

/** The same check for one item (index `at`) going to stage `to`. */
function deliveryBlock(order, at, to, role) {
  const after = order.items.map((i, n) => ({ stageIndex: n === at ? to : i.stageIndex }));
  return deliveryCheck(order.items, after, amountDue(order), role);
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
