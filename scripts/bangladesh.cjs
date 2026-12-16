// Only run against a disposable Firebase Auth emulator and in-memory MongoDB.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createHash, randomBytes } = require("node:crypto");
const path = require("node:path");
const client = path.resolve(__dirname, "../../home-hero-client");
const { providers, services } = require(client + "/src/data/bangladesh.json");
const accounts = new Map(providers.map(p => [p.id, p]));
assert.equal(accounts.size, 23);
assert.equal(providers.length, accounts.size);
assert.equal(new Set(providers.map(p => p.email)).size, accounts.size);
assert.equal(services.length, 64);
assert.equal(new Set(services.map(s => s.id)).size, services.length);
const hashes = new Set();
const listings = services.map(s => {
  const p = accounts.get(s.providerId);
  assert(p && p.role === "provider" && p.email === p.id + "@example.test");
  assert(s.unit && s.currency === "BDT" && Number.isInteger(s.price) && s.price > 0);
  assert.match(s.image, /^\/bangladesh\/service-\d+\.webp$/);
  const bytes = readFileSync(client + "/public" + s.image);
  assert.equal(bytes.toString("ascii", 8, 12), "WEBP");
  hashes.add(createHash("sha256").update(bytes).digest("hex"));
  return { ...s, serviceArea: p.area + ", " + p.city,
    provider: { name: p.name, email: p.email, uid: p.id }, createdAt: new Date() };
});
assert.equal(hashes.size, services.length);
assert.equal(new Set(listings.map(s => s.providerId)).size, accounts.size);
console.log("Verified 64 services, 64 distinct images and 23 providers");

async function test() {
  const host = "127.0.0.1:9198";
  assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, host);
  process.env.FIREBASE_PROJECT_ID = process.env.GCLOUD_PROJECT = "demo-homehero-bd";
  const { MongoMemoryServer } = require("mongodb-memory-server-core");
  const mongo = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1", launchTimeout: 60000 } });
  const uri = mongo.getUri();
  assert(uri.startsWith("mongodb://127.0.0.1:"));
  process.env.MONGODB_URI = uri;
  const connection = new (require("mongodb").MongoClient)(uri);
  const db = connection.db("home_db");
  const created = [];
  let server, auth;
  try {
    const app = require("../index");
    auth = require("firebase-admin/auth").getAuth();
    async function login(p) {
      const password = randomBytes(20).toString("hex");
      await auth.createUser({ uid: p.id, displayName: p.name, email: p.email, password, emailVerified: true });
      created.push(p.id);
      const response = await fetch("http://" + host + "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: p.email, password, returnSecureToken: true })
      });
      const result = await response.json();
      assert(result.localId === p.id && result.idToken);
      return result.idToken;
    }
    await db.collection("users").insertMany(providers.map(p => ({ ...p, uid: p.id, createdAt: new Date() })));
    await db.collection("services").insertMany(listings);
    await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
    async function request(route, token, data) {
      const response = await fetch("http://127.0.0.1:" + server.address().port + route, {
        method: data ? "POST" : "GET", body: JSON.stringify(data),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }
      });
      assert(response.ok, route + " " + response.status);
      return response.json();
    }
    const customer = await login({ id: "bd-customer", email: "buyer@example.test", name: "Test Buyer" });
    for (const p of providers) {
      const token = await login(p);
      const result = await request("/services/user/" + encodeURIComponent(p.email), token);
      const owned = listings.filter(s => s.providerId === p.id);
      assert.deepEqual(result.data.map(s => s.id).sort(), owned.map(s => s.id).sort());
      await request("/bookings", customer, { serviceId: String(owned[0]._id),
        bookingDate: "2099-01-01", timeSlot: "09:00", address: "12 Test Road, " + p.city });
      const visits = await request("/bookings/provider", token);
      assert.equal(visits.length, 1);
      assert.equal(visits[0].currency, "BDT");
      assert.equal(visits[0].serviceId, String(owned[0]._id));
    }
    const bookings = db.collection("bookings");
    await bookings.updateMany({}, { $set: { status: "completed" } });
    await bookings.insertOne({ status: "completed", price: 15 });
    const summary = await require("../dashboard").bookingSummary(bookings, {});
    assert.equal(summary.totalRevenue, 15);
    assert.equal(summary.totalRevenueBDT, providers.reduce((sum, p) =>
      sum + listings.find(s => s.providerId === p.id).price, 0));
    console.log("Verified sign-in, ownership and booking delivery for every provider");
  } finally {
    server?.close();
    await connection.close();
    await mongo.stop();
    if (created.length) await auth.deleteUsers(created);
  }
}
if (process.argv.includes("--test")) test().then(() => process.exit(0), e => {
  console.error(e.message, e.stack?.split("\n")[1]);
  process.exit(1);
});
