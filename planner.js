const validService = id => typeof id === "string" && /^(?:[a-f0-9]{24}|example-\d{1,4})$/.test(id);
const selection = (list, max) => Array.isArray(list) && list.length <= max &&
  new Set(list).size === list.length && list.every(validService);

function validTask(task) {
  return task && typeof task.id === "string" && /^[a-z0-9-]{1,50}$/i.test(task.id) &&
    typeof task.title === "string" && task.title.trim() && task.title.length <= 100 &&
    typeof task.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(task.day) &&
    Number.isFinite(Date.parse(task.day)) && new Date(task.day).toISOString().startsWith(task.day) &&
    [0, 1, 3, 6, 12].includes(task.interval) &&
    (task.anchor === undefined || (Number.isInteger(task.anchor) && task.anchor >= 1 && task.anchor <= 31));
}

module.exports = function planner(app, signedIn, plans) {
  app.get("/planner", signedIn, async (req, res) => {
    const plan = await plans.findOne({ _id: req.identity.uid }, { projection: { _id: 0 } });
    res.set("Cache-Control", "no-store").json(plan || { version: 0, saved: [], compare: [], tasks: [] });
  });

  app.patch("/planner", signedIn, async (req, res) => {
    const { version, saved, compare, tasks } = req.body || {};
    if (!Number.isSafeInteger(version) || version < 0 || !selection(saved, 30) || !selection(compare, 3) ||
        new Set(compare.map(id => id.startsWith("example-"))).size > 1 ||
        !Array.isArray(tasks) || tasks.length > 100 || !tasks.every(validTask) ||
        new Set(tasks.map(task => task.id)).size !== tasks.length) {
      return res.status(400).json({ message: "Invalid home plan." });
    }
    const next = { version: version + 1, saved, compare,
      tasks: tasks.map(({ id, day, title, interval, anchor }) => ({ id, day, title: title.trim(), interval, anchor: anchor || Number(day.slice(-2)) })) };
    try {
      const result = await plans.updateOne({ _id: req.identity.uid, version }, { $set: next }, { upsert: version === 0 });
      if (result.modifiedCount || result.upsertedCount) return res.json(next);
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    res.status(409).json({ message: "Your plan changed elsewhere. Refresh and try again." });
  });
};
