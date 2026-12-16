const express = require("express");
const cors = require("cors");
require("dotenv").config();
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");

const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || "hero-home-service" });

const app = express();
const port = process.env.PORT || 5000;

// Enhanced Middleware
app.use(
  cors({
    origin: [
      "http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:4173",
      "http://127.0.0.1:4173", "https://hero-home-service.web.app", "https://hero-home-service.firebaseapp.com",
      ...(process.env.CLIENT_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean),
    ],
    credentials: true,
  })
);
app.use("/contact", express.json({ limit: "24kb" }));
app.use(express.json({ limit: "10mb" }));

// Error handling middleware
const errorHandler = (err, req, res, next) => {
  if ([400, 413].includes(err.status)) return res.status(err.status).json({ message: "Invalid request body." });
  console.error("Request failed", err.name, err.code);
  res.status(500).json({
    success: false,
    message: "Internal server error",
    error: process.env.NODE_ENV === "development" ? err.message : undefined,
  });
};

// Input validation middleware
const validateObjectId = (req, res, next) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid ID format" });
  }
  next();
};

const validateEmail = (email) => {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
};

const validateService = (service) => {
  const required = [
    "name",
    "category",
    "price",
    "description",
    "image",
    "provider",
  ];
  const missing = required.filter((field) => !service[field]);

  if (missing.length > 0) {
    return {
      valid: false,
      message: `Missing required fields: ${missing.join(", ")}`,
    };
  }

  if (typeof service.price !== "number" || service.price <= 0) {
    return { valid: false, message: "Price must be a positive number" };
  }

  if (!service.provider.email || !validateEmail(service.provider.email)) {
    return { valid: false, message: "Valid provider email is required" };
  }

  return { valid: true };
};

const uri = process.env.MONGODB_URI || `mongodb+srv://${encodeURIComponent(process.env.DB_USER)}:${encodeURIComponent(process.env.DB_PASS)}@ahserver.lso3nfx.mongodb.net/?appName=AHServer`;

// Create client
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

const db = client.db("home_db");
const serviceCollection = db.collection("services");
const bookingCollection = db.collection("bookings");
const userCollection = db.collection("users");

app.get("/", (req, res) => {
  res.json({
    message: "HomeHero Server Running",
    version: "2.0.0",
    status: "healthy",
    timestamp: new Date().toISOString(),
  });
});

// ================= USER & ROLE ROUTES =================

// Save or Update user on Login/Register
function authorize(...roles) {
  return async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const token = req.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token) return res.sendStatus(401);
    try {
      req.identity = await getAuth().verifyIdToken(token);
    } catch {
      return res.sendStatus(401);
    }
    const { email, uid, email_verified } = req.identity;
    if (!email || (req.params.email && req.params.email !== email)) return res.sendStatus(403);
    const account = await userCollection.findOne({ email }, { projection: { role: 1, uid: 1, teamId: 1, photoVersion: 1 } });
    if (account && (account.uid ? account.uid !== uid : !email_verified)) {
      return res.status(403).json({ message: "Verify your account email to access legacy records." });
    }
    req.teamId = account?.teamId;
    req.photoVersion = account?.photoVersion;
    req.role = account?.role || "user";
    if (roles.length && !roles.includes(req.role)) return res.sendStatus(403);
    next();
  };
}

const signedIn = authorize();
const provider = authorize("provider", "admin");
const admin = authorize("admin");
require("./provider-profile").register(app, provider, userCollection, serviceCollection);

app.post("/users", signedIn, async (req, res) => {
  try {
    const { email, uid } = req.identity;
    const user = { email, uid, name: req.body.name, photoURL: req.body.photoURL };
    const query = { email: user.email };
    const existingUser = await userCollection.findOne(query);

    if (existingUser) {
      return res.send({ message: "User already exists", insertedId: null });
    }

    const result = await userCollection.insertOne({
      ...user,
      role: "user", // Default role
      createdAt: new Date(),
    });
    res.send(result);
  } catch (error) {
    console.error("Error creating user:", error);
    res.status(500).json({ success: false, message: "Error creating user" });
  }
});

// Get User Role
app.get("/users/role/:email", signedIn, async (req, res) => {
  try {
    res.json({ success: true, role: req.role, teamId: req.teamId, photoVersion: req.photoVersion });
  } catch (error) {
    console.error("Error fetching role:", error);
    res.status(500).json({ success: false, message: "Error fetching role" });
  }
});

app.patch("/users/me", signedIn, async (req, res) => {
  const { name, photoURL } = req.body;
  if (typeof name !== "string" || !name.trim() || name.length > 80 ||
      (photoURL !== null && (typeof photoURL !== "string" || photoURL.length > 2048 || !photoURL.startsWith("https://")))) {
    return res.sendStatus(400);
  }
  const { email, uid } = req.identity;
  await userCollection.updateOne({ email }, {
    $set: { name: name.trim(), photoURL, uid },
    $setOnInsert: { role: "user", createdAt: new Date() },
  }, { upsert: true });
  res.json({ success: true });
});

// Admin Only: Get All Users
app.get("/all-users", admin, async (req, res) => {
  try {
    const result = await userCollection.find({}, {
      projection: { email: 1, role: 1, name: 1, createdAt: 1 },
    }).sort({ createdAt: -1 }).toArray();
    res.send(result);
  } catch (error) {
    console.error("Error fetching users:", error);
    res.status(500).json({ success: false, message: "Error fetching users" });
  }
});

// Update User Role (Admin Action)
app.patch("/users/admin/:id", admin, validateObjectId, async (req, res) => {
  try {
    const id = req.params.id;
    const { role } = req.body;
    if (!["admin", "provider", "user"].includes(role)) return res.sendStatus(400);
    if (req.body.previousRole !== undefined && !["admin", "provider", "user"].includes(req.body.previousRole)) return res.sendStatus(400);
    const target = await userCollection.findOne({ _id: new ObjectId(id) });
    if (!target) return res.sendStatus(404);
    if (target.email === req.identity.email) {
      return res.status(403).json({ message: "You cannot change your own role." });
    }
    if (role === "user" && target.role !== "user") {
      const active = await bookingCollection.findOne({
        providerEmail: target.email, status: { $in: ["pending", "confirmed", "in-progress"] },
      });
      if (active || await serviceCollection.findOne({ "provider.email": target.email })) {
        return res.status(409).json({ message: "Resolve active visits and remove provider listings before switching to customer." });
      }
    }
    const result = await userCollection.updateOne(
      { _id: target._id, role: req.body.previousRole ?? target.role }, { $set: { role } }
    );
    if (!result.matchedCount) return res.status(409).json({ message: "Role changed. Refresh and retry." });
    res.send(result);
  } catch (error) {
    console.error("Error updating user role:", error);
    res
      .status(500)
      .json({ success: false, message: "Error updating user role" });
  }
});

// ================= SERVICE ROUTES =================

// Compute missing legacy review metrics without rewriting original records.
// Keep retired listings for historical visits and reviews only.
const published = { archivedAt: { $exists: false } };

async function publicListings(filter, sort, skip, limit, details = false) {
  return serviceCollection.aggregate([
    { $match: { ...filter, ...published } },
    { $set: {
      averageRating: { $ifNull: [{ $avg: "$reviews.rating" }, 0] },
      reviewCount: { $size: { $ifNull: ["$reviews", []] } },
    } },
    { $sort: sort }, { $skip: skip }, { $limit: limit },
    { $lookup: {
      from: "users", localField: "provider.email", foreignField: "email",
      as: "accounts", pipeline: [
        { $match: { role: { $in: ["provider", "admin"] } } }, { $project: { _id: 1, teamId: 1, name: 1, photoVersion: 1, serviceAreas: 1 } },
      ],
    } },
    { $set: {
      bookable: { $gt: [{ $size: "$accounts" }, 0] },
      photoVersion: { $arrayElemAt: ["$accounts.photoVersion", 0] },
      serviceAreas: { $arrayElemAt: ["$accounts.serviceAreas", 0] },
      teamId: { $arrayElemAt: ["$accounts.teamId", 0] },
      "provider.name": { $ifNull: [{ $arrayElemAt: ["$accounts.name", 0] }, "$provider.name"] },
    } },
    { $project: { accounts: 0, ...(details ? { "reviews.userEmail": 0 } : { reviews: 0 }) } },
  ]).toArray();
}

// Get all services with pagination and filtering
app.get("/services", async (req, res) => {
  try {
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 20);
    const { category, location, search, minPrice, maxPrice, sortBy, sortOrder } = req.query;
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000 ||
        !Number.isInteger(limit) || limit < 1 || limit > 100 ||
        Object.values(req.query).some(v => typeof v !== "string" || v.length > 160) ||
        [minPrice, maxPrice].some(v => v && !Number.isFinite(Number(v)))) {
      return res.sendStatus(400);
    }
    const query = { ...published };
    const literal = value => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, char => "\\" + char), "i");
    if (category && category !== "All Categories") query.category = literal(category.replaceAll("-", " "));
    if (req.query.currency === "BDT") query.currency = "BDT";
    if (req.query.currency === "USD") query.currency = { $in: [null, "USD"] };
    if (minPrice || maxPrice) {
      query.price = {};
      if (minPrice) query.price.$gte = Number(minPrice);
      if (maxPrice) query.price.$lte = Number(maxPrice);
    }
    if (search) {
      query.$or = ["name", "description", "category", "provider.name"].map(key => ({ [key]: literal(search) }));
    }
    if (location) {
      const overrides = await userCollection.find({ "serviceAreas.0": { $exists: true }, role: { $in: ["provider", "admin"] } },
        { projection: { email: 1, serviceAreas: 1 } }).toArray();
      const pattern = literal(location);
      query.$and = [{ $or: [
        { "provider.email": { $in: overrides.filter(u => u.serviceAreas.some(area => pattern.test(area))).map(u => u.email) } },
        { "provider.email": { $nin: overrides.map(u => u.email) },
          $or: [{ serviceArea: pattern }, { "provider.location": pattern }] },
      ] }];
    }
    if (req.query.available === "true") {
      const emails = await userCollection.find({ role: { $in: ["provider", "admin"] } },
        { projection: { _id: 0, email: 1 } }).map(account => account.email).toArray();
      query["provider.email"] = { $in: emails };
    }
    const field = ["price", "averageRating", "reviewCount"].includes(sortBy) ? sortBy : "createdAt";
    const sortOptions = { [field]: sortOrder === "asc" ? 1 : -1, _id: -1 };
    const skip = (page - 1) * limit;

    const services = await publicListings(query, sortOptions, skip, limit);

    const total = await serviceCollection.countDocuments(query);

    res.json({
      success: true,
      data: services,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (error) {
    console.error("Error fetching services:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch services" });
  }
});

app.get("/services/:id", validateObjectId, async (req, res) => {
  try {
    const id = req.params.id;
    const query = { _id: new ObjectId(id) };
    const [result] = await publicListings(query, { _id: 1 }, 0, 1, true);

    if (!result) {
      return res
        .status(404)
        .json({ success: false, message: "Service not found" });
    }

    res.json({ success: true, data: result });
  } catch (error) {
    console.error("Error fetching service:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch service" });
  }
});

app.get("/latest-services", async (req, res) => {
  try {
    const limit = Number(req.query.limit ?? 6);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return res.sendStatus(400);
    const sortCriteria = {
      createdAt: -1,
      averageRating: -1,
    };
    const result = await publicListings({}, sortCriteria, 0, limit);
    res.json({ success: true, data: result });
  } catch (error) {
    console.error("Error fetching latest services:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch services." });
  }
});

app.post("/services", provider, async (req, res) => {
  try {
    const { name, category, price, description, image } = req.body;
    const serviceData = { name, category, price, description, image,
      serviceArea: String(req.body.serviceArea || "").trim().slice(0, 120),
      provider: { name: req.body.provider?.name, email: req.identity.email } };

    // Validate service data
    const validation = validateService(serviceData);
    if (!validation.valid) {
      return res
        .status(400)
        .json({ success: false, message: validation.message });
    }

    const newService = {
      ...serviceData,
      currency: req.body.currency === "BDT" ? "BDT" : "USD",
      price: parseFloat(serviceData.price),
      reviews: [],
      averageRating: 0,
      reviewCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await serviceCollection.insertOne(newService);
    res.status(201).json({ success: true, insertedId: result.insertedId });
  } catch (error) {
    console.error("Error creating service:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to create service" });
  }
});

app.get("/services/user/:email", provider, async (req, res) => {
  try {
    const email = req.params.email;
    if (!validateEmail(email)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid email format" });
    }

    const profile = await userCollection.findOne({ email }, { projection: { serviceAreas: 1 } });
    const query = { ...published, "provider.email": email };
    const result = await serviceCollection
      .find(query)
      .sort({ createdAt: -1 })
      .toArray();
    if (profile?.serviceAreas?.length) for (const item of result) item.serviceAreas = profile.serviceAreas;
    res.json({ success: true, data: result });
  } catch (error) {
    console.error("Error fetching user services:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch services" });
  }
});

app.patch("/services/:id", provider, validateObjectId, async (req, res) => {
  try {
    const id = req.params.id;
    const { name, category, description, image, price } = req.body;
    const updateData = { name, category, description, image, price, updatedAt: new Date() };
    if (typeof req.body.serviceArea === "string") {
      updateData.serviceArea = req.body.serviceArea.trim().slice(0, 120);
    }
    if (!validateService({ ...updateData, provider: { email: req.identity.email } }).valid) {
      return res.sendStatus(400);
    }
    const query = { ...published, _id: new ObjectId(id), "provider.email": req.identity.email };
    const update = { $set: updateData };
    const result = await serviceCollection.updateOne(query, update);

    if (result.matchedCount === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Service not found" });
    }

    res.json({ success: true, modifiedCount: result.modifiedCount });
  } catch (error) {
    console.error("Error updating service:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to update service" });
  }
});

app.delete("/services/:id", provider, validateObjectId, async (req, res) => {
  try {
    const id = req.params.id;
    const query = { ...published, _id: new ObjectId(id), "provider.email": req.identity.email };
    const active = await bookingCollection.findOne({
      serviceId: query._id, providerEmail: req.identity.email,
      status: { $in: ["pending", "confirmed", "in-progress"] },
    });
    if (active) return res.status(409).json({ message: "Resolve active visits before deleting this service." });
    const result = await serviceCollection.deleteOne(query);

    if (result.deletedCount === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Service not found" });
    }

    res.json({ success: true, deletedCount: result.deletedCount });
  } catch (error) {
    console.error("Error deleting service:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to delete service" });
  }
});

// ================= BOOKING ROUTES =================

app.get("/bookings", signedIn, async (req, res) => {
  try {
    const result = await bookingCollection.find({ userEmail: req.identity.email }).sort({ createdAt: -1 }).toArray();
    const reviewed = await serviceCollection.find({ "reviews.userEmail": req.identity.email },
      { projection: { _id: 1 } }).map(item => item._id).toArray();
    const ids = new Set(reviewed.map(String));
    res.send(result.map(b => ({ ...b, hasReviewed: ids.has(String(b.serviceId)) })));
  } catch (error) {
    console.error("Error fetching bookings:", error);
    res
      .status(500)
      .json({ success: false, message: "Error fetching bookings" });
  }
});

// ================= REVIEW LOGIC =================

app.post("/services/:serviceId/review", signedIn, async (req, res) => {
  const { rating, comment } = req.body;
  const userEmail = req.identity.email;
  if (!ObjectId.isValid(req.params.serviceId) || !Number.isInteger(Number(rating)) ||
      rating < 1 || rating > 5 || typeof comment !== "string" || !comment.trim() ||
      comment.length > 2000) return res.sendStatus(400);
  const serviceId = new ObjectId(req.params.serviceId);
  if (!await bookingCollection.findOne({ serviceId, userEmail, status: "completed" })) {
    return res.status(403).json({ message: "Complete a booking before reviewing." });
  }
  const review = { userEmail, reviewerName: req.identity.name || "Customer",
    rating: Number(rating), comment: comment.trim(), date: new Date() };
  const result = await serviceCollection.updateOne(
    { _id: serviceId, "reviews.userEmail": { $ne: userEmail } },
    [
      { $set: { reviews: { $concatArrays: [{ $ifNull: ["$reviews", []] }, { $literal: [review] }] } } },
      { $set: { averageRating: { $avg: "$reviews.rating" }, reviewCount: { $size: "$reviews" } } }
    ]
  );
  if (!result.modifiedCount) return res.sendStatus(409);
  res.json({ success: true });
});

// ================= STATS ROUTES =================

const { bookingSummary } = require("./dashboard");

app.get("/provider-stats/:email", provider, async (req, res) => {
  const email = req.identity.email;
  const [serviceCount, summary] = await Promise.all([
    serviceCollection.countDocuments({ ...published, "provider.email": email }),
    bookingSummary(bookingCollection, { providerEmail: email }),
  ]);
  res.json({ serviceCount, ...summary });
});

app.get("/admin-stats", admin, async (req, res) => {
  const [userCount, serviceCount, summary] = await Promise.all([
    userCollection.countDocuments(), serviceCollection.countDocuments(published),
    bookingSummary(bookingCollection, {}),
  ]);
  res.json({ userCount, serviceCount, ...summary });
});

app.get("/user-stats/:email", signedIn, async (req, res) => {
  const email = req.identity.email;
  const [reviewCount, summary] = await Promise.all([
    serviceCollection.countDocuments({ "reviews.userEmail": email }),
    bookingSummary(bookingCollection, { userEmail: email }),
  ]);
  res.json({ reviewCount, ...summary, totalSpent: summary.totalRevenue });
});

require("./contact")(app, admin, validateObjectId, db.collection("contactMessages"));
require("./planner")(app, signedIn, db.collection("homePlans"));
require("./appointments")(app, {
  signedIn, provider, validateObjectId, bookings: bookingCollection, services: serviceCollection, users: userCollection,
});

// Use error handling middleware
app.use(errorHandler);

// 404 handler - catch all unmatched routes
app.use((req, res) => {
  res.status(404).json({ success: false, message: "Route not found" });
});

// Start the local server

module.exports = app;
if (require.main === module) {
  app.listen(port, () => {
    console.log(`Hero Home server is running on port ${port}`);
  });
}
