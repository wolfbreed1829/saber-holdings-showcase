export const reviewStages = ['new', 'review', 'discovery', 'partnership', 'closed'];

function validDay(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const instant = new Date(value + 'T00:00:00Z');
  return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 10) === value;
}

export function createApplicantTracking(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS applicant_tracking (
      requestId TEXT PRIMARY KEY NOT NULL REFERENCES requests(id),
      stage TEXT NOT NULL CHECK (stage IN ('new','review','discovery','partnership','closed')),
      followUp TEXT,
      note TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0)
    )
  `);
  const applicant = db.prepare('SELECT 1 FROM requests WHERE id = ?');
  const record = db.prepare('SELECT stage, followUp, note, version FROM applicant_tracking WHERE requestId = ?');
  const save = db.prepare(`
    INSERT INTO applicant_tracking (requestId, stage, followUp, note, version) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(requestId) DO UPDATE SET stage=excluded.stage, followUp=excluded.followUp,
      note=excluded.note, version=excluded.version
  `);

  async function handle(req, res, path, { adminOrigin, readJson, json, HttpError }) {
    if (req.method !== 'PATCH' || !path.startsWith('/api/admin/applicants/')) return false;
    if (req.headers.origin !== adminOrigin) throw new HttpError(403, 'Update applicants from the staff portal.');
    const id = path.slice('/api/admin/applicants/'.length);
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new HttpError(404, 'Applicant not found.');

    const { stage, followUp, note, version } = await readJson(req);
    if (!reviewStages.includes(stage) || !validDay(followUp) || !Number.isSafeInteger(version) || version < 0 ||
        typeof note !== 'string' || note.length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(note)) {
      throw new HttpError(422, 'Check the review stage, follow-up date, and staff note.');
    }
    const normalizedNote = note.trim();
    let tracking;
    let conflict = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!applicant.get(id)) throw new HttpError(404, 'Applicant not found.');
      tracking = record.get(id) ?? { stage: 'new', followUp: null, note: '', version: 0 };
      const unchanged = tracking.stage === stage && tracking.followUp === followUp && tracking.note === normalizedNote;
      // An exact retry after a lost response returns the saved version. A stale editor
      // changing any field must reload before replacing someone else's update.
      conflict = !unchanged && version !== tracking.version;
      if (!unchanged && !conflict) {
        tracking = { stage, followUp, note: normalizedNote, version: version + 1 };
        save.run(id, stage, followUp, normalizedNote, tracking.version);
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
  return { handle };
}
