/**
 * number-old-leads.js — DRY RUN. Changes nothing.
 *
 * Shows which enquiry number every lead without one will get (per store, oldest first), using the
 * same code the server runs at start-up (utils/dealNumber.js backfillDealNumbers). Use it to check
 * the plan before deploying; the server itself does the numbering on its first start after deploy.
 *
 * Run from the backend root (needs MONGODB_URI in .env):
 *   node scripts/number-old-leads.js
 */
require("dotenv").config();
const mongoose = require("mongoose");
const { backfillDealNumbers } = require("../utils/dealNumber");

(async () => {
  if (!process.env.MONGODB_URI) { console.error("MONGODB_URI is not set (.env)."); process.exit(1); }
  await mongoose.connect(process.env.MONGODB_URI);
  try {
    const r = await backfillDealNumbers({ dryRun: true });
    const day = t => (t ? new Date(t).toISOString().slice(0, 10) : "no date");
    for (const p of r.plan) console.log(`${p.number}  ${day(p.createdAt)}  ${p.customerName || ""}`);
    for (const d of r.unplaced) console.log(`(no number: no store, and ${d.salesperson || "no salesperson"} doesn't have exactly one)  ${day(d.createdAt)}  ${d.customerName || ""}`);
    console.log(`\n${r.plan.length} lead(s) would be numbered, ${r.unplaced.length} left without a number. Nothing was changed.`);
  } finally {
    await mongoose.disconnect();
  }
})().catch(err => { console.error(err); process.exit(1); });
