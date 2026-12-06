// Which open deals have gone quiet? Used by the admin "Close stale deals" action (routes/deals.js).
//
// A deal's last activity is the latest IST day of:
//   - lastContacted (YYYY-MM-DD, set by "I called them" / stage moves)
//   - any log entry (notes, calls, quote events)
//   - updatedAt (any edit, including a stage change)
//   - createdAt
//   - createdAt / updatedAt of any quote on the deal
// A deal is stale when it is open (New Inquiry, Warm, Cold, Negotiation), its last activity is
// STALE_DAYS or more days before today (IST), and it has no follow-up date still ahead
// (nextFollowUp after today). A follow-up due today or overdue does not protect it.

const OPEN_STAGES = ["New Inquiry", "Warm", "Cold", "Negotiation"];
const STALE_DAYS = 7;
const IST_MS = 5.5 * 60 * 60 * 1000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;

// Any Date / timestamp / ISO string -> YYYY-MM-DD in IST. Plain YYYY-MM-DD strings are already IST days.
function istDay(v) {
  if (!v) return null;
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const d = new Date(v);
  if (isNaN(d)) return null;
  return new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
}

function todayIst(now = new Date()) {
  return istDay(now);
}

function addDays(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * 86400000).toISOString().slice(0, 10);
}

function daysBetween(a, b) {
  const t = s => { const [y, m, d] = s.split("-").map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((t(b) - t(a)) / 86400000);
}

// quotes: the quotes belonging to this deal (only createdAt / updatedAt are read)
function lastActivityDay(deal, quotes = []) {
  const days = [];
  if (deal.lastContacted && ISO_DAY.test(deal.lastContacted)) days.push(deal.lastContacted.slice(0, 10));
  for (const l of deal.logs || []) days.push(istDay(l.createdAt));
  days.push(istDay(deal.updatedAt), istDay(deal.createdAt));
  for (const q of quotes) days.push(istDay(q.createdAt), istDay(q.updatedAt));
  const valid = days.filter(Boolean).sort();
  return valid.length ? valid[valid.length - 1] : null;
}

// Returns null if the deal is not stale, else { lastActivity, daysQuiet }.
function staleInfo(deal, quotes = [], now = new Date(), staleDays = STALE_DAYS) {
  if (!OPEN_STAGES.includes(deal.stage)) return null;
  const today = todayIst(now);
  if (deal.nextFollowUp && ISO_DAY.test(deal.nextFollowUp) && deal.nextFollowUp.slice(0, 10) > today) return null;
  const last = lastActivityDay(deal, quotes);
  if (!last) return null; // no dates at all: leave it alone rather than guess
  const daysQuiet = daysBetween(last, today);
  if (daysQuiet < staleDays) return null;
  return { lastActivity: last, daysQuiet };
}

module.exports = { OPEN_STAGES, STALE_DAYS, istDay, todayIst, addDays, lastActivityDay, staleInfo };
