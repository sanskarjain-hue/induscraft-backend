const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Customer = require("../models/Customer");
const { getStores, canTouchChannel } = require("../utils/access");

// GET /api/customers?phone=XXXXXXXXXX — lookup by phone
router.get("/", auth, async (req, res) => {
  try {
    const { phone } = req.query;
    if (!phone) return res.json(null);
    // Normalize: strip spaces, dashes, +91 prefix
    const normalized = phone.replace(/\D/g, "").replace(/^91/, "").slice(-10);
    const customer = await Customer.findOne({
      phone: { $regex: normalized + "$" }
    });
    // A sales user only gets customers from their own stores (the customer's channel is the channel
    // of their latest order).
    if (customer && !canTouchChannel(await getStores(req), customer.channel)) return res.json(null);
    res.json(customer || null);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/customers/upsert — upsert by phone (called internally on order save)
router.post("/upsert", auth, async (req, res) => {
  try {
    const { phone, name, email, address, channel, lastOrderId } = req.body;
    if (!phone) return res.json(null);
    const normalized = phone.replace(/\D/g, "").replace(/^91/, "").slice(-10);
    if (!normalized || normalized.length < 6) return res.json(null);

    const customer = await Customer.findOneAndUpdate(
      { phone: { $regex: normalized + "$" } },
      { phone: normalized, name, email, address, channel, lastOrderId, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    res.json(customer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
