// Run only with an operator-approved mapping of team IDs to verified provider emails.
// Keep that private mapping outside the repository. Import and retirement commit together.
const assert = require("node:assert/strict");
const { MongoClient } = require("mongodb");
const { readFileSync } = require("node:fs");
const { services, providers } = require("../../home-hero-client/src/data/bangladesh.json");
const teams = new Map(providers.map(team => [team.id, team]));
const release = "bd-catalog-v1";

async function replaceCatalog(client, mapping, verify, apply = false) {
  const db = client.db("home_db");
  const listings = db.collection("services");
  assert.equal(services.length, 64);
  assert.equal(new Set(services.map(s => s.id)).size, 64);
  const owners = new Map();
  for (const id of teams.keys()) {
    const email = mapping[id];
    assert(typeof email === "string" && email.includes("@"), "Missing provider for " + id);
    if (owners.has(email)) continue;
    const matches = await db.collection("users").find({ email }).toArray();
    assert.equal(matches.length, 1, "Expected a single account for " + id);
    const owner = matches[0];
    assert(["provider", "admin"].includes(owner.role) && owner.name, "Ineligible account for " + id);
    const identity = await verify(email);
    assert(identity && !identity.disabled && identity.uid && (identity.emailVerified || owner.uid === identity.uid), "Verify email for " + id);
    assert(!owner.uid || owner.uid === identity.uid, "UID conflict for " + id);
    owners.set(email, { owner, uid: identity.uid });
  }
  const now = new Date();
  const documents = services.map(s => {
    const team = teams.get(s.providerId);
    const { owner, uid } = owners.get(mapping[team.id]);
    assert(s.currency === "BDT" && Number.isFinite(s.price) && s.price > 0);
    assert(/^\/bangladesh\/service-\d+\.webp$/.test(s.image));
    return {
      release, sourceId: s.id, name: s.name, category: s.category, description: s.description,
      image: "https://hero-home-service.web.app" + s.image, unit: s.unit,
      price: s.price, currency: "BDT", serviceArea: [team.area, team.city, team.city + " Division"].join(", "),
      provider: { email: owner.email, name: owner.name, uid },
      reviews: [], reviewCount: 0, averageRating: 0, createdAt: now, updatedAt: now,
    };
  });
  await client.withSession(session => session.withTransaction(async () => {
    const options = { session };
    const active = { archivedAt: { $exists: false } };
    const previous = await listings.find(active, options).toArray();
    assert(previous.length === 15 && previous.every(row => !row.currency || row.currency === "USD"),
      "Expected exactly 15 USD listings. Audit the catalog again.");
    assert.equal(await listings.countDocuments({ release }, options), 0);
    if (!apply) return;
    for (const { owner, uid } of owners.values()) {
      const result = await db.collection("users").updateOne({
        _id: owner._id, email: owner.email, role: owner.role, uid: owner.uid ?? null,
      }, { $set: { uid } }, options);
      assert.equal(result.matchedCount, 1, "Account changed during import");
    }
    const retired = await listings.updateMany({ _id: { $in: previous.map(row => row._id) } },
      { $set: { archivedAt: now, retiredBy: release } }, options);
    assert.equal(retired.modifiedCount, 15);
    assert.equal((await listings.insertMany(documents, options)).insertedCount, 64);
    assert.equal(await listings.countDocuments(active, options), 64);
  }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }));
  return { applied: apply, services: documents.length, providers: owners.size };
}

module.exports = replaceCatalog;

if (require.main === module) {
  require("dotenv").config({ quiet: true });
  const { initializeApp, applicationDefault } = require("firebase-admin/app");
  const { getAuth } = require("firebase-admin/auth");
  assert(!process.env.FIREBASE_AUTH_EMULATOR_HOST, "Production verification cannot use the emulator");
  const app = initializeApp({ projectId: "hero-home-service", credential: applicationDefault() });
  const mapping = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const client = new MongoClient(process.env.MONGODB_URI ||
    "mongodb+srv://" + encodeURIComponent(process.env.DB_USER) + ":" +
    encodeURIComponent(process.env.DB_PASS) + "@ahserver.lso3nfx.mongodb.net/?appName=AHServer");
  replaceCatalog(client, mapping, email => getAuth(app).getUserByEmail(email), process.argv[3] === "--apply")
    .then(console.log).catch(error => {
      console.error(error.name, error.code, error.name === "AssertionError" ? error.message : "Migration stopped");
      process.exitCode = 1;
    }).finally(() => client.close());
}
