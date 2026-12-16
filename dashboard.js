// Dashboard dates follow the same business day as appointment scheduling.
const timeZone = "Asia/Dhaka";
function monthKeys(now) {
  const [year, month] = new Intl.DateTimeFormat("sv-SE", { timeZone }).format(now).split("-").map(Number);
  return Array.from({ length: 6 }, (_, i) =>
    new Date(Date.UTC(year, month - 6 + i, 1)).toISOString().slice(0, 7)
  );
}

async function bookingSummary(bookings, filter, now = new Date()) {
  const months = monthKeys(now);
  const [result] = await bookings.aggregate([
    { $match: filter.userEmail ? filter : { ...filter, kind: { $ne: "calendar-block" } } },
    { $project: {
      status: { $ifNull: ["$status", "unknown"] }, serviceName: 1, bookingDate: 1, timeSlot: 1,
      currency: { $ifNull: ["$currency", "USD"] },
      requested: { $convert: { input: { $ifNull: ["$createdAt", "$bookedAt"] }, to: "date", onError: null } },
      value: { $cond: [{ $eq: ["$status", "completed"] },
        { $convert: { input: "$price", to: "double", onError: 0, onNull: 0 } }, 0] },
    } },
    { $facet: {
      statuses: [{ $group: { _id: "$status", count: { $sum: 1 },
        value: { $sum: { $cond: [{ $eq: ["$currency", "USD"] }, "$value", 0] } },
        taka: { $sum: { $cond: [{ $eq: ["$currency", "BDT"] }, "$value", 0] } },
      } }],
      monthly: [
        { $match: { requested: { $gte: new Date(months[0] + "-01T00:00:00+06:00"), $lte: now } } },
        { $group: { _id: { $dateToString: { date: "$requested", format: "%Y-%m", timezone: timeZone } }, count: { $sum: 1 } } },
      ],
      recent: [{ $sort: { requested: -1, _id: -1 } }, { $limit: 5 }, { $unset: ["value", "requested"] }],
    } },
  ]).toArray();
  const { statuses, monthly, recent } = result;
  const counts = Object.fromEntries(statuses.map(row => [row._id, row.count]));
  return {
    bookingCount: statuses.reduce((sum, row) => sum + row.count, 0),
    totalRevenue: statuses.find(row => row._id === "completed")?.value ?? 0,
    totalRevenueBDT: statuses.find(row => row._id === "completed")?.taka ?? 0,
    pendingCount: counts.pending || 0, counts, recent,
    monthly: months.map(month => ({ month, count: monthly.find(row => row._id === month)?.count ?? 0 })),
  };
}

module.exports = { bookingSummary };
