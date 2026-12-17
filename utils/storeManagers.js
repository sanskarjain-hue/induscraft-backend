/**
 * storeManagers.js
 *
 * Store managers (User.manages): who looks after which store. Set per user in Settings > Users.
 *
 * defaultManagers() fills in the first assignment Sanskar asked for (Dec 2026), matched by the first
 * word of each user's name:
 *   Sanskar -> Pune, Sarthak -> Bangalore, Mukesh -> Jodhpur + Wholesale (B2B), Archana -> Website
 * It runs once (Setting "storeManagersSeeded" marks it done), only fills users that still manage no
 * store, and never changes anyone's role or their own stores. After that, Settings is the only place
 * it changes, so removing someone there sticks.
 */
const User = require("../models/User");
const Setting = require("../models/Setting");

const SEED_KEY = "storeManagersSeeded";
const DEFAULTS = {
  sanskar: ["Pune"],
  sarthak: ["Bangalore"],
  mukesh: ["Jodhpur", "Wholesale"],
  archana: ["Website"],
};

const firstName = name => String(name || "").trim().split(/\s+/)[0].toLowerCase();

async function defaultManagers() {
  const done = await Setting.findOne({ key: SEED_KEY }).lean();
  if (done) return { skipped: true, set: [] };
  const users = await User.find({}).select("name username manages").lean();
  const set = [];
  for (const u of users) {
    const stores = DEFAULTS[firstName(u.name)] || DEFAULTS[firstName(u.username)];
    if (!stores) continue;
    if (Array.isArray(u.manages) && u.manages.length) continue;
    await User.updateOne({ _id: u._id }, { $set: { manages: stores } });
    set.push(`${u.name}: ${stores.join(", ")}`);
  }
  await Setting.updateOne(
    { key: SEED_KEY },
    { $set: { key: SEED_KEY, value: { at: new Date(), set }, updatedBy: "server start", updatedAt: new Date() } },
    { upsert: true }
  );
  return { skipped: false, set };
}

module.exports = { defaultManagers, DEFAULTS, firstName };
