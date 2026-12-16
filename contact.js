const { ObjectId } = require("mongodb");

module.exports = function registerContact(app, admin, validateObjectId, messages) {
  app.post("/contact", async (req, res) => {
    const { name, email, topic, message, website } = req.body || {};
    const valid = (value, max) => typeof value === "string" && value.trim() && value.length <= max;
    if (website || !valid(name, 80) || !valid(email, 254) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        !valid(message, 3000) || !["Booking", "Account", "Provider", "Other"].includes(topic)) {
      return res.status(400).json({ message: "Check your contact details and message." });
    }
    const address = email.trim().toLowerCase();
    const recent = await messages.countDocuments({
      email: address, createdAt: { $gte: new Date(Date.now() - 600000) },
    }, { limit: 3 });
    if (recent >= 3) return res.status(429).json({ message: "Please wait ten minutes before sending another message." });
    const result = await messages.insertOne({
      name: name.trim(), email: address, topic, message: message.trim(), createdAt: new Date(), resolved: false,
    });
    res.status(201).json({ reference: result.insertedId });
  });

  app.get("/contact", admin, async (req, res) => {
    const page = Number(req.query.page || 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) return res.sendStatus(400);
    const filter = { resolved: req.query.resolved === "true" };
    const [items, total] = await Promise.all([
      messages.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 10).limit(10).toArray(),
      messages.countDocuments(filter),
    ]);
    res.set("Cache-Control", "no-store").json({ items, total });
  });

  app.patch("/contact/:id", admin, validateObjectId, async (req, res) => {
    const resolved = req.body?.resolved;
    if (typeof resolved !== "boolean") return res.sendStatus(400);
    const result = await messages.updateOne({ _id: new ObjectId(req.params.id) },
      { $set: { resolved, updatedAt: new Date() } });
    if (!result.matchedCount) return res.sendStatus(404);
    res.json({ success: true });
  });
};
