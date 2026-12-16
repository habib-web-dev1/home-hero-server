const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { Collection, ObjectId } = require("mongodb");
const app = require("./index");
const { getAuth } = require("firebase-admin/auth");
let server, url;
const email = "customer@example.com";
const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  url = "http://127.0.0.1:" + server.address().port;
});
after(() => server.close());

function customer(t) {
  t.mock.method(getAuth(), "verifyIdToken", async () => ({ email, uid: "customer" }));
  t.mock.method(Collection.prototype, "findOne", async function (query) {
    if (this.collectionName === "users" && query.email === "pro@example.com") return { role: "provider" };
    if (this.collectionName === "users") return { email, uid: "customer", role: "user" };
    return { _id: new ObjectId(), name: "Cleaning", price: 120, provider: { email: "pro@example.com" } };
  });
}

test("private routes require sign-in", async () => {
  for (const route of ["/bookings", "/all-users", "/admin-stats"]) {
    assert.equal((await fetch(url + route)).status, 401);
  }
});

test("customers cannot read other accounts or manage listings", async t => {
  customer(t);
  for (const path of ["/all-users", "/user-stats/other@example.com", "/services/user/" + email]) {
    assert.equal((await fetch(url + path, { headers })).status, 403);
  }
});

test("bookings use the server price, authenticated customer and pending status", async t => {
  customer(t);
  t.mock.method(Collection.prototype, "createIndex", async () => "slotKey_1");
  let stored;
  t.mock.method(Collection.prototype, "insertOne", async record => {
    stored = record;
    return { insertedId: new ObjectId() };
  });
  const response = await fetch(url + "/bookings", { headers, method: "POST",
    body: JSON.stringify({ serviceId: new ObjectId(), bookingDate: "2099-01-01", timeSlot: "09:00", address: "1 Test Road",
      price: 1, userEmail: "other@example.com", status: "completed" }) });
  assert.equal(response.status, 201);
  assert.equal(stored.price, 120);
  assert.equal(stored.userEmail, email);
  assert.equal(stored.status, "pending");
});

test("search is literal and pagination applies after filtering", async t => {
  let filter, offset;
  t.mock.method(Collection.prototype, "aggregate", pipeline => {
    filter = pipeline[0].$match;
    offset = pipeline.find(stage => "$skip" in stage).$skip;
    return { async toArray() { return []; } };
  });
  t.mock.method(Collection.prototype, "countDocuments", async () => 30);
  const response = await fetch(url + "/services?page=2&limit=12&search=a.b&category=house-cleaning");
  const result = await response.json();
  assert.equal(result.pagination.pages, 3);
  assert.equal(offset, 12);
  assert.ok(filter.category.test("House Cleaning"));
  assert.ok(!filter.$or[0].name.test("axb"));
  assert.equal((await fetch(url + "/services?limit=0")).status, 400);
});

const appointment = {
  serviceId: new ObjectId().toString(), bookingDate: "2099-01-05", timeSlot: "11:00", address: "2 Test Road",
};

test("availability excludes reserved times and rejects invalid dates", async t => {
  customer(t);
  t.mock.method(Collection.prototype, "find", () => ({
    map: fn => ({ toArray: async () => [{ timeSlot: "11:00" }].map(fn) }),
  }));
  const path = url + "/bookings/availability/" + appointment.serviceId;
  const response = await fetch(path + "?day=2099-01-05", { headers });
  assert.deepEqual(await response.json(), ["09:00", "13:00", "15:00", "17:00"]);
  assert.equal((await fetch(path + "?day=2099-02-30", { headers })).status, 400);
});

test("invalid requests are rejected and a duplicate slot returns conflict", async t => {
  customer(t);
  t.mock.method(Collection.prototype, "createIndex", async () => "slotKey_1");
  t.mock.method(Collection.prototype, "insertOne", async row => {
    assert.equal(row.slotKey, "pro@example.com|2099-01-05|11:00");
    throw Object.assign(new Error("duplicate"), { code: 11000 });
  });
  const post = changes => fetch(url + "/bookings", {
    method: "POST", headers, body: JSON.stringify({ ...appointment, ...changes }),
  });
  for (const changes of [{ timeSlot: "11:30" }, { address: " " }, { bookingDate: "2000-01-01" }]) {
    assert.equal((await post(changes)).status, 400);
  }
  assert.equal((await post({})).status, 409);
});

function fixture(t) {
  const visit = { _id: new ObjectId(), serviceId: new ObjectId(), userEmail: email, providerEmail: "pro@example.com",
    version: 1, status: "pending", slotKey: "original" };
  const writes = [];
  t.mock.method(getAuth(), "verifyIdToken", async token => ({ email: token, uid: token }));
  t.mock.method(Collection.prototype, "createIndex", async () => "slotKey_1");
  t.mock.method(Collection.prototype, "findOne", async function (filter) {
    if (this.collectionName === "users") {
      return { uid: filter.email, role: filter.email === visit.providerEmail ? "provider" : "user" };
    }
    if (this.collectionName === "services") return { _id: visit.serviceId };
    const matches = filter.status.$in?.includes(visit.status) || filter.status === visit.status;
    if (!matches || filter.version !== visit.version ||
        (filter.providerEmail && filter.providerEmail !== visit.providerEmail) ||
        (filter.userEmail && filter.userEmail !== visit.userEmail)) return null;
    return visit;
  });
  t.mock.method(Collection.prototype, "updateOne", async (filter, update) => {
    assert.equal(filter.version, visit.version);
    assert.ok(filter.userEmail || filter.providerEmail);
    writes.push(update);
    Object.assign(visit, update.$set);
    visit.version += update.$inc.version;
    if (update.$unset) delete visit.slotKey;
    return { modifiedCount: 1 };
  });
  async function patch(action, asProvider = false, changes = {}, actor = asProvider ? visit.providerEmail : email) {
    const res = await fetch(url + "/bookings/" + (asProvider ? "provider/" : "") + visit._id, {
      method: "PATCH", headers: { ...headers, Authorization: "Bearer " + actor },
      body: JSON.stringify({ action, version: visit.version, ...changes }),
    });
    return res.status;
  }
  return { visit, writes, patch };
}

test("only the assigned provider can advance a visit in order", async t => {
  const { patch, visit } = fixture(t);
  assert.equal(await patch("confirm"), 403);
  assert.equal(await patch("confirm", true, {}, email), 403);
  assert.equal(await patch("complete", true), 409);
  assert.equal(await patch("confirm", true), 200);
  assert.equal(await patch("cancel", false, { version: 1 }), 409);
  assert.equal(await patch("start", true), 200);
  assert.equal(await patch("cancel"), 409);
  assert.equal(await patch("complete", true), 200);
  assert.equal(visit.status, "completed");
  assert.equal(visit.slotKey, undefined);
});

test("rescheduling requires reconfirmation, cancellation releases the slot", async t => {
  const { patch, visit, writes } = fixture(t);
  assert.equal(await patch("cancel", false, {}, "other@example.com"), 409);
  assert.equal(writes.length, 0);
  assert.equal(await patch("confirm", true), 200);
  assert.equal(await patch("reschedule", false, appointment), 200);
  assert.equal(visit.status, "pending");
  assert.equal(visit.startsAt.toISOString(), "2099-01-05T05:00:00.000Z");
  assert.equal(await patch("confirm", true), 200);
  assert.equal(await patch("start", true), 409);
  assert.equal(await patch("cancel"), 200);
  assert.equal(visit.status, "cancelled");
  assert.equal(visit.slotKey, undefined);
  assert.equal(await patch("reschedule", false, appointment), 409);
});

test("six-month report fills gaps and counts only completed value across the Dhaka year boundary", async () => {
  const { bookingSummary } = require("./dashboard");
  const data = await bookingSummary({
    aggregate(pipeline) {
      assert.deepEqual(pipeline[0], { $match: { userEmail: email } });
      assert.equal(pipeline[1].$project.address, undefined);
      return { toArray: async () => [{
        statuses: [{ _id: "pending", count: 2, value: 0 }, { _id: "completed", count: 1, value: 45 }],
        monthly: [{ _id: "2027-01", count: 1 }], recent: [],
      }] };
    },
  }, { userEmail: email }, new Date("2026-12-31T19:00:00Z"));
  assert.equal(data.monthly[0].month, "2026-08");
  assert.deepEqual(data.monthly.map(row => row.count), [0, 0, 0, 0, 0, 1]);
  assert.equal(data.totalRevenue, 45);
  assert.equal(data.bookingCount, 3);
  assert.equal(data.pendingCount, 2);
});

test("customer reports cannot access provider, administrator or other customer data", async t => {
  customer(t);
  for (const route of ["/admin-stats", "/provider-stats/" + email, "/user-stats/another@example.com"]) {
    assert.equal((await fetch(url + route, { headers })).status, 403);
  }
});

test("profile updates use the signed-in identity and cannot change roles", async t => {
  customer(t);
  let saved;
  t.mock.method(Collection.prototype, "updateOne", async (filter, update) => {
    assert.deepEqual(filter, { email });
    saved = update;
    return { matchedCount: 1 };
  });
  const response = await fetch(url + "/users/me", { headers, method: "PATCH",
    body: JSON.stringify({ name: "Sample", photoURL: null, role: "admin", email: "other@example.com" }) });
  assert.equal(response.status, 200);
  assert.deepEqual(saved.$set, { name: "Sample", photoURL: null, uid: "customer" });
  assert.equal(saved.$setOnInsert.role, "user");
});

test("administrators cannot demote themselves or remove providers with outstanding work", async t => {
  t.mock.method(getAuth(), "verifyIdToken", async () => ({ email, uid: "admin" }));
  let target = { email, role: "admin" };
  t.mock.method(Collection.prototype, "findOne", async function (filter) {
    if (this.collectionName === "bookings") return { status: "confirmed" };
    return filter.email ? { email, uid: "admin", role: "admin" } : target;
  });
  const demote = () => fetch(url + "/users/admin/" + new ObjectId(), {
    headers, method: "PATCH", body: JSON.stringify({ role: "user" }),
  });
  assert.equal((await demote()).status, 403);
  target = { email: "pro@example.com", role: "provider" };
  assert.equal((await demote()).status, 409);
});

const samplePlan = {
  version: 0, saved: ["example-1"], compare: ["example-2"],
  tasks: [{ id: "t1", day: "2028-02-29", anchor: 29, interval: 3, title: "Clean AC" }],
};

test("home plans are scoped to the Firebase user, use version checks and store only allowed fields", async t => {
  customer(t);
  let saved;
  t.mock.method(Collection.prototype, "updateOne", async (filter, update) => {
    assert.deepEqual(filter, { _id: "customer", version: 0 });
    saved = update.$set;
    return { upsertedCount: 1 };
  });
  const res = await fetch(url + "/planner", { method: "PATCH", headers,
    body: JSON.stringify({ ...samplePlan, _id: "another-account", role: "admin" }) });
  assert.equal(res.status, 200);
  assert.deepEqual(saved, { ...samplePlan, version: 1 });
});

test("planner rejects stale updates, invalid dates and mixed or oversized comparisons", async t => {
  customer(t);
  t.mock.method(Collection.prototype, "updateOne", async () => ({ modifiedCount: 0 }));
  const patch = edits => fetch(url + "/planner", { method: "PATCH", headers,
    body: JSON.stringify({ ...samplePlan, ...edits }) });
  assert.equal((await patch({ version: 1 })).status, 409);
  assert.equal((await patch({ tasks: [{ ...samplePlan.tasks[0], day: "2027-02-29" }] })).status, 400);
  assert.equal((await patch({ compare: ["example-1", new ObjectId().toString()] })).status, 400);
  assert.equal((await patch({ compare: [1,2,3,4].map(i => "example-" + i) })).status, 400);
  assert.equal((await fetch(url + "/planner")).status, 401);
});

test("contact requests are validated, stored as open, and acknowledged with a reference", async t => {
  let stored;
  const reference = new ObjectId();
  t.mock.method(Collection.prototype, "countDocuments", async () => 0);
  t.mock.method(Collection.prototype, "insertOne", async item => {
    stored = item;
    return { insertedId: reference };
  });
  const post = body => fetch(url + "/contact", { method: "POST", headers, body: JSON.stringify(body) });
  const fields = { name: "Demo", email, topic: "Account", message: "Profile question", resolved: true };
  assert.equal((await post({ ...fields, message: " " })).status, 400);
  assert.equal((await post({ ...fields, email: "bad" })).status, 400);
  assert.equal((await post({ ...fields, website: "spam" })).status, 400);
  const response = await post(fields);
  assert.equal(response.status, 201);
  assert.equal((await response.json()).reference, String(reference));
  assert.equal(stored.resolved, false);
  assert.equal(stored.message, fields.message);
});

test("contact volume is capped and customers cannot open the inbox", async t => {
  customer(t);
  t.mock.method(Collection.prototype, "countDocuments", async () => 3);
  const response = await fetch(url + "/contact", { method: "POST", headers,
    body: JSON.stringify({ email, name: "Demo", topic: "Other", message: "Support" }) });
  assert.equal(response.status, 429);
  assert.equal((await fetch(url + "/contact")).status, 401);
  assert.equal((await fetch(url + "/contact", { headers })).status, 403);
  assert.equal((await fetch(url + "/contact/" + new ObjectId(), { method: "PATCH", headers, body: "{}" })).status, 403);
});

test("admins can resolve messages using a boolean state", async t => {
  t.mock.method(getAuth(), "verifyIdToken", async () => ({ email, uid: "a" }));
  t.mock.method(Collection.prototype, "findOne", async () => ({ uid: "a", role: "admin" }));
  t.mock.method(Collection.prototype, "updateOne", async (query, update) => {
    assert.equal(update.$set.resolved, true);
    return { matchedCount: 1 };
  });
  const patch = resolved => fetch(url + "/contact/" + new ObjectId(), {
    method: "PATCH", headers, body: JSON.stringify({ resolved }),
  });
  assert.equal((await patch("yes")).status, 400);
  assert.equal((await patch(true)).status, 200);
});

test("unlinked listings cannot receive appointments or show available slots", async t => {
  t.mock.method(getAuth(), "verifyIdToken", async () => ({ email, uid: "customer" }));
  t.mock.method(Collection.prototype, "findOne", async function (query) {
    if (this.collectionName === "users") return query.email === email ? { uid: "customer", role: "user" } : null;
    return { provider: { email: "missing@example.com" }, price: 30 };
  });
  const path = url + "/bookings/availability/" + appointment.serviceId + "?day=" + appointment.bookingDate;
  assert.equal((await fetch(path, { headers })).status, 409);
  assert.equal((await fetch(url + "/bookings", { headers, method: "POST", body: JSON.stringify(appointment) })).status, 409);
});

test("legacy bookings missing a provider can be cancelled but cannot be rescheduled", async t => {
  const { visit, patch } = fixture(t);
  delete visit.providerEmail;
  assert.equal(await patch("reschedule", false, appointment), 409);
  assert.equal(await patch("cancel"), 200);
});

test("bookable-only catalog restricts results and pagination to eligible providers", async t => {
  const providers = ["pro@example.com"];
  t.mock.method(Collection.prototype, "find", filter => {
    assert.deepEqual(filter.role.$in, ["provider", "admin"]);
    return { map: fn => ({ toArray: async () => providers.map(email => fn({ email })) }) };
  });
  let query;
  t.mock.method(Collection.prototype, "aggregate", pipeline => {
    query = pipeline[0].$match;
    return { toArray: async () => [] };
  });
  t.mock.method(Collection.prototype, "countDocuments", async filter => {
    assert.deepEqual(filter, query);
    return 0;
  });
  const response = await fetch(url + "/services?available=true&category=Cleaning");
  assert.equal(response.status, 200);
  assert.deepEqual(query["provider.email"].$in, providers);
  assert.ok(query.category.test("Cleaning"));
});
