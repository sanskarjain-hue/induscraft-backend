const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Vendor = require("../models/Vendor");

// Admin and operations keep the vendor list. Only these fields can be written.
const canEdit = req => ["admin", "operations"].includes(req.user.role);
const FIELDS = ["name", "initials", "color", "phone", "contact", "location", "email", "notes", "makes", "lang"];
function pick(body) {
  const out = {};
  for (const k of FIELDS) if (body && body[k] !== undefined) out[k] = body[k] === null ? "" : String(body[k]).trim();
  if (out.lang !== undefined && !["hi", "hl", "en"].includes(out.lang)) out.lang = "";
  return out;
}

// GET /api/vendors
router.get("/", auth, async (req, res) => {
  try {
    const vendors = await Vendor.find().sort({ name: 1 });
    res.json(vendors);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/vendors/:id
router.get("/:id", auth, async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.params.id);
    if (!vendor) return res.status(404).json({ error: "Vendor not found" });
    res.json(vendor);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/vendors — create vendor (admin, operations)
router.post("/", auth, async (req, res) => {
  try {
    if (!canEdit(req))
      return res.status(403).json({ error: "Only admin and operations can change vendors." });
    const vendor = new Vendor(pick(req.body));
    await vendor.save();
    res.status(201).json(vendor);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/vendors/bulk — import multiple vendors (admin only)
router.post("/bulk", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin")
      return res.status(403).json({ error: "Admin only" });
    const vendors = await Vendor.insertMany(req.body.vendors);
    res.status(201).json(vendors);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/vendors/:id — update vendor (admin, operations)
router.put("/:id", auth, async (req, res) => {
  try {
    if (!canEdit(req))
      return res.status(403).json({ error: "Only admin and operations can change vendors." });
    const update = pick(req.body);
    if (update.name === "") return res.status(400).json({ error: "A vendor needs a name." });
    const vendor = await Vendor.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!vendor) return res.status(404).json({ error: "Vendor not found" });
    res.json(vendor);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
