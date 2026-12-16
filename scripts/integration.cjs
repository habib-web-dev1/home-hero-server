const { MongoMemoryServer } = require("mongodb-memory-server-core");
const assert = require("node:assert/strict");
const { MongoClient } = require("mongodb");
(async () => {
  const mem = await MongoMemoryServer.create({
    instance: { ip: "127.0.0.1", launchTimeout: 60000 },
  });
  let http;
  const uri = mem.getUri();
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\//);
  process.env.MONGODB_URI = uri;
  process.env.DOTENV_CONFIG_QUIET = "true";
  const dbClient = new MongoClient(uri);
  try {
    const app = require("../index");
    const db = dbClient.db("home_db");
    const users = ["provider", "user", "admin"].map((role) => ({
      email: role + "@example.test",
      role,
      uid: role,
    }));
    Object.assign(users[0], { teamId: "bd-team-01", name: "Fixture team", city: "Dhaka" });
    await db.collection("users").insertMany(users);
    require("firebase-admin/auth").getAuth().verifyIdToken = async (key) =>
      users.find((u) => u.uid === key);
    http = app.listen(0, "127.0.0.1");
    await new Promise((r) => http.once("listening", r));
    async function request(
      path,
      role = "user",
      method = "GET",
      body,
      code = 200,
    ) {
      const r = await fetch("http://127.0.0.1:" + http.address().port + path, {
        method,
        headers: {
          Authorization: "Bearer " + role,
          "Content-Type": "application/json",
        },
        body: body && JSON.stringify(body),
      });
      const text = await r.text();
      if (code) assert.equal(r.status, code, path + " " + text.slice(0, 80));
      return { status: r.status, data: r.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : text };
    }
    const item = {
      name: "Fixture",
      price: 45,
      category: "Cleaning",
      description: "Sample service",
      image: "https://example.test/one.jpg",
      serviceArea: "Dhaka",
      provider: { name: "Example" },
    };
    const first = await request("/services", "provider", "POST", item, 201);
    const serviceId = first.data.insertedId;
    const other = await request(
      "/services",
      "provider",
      "POST",
      { ...item, name: "Second" },
      201,
    );
    const visit = {
      serviceId,
      bookingDate: "2099-02-01",
      timeSlot: "09:00",
      address: "Sample address",
    };
    const endpoint = "/provider-profile";
    await request(endpoint, "user", "GET", undefined, 403);
    const initial = (await request(endpoint, "provider")).data;
    assert.equal(initial.version, 0);
    const jpeg = require("jpeg-js").encode({ width: 100, height: 100, data: Buffer.alloc(40000, 127) }).data;
    const edit = { bio: "Local team", serviceAreas: ["Mirpur, Dhaka, Dhaka Division"],
      version: 0, hours: Array(7).fill(["11:00", "15:00"]), photo: "data:image/jpeg;base64," + jpeg.toString("base64") };
    await request(endpoint, "provider", "PATCH", { ...edit, photo: "invalid" }, 400);
    await request(endpoint, "provider", "PATCH", { ...edit, hours: [] }, 400);
    await request(endpoint, "user", "PATCH", edit, 403);
    const saved = (await request(endpoint, "provider", "PATCH", edit)).data;
    await request(endpoint, "provider", "PATCH", edit, 409);
    const imagePath = "/providers/bd-team-01/photo/" + saved.photoVersion;
    const image = await fetch("http://127.0.0.1:" + http.address().port + imagePath);
    assert.equal(image.headers.get("content-type"), "image/jpeg");
    const page = (await request("/providers/bd-team-01?day=" + visit.bookingDate)).data;
    assert.equal(page.bio, edit.bio);
    assert.deepEqual(page.areas, edit.serviceAreas);
    assert.deepEqual(page.slots, ["11:00", "13:00"]);
    assert.equal((await request("/providers?day=" + visit.bookingDate)).data.providers[0].photoVersion, saved.photoVersion);
    const listed = (await request("/services?location=Mirpur")).data.data;
    assert.equal(listed.length, 2);
    assert.equal(listed[0].photoVersion, saved.photoVersion);
    assert.deepEqual(listed[0].serviceAreas, edit.serviceAreas);
    assert.equal((await request("/services?location=Sylhet")).data.data.length, 0);
    await request("/bookings", "user", "POST", visit, 409);
    await request(endpoint, "provider", "PATCH", { ...edit, hours: Array(7).fill(null), version: 1, photo: null });
    assert.deepEqual((await request("/bookings/availability/" + serviceId + "?day=" + visit.bookingDate)).data, []);
    await request(imagePath, "user", "GET", undefined, 404);
    await request(endpoint, "provider", "PATCH", { ...initial, version: 2 });
    console.log("Provider editing, photo removal, location filters and schedule enforcement passed");
    const calendar = "/provider-calendar";
    const block = (slots, revision, holiday = "", code = 200) => request(calendar, "provider", "PATCH", {
      bookingDate: visit.bookingDate, slots, revision, holiday,
    }, code);
    await request(calendar, "user", "GET", undefined, 403);
    await request(calendar, "user", "PATCH", {}, 403);
    await block(["07:00"], null, "", 400);
    await block(["09:00"], null, "Invalid holiday", 400);
    const daySlots = ["09:00", "11:00", "13:00", "15:00", "17:00"];
    const publicMonth = "/availability/" + serviceId + "?month=" + visit.bookingDate.slice(0, 7);
    const publicDay = async () => (await request(publicMonth)).data[visit.bookingDate];
    const closed = (await block(daySlots, null, "Private holiday")).data;
    assert.deepEqual(await publicDay(), { open: [], holiday: true, blocked: daySlots });
    assert.equal((await request(calendar, "provider")).data[0].holiday, "Private holiday");
    assert.deepEqual((await request(calendar, "admin")).data, []);
    const directoryClosed = (await request("/providers?day=" + visit.bookingDate)).data;
    assert.deepEqual(directoryClosed.providers[0].slots, []);
    assert.doesNotMatch(JSON.stringify(directoryClosed), /Private holiday/);
    assert.deepEqual((await request("/providers/bd-team-01?day=" + visit.bookingDate)).data.slots, []);
    assert.equal((await request("/admin-stats", "admin")).data.bookingCount, 0);
    assert.deepEqual((await request("/bookings/provider", "provider")).data, []);
    await request("/bookings", "user", "POST", visit, 409);
    const partial = (await block(["09:00", "13:00"], closed.revision)).data;
    await block([], closed.revision, "", 409);
    assert.deepEqual((await request("/bookings/availability/" + serviceId + "?day=" + visit.bookingDate)).data,
      ["11:00", "15:00", "17:00"]);
    assert.deepEqual((await publicDay()).blocked, ["09:00", "13:00"]);
    await block([], partial.revision);
    assert.deepEqual((await publicDay()).open, daySlots);
    console.log("Provider holidays, private labels, partial closures and stale edit checks passed");
    const both = await Promise.all(
      [serviceId, other.data.insertedId].map((id) =>
        request("/bookings", "user", "POST", { ...visit, serviceId: id }, 0),
      ),
    );
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
    console.log("Concurrent reservation: one accepted, one conflict");
    const slots = await request(
      "/bookings/availability/" + serviceId + "?day=" + visit.bookingDate,
    );
    assert(!slots.data.includes(visit.timeSlot));
    const profilePath = "/providers/bd-team-01?day=" + visit.bookingDate;
    const profile = (await request(profilePath)).data;
    assert.deepEqual(profile.slots, slots.data);
    const directory = (await request("/providers?day=" + visit.bookingDate)).data;
    assert.equal(directory.providers.length, 1);
    assert.deepEqual(directory.providers[0].slots, profile.slots);
    assert.equal(directory.providers[0].listings.length, 2);
    assert.equal(directory.providers[0].rating, null);
    assert.doesNotMatch(JSON.stringify(directory), /@example|email|slotKey|Sample address|uid/i);
    await request("/providers?day=bad", "user", "GET", undefined, 400);
    assert.equal(profile.listings.length, 2);
    assert.equal(profile.rating, null);
    assert.deepEqual(profile.areas, ["Dhaka"]);
    assert.equal((await request("/services/" + serviceId)).data.data.teamId, "bd-team-01");
    await request("/providers/bd-team-01?day=incorrect", "user", "GET", undefined, 400);
    await request("/providers/bd-team-99", "user", "GET", undefined, 404);
    const list = await request("/bookings");
    assert.equal(list.data.length, 1);
    const id = list.data[0]._id;
    await block(daySlots, null, "Conflict", 409);
    const reserved = (await block(["11:00"])).data;
    await request("/bookings/" + id, "user", "PATCH", {
      ...visit, action: "reschedule", timeSlot: "11:00", version: 1,
    }, 409);
    assert.equal((await request("/bookings")).data[0].timeSlot, "09:00");
    await block([], reserved.revision);
    await request("/bookings/provider/" + id, "provider", "PATCH", {
      action: "confirm",
      version: 1,
    });
    await request(endpoint, "provider", "PATCH", { ...initial, version: 3, hours: Array(7).fill(null) });
    await request("/bookings/" + id, "user", "PATCH", {
      ...visit, timeSlot: "11:00", action: "reschedule", version: 2,
    }, 400);
    assert.equal((await request("/bookings")).data[0].status, "confirmed");
    await request(endpoint, "provider", "PATCH", { ...initial, version: 4 });
    await request("/bookings/" + id, "user", "PATCH", {
      ...visit,
      timeSlot: "11:00",
      action: "reschedule",
      version: 2,
    });
    await request("/bookings/" + id, "user", "PATCH", {
      action: "cancel",
      version: 3,
    });
    const following = await request("/bookings", "user", "POST", visit, 201);
    assert.equal(
      (await request("/provider-stats/provider@example.test", "provider")).data
        .bookingCount,
      2,
    );
    console.log(
      "Availability, confirmation, reschedule, cancellation, reuse and provider stats passed",
    );
    const itemId = following.data.insertedId;
    await request("/bookings/provider/" + itemId, "provider", "PATCH", {
      action: "confirm",
      version: 1,
    });
    await db
      .collection("bookings")
      .updateOne({ version: 2 }, { $set: { startsAt: new Date(0) } });
    await request("/bookings/provider/" + itemId, "provider", "PATCH", {
      action: "start",
      version: 2,
    });
    await request("/bookings/provider/" + itemId, "provider", "PATCH", {
      action: "complete",
      version: 3,
    });
    await request("/services/" + serviceId + "/review", "user", "POST", {
      rating: 5,
      comment: "Fixture review",
    });
    assert.equal(
      (await request("/services/" + serviceId)).data.data.averageRating,
      5,
    );
    assert.equal(
      (await request("/user-stats/user@example.test")).data.totalSpent,
      45,
    );
    const reviewed = (await request(profilePath)).data;
    assert.equal(reviewed.rating, 5);
    assert.equal((await request("/providers")).data.providers[0].rating, 5);
    assert.equal(reviewed.reviews[0].comment, "Fixture review");
    assert.doesNotMatch(JSON.stringify(reviewed), /@example[.]test|Sample address|reviewerName|userEmail|slotKey/);
    console.log("Public profile, slot consistency and review privacy passed");
    console.log("Completion, review and revenue passed");
    await request("/planner", "user", "PATCH", {
      version: 0,
      saved: [serviceId],
      compare: [],
      tasks: [],
    });
    assert.equal((await request("/planner")).data.version, 1);
    const ref = (
      await request(
        "/contact",
        "user",
        "POST",
        {
          name: "Example",
          email: "user@example.test",
          topic: "Booking",
          message: "Question",
        },
        201,
      )
    ).data.reference;
    assert.equal((await request("/contact", "admin")).data.total, 1);
    await request("/contact/" + ref, "admin", "PATCH", { resolved: true });
    console.log("Planner, contact and inbox passed");
    const { ObjectId } = require("mongodb");
    await db.collection("services").updateOne({ _id: new ObjectId(serviceId) }, { $set: { archivedAt: new Date() } });
    await request("/services/" + serviceId, "user", "GET", undefined, 404);
    await request("/bookings", "user", "POST", { serviceId }, 404);
    for (const path of ["/services", "/latest-services", "/services/user/provider%40example.test"]) {
      const { data } = await request(path, "provider");
      assert(!data.data.some(row => row._id === serviceId));
    }
    assert((await request("/bookings")).data.some(row => row.serviceId === serviceId));
    assert.equal((await request("/providers")).data.providers[0].listings.length, 1);
    console.log("Archived services hidden, new bookings blocked and history preserved");
  } finally {
    http?.close();
    await dbClient.close();
    await mem.stop();
  }
})()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
