import { alaskaDate } from '../dist/discovery-schedule.mjs';

export const reviewStages = ['new', 'review', 'discovery', 'partnership', 'closed'];
const emptyStaff = { currentId: null, members: [] };
const queueRules = {
  overdue: "COALESCE(t.stage, 'new') <> 'closed' AND t.followUp < :today",
  awaiting: "COALESCE(t.stage, 'new') <> 'closed' AND r.status = 'requested' AND r.start >= :now",
  today: "COALESCE(t.stage, 'new') <> 'closed' AND r.status = 'confirmed' AND r.start >= :dayStart AND r.start < :dayEnd"
};

function boundaries(timestamp) {
  const today = alaskaDate(timestamp);
  const start = Date.parse(today + 'T09:00:00Z');
  return { today, now: new Date(timestamp).toISOString(), dayStart: new Date(start).toISOString(),
    dayEnd: new Date(start + 86_400_000).toISOString() };
}

function validDay(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const instant = new Date(value + 'T00:00:00Z');
  return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 10) === value;
}

export function createApplicantTracking(db, { HttpError }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS applicant_tracking (
        requestId TEXT PRIMARY KEY NOT NULL REFERENCES requests(id),
        stage TEXT NOT NULL CHECK (stage IN ('new','review','discovery','partnership','closed')),
        followUp TEXT,
        note TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version > 0),
        ownerId TEXT, nextAction TEXT NOT NULL DEFAULT ''
      )
    `);
    const columns = new Set(db.prepare('PRAGMA table_info(applicant_tracking)').all().map(column => column.name));
    if (!columns.has('ownerId')) db.exec('ALTER TABLE applicant_tracking ADD COLUMN ownerId TEXT');
    if (!columns.has('nextAction')) db.exec("ALTER TABLE applicant_tracking ADD COLUMN nextAction TEXT NOT NULL DEFAULT ''");
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const applicant = db.prepare('SELECT 1 FROM requests WHERE id = ?');
  const record = db.prepare('SELECT stage, followUp, note, version, ownerId, nextAction FROM applicant_tracking WHERE requestId = ?');
  const save = db.prepare(`
    INSERT INTO applicant_tracking (requestId, stage, followUp, note, version, ownerId, nextAction) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(requestId) DO UPDATE SET stage=excluded.stage, followUp=excluded.followUp,
      note=excluded.note, version=excluded.version, ownerId=excluded.ownerId, nextAction=excluded.nextAction
  `);

  async function handle(req, res, path, { adminOrigin, readJson, json, staff = emptyStaff }) {
    if (req.method !== 'PATCH' || !path.startsWith('/api/admin/applicants/')) return false;
    if (req.headers.origin !== adminOrigin) throw new HttpError(403, 'Update applicants from the staff portal.');
    const id = path.slice('/api/admin/applicants/'.length);
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new HttpError(404, 'Applicant not found.');

    const { stage, followUp, note, version, ownerId, nextAction } = await readJson(req);
    if (!reviewStages.includes(stage) || !validDay(followUp) || !Number.isSafeInteger(version) || version < 0 ||
        typeof note !== 'string' || note.length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(note)) {
      throw new HttpError(422, 'Check the review stage, follow-up date, and staff note.');
    }
    const normalizedNote = note.trim();
    if (nextAction !== undefined && (typeof nextAction !== 'string' || nextAction.length > 240 || /[\u0000-\u001f\u007f]/u.test(nextAction))) {
      throw new HttpError(422, 'Enter a next action of up to 240 characters.');
    }
    let tracking;
    let conflict = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!applicant.get(id)) throw new HttpError(404, 'Applicant not found.');
      tracking = record.get(id) ?? { stage: 'new', followUp: null, note: '', ownerId: null, nextAction: '', version: 0 };
      // Older clients leave newly added fields untouched. Former owners can be retained or cleared.
      const owner = ownerId === undefined ? tracking.ownerId : ownerId;
      if (owner !== null && owner !== tracking.ownerId && !staff.members.some(member => member.id === owner)) {
        throw new HttpError(422, 'Select an approved administrator as the applicant lead.');
      }
      const action = nextAction === undefined ? tracking.nextAction : nextAction.trim();
      const unchanged = tracking.stage === stage && tracking.followUp === followUp && tracking.note === normalizedNote &&
        tracking.ownerId === owner && tracking.nextAction === action;
      // An exact retry after a lost response returns the saved version. A stale editor
      // changing any field must reload before replacing someone else's update.
      conflict = !unchanged && version !== tracking.version;
      if (!unchanged && !conflict) {
        tracking = { stage, followUp, note: normalizedNote, ownerId: owner, nextAction: action, version: version + 1 };
        save.run(id, stage, followUp, normalizedNote, tracking.version, owner, action);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (conflict) json(res, 409, { error: 'This applicant was updated. Compare the saved details before applying changes.', tracking });
    else json(res, 200, { tracking });
    return true;
  }
  const fold = value => (value ?? '').normalize('NFKC').toLowerCase();
  db.function('contact_fold', { deterministic: true }, fold);
  const joined = ' FROM requests r LEFT JOIN applicant_tracking t ON t.requestId = r.id ';
  const countQueues = db.prepare(`SELECT
    COUNT(*) FILTER (WHERE ${queueRules.overdue}) AS overdue,
    COUNT(*) FILTER (WHERE ${queueRules.awaiting}) AS awaiting,
    COUNT(*) FILTER (WHERE ${queueRules.today}) AS today ` + joined);
  const matching = joined + `WHERE (:status = 'all' OR r.status = :status)
    AND (:stage = 'all' OR COALESCE(t.stage, 'new') = :stage)
    AND (:followUp = 'all' OR (t.followUp <= :today AND t.stage <> 'closed'))
    AND (:owner = 'all' OR (:owner = 'mine' AND t.ownerId = :currentId) OR (:owner = 'unassigned' AND t.ownerId IS NULL))
    AND (:queue = 'all' OR (:queue = 'overdue' AND ${queueRules.overdue}) OR (:queue = 'awaiting' AND ${queueRules.awaiting})
      OR (:queue = 'today' AND ${queueRules.today}))
    AND (:q = '' OR instr(contact_fold(r.name), :q) > 0
      OR instr(contact_fold(r.email), :q) > 0 OR instr(contact_fold(r.phone), :q) > 0)`;
  const count = db.prepare('SELECT count(*) AS total ' + matching);
  const list = db.prepare(`SELECT r.id, r.name, r.email, r.phone, r.description, r.start, r.status, r.createdAt,
    COALESCE(t.stage, 'new') AS stage, t.followUp, COALESCE(t.note, '') AS note, COALESCE(t.version, 0) AS version,
    t.ownerId, COALESCE(t.nextAction, '') AS nextAction ` + matching + `
    ORDER BY CASE WHEN :queue = 'overdue' THEN t.followUp WHEN :queue IN ('awaiting','today') THEN r.start END,
      r.createdAt DESC, r.id DESC LIMIT :limit OFFSET :offset`);

  function directory(params, timestamp, staff = emptyStaff) {
    function choice(name, options) {
      const value = params.get(name) || 'all';
      if (value !== 'all' && !options.includes(value)) throw new HttpError(400, 'Invalid ' + name + ' filter.');
      return value;
    }
    function pageNumber(name, fallback, min, max) {
      const raw = params.get(name);
      if (raw === null) return fallback;
      const value = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new HttpError(400, 'Invalid ' + name + '.');
      return value;
    }
    const text = (params.get('q') ?? '').trim();
    if (text.length > 254) throw new HttpError(400, 'Search is limited to 254 characters.');
    const filters = { ...boundaries(timestamp), q: fold(text), status: choice('status', ['requested', 'confirmed', 'cancelled']),
      stage: choice('stage', reviewStages), followUp: choice('followUp', ['due']), queue: choice('queue', Object.keys(queueRules)),
      owner: choice('owner', ['mine', 'unassigned']), currentId: staff.currentId };
    const limit = pageNumber('limit', 25, 1, 100);
    const offset = pageNumber('offset', 0, 0, Number.MAX_SAFE_INTEGER);
    // Read the count and page from the same snapshot.
    let total, rows;
    db.exec('BEGIN');
    try {
      total = count.get(filters).total;
      rows = list.all({ ...filters, limit, offset });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const applicants = rows.map(({ stage, followUp, note, version, ownerId, nextAction, ...row }) =>
      ({ ...row, tracking: { stage, followUp, note, version, ownerId, nextAction } }));
    return { now: filters.now, applicants, total, limit, offset, staff };
  }
  return { handle, directory, attention: timestamp => countQueues.get(boundaries(timestamp)) };
}
