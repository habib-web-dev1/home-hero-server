const { randomUUID } = require("node:crypto");
const { ObjectId } = require("mongodb");

const { starts: times, working, defaults, teamPattern } = require("./provider-profile");
const active = ["pending", "confirmed"];
const conflict = "This booking changed or the time was taken. Refresh and try again.";

function validDay(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(day);
  return Number.isFinite(+date) && date.toISOString().startsWith(day);
}

function start(day, time) {
  return new Date(day + "T" + time + ":00+06:00");
}

function schedule(body, providerEmail) {
  const { bookingDate, timeSlot, address, instructions = "" } = body;
  if (!validDay(bookingDate) || !times.includes(timeSlot) || start(bookingDate, timeSlot) <= new Date() ||
      typeof address !== "string" || !address.trim() || address.length > 300 ||
      typeof instructions !== "string" || instructions.length > 2000) return null;
  return {
    bookingDate, timeSlot, address: address.trim(), instructions: instructions.trim(),
    startsAt: start(bookingDate, timeSlot), slotKey: [providerEmail, bookingDate, timeSlot].join("|"),
  };
}

module.exports = function registerAppointments(app, { signedIn, provider, validateObjectId, bookings, services, users }) {
  async function available(email) {
    if (typeof email !== "string" || !email) return false;
    const account = await users.findOne({ email }, { projection: { role: 1, hours: 1 } });
    return ["provider", "admin"].includes(account?.role) && account;
  }
  const unavailable = { message: "This provider is not accepting bookings." };

  // An atomic unique constraint protects concurrent requests across all service listings.
  // Old date-only records and released slots intentionally omit slotKey.
  let indexReady;
  async function reserve(res, operation) {
    indexReady ??= bookings.createIndex({ slotKey: 1 }, { unique: true, sparse: true })
      .catch(error => { indexReady = undefined; throw error; });
    await indexReady;
    try {
      await operation();
    } catch (error) {
      if (error.code !== 11000) throw error;
      res.status(409).json({ message: conflict });
    }
  }

  function freeTimes(day, taken, hours) {
    const now = new Date();
    return times.filter(time => working(day, time, hours) && !taken.includes(time) && start(day, time) > now);
  }

  async function openSlots(providerEmail, day, hours) {
    const taken = await bookings.find({ providerEmail, bookingDate: day, slotKey: { $exists: true } },
      { projection: { timeSlot: 1, _id: 0 } }).map(visit => visit.timeSlot).toArray();
    return freeTimes(day, taken.flat(), hours);
  }

  app.get("/providers", async (req, res) => {
    const day = req.query.day ?? new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 10);
    if (!validDay(day)) return res.sendStatus(400);
    const teams = await users.find({ teamId: teamPattern, role: { $in: ["provider", "admin"] } },
      { projection: { name: 1, teamId: 1, email: 1, city: 1, area: 1, bio: 1, hours: 1, photoVersion: 1, serviceAreas: 1 } }).sort({ name: 1 }).toArray();
    const emails = teams.map(team => team.email);
    const [rows, reservations] = await Promise.all([
      services.find({ "provider.email": { $in: emails }, archivedAt: { $exists: false } },
        { projection: { "provider.email": 1, name: 1, category: 1, serviceArea: 1, sourceId: 1, "reviews.rating": 1 } })
        .sort({ name: 1 }).toArray(),
      bookings.find({ providerEmail: { $in: emails }, bookingDate: day, slotKey: { $exists: true } },
        { projection: { providerEmail: 1, timeSlot: 1 } }).toArray(),
    ]);
    const providers = teams.map(({ name, teamId, city, area, email, hours, serviceAreas, bio, photoVersion }) => {
      const owned = rows.filter(row => row.provider.email === email);
      const ratings = owned.flatMap(row => row.reviews || []).map(r => Number(r.rating)).filter(n => n >= 1 && n <= 5);
      const taken = reservations.filter(v => v.providerEmail === email).flatMap(v => v.timeSlot);
      return {
        name, teamId, city, area, serviceAreas, bio, photoVersion, reviewCount: ratings.length,
        rating: ratings.length ? ratings.reduce((sum, n) => sum + n, 0) / ratings.length : null,
        slots: owned.length ? freeTimes(day, taken, hours) : [],
        listings: owned.map(({ _id, name, category, serviceArea, sourceId }) => ({ _id, name, category, serviceArea, sourceId })),
      };
    });
    res.set("Cache-Control", "no-store").json({ day, providers });
  });

  app.get("/providers/:teamId", async (req, res) => {
    const { teamId } = req.params;
    const day = req.query.day ?? new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 10);
    if (!validDay(day)) return res.sendStatus(400);
    if (!teamPattern.test(teamId)) return res.sendStatus(404);
    const team = await users.findOne({ teamId, role: { $in: ["provider", "admin"] } },
      { projection: { name: 1, email: 1, city: 1, area: 1, bio: 1, hours: 1, photoVersion: 1, serviceAreas: 1 } });
    if (!team?.email) return res.sendStatus(404);
    const rows = await services.find({ "provider.email": team.email, archivedAt: { $exists: false } },
      { projection: { name: 1, category: 1, image: 1, price: 1, currency: 1, unit: 1, serviceArea: 1, sourceId: 1,
        "reviews.rating": 1, "reviews.comment": 1, "reviews.date": 1 } }).sort({ name: 1 }).toArray();
    const reviews = [];
    const listings = rows.map(({ reviews: feedback, ...item }) => {
      for (const { rating, comment, date } of feedback || []) {
        if (rating >= 1 && rating <= 5) reviews.push({ service: item.name, rating: Number(rating), comment, date });
      }
      return item;
    });
    reviews.sort((a, b) => new Date(b.date) - new Date(a.date));
    const areas = team.serviceAreas?.length ? team.serviceAreas : [...new Set(rows.map(row => row.serviceArea).filter(Boolean))];
    res.set("Cache-Control", "no-store").json({
      teamId, name: team.name, bio: team.bio, photoVersion: team.photoVersion, hours: team.hours || defaults, city: team.city, area: team.area, areas, listings, reviews,
      rating: reviews.length ? reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length : null,
      day, slots: rows.length ? await openSlots(team.email, day, team.hours) : [],
    });
  });

  // A block reserves one or more keys in the same unique multikey index as visits.
  // Replacing a day's keys is atomic, including when a customer books concurrently.
  const today = () => new Date(Date.now() + 21600000).toISOString().slice(0, 10);
  const blockKind = "calendar-block";
  // Public month view exposes only availability, never visit details or holiday labels.
  app.get("/availability/:id", validateObjectId, async (req, res) => {
    const { month } = req.query;
    if (typeof month !== "string" || !validDay(month + "-01")) return res.sendStatus(400);
    const service = await services.findOne({ _id: new ObjectId(req.params.id), archivedAt: { $exists: false } },
      { projection: { "provider.email": 1 } });
    if (!service) return res.sendStatus(404);
    const providerEmail = service.provider?.email;
    const account = await available(providerEmail);
    if (!account) return res.status(409).json(unavailable);
    const entries = await bookings.find({
      providerEmail, bookingDate: { $gte: month + "-01", $lte: month + "-31" }, slotKey: { $exists: true },
    }, { projection: { _id: 0, bookingDate: 1, timeSlot: 1, kind: 1, holiday: 1 } }).toArray();
    const days = {};
    const first = today();
    for (let i = 1; i <= 31; i++) {
      const day = month + "-" + String(i).padStart(2, "0");
      if (day < first || !validDay(day)) continue;
      const records = entries.filter(row => row.bookingDate === day);
      const block = records.find(row => row.kind === blockKind);
      const open = freeTimes(day, records.flatMap(row => row.timeSlot), account.hours);
      days[day] = {
        open, holiday: Boolean(block?.holiday),
        blocked: times.filter(time => !open.includes(time) && start(day, time) > new Date() &&
          (block?.timeSlot.includes(time) || working(day, time, account.hours))),
      };
    }
    res.set("Cache-Control", "no-store").json(days);
  });

  app.get("/provider-calendar", provider, async (req, res) => {
    const blocks = await bookings.find({
      kind: blockKind, providerEmail: req.identity.email, bookingDate: { $gte: today() },
    }, { projection: { _id: 0, bookingDate: 1, timeSlot: 1, holiday: 1, revision: 1 } })
      .sort({ bookingDate: 1 }).toArray();
    res.json(blocks);
  });

  app.patch("/provider-calendar", provider, async (req, res) => {
    const { bookingDate, slots, holiday = "", revision = null } = req.body || {};
    if (!validDay(bookingDate) || bookingDate < today() ||
        !Array.isArray(slots) || slots.length > times.length ||
        !slots.every(slot => times.includes(slot)) || new Set(slots).size !== slots.length ||
        typeof holiday !== "string" || holiday.length > 80 ||
        (holiday.trim() && slots.length !== times.length) ||
        (revision !== null && (typeof revision !== "string" || revision.length !== 36))) {
      return res.status(400).json({ message: "Choose a valid date, time slots and holiday name." });
    }
    const providerEmail = req.identity.email;
    const identity = { _id: [blockKind, providerEmail, bookingDate].join("|"), providerEmail, kind: blockKind };
    const stale = { message: "Calendar changed. Refresh and try again." };
    await reserve(res, async () => {
      if (!slots.length) {
        if (!revision || !(await bookings.deleteOne({ ...identity, revision })).deletedCount) {
          return res.status(409).json(stale);
        }
        return res.json({ cleared: true });
      }
      const timeSlot = times.filter(time => slots.includes(time));
      const doc = {
        ...identity, bookingDate, timeSlot, holiday: holiday.trim(), revision: randomUUID(),
        slotKey: timeSlot.map(time => [providerEmail, bookingDate, time].join("|")),
      };
      if (revision) {
        const result = await bookings.replaceOne({ ...identity, revision }, doc);
        if (!result.matchedCount) return res.status(409).json(stale);
      } else await bookings.insertOne(doc);
      res.json({ bookingDate, timeSlot, holiday: doc.holiday, revision: doc.revision });
    });
  });

  app.get("/bookings/provider", provider, async (req, res) => {
    const visits = await bookings.find({ providerEmail: req.identity.email, kind: { $ne: "calendar-block" } })
      .sort({ updatedAt: -1, createdAt: -1 }).toArray();
    res.json(visits);
  });

  app.get("/bookings/availability/:id", signedIn, validateObjectId, async (req, res) => {
    const { day } = req.query;
    if (!validDay(day)) return res.sendStatus(400);
    const service = await services.findOne({ _id: new ObjectId(req.params.id) });
    if (!service) return res.sendStatus(404);
    const providerEmail = service.provider?.email;
    const account = await available(providerEmail);
    if (!account) return res.status(409).json(unavailable);
    res.set("Cache-Control", "no-store").json(await openSlots(providerEmail, day, account.hours));
  });

  app.post("/bookings", signedIn, async (req, res) => {
    const { serviceId } = req.body;
    if (!ObjectId.isValid(serviceId)) return res.sendStatus(400);
    const service = await services.findOne({ _id: new ObjectId(serviceId), archivedAt: { $exists: false } });
    if (!service) return res.sendStatus(404);
    const providerEmail = service.provider?.email;
    const account = await available(providerEmail);
    if (!account) return res.status(409).json(unavailable);
    if (providerEmail === req.identity.email) return res.sendStatus(403);
    const price = Number(service.price?.$numberInt ?? service.price);
    if (!Number.isFinite(price) || price <= 0) return res.sendStatus(422);
    const visit = schedule(req.body, providerEmail);
    if (!visit) return res.status(400).json({ message: "Enter an address and choose a future time." });
    if (!working(visit.bookingDate, visit.timeSlot, account.hours)) return res.status(409).json({ message: "Outside provider working hours." });
    await reserve(res, async () => {
      const now = new Date();
      const result = await bookings.insertOne({
        ...visit, serviceId: service._id, serviceName: service.name, price,
        currency: service.currency === "BDT" ? "BDT" : "USD",
        providerEmail, userEmail: req.identity.email, userName: req.identity.name || req.identity.email,
        status: "pending", version: 1, createdAt: now, updatedAt: now, bookedAt: now,
      });
      res.status(201).json(result);
    });
  });

  const transitions = {
    confirm: ["pending", "confirmed"], decline: ["pending", "declined"],
    start: ["confirmed", "in-progress"], complete: ["in-progress", "completed"],
    cancel: [active, "cancelled"], reschedule: [active, "pending"],
  };

  async function change(req, res, asProvider) {
    const { action, version } = req.body;
    if (!Object.hasOwn(transitions, action) || !Number.isSafeInteger(version) || version < 0) {
      return res.sendStatus(400);
    }
    const [from, status] = transitions[action];
    if (asProvider ? action === "reschedule" : !["cancel", "reschedule"].includes(action)) {
      return res.sendStatus(403);
    }
    const filter = {
      _id: new ObjectId(req.params.id),
      [asProvider ? "providerEmail" : "userEmail"]: req.identity.email,
      status: Array.isArray(from) ? { $in: from } : from,
      version: version || { $exists: false },
    };
    const visit = await bookings.findOne(filter);
    if (!visit) return res.status(409).json({ message: conflict });
    const now = new Date();
    const update = { $set: { status, updatedAt: now }, $inc: { version: 1 } };
    if (action === "reschedule") {
      const account = await available(visit.providerEmail);
      if (!account || !ObjectId.isValid(visit.serviceId) ||
          !await services.findOne({ _id: new ObjectId(visit.serviceId), "provider.email": visit.providerEmail })) {
        return res.status(409).json(unavailable);
      }
      const revised = schedule(req.body, visit.providerEmail);
      if (!revised || !working(revised.bookingDate, revised.timeSlot, account.hours) || revised.slotKey === visit.slotKey) {
        return res.status(400).json({ message: "Select a different future appointment and enter an address." });
      }
      Object.assign(update.$set, revised);
    }
    if (action === "start" && visit.startsAt && visit.startsAt > now) {
      return res.status(409).json({ message: "The scheduled start time has not arrived." });
    }
    if (["cancel", "decline", "complete"].includes(action)) update.$unset = { slotKey: 1 };
    const commit = async () => {
      const result = await bookings.updateOne(filter, update);
      if (!result.modifiedCount) return res.status(409).json({ message: conflict });
      res.json({ success: true, status });
    };
    if (action === "reschedule") return reserve(res, commit);
    await commit();
  }

  app.patch("/bookings/:id", signedIn, validateObjectId, (req, res) => change(req, res, false));
  app.patch("/bookings/provider/:id", provider, validateObjectId, (req, res) => change(req, res, true));
};
