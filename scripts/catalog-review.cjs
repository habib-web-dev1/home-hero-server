// Read-only catalog summary. Never include account emails, booking notes or addresses.
const fs = require("node:fs");
const { MongoClient, ServerApiVersion } = require("mongodb");
require("dotenv").config({ quiet: true });

async function review() {
  if (!process.env.MONGODB_URI && !(process.env.DB_USER && process.env.DB_PASS)) {
    throw new Error("Missing database configuration");
  }
  const uri = process.env.MONGODB_URI ||
    "mongodb+srv://" + encodeURIComponent(process.env.DB_USER) + ":" +
    encodeURIComponent(process.env.DB_PASS) + "@ahserver.lso3nfx.mongodb.net/?appName=AHServer";
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
    serverApi: { version: ServerApiVersion.v1, strict: true },
  });
  try {
    const db = client.db("home_db");
    const rows = await db.collection("services").aggregate([
      { $lookup: {
        from: "users", localField: "provider.email", foreignField: "email",
        pipeline: [{ $match: { role: { $in: ["provider", "admin"] } } }, { $project: { _id: 1 } }],
        as: "linked",
      } },
      { $project: {
        _id: 0, id: { $toString: "$_id" }, name: 1, category: 1, priceUSD: "$price",
        area: { $ifNull: ["$serviceArea", "$provider.location", null] },
        providerLinked: { $gt: [{ $size: "$linked" }, 0] },
        reviews: { $size: { $ifNull: ["$reviews", []] } },
        rating: { $round: [{ $avg: "$reviews.rating" }, 2] },
      } },
      { $sort: { name: 1, id: 1 } },
    ]).toArray();
    const report = JSON.stringify(rows, null, 2) + "\n";
    if (process.argv[2]) fs.writeFileSync(process.argv[2], report, { flag: "wx" });
    else process.stdout.write(report);
    console.error("Listings:", rows.length, "Linked providers:", rows.filter(r => r.providerLinked).length,
      "Missing areas:", rows.filter(r => !r.area).length);
  } finally {
    await client.close();
  }
}

review().catch(error => {
  console.error("Catalog review failed:", error.code || error.name);
  process.exitCode = 1;
});
