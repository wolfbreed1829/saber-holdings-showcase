import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alaskaDate, isBookableStart, isOpenMonth, monthBounds } from '../dist/discovery-schedule.mjs';
import { validPhone, validDescription } from '../dist/discovery-contact.mjs';
import { createAnalytics } from './analytics.mjs';
import { createApplicantTracking, reviewStages } from './applicant-tracking.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const publicOrigins = new Set([
  'https://holding.sabertechusa.com', 'https://wolfbreed1829.github.io', 'https://saber-holdings.littlecrowsbe.chatgpt.site',
  'http://localhost:5248', 'http://127.0.0.1:5248'
]);
const adminAssets = new Map([
  ['/admin/', ['./admin/index.html', 'text/html; charset=utf-8']],
  ['/admin/applicants/', ['./admin/applicants.html', 'text/html; charset=utf-8']],
  ['/admin/calls/', ['./admin/calls.html', 'text/html; charset=utf-8']],
  ['/admin/dashboard.css', ['./admin/dashboard.css', 'text/css; charset=utf-8']],
  ['/admin/dashboard.mjs', ['./admin/dashboard.mjs', 'text/javascript; charset=utf-8']],
  ['/admin/applicants.mjs', ['./admin/applicants.mjs', 'text/javascript; charset=utf-8']],
  ['/admin/admin.css', ['./admin/admin.css', 'text/css; charset=utf-8']],
  ['/admin/admin.mjs', ['./admin/admin.mjs', 'text/javascript; charset=utf-8']],
  ['/admin/discovery-contact.mjs', ['../dist/discovery-contact.mjs', 'text/javascript; charset=utf-8']]
]);
const fields = 'id, name, email, phone, description, start, status, createdAt';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new HttpError(415, 'Send application/json.');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 4096) throw new HttpError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* checked below */ }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Invalid request.');
  return value;
}

function entraId(value) {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ? id : null;
}

// Easy Auth injects these claims after authenticating with Microsoft Entra.
// Local instances have no trusted identity provider.
export function azureAdminStatus(request, env = process.env) {
  const { WEBSITE_INSTANCE_ID, WEBSITE_AUTH_ENABLED, SCHEDULER_ADMIN_OID, SCHEDULER_ADMIN_OIDS, SCHEDULER_TENANT } = env;
  const tenantId = entraId(SCHEDULER_TENANT);
  const admins = [SCHEDULER_ADMIN_OID, ...(SCHEDULER_ADMIN_OIDS ?? '').split(',')].map(entraId).filter(Boolean);
  if (!WEBSITE_INSTANCE_ID || !/^(true|1)$/i.test(WEBSITE_AUTH_ENABLED ?? '') || !tenantId || !admins.length) return 401;
  const encoded = request.headers['x-ms-client-principal'];
  if (!encoded) return 401;
  try {
    const { auth_typ, claims } = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    const claim = (...names) => claims.find(c => names.includes(c.typ))?.val;
    const user = entraId(claim('oid', 'http://schemas.microsoft.com/identity/claims/objectidentifier'));
    const tenant = entraId(claim('tid', 'http://schemas.microsoft.com/identity/claims/tenantid'));
    return auth_typ === 'aad' && tenant === tenantId && admins.includes(user) ? 200 : 403;
  } catch { return 403; }
}

function applicantFields(body) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!name || name.length > 120 || /[\u0000-\u001f\u007f]/u.test(name) ||
      email.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/u.test(email) ||
      /[\u0000-\u001f\u007f]/u.test(email)) {
    throw new HttpError(422, 'Enter your name and a valid email address.');
  }
  if (!uuid.test(body.requestId) || typeof body.start !== 'string') throw new HttpError(422, 'Invalid request or time.');
  const instant = Date.parse(body.start);
  if (!Number.isFinite(instant)) throw new HttpError(422, 'Invalid time.');
  if (body.phone !== undefined || body.description !== undefined) {
    if (!validPhone(body.phone)) throw new HttpError(422, 'Enter a valid phone number.');
    if (!validDescription(body.description)) throw new HttpError(422, 'Enter a short description of up to 500 characters.');
  }
  return { name, email, phone: body.phone?.trim() ?? null, description: body.description?.trim() ?? null,
    start: new Date(instant).toISOString(), id: body.requestId.toLowerCase() };
}

function pageNumber(params, name, fallback, min, max) {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpError(400, 'Invalid ' + name + '.');
  }
  return value;
}

function createApplicantDirectory(db) {
  const fold = value => (value ?? '').normalize('NFKC').toLowerCase();
  db.function('contact_fold', { deterministic: true }, fold);
  const matching = `
    FROM requests r LEFT JOIN applicant_tracking t ON t.requestId = r.id
    WHERE (:status = 'all' OR r.status = :status)
      AND (:stage = 'all' OR COALESCE(t.stage, 'new') = :stage)
      AND (:dueBy IS NULL OR (t.followUp <= :dueBy AND t.stage <> 'closed'))
      AND (:q = '' OR instr(contact_fold(r.name), :q) > 0
          OR instr(contact_fold(r.email), :q) > 0 OR instr(contact_fold(r.phone), :q) > 0)
  `;
  const count = db.prepare('SELECT count(*) AS total ' + matching);
  const list = db.prepare(`
    SELECT r.id, r.name, r.email, r.phone, r.description, r.start, r.status, r.createdAt,
      COALESCE(t.stage, 'new') AS stage, t.followUp, COALESCE(t.note, '') AS note, COALESCE(t.version, 0) AS version
    ` + matching + ' ORDER BY r.createdAt DESC, r.id DESC LIMIT :limit OFFSET :offset');
  return function directory(params, timestamp) {
    const text = (params.get('q') ?? '').trim();
    const status = params.get('status') || 'all';
    const stage = params.get('stage') || 'all';
    const followUp = params.get('followUp') || 'all';
    if (text.length > 254) throw new HttpError(400, 'Search is limited to 254 characters.');
    if (!['all', 'requested', 'confirmed', 'cancelled'].includes(status)) throw new HttpError(400, 'Invalid call status.');
    if (stage !== 'all' && !reviewStages.includes(stage)) throw new HttpError(400, 'Invalid review stage.');
    if (followUp !== 'all' && followUp !== 'due') throw new HttpError(400, 'Invalid follow-up filter.');
    const limit = pageNumber(params, 'limit', 25, 1, 100);
    const offset = pageNumber(params, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const filters = { q: fold(text), status, stage, dueBy: followUp === 'due' ? alaskaDate(timestamp) : null };
    // A single read snapshot keeps the count and the page consistent during writes.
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
    const applicants = rows.map(({ stage, followUp, note, version, ...row }) =>
      ({ ...row, tracking: { stage, followUp, note, version } }));
    return { now: new Date(timestamp).toISOString(), applicants, total, limit, offset };
  };
}

export function createScheduler({ databasePath = ':memory:', adminStatus = azureAdminStatus, now = Date.now,
  adminOrigin = 'https://saber-holdings-discovery.azurewebsites.net' } = {}) {
  if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  // The F1 host has one instance. Keep the rollback journal beside the database on persistent storage.
  try {
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=DELETE;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL,
        phone TEXT, description TEXT,
        start TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('requested','confirmed','cancelled')),
        createdAt TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS held_slots ON requests(start) WHERE status <> 'cancelled';
      CREATE INDEX IF NOT EXISTS requests_month ON requests(start);
      CREATE INDEX IF NOT EXISTS requests_received ON requests(createdAt DESC, id DESC);
    `);
    // NULL identifies details the earlier form never collected. The schema lock keeps
    // column discovery and both additive migrations atomic across overlapping startups.
    const columns = new Set(db.prepare('PRAGMA table_info(requests)').all().map(row => row.name));
    if (!columns.has('phone')) db.exec('ALTER TABLE requests ADD COLUMN phone TEXT');
    if (!columns.has('description')) db.exec('ALTER TABLE requests ADD COLUMN description TEXT');
    db.exec('COMMIT');
  } catch (error) {
    db.close(); // Closing rolls back an incomplete migration.
    throw error;
  }
  const tracking = createApplicantTracking(db);
  const overview = createAnalytics(db);
  const directory = createApplicantDirectory(db);
  const lookup = db.prepare('SELECT ' + fields + ' FROM requests WHERE id = ?');
  const booked = db.prepare("SELECT start FROM requests WHERE start >= ? AND start < ? AND status <> 'cancelled' ORDER BY start");
  const list = db.prepare('SELECT ' + fields + ' FROM requests WHERE start >= ? AND start < ? ORDER BY start, createdAt');
  const insert = db.prepare("INSERT INTO requests (id,name,email,phone,description,start,status,createdAt) VALUES (?,?,?,?,?,?,'requested',?) ON CONFLICT DO NOTHING");
  const update = db.prepare("UPDATE requests SET status = ? WHERE id = ? AND status <> 'cancelled'");
  const recent = db.prepare("SELECT count(*) AS n FROM requests WHERE email = ? COLLATE NOCASE AND createdAt >= ?");
  const rateWindows = new Map();
  function guardBurst(request, timestamp) {
    if (rateWindows.size > 1500) {
      for (const [key, value] of rateWindows) if (timestamp >= value.until) rateWindows.delete(key);
    }
    const key = (request.headers['x-forwarded-for'] ?? request.socket.remoteAddress ?? '').split(',').at(-1).trim();
    const item = rateWindows.get(key);
    if (item && timestamp < item.until) {
      if (++item.count > 40) throw new HttpError(429, 'Too many attempts. Try again shortly.');
    } else {
      if (rateWindows.size > 10000) throw new HttpError(429, 'Please try again shortly.');
      rateWindows.set(key, { count: 1, until: timestamp + 60000 });
    }
  }
  function reserve(body, timestamp) {
    const { name, email, phone, description, start, id } = applicantFields(body);
    const sameRequest = row => row && row.status !== 'cancelled' && row.start === start &&
      row.name === name && row.email === email && row.phone === phone && row.description === description;
    const previous = lookup.get(id);
    if (previous) {
      if (sameRequest(previous)) return;
      throw new HttpError(409, 'This request has changed. Select an available time.');
    }
    if (phone === null || description === null) throw new HttpError(422, 'Enter a phone number and a short description.');
    if (!isBookableStart(body.start, timestamp)) throw new HttpError(422, 'Choose a future time during discovery hours.');
    if (recent.get(email, new Date(timestamp - 3600000).toISOString()).n >= 6) throw new HttpError(429, 'Please try again later.');
    if (!insert.run(id, name, email, phone, description, start, new Date(timestamp).toISOString()).changes) {
      if (sameRequest(lookup.get(id))) return;
      throw new HttpError(409, 'This time is already held. Choose another time.');
    }
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const origin = req.headers.origin;
      const timestamp = now();
      if (path.startsWith('/api/discovery/')) {
        res.setHeader('Vary', 'Origin');
        if (origin && origin !== adminOrigin && !publicOrigins.has(origin)) throw new HttpError(403, 'Origin is not allowed.');
        if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' });
          return res.end();
        }
        if (path === '/api/discovery/availability' && req.method === 'GET') {
          const month = url.searchParams.get('month');
          if (!isOpenMonth(month, timestamp)) throw new HttpError(400, 'Choose a month in the booking window.');
          const bounds = monthBounds(month);
          return json(res, 200, { reserved: booked.all(bounds.start, bounds.end).map(r => r.start), now: new Date(timestamp).toISOString() });
        }
        if (path === '/api/discovery/requests' && req.method === 'POST') {
          guardBurst(req, timestamp);
          reserve(await readJson(req), now());
          return json(res, 201, { accepted: true });
        }
      }
      if (path.startsWith('/api/admin/')) {
        const access = adminStatus(req);
        if (access !== 200) throw new HttpError(access, access === 401 ? 'Sign in to view requests.' : 'Administrator access required.');
        if (origin && origin !== adminOrigin) throw new HttpError(403, 'Origin is not allowed.');
        if (await tracking.handle(req, res, path, { adminOrigin, readJson, json, HttpError })) return;
        if (path === '/api/admin/overview' && req.method === 'GET') return json(res, 200, overview(timestamp));
        if (path === '/api/admin/applicants' && req.method === 'GET') return json(res, 200, directory(url.searchParams, timestamp));
        if (path === '/api/admin/requests' && req.method === 'GET') {
          const bounds = monthBounds(url.searchParams.get('month') ?? alaskaDate(timestamp).slice(0, 7));
          if (!bounds) throw new HttpError(400, 'Invalid month.');
          return json(res, 200, { requests: list.all(bounds.start, bounds.end), now: new Date(timestamp).toISOString() });
        }
        const id = path.slice('/api/admin/requests/'.length);
        if (path.startsWith('/api/admin/requests/') && uuid.test(id) && req.method === 'PATCH') {
          if (origin !== adminOrigin) throw new HttpError(403, 'Use the administrator portal to change a request.');
          const { status } = await readJson(req);
          if (!['confirmed', 'cancelled'].includes(status)) throw new HttpError(422, 'Invalid status.');
          const before = lookup.get(id);
          if (!before) throw new HttpError(404, 'Request not found.');
          if (before.status === 'cancelled' && before.status !== status) throw new HttpError(409, 'This request was cancelled.');
          if (before.status !== status) update.run(status, id);
          return json(res, 200, { request: lookup.get(id) });
        }
      }
      if (req.method === 'GET' && (path === '/' || ['/admin', '/admin/applicants', '/admin/calls'].includes(path))) {
        res.writeHead(302, { Location: path === '/' ? '/admin/' : path + '/' + url.search }); return res.end();
      }
      const asset = adminAssets.get(path);
      if (req.method === 'GET' && asset) {
        res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        const bytes = readFileSync(new URL(asset[0], import.meta.url));
        res.writeHead(200, { 'Content-Type': asset[1] }); return res.end(bytes);
      }
      throw new HttpError(404, 'Not found.');
    } catch (error) {
      if (!(error instanceof HttpError)) console.error('Scheduler operation failed:', error.code ?? error.name);
      json(res, error instanceof HttpError ? error.status : 503, { error: error instanceof HttpError ? error.message : 'The scheduler is temporarily unavailable.' });
    }
  });
  server.on('close', () => db.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const inAzure = Boolean(process.env.WEBSITE_INSTANCE_ID);
  const databasePath = inAzure ? '/home/data/saber-discovery/requests.sqlite' : process.env.DISCOVERY_DB;
  if (!databasePath) throw new Error('Set DISCOVERY_DB to a local path outside the public site before starting.');
  createScheduler({ databasePath }).listen(Number(process.env.PORT || 5250), inAzure ? '0.0.0.0' : '127.0.0.1');
}
