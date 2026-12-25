const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Order = require("../models/Order");
const cloudinary = require("cloudinary").v2;
const { STRIP_PROJECTION, stripEnabled, restorePhotoData, clientView } = require("../utils/photoData");
const { getStores, channelFilter, canTouchChannel, viewFor, restoreHidden, mergeLocalExpenses } = require("../utils/access");
const { guardProblems, holdError } = require("../utils/problems");
const { takeOrderId, previewOrderId, sameNumberOrder } = require("../utils/orderNumber");
const { guardArchive, guardDelivery, deliveryBlock } = require("../utils/dues");
const { isPaymentEditor, sumPayments, describePayment, cleanPaymentFields, findPayment, mergePayments, inr } = require("../utils/payments");

// Legacy data fallback: some older items carry values the schema no longer accepts (e.g. qcStatus "")
// which made EVERY save of that order fail validation. Reset them to the schema's empty value on save,
// in the incoming items and in the stored ones, instead of a one-time migration. Returns the count fixed.
const QC_STATUS_OK = ["pass", "fail", null];
function fixLegacyItemValues(items) {
  let n = 0;
  if (!Array.isArray(items)) return n;
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    if (it.qcStatus !== undefined && !QC_STATUS_OK.includes(it.qcStatus)) { it.qcStatus = null; n++; }
  }
  return n;
}

// Every route here needs a logged-in user. Applied once, up front, so the :id check below can rely
// on req.user (router.param callbacks run before a route's own middleware).
router.use(auth);

// STORE GUARD: any route with an :id (fetch, update, payment, stage, flag, ...) is refused for a
// sales user when the order belongs to a channel that is not one of their stores. Admin, QC and
// accountant are not restricted. An id that does not exist falls through to the route's own 404.
router.param("id", async (req, res, next, id) => {
  try {
    const stores = await getStores(req);
    if (stores === null) return next();
    const o = await Order.findOne({ id }, { channel: 1 }).lean();
    if (o && !canTouchChannel(stores, o.channel)) {
      return res.status(403).json({ error: "This order belongs to another store." });
    }
    next();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Collects every Cloudinary publicId referenced anywhere in an order document —
// item images, measurement/raw/finishing/QC photos, and order-level sheet files.
// Used to clean up storage when an order is permanently deleted, so deleted orders
// don't leave orphaned files billing against the Cloudinary account indefinitely.
function collectPublicIds(order) {
  const ids = [];
  const collectFrom = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const f of arr) {
      if (f && f.publicId) ids.push(f.publicId);
    }
  };
  collectFrom(order.orderSheetFiles);
  for (const item of order.items || []) {
    collectFrom(item.images);
    collectFrom(item.measurementPhotos);
    collectFrom(item.rawPhotos);
    collectFrom(item.finishingPhotos);
    collectFrom(item.qcPhotos);
    for (const f of item.flags || []) collectFrom(f.photoFiles);
  }
  return ids;
}

// GET /api/orders/next-id?channel=Bangalore — what the next order ID for a store will probably be.
// Only a preview for the New Order form: it takes nothing. The real ID is given when the order is
// created (POST below), so two people with the form open at once still get different IDs.
router.get("/next-id", auth, async (req, res) => {
  try {
    const id = await previewOrderId(req.query.channel);
    if (!id) return res.status(400).json({ error: "Invalid channel" });
    if (!canTouchChannel(await getStores(req), req.query.channel))
      return res.status(403).json({ error: "Not your store." });
    res.json({ id, preview: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// GET /api/orders — get all orders
router.get("/", auth, async (req, res) => {
  try {
    const { channel, stage, includeArchived } = req.query;
    // A sales user only ever gets their own stores' orders; a ?channel= outside them gets nothing.
    const stores = await getStores(req);
    let filter = channelFilter(stores);
    if (channel) {
      if (!canTouchChannel(stores, channel)) return res.json([]);
      filter.channel = channel;
    }
    if (!includeArchived) filter.status = { $ne: "archived" };
    // Legacy orders carry photos as base64 text inside the document (photo.data), which made this
    // list ~150 MB. The list leaves that out (see utils/photoData.js); a single order fetched by id
    // still returns everything. Set STRIP_PHOTO_DATA=false in the environment to go back to the old behaviour.
    const started = Date.now();
    let query = Order.find(filter);
    if (stripEnabled()) query = query.select(STRIP_PROJECTION);
    const orders = await query.sort({ createdAt: -1 });
    console.log(`[orders] list: ${orders.length} orders in ${Date.now() - started} ms (photo data ${stripEnabled() ? "left out" : "included"})`);
    res.json(orders.map(o => viewFor(req, o)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/orders/:id
router.get("/:id", auth, async (req, res) => {
  try {
    const order = await Order.findOne({ id: req.params.id });
    if (!order) return res.status(404).json({ error: "Order not found" });
    res.json(viewFor(req, order));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/orders — create order. The order ID is given here by the server (utils/orderNumber.js):
// the next number of the order's store. If the New Order form sends an ID that was typed in (Dec 15
// 2026: typing is allowed again), that ID is used instead, with the same checks as a rename: no "/",
// not an ID or number another order already has. Auto numbers then carry on past it.
router.post("/", auth, async (req, res) => {
  try {
    if (!["admin", "sales"].includes(req.user.role))
      return res.status(403).json({ error: "Not authorized" });
    if (!canTouchChannel(await getStores(req), req.body.channel))
      return res.status(403).json({ error: "You can only create orders for your own store." });

    // Same request sent again (e.g. the reply was lost and the form retried): hand back the order
    // that request already created instead of making a second one with the next number.
    const clientRef = typeof req.body.clientRef === "string" && req.body.clientRef.trim() ? req.body.clientRef.trim().slice(0, 100) : "";
    if (clientRef) {
      const already = await Order.findOne({ clientRef, createdBy: req.user.id });
      if (already) return res.status(200).json(viewFor(req, already));
    }

    const { id: typedIdRaw, ...body } = req.body;
    if (clientRef) body.clientRef = clientRef;
    const typedId = typeof typedIdRaw === "string" ? typedIdRaw.trim() : "";
    if (typedId) {
      if (typedId.includes("/"))
        return res.status(400).json({ error: 'Order ID can\'t contain "/". Use "-" instead.' });
      if (await Order.findOne({ id: typedId }))
        return res.status(409).json({ error: `Order ID ${typedId} already exists` });
      const sameNum = await sameNumberOrder(typedId, null);
      if (sameNum) return res.status(409).json({ error: `Order ${sameNum.id} already has that number` });
    }
    restoreHidden(body, { items: [] }, req.user.role); // a role without a field can't set it
    const le = mergeLocalExpenses(body, { localExpenses: [] }, req.user);
    if (le.error) return res.status(le.status || 400).json({ error: le.error });

    delete body.status; delete body.cancelled; // a new order always starts active
    const deliver = guardDelivery(body, {}, req.user);
    if (deliver.error) return res.status(deliver.status).json({ error: deliver.error });

    // Take the next ID and save. If that ID somehow exists already (an order renamed to it in the
    // same moment), take the next one; the counter never goes back, so this ends.
    let order;
    for (let attempt = 0; ; attempt++) {
      const id = typedId || await takeOrderId(body.channel);
      const items = Array.isArray(body.items)
        ? body.items.map((it, idx) => ({ ...it, id: `i_${id}_${idx}` }))
        : body.items;
      order = new Order({ ...body, items, id, createdBy: req.user.id });
      try {
        await order.save();
        break;
      } catch (saveErr) {
        const dupId = saveErr && saveErr.code === 11000 &&
          (saveErr.keyPattern ? "id" in saveErr.keyPattern : /index: id_1 /.test(String(saveErr.message)));
        if (dupId && typedId) return res.status(409).json({ error: `Order ID ${typedId} already exists` });
        if (dupId && attempt < 5) continue;
        throw saveErr;
      }
    }

    if (order.customer?.phone) {
      const Customer = require("../models/Customer");
      const normalized = order.customer.phone.replace(/\D/g, "").replace(/^91/, "").slice(-10);
      if (normalized.length >= 6) {
        Customer.findOneAndUpdate(
          { phone: { $regex: normalized + "$" } },
          { phone: normalized, name: order.customer.name, address: order.customer.address, channel: order.channel, lastOrderId: order.id, updatedAt: new Date() },
          { upsert: true, new: true }
        ).catch(() => {});
      }
    }

    res.status(201).json(viewFor(req, order));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// PUT /api/orders/:id — full order update (the ID itself can never change; records edit log)
//
// IMPORTANT MONGOOSE GOTCHA — read before touching this route again:
// Plain `Object.assign(order, updateData)` followed by `order.save()` does NOT
// reliably persist changes to nested array/subdocument fields like `items`
// (which itself contains nested arrays like `items[].images`). Mongoose's
// dirty-checking can miss these because the assignment doesn't always go through
// the schema-aware setters that mark a path as modified. This previously caused
// product images (and other item-level edits) to appear to save successfully
// — the response looked correct — but silently fail to persist, so the data
// reverted on the next fetch. The fix is to explicitly call markModified() on
// every top-level field that contains nested arrays/objects whenever we touch
// it via Object.assign, every time, no exceptions.
router.put("/:id", auth, async (req, res) => {
  try {
    const { id: newId, editLogEntry, ...rest } = req.body;
    const updateData = { ...rest, updatedAt: new Date() };

    // IRON-CLAD RULE (Sanskar, Dec 15 2026): an order's ID never changes once the order is saved, for
    // anyone. The ID can only be chosen on the New Order form (POST above). Saving with the same ID
    // (or none) is fine, so every old order, including old IDs with "/", still saves.
    if (newId && newId !== req.params.id)
      return res.status(403).json({ error: "An order's ID can't be changed after the order is created." });

    // Retry up to 3 times on version conflicts — these happen when two saves
    // fire in rapid succession (e.g. image preview save followed immediately
    // by the Cloudinary URL save). Each retry re-fetches the latest document
    // so it picks up the previous save before applying the new changes.
    let order;
    let attempts = 0;
    while (attempts < 3) {
      try {
        order = await Order.findOne({ id: req.params.id });
        if (!order) return res.status(404).json({ error: "Order not found" });

        // STORE + FIELD GUARD: a sales user can't move an order to a channel outside their stores,
        // and a role that never received a hidden field (vendor cost, amounts) can't erase or
        // overwrite it by saving the copy it holds.
        if (updateData.channel !== undefined && updateData.channel !== order.channel &&
            !canTouchChannel(await getStores(req), updateData.channel)) {
          return res.status(403).json({ error: "You can't move an order to another store." });
        }
        restoreHidden(updateData, order, req.user.role);
        // PROBLEMS GUARD: an item with an open problem can't move on, and a problem can't be lost.
        const held = guardProblems(updateData, order, req.user);
        if (held.error) return res.status(held.status).json({ error: held.error });
        // LOCAL EXPENSES GUARD: a sales user only changes their own lines; others' lines are kept.
        // Runs on a fresh copy each attempt (updateData is re-merged against the re-fetched order).
        const le = mergeLocalExpenses(updateData, order, req.user);
        if (le.error) return res.status(le.status || 400).json({ error: le.error });
        // PAYMENTS GUARD: this save can only ADD payments (stamped with this user). Existing payments
        // are kept exactly as stored; changing or deleting one goes through the editor-only routes below.
        const pay = mergePayments(updateData, order, req.user);
        if (pay.error) return res.status(pay.status || 400).json({ error: pay.error });
        // DUES GUARD: with an amount due, the order's last item can't be delivered to the customer and
        // the order can't be archived. Cancelling (which needs a reason) is the only way to put such an order away.
        const deliver = guardDelivery(updateData, order, req.user);
        if (deliver.error) return res.status(deliver.status).json({ error: deliver.error });
        const arch = guardArchive(updateData, order, req.user);
        if (arch.error) return res.status(arch.status).json({ error: arch.error });
        const fixedIncoming = fixLegacyItemValues(updateData.items);

        // SAVE GUARD: the client may hold a copy of this order without its embedded photo data
        // (the list leaves it out). Put the stored data back for any photo that arrives without it,
        // so saving can never erase a photo whose embedded copy is the only copy.
        if (updateData.items !== undefined) {
          const g = restorePhotoData(updateData.items, order);
          if (g.restored || g.absentFromPayload) {
            console.log(`[photo-guard] ${req.params.id}: restored saved photo fields on ${g.restored} photo(s); ${g.absentFromPayload} stored embedded photo(s) not in the incoming items (treated as deleted)`);
          }
        }

        Object.assign(order, updateData);

        if (updateData.items !== undefined) order.markModified("items");
        if (updateData.payments !== undefined) { order.markModified("payments"); order.markModified("advance"); }
        if (updateData.costs !== undefined) order.markModified("costs");
        if (updateData.localExpenses !== undefined) order.markModified("localExpenses");
        if (updateData.dispatchDetails !== undefined) order.markModified("dispatchDetails");
        if (updateData.customer !== undefined) order.markModified("customer");
        if (updateData.orderSheetFiles !== undefined) order.markModified("orderSheetFiles");
        if (updateData.status !== undefined) order.markModified("status");
        if (updateData.notes !== undefined) order.markModified("notes");
        if (updateData.deliveryConfirmed !== undefined) order.markModified("deliveryConfirmed");
        if (updateData.costApproved !== undefined) order.markModified("costApproved");
        if (updateData.marginOverride !== undefined) order.markModified("marginOverride");

        // Always append an edit-log entry, even if the frontend didn't supply a
        // specific field label — this is the safety net that makes logging
        // comprehensive. Every mutation to an order (stage changes, QC, photos,
        // order info, notes, etc.) currently goes through this one PUT route from
        // the frontend, so this fallback is what guarantees nothing saves silently.
        {
          if (!order.editLog) order.editLog = [];
          // A payment save gets one detailed line per payment added instead of the generic label.
          const label = editLogEntry && editLogEntry.field;
          if (!(pay.added.length && (!label || label === "Payment logged"))) order.editLog.push({
            changedBy: req.user.name || "Unknown",
            field: (editLogEntry && editLogEntry.field) || "Order updated",
            changedAt: new Date(),
          });
          for (const p of pay.added) {
            order.editLog.push({ changedBy: req.user.name || "Unknown", field: `Payment logged: ${describePayment(p)}`, changedAt: new Date() });
          }
          order.markModified("editLog");
        }

        const fixedStored = fixLegacyItemValues(order.items);
        if (fixedIncoming || fixedStored) {
          order.markModified("items");
          console.log(`[legacy-fix] ${req.params.id}: reset invalid qcStatus on ${fixedIncoming + fixedStored} item(s)`);
        }

        await order.save();
        break;
      } catch (saveErr) {
        if (saveErr.name === "VersionError" && attempts < 2) {
          attempts++;
          continue;
        }
        throw saveErr;
      }
    }

    res.json(viewFor(req, clientView(order)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/orders/:id — permanently delete an order (admin only).
// Also removes every Cloudinary file referenced by the order (item images,
// measurement/raw/finishing/QC photos, order sheet files) so deleted orders
// don't leave orphaned files behind in storage. File cleanup runs after the
// order is confirmed to exist but the order delete itself is not blocked on
// it succeeding — a failed Cloudinary cleanup is logged, not fatal, since the
// order record being gone is the priority and storage cleanup can be retried.
router.delete("/:id", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });

    const order = await Order.findOne({ id: req.params.id });
    if (!order) return res.status(404).json({ error: "Order not found" });

    const publicIds = collectPublicIds(order);

    await Order.deleteOne({ id: req.params.id });

    if (publicIds.length > 0) {
      const results = await Promise.allSettled(
        publicIds.map(publicId => cloudinary.uploader.destroy(publicId))
      );
      const failed = results.filter(r => r.status === "rejected").length;
      if (failed > 0) {
        console.error(`Order ${req.params.id} deleted, but ${failed}/${publicIds.length} Cloudinary files failed to delete.`);
      }
    }

    res.json({ success: true, deletedId: req.params.id, filesDeleted: publicIds.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/orders/:id/item/:itemId/stage — advance item stage
router.patch("/:id/item/:itemId/stage", auth, async (req, res) => {
  try {
    const { stageIndex, finishingProgress, qcStatus, qcNotes, packetCount } = req.body;
    const order = await Order.findOne({ id: req.params.id });
    if (!order) return res.status(404).json({ error: "Order not found" });

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: "Item not found" });

    if (stageIndex !== undefined) {
      const held = holdError(item, item.stageIndex || 0, stageIndex);
      if (held) return res.status(held.status).json({ error: held.error });
      const unpaid = deliveryBlock(order, order.items.indexOf(item), stageIndex, req.user.role);
      if (unpaid.error) return res.status(unpaid.status).json({ error: unpaid.error });
      item.stageIndex = stageIndex;
      if (!item.stageHistory) item.stageHistory = [];
      item.stageHistory.push({ stageIndex, enteredAt: new Date() });
    }
    if (finishingProgress !== undefined) item.finishingProgress = finishingProgress;
    if (qcStatus !== undefined) item.qcStatus = qcStatus;
    if (qcNotes !== undefined) item.qcNotes = qcNotes;
    if (packetCount !== undefined) item.packetCount = packetCount;
    order.updatedAt = new Date();
    order.markModified("items");

    await order.save();
    res.json(viewFor(req, order));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/orders/:id/item/:itemId/vendor — assign vendor
router.patch("/:id/item/:itemId/vendor", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin")
      return res.status(403).json({ error: "Admin only" });

    const { vendorId, vendorCost, committedDate } = req.body;
    const order = await Order.findOne({ id: req.params.id });
    if (!order) return res.status(404).json({ error: "Order not found" });

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: "Item not found" });

    item.vendorId = vendorId;
    if (vendorCost !== undefined) item.vendorCost = vendorCost;
    if (committedDate !== undefined) item.committedDate = committedDate;
    if (vendorId && item.stageIndex === 0) item.stageIndex = 1;
    order.updatedAt = new Date();
    order.markModified("items");

    await order.save();
    res.json(viewFor(req, order));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/orders/:id/item/:itemId/flag — add problem flag
router.patch("/:id/item/:itemId/flag", auth, async (req, res) => {
  try {
    const order = await Order.findOne({ id: req.params.id });
    if (!order) return res.status(404).json({ error: "Order not found" });

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: "Item not found" });

    item.flags.push(req.body);
    order.updatedAt = new Date();
    order.markModified("items");
    await order.save();
    res.json(viewFor(req, order));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/orders/:id/payment — add payment
router.patch("/:id/payment", auth, async (req, res) => {
  try {
    if (!["admin", "sales", "accountant"].includes(req.user.role))
      return res.status(403).json({ error: "Not authorized" });

    const order = await Order.findOne({ id: req.params.id });
    if (!order) return res.status(404).json({ error: "Order not found" });

    order.payments.push({ ...req.body, by: req.user.name });
    order.advance = order.payments.reduce((s, p) => s + p.amount, 0);
    order.updatedAt = new Date();
    order.markModified("payments");
    await order.save();
    res.json(viewFor(req, order));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── EDIT / DELETE ONE PAYMENT — payment editor only (the login "sanskar", see utils/payments.js) ──
// Both recalculate the stored advance as the sum of the payments and add an edit-history line
// with who did it and the old / new amount.
async function paymentEditorOnly(req, res) {
  if (await isPaymentEditor(req)) return true;
  res.status(403).json({ error: "Only Sanskar can edit or delete payments." });
  return false;
}

// PUT /api/orders/:id/payments/:paymentId — edit amount, date, mode or reference
router.put("/:id/payments/:paymentId", auth, async (req, res) => {
  try {
    if (!(await paymentEditorOnly(req, res))) return;
    const c = cleanPaymentFields(req.body, { partial: true });
    if (c.error) return res.status(400).json({ error: c.error });

    const order = await Order.findOne({ id: req.params.id });
    if (!order) return res.status(404).json({ error: "Order not found" });
    const p = findPayment(order.payments, req.params.paymentId);
    if (!p) return res.status(404).json({ error: "Payment not found. It may have been deleted already." });

    const before = { amount: p.amount, date: p.date, mode: p.mode, ref: p.ref };
    const changes = [];
    if (c.fields.amount !== undefined && c.fields.amount !== p.amount) changes.push(`amount ${inr(p.amount)} → ${inr(c.fields.amount)}`);
    if (c.fields.date !== undefined && c.fields.date !== (p.date || "")) changes.push(`date ${p.date || "-"} → ${c.fields.date || "-"}`);
    if (c.fields.mode !== undefined && c.fields.mode !== (p.mode || "")) changes.push(`mode ${p.mode || "-"} → ${c.fields.mode || "-"}`);
    if (c.fields.ref !== undefined && c.fields.ref !== (p.ref || "")) changes.push(`reference ${p.ref || "-"} → ${c.fields.ref || "-"}`);
    if (!changes.length) return res.json(viewFor(req, clientView(order)));

    Object.assign(p, c.fields);
    order.advance = sumPayments(order.payments);
    order.editLog.push({ changedBy: req.user.name || "Unknown", field: `Payment edited: ${describePayment(before)}: ${changes.join(", ")}`, changedAt: new Date() });
    order.markModified("payments");
    await order.save();
    res.json(viewFor(req, clientView(order)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/orders/:id/payments/:paymentId — delete one payment
router.delete("/:id/payments/:paymentId", auth, async (req, res) => {
  try {
    if (!(await paymentEditorOnly(req, res))) return;
    const order = await Order.findOne({ id: req.params.id });
    if (!order) return res.status(404).json({ error: "Order not found" });
    const p = findPayment(order.payments, req.params.paymentId);
    if (!p) return res.status(404).json({ error: "Payment not found. It may have been deleted already." });

    const gone = { amount: p.amount, date: p.date, mode: p.mode };
    order.payments = order.payments.filter(x => x !== p);
    order.advance = sumPayments(order.payments);
    order.editLog.push({ changedBy: req.user.name || "Unknown", field: `Payment deleted: ${describePayment(gone)}${p.by ? `, logged by ${p.by}` : ""}`, changedAt: new Date() });
    order.markModified("payments");
    await order.save();
    res.json(viewFor(req, clientView(order)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/orders/:id/dispatch — add dispatch details
router.patch("/:id/dispatch", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin")
      return res.status(403).json({ error: "Admin only" });

    const order = await Order.findOneAndUpdate(
      { id: req.params.id },
      { dispatchDetails: req.body, updatedAt: new Date() },
      { new: true }
    );
    if (!order) return res.status(404).json({ error: "Order not found" });
    res.json(viewFor(req, order));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/orders/:id/delay — update item delivery date
router.patch("/:id/item/:itemId/delay", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin")
      return res.status(403).json({ error: "Admin only" });

    const { currentDelivery } = req.body;
    const order = await Order.findOne({ id: req.params.id });
    if (!order) return res.status(404).json({ error: "Order not found" });

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ error: "Item not found" });

    item.currentDelivery = currentDelivery;
    order.updatedAt = new Date();
    order.markModified("items");
    await order.save();
    res.json(viewFor(req, order));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;