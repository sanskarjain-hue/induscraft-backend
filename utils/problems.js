/**
 * problems.js
 *
 * Problems logged on an item (item.flags), and the hold they put on it.
 *
 * A problem logged from the Problems page, or by a failed QC, has a `status`:
 *   open      the item is held: it can't move to Raw ready or any later stage
 *   fixed     checked again and OK
 *   accepted  kept as it is, with an amount deducted from the vendor (admin only)
 *   allowed   let through by an admin, with a reason
 * Problems logged before Dec 2026 have no status. They are a record only and never hold an item.
 *
 * The screens already follow these rules. guardProblems() makes sure of them on every save, also when
 * the save comes from an old copy of the order or an old browser tab.
 */
const FIRST_HELD_STAGE = 2; // Raw ready
const ADMIN_CLOSES = ["accepted", "allowed"];

const plain = v => (v && typeof v.toObject === "function" ? v.toObject() : v);
const same = (a, b) => !!a && !!b && ((a.id && a.id === b.id) || (a._id != null && b._id != null && String(a._id) === String(b._id)));

const isHeld = item => (item.flags || []).some(f => f && f.status === "open");

/** The error to send when `item` can't move from stage `from` to stage `to`, or null. */
function holdError(item, from, to) {
  if (!(to > from && to >= FIRST_HELD_STAGE && isHeld(item))) return null;
  return { status: 409, error: `${item.name || "This item"} has a problem that isn't fixed yet, so it can't move on. Mark it fixed first, or ask an admin to let it through.` };
}

/** Checks and repairs updateData.items against the stored order, in place. Returns {} or { error, status }. */
function guardProblems(updateData, storedOrder, user) {
  if (!Array.isArray(updateData.items)) return {};
  const stored = (storedOrder.items || []).map(plain);
  for (const item of updateData.items) {
    if (!item || typeof item !== "object") continue;
    const before = stored.find(s => same(item, s));
    const old = (before && before.flags) || [];
    if (user.role === "sales" || !Array.isArray(item.flags)) {
      item.flags = old; // sales can see problems but not change them
    } else {
      const sent = item.flags.filter(f => f && typeof f === "object").map(f => ({ ...f }));
      for (const f of sent) {
        const was = old.find(o => same(f, o));
        // A closed problem stays closed when an older copy of the order is saved.
        if (was && was.status && was.status !== "open" && f.status !== was.status) { Object.assign(f, was); continue; }
        if (user.role !== "admin") {
          if (was && was.amount !== undefined) f.amount = was.amount; else delete f.amount;
          if (ADMIN_CLOSES.includes(f.status) && !(was && was.status === f.status))
            return { status: 403, error: "Only an admin can let an item through with a problem." };
        }
      }
      // Problems are closed, never removed.
      item.flags = [...old.filter(o => !sent.some(f => same(f, o))), ...sent];
    }
    const held = before && holdError(item, before.stageIndex || 0, item.stageIndex || 0);
    if (held) return held;
  }
  return {};
}

module.exports = { guardProblems, holdError };
