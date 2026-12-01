import { reviewStages } from './applicant-tracking.mjs';

const hour = 3_600_000;
const day = 24 * hour;
const alaskaOffset = 9 * hour;
const iso = time => new Date(time).toISOString();
const daysPerWindow = { today: 1, week: 7, month: 30, year: 365 };

export function intakeWindow(key, now) {
  if (!Object.hasOwn(daysPerWindow, key)) return null;
  const days = daysPerWindow[key];
  const midnight = Math.floor((now - alaskaOffset) / day) * day + alaskaOffset;
  const start = midnight - (days - 1) * day;
  return { start, end: now, previousStart: start - days * day, previousEnd: now - days * day };
}

function bucketKey(time, unit) {
  const local = time - alaskaOffset;
  if (unit === 'month') return iso(local).slice(0, 7);
  return Math.floor(local / (unit === 'day' ? day : hour));
}

function nextBoundary(time, unit) {
  if (unit === 'hour') return time + hour;
  if (unit === 'day') return time + day;
  const local = new Date(time - alaskaOffset);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) + alaskaOffset;
}

function period(start, now, unit) {
  const series = [];
  const buckets = new Map();
  for (let cursor = start; cursor <= now;) {
    const next = nextBoundary(cursor, unit);
    const bucket = { start: iso(cursor), end: iso(Math.min(next, now)), total: 0 };
    buckets.set(bucketKey(cursor, unit), bucket);
    series.push(bucket);
    cursor = next;
  }
  const stageCounts = Object.fromEntries(reviewStages.map(stage => [stage, 0]));
  const result = { start: iso(start), end: iso(now), total: 0, status: { requested: 0, confirmed: 0, cancelled: 0 }, stageCounts, series };
  function add(time, status, stage, count) {
    if (time < start) return;
    result.total += count;
    result.status[status] += count;
    result.stageCounts[stage] += count;
    buckets.get(bucketKey(time, unit)).total += count;
  }
  return { result, add };
}

export function createAnalytics(db) {
  // UTC hour boundaries coincide with the fixed AKST hour boundaries. Aggregate
  // in SQLite so no personal details or individual applications leave the query.
  const counts = db.prepare(`
    SELECT substr(r.createdAt, 1, 13) AS receivedHour, r.status, COALESCE(t.stage, 'new') AS reviewStage, count(*) AS amount
    FROM requests r LEFT JOIN applicant_tracking t ON t.requestId = r.id
    WHERE r.createdAt >= ? AND r.createdAt <= ? GROUP BY receivedHour, r.status, reviewStage
    UNION ALL SELECT NULL, NULL, NULL, count(*) FROM requests WHERE createdAt < ?
  `);
  const compare = db.prepare('SELECT count(*) AS total FROM requests WHERE createdAt >= ? AND createdAt <= ?');
  return function overview(now) {
    const periods = Object.create(null);
    for (const [key, unit] of Object.entries({ today: 'hour', week: 'day', month: 'day', year: 'month' })) {
      const window = intakeWindow(key, now);
      const range = period(window.start, now, unit);
      const start = iso(window.previousStart), end = iso(window.previousEnd);
      range.result.previous = { start, end, total: compare.get(start, end).total };
      periods[key] = range;
    }
    const yearStart = periods.year.result.start;
    const all = Object.values(periods);
    let allTimeTotal = 0;
    for (const { receivedHour, status, reviewStage, amount } of counts.all(yearStart, iso(now), yearStart)) {
      allTimeTotal += amount;
      if (receivedHour === null) continue;
      const time = Date.parse(receivedHour + ':00:00.000Z');
      for (const range of all) range.add(time, status, reviewStage, amount);
    }
    return {
      now: iso(now), timezone: 'UTC−09:00', allTimeTotal,
      periods: Object.fromEntries(Object.entries(periods).map(([name, range]) => [name, range.result]))
    };
  };
}
