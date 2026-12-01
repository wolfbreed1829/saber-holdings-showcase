import { alaskaDate } from '../dist/discovery-schedule.mjs';

const day = 86_400_000;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const states = ['draft', 'awaiting', 'proposed', 'signed', 'declined'];
const defaults = {
  companyName: '', scope: '', decision: '', status: 'draft', equity: null, effortWeeks: null,
  deliveryStart: null, deliveryEnd: null, proposalDate: null, signedDate: null, version: 0
};
const staffingDefaults = { asOf: null, weeklyWeeks: null, version: 0 };
const proposalFields = Object.keys(defaults).join(', ');
const numeric = (v, max) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
const nullableNumber = (v, max) => v === null || numeric(v, max);
const validVersion = v => Number.isSafeInteger(v) && v >= 0;
const validText = (v, max) => typeof v === 'string' && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(v);
function validDate(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(value)) return false;
  const stamp = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value;
}
function horizon(now) {
  const from = alaskaDate(now);
  const through = new Date(Date.parse(from) + 89 * day).toISOString().slice(0, 10);
  return { from, through };
}
function windowEffort({ deliveryStart, deliveryEnd, effortWeeks }, { from, through }) {
  if (effortWeeks === 0) return 0;
  if (!deliveryStart || !deliveryEnd) return null;
  if (deliveryEnd < from || deliveryStart > through) return 0;
  if (effortWeeks === null) return null;
  const overlap = Math.min(Date.parse(deliveryEnd), Date.parse(through)) - Math.max(Date.parse(deliveryStart), Date.parse(from)) + day;
  return effortWeeks * overlap / (Date.parse(deliveryEnd) - Date.parse(deliveryStart) + day);
}

export function createExecutivePlanning(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS executive_proposals (
      requestId TEXT PRIMARY KEY NOT NULL REFERENCES requests(id), companyName TEXT NOT NULL, scope TEXT NOT NULL,
      decision TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('draft','awaiting','proposed','signed','declined')),
      equity REAL, effortWeeks REAL, deliveryStart TEXT, deliveryEnd TEXT, proposalDate TEXT, signedDate TEXT,
      version INTEGER NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proposals_status ON executive_proposals(status, updatedAt);
    CREATE TABLE IF NOT EXISTS executive_staffing (
      id INTEGER PRIMARY KEY CHECK(id=1), asOf TEXT NOT NULL, weeklyWeeks REAL NOT NULL, version INTEGER NOT NULL
    );
  `);
  const applicant = db.prepare('SELECT id, name, createdAt FROM requests WHERE id=?');
  const getProposal = db.prepare('SELECT ' + proposalFields + ' FROM executive_proposals WHERE requestId=?');
  const saveProposal = db.prepare(`
    INSERT INTO executive_proposals (requestId, companyName, scope, decision, status, equity, effortWeeks,
      deliveryStart, deliveryEnd, proposalDate, signedDate, version, updatedAt)
    VALUES (:id,:companyName,:scope,:decision,:status,:equity,:effortWeeks,:deliveryStart,:deliveryEnd,:proposalDate,:signedDate,:version,:updatedAt)
    ON CONFLICT(requestId) DO UPDATE SET companyName=excluded.companyName, scope=excluded.scope, decision=excluded.decision,
      status=excluded.status, equity=excluded.equity, effortWeeks=excluded.effortWeeks, deliveryStart=excluded.deliveryStart,
      deliveryEnd=excluded.deliveryEnd, proposalDate=excluded.proposalDate, signedDate=excluded.signedDate,
      version=excluded.version, updatedAt=excluded.updatedAt`);
  const staffing = db.prepare('SELECT asOf, weeklyWeeks, version FROM executive_staffing WHERE id=1');
  const saveStaffing = db.prepare(`INSERT INTO executive_staffing (id,asOf,weeklyWeeks,version) VALUES (1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET asOf=excluded.asOf,weeklyWeeks=excluded.weeklyWeeks,version=excluded.version`);
  const forecasts = db.prepare(`SELECT status, effortWeeks, deliveryStart, deliveryEnd FROM executive_proposals
    WHERE status IN ('awaiting','proposed','signed')`);
  const listFields = `SELECT r.id, r.name, p.companyName, p.scope, p.decision, p.status, p.equity, p.effortWeeks, p.deliveryStart, p.deliveryEnd
    FROM executive_proposals p JOIN requests r ON r.id=p.requestId`;
  const waiting = db.prepare(listFields + " WHERE p.status='awaiting' ORDER BY p.updatedAt, r.id LIMIT 4");
  const list = db.prepare(listFields + ' WHERE (? IS NULL OR p.status=?) ORDER BY p.updatedAt DESC, r.id LIMIT 25 OFFSET ?');
  const count = db.prepare('SELECT count(*) AS total FROM executive_proposals WHERE (? IS NULL OR status=?)');

  function summary(timestamp) {
    const range = horizon(timestamp);
    const { asOf, weeklyWeeks } = staffing.get() ?? staffingDefaults;
    const availableWeeks = weeklyWeeks === null ? null : weeklyWeeks * 90 / 7;
    let committedWeeks = 0, proposedWeeks = 0, unestimatedCommitted = 0, unestimatedProposed = 0, awaitingCount = 0;
    for (const deal of forecasts.iterate()) {
      const weeks = windowEffort(deal, range);
      if (deal.status === 'awaiting') awaitingCount++;
      if (deal.status === 'signed') {
        if (weeks === null) unestimatedCommitted++;
        else committedWeeks += weeks;
      } else if (weeks === null) unestimatedProposed++;
      else proposedWeeks += weeks;
    }
    const decisions = waiting.all().map(row => ({ ...row, windowWeeks: windowEffort(row, range) }));
    return { awaitingCount, decisions, capacity: { ...range, asOf, weeklyWeeks, availableWeeks, committedWeeks, proposedWeeks,
      remainingWeeks: availableWeeks === null || unestimatedCommitted ? null : availableWeeks - committedWeeks,
      unestimatedCommitted, unestimatedProposed } };
  }

  function writeTransaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function validateProposal(input, founder, today, HttpError) {
    if (!validVersion(input.version) || !states.includes(input.status) ||
      !validText(input.companyName, 140) || !validText(input.scope, 600) || !validText(input.decision, 240) ||
      !nullableNumber(input.equity, 100) || !nullableNumber(input.effortWeeks, 100000)) {
      throw new HttpError(422, 'Check the opportunity fields and estimates.');
    }
    const p = Object.fromEntries(Object.keys(defaults).map(k => [k, input[k]]));
    for (const key of ['companyName','scope','decision']) p[key] = p[key].trim();
    for (const key of ['proposalDate','signedDate','deliveryStart','deliveryEnd']) {
      if (p[key] !== null && !validDate(p[key])) throw new HttpError(422, 'Enter valid calendar dates.');
    }
    if (Boolean(p.deliveryStart) !== Boolean(p.deliveryEnd) || p.deliveryEnd < p.deliveryStart)
      throw new HttpError(422, 'Enter both delivery dates with the end on or after the start.');
    if (p.status === 'awaiting' && !p.decision) throw new HttpError(422, 'Describe the decision leadership needs to make.');
    if (p.status === 'proposed' && !p.proposalDate) throw new HttpError(422, 'Enter the date the proposal was sent.');
    if ((p.status === 'signed') !== Boolean(p.signedDate)) throw new HttpError(422, 'A signed opportunity needs its signing date. Check both fields.');
    if (p.signedDate && p.proposalDate && p.signedDate < p.proposalDate) throw new HttpError(422, 'Signing must be on or after the proposal date.');
    const times = db.prepare('SELECT firstResponseAt,discoveryAt FROM applicant_milestones WHERE requestId=?').get(founder.id);
    const earliest = alaskaDate(Math.max(...[founder.createdAt,times?.discoveryAt,times?.firstResponseAt].filter(Boolean).map(t => Date.parse(t))));
    for (const date of [p.proposalDate,p.signedDate]) {
      if (date && (date > today || date < earliest)) throw new HttpError(422, 'A proposal or signature must follow the application and any recorded response or discovery. Future dates are unavailable.');
    }
    return p;
  }
  async function handle(req, res, path, { adminOrigin, readJson, json, HttpError, timestamp }) {
    const base = '/api/admin/planning';
    if (path !== base && !path.startsWith(base + '/')) return false;
    const today = alaskaDate(timestamp);
    const key = path.slice(base.length + 1);
    if (req.method === 'GET' && path === base) {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const status = params.get('status') || null;
      const offset = Number(params.get('offset') || 0);
      if ((status && !states.includes(status)) || !Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, 'Invalid opportunity filter.');
      const result = summary(timestamp);
      json(res, 200, { ...result, staffing: staffing.get() ?? staffingDefaults,
        rows: list.all(status,status,offset), total: count.get(status,status).total, offset, limit: 25 });
      return true;
    }
    if (req.method === 'PATCH' && req.headers.origin !== adminOrigin) throw new HttpError(403, 'Update opportunities from the staff portal.');
    if (key === 'capacity' && req.method === 'PATCH') {
      const { asOf, weeklyWeeks, version } = await readJson(req);
      if (!validDate(asOf) || asOf > today || !numeric(weeklyWeeks, 10000) || !validVersion(version))
        throw new HttpError(422, 'Enter weekly team availability and an effective date on or before today.');
      const result = writeTransaction(() => {
        const prior = staffing.get() ?? staffingDefaults;
        if (asOf !== prior.asOf || weeklyWeeks !== prior.weeklyWeeks) {
          if (version !== prior.version) throw new HttpError(409, 'Team capacity changed. Reload to see the saved staffing estimate.');
          saveStaffing.run(asOf,weeklyWeeks,version + 1);
        }
        return staffing.get();
      });
      json(res, 200, { staffing: result });
      return true;
    }
    if (!uuid.test(key) || !['GET','PATCH'].includes(req.method)) throw new HttpError(404, 'Opportunity not found.');
    const id = key.toLowerCase();
    const founder = applicant.get(id);
    if (!founder) throw new HttpError(404, 'Applicant not found.');
    if (req.method === 'PATCH') {
      const input = await readJson(req);
      writeTransaction(() => {
        const next = validateProposal(input, founder, today, HttpError);
        const before = getProposal.get(id) ?? defaults;
        if (Object.keys(defaults).every(k => k === 'version' || before[k] === next[k])) return;
        if (before.version !== next.version) throw new HttpError(409, 'This opportunity changed. Reload to see the saved details.');
        saveProposal.run({ ...next, id, updatedAt: new Date(timestamp).toISOString(), version: next.version + 1 });
      });
    }
    const proposal = getProposal.get(id) ?? defaults;
    const { capacity } = summary(timestamp);
    json(res, 200, { applicant: founder, proposal, capacity, windowWeeks: windowEffort(proposal, capacity) });
    return true;
  }
  return { handle, summary };
}
