const mongoose = require("mongoose");

const photoSchema = new mongoose.Schema({
  name: String,
  type: String,
  url: String,
  data: String, // base64 for locally uploaded
  publicId: String,
});

// A problem with an item, e.g. found at the vendor's or at QC.
const flagSchema = new mongoose.Schema({
  type: String,
  desc: String,
  stage: String,
  date: String,
  photos: [String],
  // Everything below was added in Dec 2026; problems saved before that don't have it. A problem
  // without a status is a record only and never holds the item (see utils/problems.js).
  id: String, // made by the app, so a problem can be found again before the server has saved it
  by: String,
  vendorId: String, // who had the item when the problem was logged (the item may move to another vendor)
  photoFiles: [photoSchema],
  status: { type: String, enum: ["open", "fixed", "accepted", "allowed"] },
  action: { type: String, enum: ["repair", "remake", "own", "accept"] }, // vendor repairs, vendor makes again, we repair, keep as it is
  fixBy: String, // date the vendor promised for the fix
  readyAt: Date, // the vendor says the fix is done; still to be checked
  amount: Number, // our repair cost, or the deduction. Admin and accountant only (utils/access.js)
  closedAt: Date,
  closedBy: String,
  closeNote: String,
  log: [{ _id: false, text: String, by: String, at: Date }],
});

const itemSchema = new mongoose.Schema({
  // FIX: this field was missing from the schema entirely. The frontend
  // (NewOrderForm.jsx) generates a stable string id per item at creation time
  // (e.g. "i_BL-0001_0") and uses it everywhere to identify which item an
  // action applies to — advancing a stage, assigning a vendor, uploading
  // photos, etc. Without this declared here, Mongoose's strict mode (the
  // default) silently dropped the field on every save, so every item fetched
  // back from the database had `id: undefined`. That made every "is this the
  // item I clicked" check (`item.id !== clickedId`) evaluate to
  // `undefined !== undefined` — false for every item — so actions meant for
  // one item were applied to all items in the order. Declaring `id: String`
  // here makes Mongoose actually persist and return it.
  id: String,
  productId: String,
  // Handle of the Induscraft website product this item was loaded from (e.g.
  // "jaipur-sofa"). Used to recognise the same product in past orders so the vendor
  // and last cost can be suggested. Older orders don't have it; the frontend falls
  // back to matching on item name.
  shopifyHandle: String,
  // Ready stock: the item already exists, so it skips vendor/production and starts at QC.
  inStock: { type: Boolean, default: false },
  name: String,
  qty: Number,
  price: Number,
  wood: String,
  woodColour: String,
  fabricCode: String,
  hardware: [String],
  images: [photoSchema],
  measurementPhotos: [photoSchema],
  rawPhotos: [photoSchema],
  finishingPhotos: [photoSchema],
  qcPhotos: [photoSchema],
  remarks: String,
  finishingSteps: [String],
  finishingProgress: { type: Map, of: String },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: "Vendor" },
  vendorCost: { type: Number, default: 0 },
  // Internal polishing cost for this line (the whole line, not per unit). Admin-only, counts in the
  // margin on the Costs tab. Older items don't have it (treated as 0). A fixed rate table per item
  // type may fill it in later.
  polishCost: { type: Number, default: 0 },
  committedDate: String,
  // Every time the vendor's promised date is moved: what it was, what it became, who and when.
  // Items saved before this existed have none.
  dateMoves: [{ _id: false, from: String, to: String, by: String, at: Date }],
  // Calls to the vendor about this item, and what they said: ontrack | newdate | noanswer | ready.
  vendorCalls: [{ _id: false, result: String, note: String, by: String, at: Date }],
  readyAt: Date, // the vendor says it is ready; it becomes Raw ready once we have checked it
  // The customer was told that their date is at risk; due is the vendor's promised date at that time.
  customerTold: { type: new mongoose.Schema({ due: String, by: String, at: Date }, { _id: false }) },
  actualDate: String,
  stageIndex: { type: Number, default: 0 },
  stageHistory: [{ stageIndex: Number, enteredAt: { type: Date, default: Date.now } }],
  originalDelivery: String,
  currentDelivery: String,
  packetCount: { type: Number, default: 0 },
  rawPhotosApproved: { type: Boolean, default: false },
  flags: [flagSchema],
  qcNotes: String,
  qcStatus: { type: String, enum: ["pass", "fail", null], default: null },
});

const paymentSchema = new mongoose.Schema({
  // The app's own key for the payment (e.g. "p1733990000000"). Kept so a save that is retried after
  // it already went through matches the saved payment instead of adding it twice. Older payments
  // don't have it and are matched by _id (see utils/payments.js).
  id: String,
  date: String,
  amount: Number,
  mode: String,
  ref: String,
  by: String,
  loggedAt: { type: Date, default: Date.now },
});

const dispatchSchema = new mongoose.Schema({
  partner: String,
  driver: String,
  driverPhone: String,
  courier: String,
  trackingNo: String,
  dispatchDate: String,
});

// Whole-order edit log — records who changed something and when, without tracking
// field-by-field diffs. Appended server-side whenever the frontend sends an
// editLogEntry alongside a PUT /orders/:id (see routes/orders.js).
const editLogSchema = new mongoose.Schema({
  changedBy: String,
  field: String, // short label, e.g. "Address", "Order info", "Product images"
  changedAt: { type: Date, default: Date.now },
});

// Local expenses: costs a salesperson paid locally for this order (last-mile delivery, extra
// polishing, a local vendor building a fabric sofa, ...). Kept apart from the admin cost breakdown
// (`costs`). A sales user only ever receives, and can only change, the lines they added themselves
// (see mergeLocalExpenses / viewFor in utils/access.js). QC never receives them. Orders saved before
// this field existed simply have none (treated as an empty list everywhere, no migration).
const localExpenseSchema = new mongoose.Schema({
  id: String, // client-generated stable key, e.g. "le_1733480000000"
  category: { type: String, enum: ["lastMile", "polishing", "localVendor", "other"], required: true },
  note: { type: String, default: "" },
  amount: { type: Number, required: true, min: 0 },
  itemId: { type: String, default: "" }, // itemKey of the linked line item; "" = whole order
  addedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  addedByName: String,
  addedAt: { type: Date, default: Date.now },
  updatedAt: Date,
});

// Set when an admin cancels an order (status becomes "archived" at the same time). Removed again if
// the order is restored. Orders that were only archived don't have it. See utils/dues.js.
const cancelledSchema = new mongoose.Schema({ reason: String, by: String, at: Date }, { _id: false });

const orderSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  // Random key the New Order form sends with its create request. If the same request arrives twice
  // (reply lost, form retried), the server returns the order it already made instead of a duplicate.
  // Orders created before this field existed have none.
  clientRef: { type: String, index: true },
  channel: {
    type: String,
    enum: ["Bangalore", "Pune", "Jodhpur", "Website", "Wholesale"],
    required: true,
  },
  // One optional tag per order, used by the Wholesale/B2B channel (e.g. which
  // marketplace/partner the order came through: Bonito Design, Homecentre, Home
  // Town, or a custom one typed in at order creation). No enum — new tags are
  // freely creatable from the frontend. Free text, not a ref, so there's nothing
  // to migrate if a tag is renamed or retired later; the frontend just stops
  // offering it as a default suggestion.
  tag: { type: String, default: "" },
  date: String,
  salesperson: String,
  orderSheetFiles: [{ name: String, url: String, publicId: String }],
  customer: {
    name: { type: String, required: true },
    phone: String,
    address: String,
  },
  value: { type: Number, required: true },
  advance: { type: Number, default: 0 },
  notes: String,
  status: { type: String, enum: ["active", "archived"], default: "active" },
  cancelled: { type: cancelledSchema, default: undefined },
  deliveryConfirmed: { type: Boolean, default: false },
  costApproved: { type: Boolean, default: false },
  marginOverride: { type: Boolean, default: false },
  costs: { type: Map, of: Number },
  localExpenses: { type: [localExpenseSchema], default: [] },
  dispatchDetails: dispatchSchema,
  items: [itemSchema],
  payments: [paymentSchema],
  editLog: [editLogSchema],
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

orderSchema.pre("save", function (next) {
  this.updatedAt = new Date();
  next();
});

module.exports = mongoose.model("Order", orderSchema);