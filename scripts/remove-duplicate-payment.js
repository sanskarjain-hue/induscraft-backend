/**
 * remove-duplicate-payment.js
 * One-off fix: remove the NEWEST of two (or more) identical-amount payments on one order.
 *
 * Run from the backend root (needs MONGODB_URI in .env, same as the other scripts):
 *   node scripts/remove-duplicate-payment.js                         (dry run, WB-1111 / 48500)
 *   node scripts/remove-duplicate-payment.js --confirm               (actually deletes)
 *   node scripts/remove-duplicate-payment.js --order WB-1111 --amount 48500 [--confirm]
 *
 * What it does:
 *  - Loads only the order's id, payments and advance (orders are large; photos are not read).
 *  - Prints every payment, then the payments matching --amount.
 *  - Needs at least 2 matching payments, otherwise it stops and changes nothing.
 *  - Picks the newest match by loggedAt (when it was entered in the app), falling back to its
 *    position in the list for old payments without loggedAt.
 *  - Dry run by default. Only with --confirm does it write. Before writing it saves the order's
 *    current payments to a JSON file in your user folder (outside the repo) so it can be undone.
 *  - The write is one atomic updateOne: pull that one payment by its _id, set advance to the sum
 *    of the remaining payments (the same rule as PATCH /api/orders/:id/payment), bump updatedAt,
 *    and append an editLog entry so the change shows in the order's edit history.
 *  - Re-reads the order afterwards and checks the result.
 *
 * Exit codes: 0 = done (or dry run OK), 1 = refused / verification failed, 2 = could not start.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

function parseArgs(argv) {
  const a = { order: "WB-1111", amount: 48500, confirm: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--confirm") a.confirm = true;
    else if (argv[i] === "--order") a.order = argv[++i];
    else if (argv[i] === "--amount") a.amount = Number(argv[++i]);
  }
  return a;
}

const fmtIST = d => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST" : "-");
const sum = list => list.reduce((s, p) => s + (Number(p.amount) || 0), 0);

/** Pure logic: which payment to remove, and what advance becomes. No database. */
function plan(payments, amount) {
  const list = (payments || []).map((p, index) => ({ ...p, index }));
  const matches = list.filter(p => Number(p.amount) === Number(amount));
  if (matches.length < 2) return { error: `Found ${matches.length} payment(s) of ${amount}; need at least 2 to call one a duplicate. Nothing changed.`, list, matches };
  const time = p => (p.loggedAt ? new Date(p.loggedAt).getTime() : -Infinity);
  const newest = matches.reduce((best, p) => (time(p) > time(best) || (time(p) === time(best) && p.index > best.index) ? p : best));
  const remaining = list.filter(p => p.index !== newest.index);
  return { list, matches, newest, remaining, oldAdvance: sum(list), newAdvance: sum(remaining) };
}

function printPayments(log, title, list) {
  log(title);
  for (const p of list) {
    log(`  #${p.index + 1}  amount ${p.amount}  date ${p.date || "-"}  mode ${p.mode || "-"}  ref ${p.ref || "-"}  by ${p.by || "-"}  entered ${fmtIST(p.loggedAt)}  _id ${p._id}`);
  }
}

async function run({ Order, args, log = console.log, backupDir = os.homedir() }) {
  const doc = await Order.findOne({ id: args.order }, { id: 1, payments: 1, advance: 1 }).lean();
  if (!doc) { log(`Order ${args.order} not found. Nothing changed.`); return 1; }

  const p = plan(doc.payments, args.amount);
  log(`Order ${doc.id}: stored advance ${doc.advance}, ${p.list.length} payment(s) totalling ${sum(p.list)}`);
  printPayments(log, "All payments:", p.list);
  printPayments(log, `Payments of ${args.amount}:`, p.matches);
  if (p.error) { log(p.error); return 1; }

  log("");
  log(`Will remove payment #${p.newest.index + 1} (entered ${fmtIST(p.newest.loggedAt)}, date ${p.newest.date || "-"}, by ${p.newest.by || "-"}).`);
  log(`Advance will go from ${doc.advance} to ${p.newAdvance}.`);

  if (!args.confirm) { log("DRY RUN: nothing changed. Re-run with --confirm to delete."); return 0; }

  const backup = path.join(backupDir, `payments-backup-${doc.id}-${Date.now()}.json`);
  fs.writeFileSync(backup, JSON.stringify({ id: doc.id, advance: doc.advance, payments: doc.payments }, null, 2));
  log(`Backup of current payments written to ${backup}`);

  const now = new Date();
  const res = await Order.updateOne(
    { id: doc.id, "payments._id": p.newest._id },
    {
      $pull: { payments: { _id: p.newest._id } },
      $set: { advance: p.newAdvance, updatedAt: now },
      $push: { editLog: { changedBy: "Admin (script)", field: `Payment removed: duplicate ${args.amount} dated ${p.newest.date || "-"}`, changedAt: now } },
    }
  );
  if (!res || res.modifiedCount !== 1) { log(`Database reported ${res && res.modifiedCount} change(s); expected 1. Check the order in the app.`); return 1; }

  const after = await Order.findOne({ id: doc.id }, { payments: 1, advance: 1 }).lean();
  const left = (after.payments || []).filter(x => Number(x.amount) === Number(args.amount)).length;
  const gone = !(after.payments || []).some(x => String(x._id) === String(p.newest._id));
  const ok = gone && after.payments.length === p.list.length - 1 && after.advance === sum(after.payments) && left === p.matches.length - 1;
  log(`After: ${after.payments.length} payment(s), ${left} of ${args.amount}, advance ${after.advance}. ${ok ? "OK" : "CHECK FAILED"}`);
  return ok ? 0 : 1;
}

async function main() {
  require("dotenv").config({ path: path.join(__dirname, "../.env") });
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.MONGODB_URI) { console.error("MONGODB_URI is not set. Put it in the .env file in the backend folder."); return 2; }
  const mongoose = require("mongoose");
  try {
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
  } catch (err) {
    if (!/query(Srv|Txt)/i.test(String(err && err.message))) { console.error("Could not connect:", err.message); return 2; }
    console.log("DNS lookup failed; retrying with public DNS (1.1.1.1, 8.8.8.8)...");
    require("dns").setServers(["1.1.1.1", "8.8.8.8"]);
    await mongoose.disconnect().catch(() => {});
    try { await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 }); }
    catch (e) { console.error("Could not connect:", e.message); return 2; }
  }
  const Order = require("../models/Order");
  try { return await run({ Order, args }); }
  finally { await mongoose.disconnect(); }
}

module.exports = { plan, run, parseArgs };
if (require.main === module) main().then(code => process.exit(code), err => { console.error(err); process.exit(2); });
