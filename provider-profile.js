const jpeg = require("jpeg-js");
const { randomUUID } = require("node:crypto");

const teamPattern = /^(?:bd-team-\d{2}|team-[a-f0-9]{24})$/;
const starts = ["09:00", "11:00", "13:00", "15:00", "17:00"];
const defaults = Array.from({ length: 7 }, () => ["09:00", "18:00"]);
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function validHours(hours) {
  return Array.isArray(hours) && hours.length === 7 && hours.every(pair => pair === null ||
    (Array.isArray(pair) && pair.length === 2 && pair.every(t => typeof t === "string" && timePattern.test(t)) &&
      starts.some(t => t >= pair[0] && t < pair[1])));
}

function working(day, time, hours = defaults) {
  const pair = hours[new Date(day).getUTCDay()];
  return Boolean(pair && time >= pair[0] && time < pair[1]);
}

function cleanPhoto(value) {
  if (typeof value !== "string" || value.length > 260000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(value)) return null;
  try {
    const image = jpeg.decode(Buffer.from(value.split(",")[1], "base64"), {
      maxResolutionInMP: 0.3, maxMemoryUsageInMB: 24, tolerantDecoding: false,
    });
    if (image.width !== image.height || image.width < 64 || image.width > 512) return null;
    return jpeg.encode({ width: image.width, height: image.height, data: image.data }, 85).data.toString("base64");
  } catch { return null; }
}

function settings(account) {
  const { teamId, bio = "", serviceAreas = [], hours = defaults, photoVersion, version = 0 } = account;
  return { teamId, bio, serviceAreas, hours, photoVersion, version };
}

function register(app, provider, users, services) {
  app.get("/provider-profile", provider, async (req, res) => {
    const email = req.identity.email;
    const account = await users.findOne({ email }, { projection: { portrait: 0 } });
    if (!account) return res.sendStatus(404);
    const result = settings(account);
    if (!result.serviceAreas.length) {
      const rows = await services.find({ "provider.email": email, archivedAt: { $exists: false } },
        { projection: { serviceArea: 1 } }).toArray();
      result.suggestedAreas = [...new Set(rows.map(row => row.serviceArea).filter(Boolean))].slice(0, 10);
    }
    res.json(result);
  });

  app.patch("/provider-profile", provider, async (req, res) => {
    const { bio, serviceAreas, hours, photo, version } = req.body || {};
    if (typeof bio !== "string" || bio.length > 600 || !validHours(hours) ||
        !Number.isSafeInteger(version) || version < 0 || !Array.isArray(serviceAreas) || serviceAreas.length > 10 ||
        !serviceAreas.every(area => typeof area === "string" && area.trim() && area.length <= 120)) {
      return res.status(400).json({ message: "Check your bio, service areas and weekly hours." });
    }
    const email = req.identity.email;
    const account = await users.findOne({ email }, { projection: { teamId: 1 } });
    if (!account) return res.sendStatus(404);
    const changes = { bio: bio.trim(), serviceAreas: [...new Set(serviceAreas.map(area => area.trim()))],
      teamId: account.teamId || "team-" + account._id, hours, updatedAt: new Date() };
    const update = { $set: changes, $inc: { version: 1 } };
    if (photo === null) update.$unset = { portrait: "", photoVersion: "" };
    else if (photo !== undefined) {
      changes.portrait = cleanPhoto(photo);
      if (!changes.portrait) return res.status(400).json({ message: "Invalid portrait. Please choose a different photo." });
      changes.photoVersion = randomUUID();
    }
    const saved = await users.findOneAndUpdate({ _id: account._id, email, role: req.role,
      version: version || { $in: [null, 0] } }, update, { returnDocument: "after", projection: { portrait: 0 } });
    if (!saved) return res.status(409).json({ message: "This profile changed. Reload before editing again." });
    res.json(settings(saved));
  });

  app.get("/providers/:teamId/photo/:version", async (req, res) => {
    const { teamId, version } = req.params;
    if (!teamPattern.test(teamId) || version.length !== 36) return res.sendStatus(404);
    const team = await users.findOne({ teamId, photoVersion: version, role: { $in: ["provider", "admin"] } },
      { projection: { portrait: 1 } });
    if (!team?.portrait) return res.sendStatus(404);
    res.set({ "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" })
      .type("image/jpeg").send(Buffer.from(team.portrait, "base64"));
  });
}

module.exports = { register, teamPattern, working, starts, defaults };
