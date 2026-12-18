// Follow-up reminders for salespeople ("Needs action" on Leads > Today, and the red count on Leads).
// Pure functions: routes/deals.js loads the deals and quotes and passes them in.
//
// 1. Quote reminders (quotes marked Sent, not yet an order, lead still open or no lead):
//    - "expiring": the quote's last valid day (date + validDays) is today or within EXPIRING_DAYS,
//      and nobody tapped "Followed up" since EXPIRING_DAYS before that day.
//    - "quiet":    no reply for QUIET_DAYS or more since the last touch, while the quote is still valid.
//                  Last touch = latest of: sent (sentAt; older quotes: updatedAt), last "Followed up",
//                  and any activity on the lead (calls, notes, WhatsApp, stage moves, quote edits).
//    A quote is listed once: "expiring" wins over "quiet". Quotes sent more than MAX_QUOTE_AGE days
//    ago (by date sent, or the quote date for old ones) are left out, so old data doesn't flood the list.
//
// 2. Lost leads worth another call: lost with a reason in REVIVE_REASONS, REVIVE_STEPS days after they
//    were lost (30, then 60). Each reminder shows once: "Still not ready" moves past it, "Reopen" puts
//    the lead back to Warm, "Not interested" stops them. Leads lost more than REVIVE_MAX_DAYS ago never
//    show (keeps years of old lost leads out). Lost date: lostAt; older deals: the latest "Marked lost"
//    / "Auto-closed" log entry, else updatedAt.

const { istDay, todayIst, addDays, lastActivityDay } = require("./staleDeals");

const QUIET_DAYS = 3;
const EXPIRING_DAYS = 2;
const MAX_QUOTE_AGE = 45;
const REVIVE_REASONS = ["Still planning", "Price"];
const REVIVE_STEPS = [30, 60];
const REVIVE_MAX_DAYS = 90;
const OPEN_STAGES = ["New Inquiry", "Warm", "Cold", "Negotiation"];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function daysBetween(a, b) {
  const t = s => { const [y, m, d] = s.split("-").map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((t(b) - t(a)) / 86400000);
}
const latest = days => { const v = days.filter(Boolean).sort(); return v.length ? v[v.length - 1] : null; };

/** Last day the quote is valid (YYYY-MM-DD), or null when it has no date or no validity. */
function quoteExpiry(q) {
  const days = Number(q.validDays);
  if (!q.date || !ISO_DAY.test(q.date) || !Number.isFinite(days) || days <= 0) return null;
  return addDays(q.date, days);
}

/**
 * quote: plain quote. deal: its lead (plain or doc) or null for a quote without a lead.
 * dealQuotes: every quote on that lead (for its last activity). Returns null or a reminder.
 */
function quoteNudge(q, deal, dealQuotes = [], now = new Date()) {
  if (q.status !== "Sent" || q.orderId) return null;
  if (deal && !OPEN_STAGES.includes(deal.stage)) return null; // lead already Won / Lost
  const today = todayIst(now);
  const sent = istDay(q.sentAt) || istDay(q.updatedAt) || (q.date && ISO_DAY.test(q.date) ? q.date : null);
  if (!sent) return null;
  const sentFor = istDay(q.sentAt) || (q.date && ISO_DAY.test(q.date) ? q.date : sent);
  if (daysBetween(sentFor, today) > MAX_QUOTE_AGE) return null;

  const followed = istDay(q.followUpAt);
  const expiresOn = quoteExpiry(q);
  const daysLeft = expiresOn ? daysBetween(today, expiresOn) : null;
  if (daysLeft !== null && daysLeft < 0) return null; // expired: the lead's own follow-ups take over

  if (daysLeft !== null && daysLeft <= EXPIRING_DAYS) {
    const windowStart = addDays(expiresOn, -EXPIRING_DAYS);
    if (!followed || followed < windowStart) return { kind: "expiring", daysLeft, expiresOn, sentOn: sent };
  }
  const lastTouch = latest([sent, followed, deal ? lastActivityDay(deal, dealQuotes) : null]);
  const daysQuiet = daysBetween(lastTouch, today);
  if (daysQuiet >= QUIET_DAYS) return { kind: "quiet", daysQuiet, daysLeft, expiresOn, sentOn: sent };
  return null;
}

/** The IST day a lost deal was lost. */
function lostDay(deal) {
  if (deal.lostAt) return istDay(deal.lostAt);
  let best = null;
  for (const l of deal.logs || []) {
    const t = String(l.text || "");
    if (/^(Marked lost|Auto-closed)/i.test(t)) { const d = istDay(l.createdAt); if (d && (!best || d > best)) best = d; }
  }
  return best || istDay(deal.updatedAt) || istDay(deal.createdAt);
}

/** Which reminder step is due now (1 = 30 days, 2 = 60 days), or 0. */
function dueStep(daysLost) {
  let step = 0;
  REVIVE_STEPS.forEach((d, i) => { if (daysLost >= d) step = i + 1; });
  return step;
}

/** Returns null or { daysLost, step, lostOn } for a lost deal that is due a reminder. */
function reviveNudge(deal, now = new Date()) {
  if (deal.stage !== "Lost" || !REVIVE_REASONS.includes(deal.lostReason)) return null;
  const rv = deal.revival || {};
  if (rv.dismissed) return null;
  const lostOn = lostDay(deal);
  if (!lostOn) return null;
  const daysLost = daysBetween(lostOn, todayIst(now));
  if (daysLost > REVIVE_MAX_DAYS) return null;
  const step = dueStep(daysLost);
  if (step === 0 || step <= (Number(rv.step) || 0)) return null;
  return { daysLost, step, lostOn };
}

module.exports = {
  QUIET_DAYS, EXPIRING_DAYS, MAX_QUOTE_AGE, REVIVE_REASONS, REVIVE_STEPS, REVIVE_MAX_DAYS,
  quoteExpiry, quoteNudge, lostDay, dueStep, reviveNudge,
};
