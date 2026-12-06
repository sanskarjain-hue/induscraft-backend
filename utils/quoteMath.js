/**
 * quoteMath.js
 *
 * Totals for a quotation. Kept deliberately simple (Sanskar, Dec 2026): rates already include
 * GST and shipping unless the quote's "Tax included" / "Shipping included" boxes are unticked,
 * in which case the printed quote says those are extra. No tax lines are calculated here.
 *
 *   line amount = qty x rate, less the line's discount %
 *   subtotal    = sum of line amounts
 *   discount    = overall discount, either a flat amount (discountType "amount") or a % of subtotal
 *   total       = subtotal - discount (never below 0)
 *
 * The frontend (src/quoteMath.js) has the same rules so the editor shows what the server saves.
 */
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const num = (v, min = 0, max = Infinity) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
};

function lineAmount(item) {
  const qty = num(item && item.qty, 0);
  const rate = num(item && item.rate, 0);
  const disc = num(item && item.discountPct, 0, 100);
  return round2(qty * rate * (1 - disc / 100));
}

function quoteTotals(quote) {
  const items = Array.isArray(quote && quote.items) ? quote.items : [];
  const subtotal = round2(items.reduce((s, it) => s + lineAmount(it), 0));
  const value = num(quote && quote.discountValue, 0);
  let discount = (quote && quote.discountType) === "percent"
    ? round2(subtotal * Math.min(value, 100) / 100)
    : round2(value);
  if (discount > subtotal) discount = subtotal;
  return { subtotal, discount, total: round2(subtotal - discount) };
}

module.exports = { round2, lineAmount, quoteTotals };
