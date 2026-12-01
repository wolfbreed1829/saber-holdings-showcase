import { alaskaDate } from '../dist/discovery-schedule.mjs';
import { reviewStages } from './applicant-tracking.mjs';
import { intakeWindow } from './analytics.mjs';

const hour = 3_600_000;
const day = 24 * hour;
const iso = time => new Date(time).toISOString();
const applicantPath = /^\/api\/admin\/milestones\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;

function summarizeDuration(values, unit) {
  values.sort((a, b) => a - b);
  const size = values.length;
  const mid = Math.floor(size / 2);
  const median = size === 0 ? null : (values[Math.floor((size - 1) / 2)] + values[mid]) / 2;
  return { median, samples: size, unit };
}

function canonicalInstant(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && iso(time) === value;
}

export function createMilestones(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS applicant_milestones (
    requestId TEXT PRIMARY KEY NOT NULL REFERENCES requests(id),
    firstResponseAt TEXT, discoveryAt TEXT, version INTEGER NOT NULL CHECK (version > 0)
  )`);
  const save = db.prepare(`INSERT INTO applicant_milestones (requestId,firstResponseAt,discoveryAt,version)
    VALUES (?,?,?,?) ON CONFLICT(requestId) DO UPDATE SET firstResponseAt=excluded.firstResponseAt,
    discoveryAt=excluded.discoveryAt,version=excluded.version`);
  const joins = `FROM requests r LEFT JOIN applicant_milestones m ON m.requestId = r.id
    LEFT JOIN executive_proposals p ON p.requestId = r.id`;
  const dates = 'r.createdAt,m.firstResponseAt,m.discoveryAt,p.proposalDate,p.signedDate';
  function record(id, HttpError) {
    const data = db.prepare(`SELECT r.id,r.name,${dates},COALESCE(m.version,0) AS version ${joins} WHERE r.id = ?`).get(id);
    if (!data) throw new HttpError(404, 'Applicant not found.');
    return data;
  }
  function report(key, timestamp, HttpError) {
    const window = intakeWindow(key, timestamp);
    if (!window) throw new HttpError(400, 'Choose a supported signup period.');
    const start = iso(window.start), end = iso(window.end);
    const rows = db.prepare(`SELECT ${dates},COALESCE(t.stage,'new') AS stage ${joins}
      LEFT JOIN applicant_tracking t ON t.requestId = r.id WHERE r.createdAt >= ? AND r.createdAt <= ?`);
    const counts = { signups: 0, firstResponse: 0, discovery: 0, proposal: 0, signed: 0 };
    const stages = Object.fromEntries(reviewStages.map(stage => [stage, 0]));
    const response = [], discovery = [], proposal = [], signing = [];
    let applicantsWithHistory = 0;
    for (const row of rows.iterate(start, end)) {
      counts.signups++;
      stages[row.stage]++;
      if (row.firstResponseAt || row.discoveryAt || row.proposalDate || row.signedDate) applicantsWithHistory++;
      if (row.firstResponseAt) {
        counts.firstResponse++;
        response.push((Date.parse(row.firstResponseAt) - Date.parse(row.createdAt)) / hour);
      }
      if (row.discoveryAt) {
        counts.discovery++;
        if (row.firstResponseAt) discovery.push((Date.parse(row.discoveryAt) - Date.parse(row.firstResponseAt)) / hour);
      }
      if (row.proposalDate) {
        counts.proposal++;
        if (row.discoveryAt) proposal.push((Date.parse(row.proposalDate) - Date.parse(alaskaDate(Date.parse(row.discoveryAt)))) / day);
      }
      if (row.signedDate) {
        counts.signed++;
        if (row.proposalDate) signing.push((Date.parse(row.signedDate) - Date.parse(row.proposalDate)) / day);
      }
    }
    return { key, start, end, counts, stages, applicantsWithHistory, timings: {
      response: summarizeDuration(response, 'hours'), discovery: summarizeDuration(discovery, 'hours'),
      proposal: summarizeDuration(proposal, 'days'), signing: summarizeDuration(signing, 'days')
    } };
  }
  async function handle(req, res, path, { adminOrigin, readJson, json, HttpError, timestamp, searchParams }) {
    if (req.method === 'GET' && path === '/api/admin/conversion') {
      json(res, 200, report(searchParams.get('period') ?? 'month', timestamp, HttpError));
      return true;
    }
    const match = applicantPath.exec(path);
    if (!match || !['GET', 'PATCH'].includes(req.method)) return false;
    const id = match[1].toLowerCase();
    const now = iso(timestamp);
    if (req.method === 'GET') {
      json(res, 200, { applicant: record(id, HttpError), now });
      return true;
    }
    if (req.headers.origin !== adminOrigin) throw new HttpError(403, 'Update milestones from the staff portal.');
    const { firstResponseAt, discoveryAt, version } = await readJson(req);
    if (!canonicalInstant(firstResponseAt) || !canonicalInstant(discoveryAt) || !Number.isSafeInteger(version) || version < 0) {
      throw new HttpError(422, 'Check the milestone dates and reload the applicant if needed.');
    }
    let applicant;
    db.exec('BEGIN IMMEDIATE');
    try {
      applicant = record(id, HttpError);
      if (firstResponseAt !== applicant.firstResponseAt || discoveryAt !== applicant.discoveryAt) {
        if (version !== applicant.version) throw new HttpError(409, 'Another administrator updated this record. Reload the saved dates before editing.');
        if ([firstResponseAt, discoveryAt].some(time => time && (time < applicant.createdAt || time > now))) {
          throw new HttpError(422, 'Use a time between signup and the present.');
        }
        if (firstResponseAt && discoveryAt && firstResponseAt > discoveryAt) {
          throw new HttpError(422, 'The first response must be on or before the completed discovery call.');
        }
        const partnershipDates = [applicant.proposalDate, applicant.signedDate].filter(Boolean);
        if ([firstResponseAt, discoveryAt].some(time => time && partnershipDates.some(date => alaskaDate(Date.parse(time)) > date))) {
          throw new HttpError(422, 'Check the recorded proposal and signing dates before moving these milestones later.');
        }
        save.run(id, firstResponseAt, discoveryAt, version + 1);
        applicant = { ...applicant, firstResponseAt, discoveryAt, version: version + 1 };
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    json(res, 200, { applicant, now });
    return true;
  }
  return { handle, report };
}
