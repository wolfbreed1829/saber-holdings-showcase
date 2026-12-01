import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { dialablePhone } from '../dist/discovery-contact.mjs';
import { isBookableStart, scheduleHoliday, slotsForDate } from '../dist/discovery-schedule.mjs';
import { azureAdminAccess, azureAdminStatus, createScheduler } from './server.mjs';

const clock = Date.parse('2026-05-01T15:25:00.000Z');
const saturday = '2026-05-02T16:00:00.000Z'; // 7 a.m. fixed UTC−9
const adminOrigin = 'https://staff.example.test';
const staff = { Authorization: 'test-staff' };

test('staff access honors the single owner and exact additional Entra OIDs in the configured tenant', () => {
  const owner = randomUUID(), additional = randomUUID(), tenant = randomUUID();
  const settings = { WEBSITE_INSTANCE_ID: 'local-test', WEBSITE_AUTH_ENABLED: 'True',
    SCHEDULER_ADMIN_OID: owner, SCHEDULER_TENANT: tenant };
  function principal(user, tid = tenant, provider = 'aad') {
    const identity = { auth_typ: provider, claims: [{ typ: 'oid', val: user }, { typ: 'tid', val: tid }] };
    return { headers: { 'x-ms-client-principal': Buffer.from(JSON.stringify(identity)).toString('base64') } };
  }
  assert.equal(azureAdminStatus(principal(owner), settings), 200);
  assert.equal(azureAdminStatus(principal(additional), settings), 403);
  const multiple = { ...settings, SCHEDULER_ADMIN_OIDS: ' , ' + additional.toUpperCase() + ', invalid, , ' };
  const names = { [owner]: 'Owner', [additional]: 'Second administrator', [randomUUID()]: 'Other directory user' };
  assert.deepEqual(azureAdminAccess(principal(additional), { ...multiple, SCHEDULER_ADMIN_NAMES: JSON.stringify(names) }), {
    status: 200, staff: { currentId: additional, members: [{ id: owner, name: 'Owner' }, { id: additional, name: 'Second administrator' }] }
  });
  assert.equal(azureAdminStatus(principal(owner.toUpperCase()), multiple), 200);
  assert.equal(azureAdminStatus(principal(additional, tenant.toUpperCase()), multiple), 200);
  assert.equal(azureAdminStatus(principal(additional, randomUUID()), multiple), 403);
  assert.equal(azureAdminStatus(principal(randomUUID()), multiple), 403);
  assert.equal(azureAdminStatus(principal(additional.slice(0, 12)), multiple), 403);
  assert.equal(azureAdminStatus(principal('invalid'), multiple), 403);
  assert.equal(azureAdminStatus(principal('', tenant), multiple), 403);
  assert.equal(azureAdminStatus(principal(owner, tenant, 'other'), multiple), 403);
  assert.equal(azureAdminStatus({ headers: {} }, multiple), 401);
  for (const missing of [
    { WEBSITE_INSTANCE_ID: '' }, { WEBSITE_AUTH_ENABLED: 'false' }, { SCHEDULER_TENANT: ' ' },
    { SCHEDULER_ADMIN_OID: undefined, SCHEDULER_ADMIN_OIDS: undefined },
    { SCHEDULER_ADMIN_OID: ' ', SCHEDULER_ADMIN_OIDS: ' , invalid, , ' }
  ]) assert.equal(azureAdminStatus(principal(owner), { ...multiple, ...missing }), 401);
  assert.equal(azureAdminStatus(principal(additional), { ...multiple, SCHEDULER_ADMIN_OID: undefined }), 200);
});

function inquiry(start = saturday) {
  return {
    requestId: randomUUID(), start, name: 'Test Founder', email: 'founder@example.invalid',
    phone: '+1 (907) 555-0100 ext. 84', description: 'Scheduling software for a neighborhood repair service.'
  };
}

async function fixture(options = {}) {
  const server = createScheduler({
    now: () => clock,
    adminStatus: req => req.headers.authorization === staff.Authorization ? 200 : req.headers.authorization ? 403 : 401,
    adminOrigin, ...options
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function request(path, { method = 'GET', headers = {}, body } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json(), headers: response.headers };
  }
  return {
    request,
    book: body => request('/api/discovery/requests', { method: 'POST', body }),
    available: (month = '2026-05') => request('/api/discovery/availability?month=' + month),
    list: () => request('/api/admin/requests?month=2026-05', { headers: staff }),
    change: (id, status, headers = { ...staff, Origin: adminOrigin }) =>
      request('/api/admin/requests/' + id, { method: 'PATCH', headers, body: { status } }),
    async close() {
      if (server.listening) await new Promise((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve()));
    }
  };
}

test('simultaneous bookings hold a slot once and disclose only its time to the public', async t => {
  const app = await fixture();
  t.after(app.close);
  const applicants = Array.from({ length: 8 }, () => inquiry());
  const results = await Promise.all(applicants.map(app.book));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409, 409, 409, 409, 409, 409, 409]);
  assert.deepEqual((await app.available()).body, { reserved: [saturday], now: new Date(clock).toISOString() });
  const { requests } = (await app.list()).body;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].id, applicants[results.findIndex(r => r.status === 201)].requestId);
});

test('an exact retry succeeds after a lost response, while changed details conflict', async t => {
  let time = clock;
  const app = await fixture({ now: () => time });
  t.after(app.close);
  const original = inquiry();
  const duplicates = await Promise.all([app.book(original), app.book(original)]);
  assert.deepEqual(duplicates.map(r => r.status), [201, 201]);
  time = Date.parse(saturday) + 60000;
  assert.equal((await app.book(original)).status, 201);
  assert.equal((await app.book({ ...original, name: 'Another Founder' })).status, 409);
  assert.equal((await app.book({ ...original, phone: '+81 3 5555 1234' })).status, 409);
  assert.equal((await app.book({ ...original, description: 'A different project.' })).status, 409);
  assert.equal((await app.list()).body.requests.length, 1);
});

test('confirmation keeps a slot held and cancellation frees it for a new inquiry', async t => {
  const app = await fixture();
  t.after(app.close);
  const original = inquiry();
  assert.equal((await app.book(original)).status, 201);
  assert.equal((await app.change(original.requestId, 'confirmed')).body.request.status, 'confirmed');
  assert.equal((await app.book(inquiry())).status, 409);
  assert.equal((await app.change(original.requestId, 'cancelled')).body.request.status, 'cancelled');
  assert.equal((await app.change(original.requestId, 'cancelled')).status, 200);
  assert.deepEqual((await app.available()).body.reserved, []);
  assert.equal((await app.book(original)).status, 409);
  assert.equal((await app.change(original.requestId, 'confirmed')).status, 409);
  assert.equal((await app.book(inquiry())).status, 201);
  assert.deepEqual((await app.list()).body.requests.map(r => r.status).sort(), ['cancelled', 'requested']);
});

test('staff records and updates require staff access; mutations require the exact admin origin', async t => {
  const app = await fixture();
  t.after(app.close);
  const original = inquiry();
  await app.book(original);
  const route = '/api/admin/requests?month=2026-05';
  assert.equal((await app.request(route)).status, 401);
  assert.equal((await app.request(route, { headers: { Authorization: 'test-nonstaff' } })).status, 403);
  assert.equal((await app.list()).status, 200);
  assert.equal((await app.change(original.requestId, 'cancelled', { Origin: adminOrigin })).status, 401);
  for (const headers of [staff, { ...staff, Origin: 'https://public.example.test' }]) {
    assert.equal((await app.change(original.requestId, 'cancelled', headers)).status, 403);
  }
  assert.deepEqual((await app.available()).body.reserved, [saturday]);
  assert.equal((await app.change(original.requestId, 'cancelled')).status, 200);
});

test('bookings survive closing and reopening the same database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saber-schedule-test-'));
  const databasePath = join(dir, 'requests.sqlite');
  const original = inquiry();
  let app;
  try {
    app = await fixture({ databasePath });
    assert.equal((await app.book(original)).status, 201);
    await app.close();
    app = await fixture({ databasePath });
    assert.deepEqual((await app.available()).body.reserved, [saturday]);
    assert.equal((await app.book(original)).status, 201);
    assert.equal((await app.list()).body.requests[0].email, original.email);
  } finally {
    await app?.close();
    await unlink(databasePath);
    await rmdir(dir);
  }
});

test('new bookings require both contact fields and expose them only to authenticated staff', async t => {
  const app = await fixture();
  t.after(app.close);
  const original = inquiry();
  for (const fields of [
    { phone: undefined, description: undefined }, { phone: undefined }, { description: undefined },
    { phone: null }, { phone: '123'.repeat(14) }, { phone: 'Call me tomorrow' }, { phone: '12345;pause' },
    { description: '   ' }, { description: 'a'.repeat(501) }, { description: ['wrong type'] }
  ]) assert.equal((await app.book({ ...original, ...fields })).status, 422);

  assert.equal(dialablePhone(original.phone), '+19075550100;ext=84');
  assert.equal(dialablePhone('+44 (0)20 7946 0123'), '+442079460123');
  assert.equal(dialablePhone('12345;pause'), null);
  const multiline = 'First line with <plain text>.\nSecond line.';
  const body = { ...original, description: '  ' + multiline + '  ' };
  const origin = 'https://holding.sabertechusa.com';
  const route = '/api/discovery/requests';
  const preflight = await app.request(route, { method: 'OPTIONS', headers: { Origin: origin } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  const accepted = await app.request(route, { method: 'POST', headers: { Origin: origin }, body });
  assert.equal(accepted.status, 201);
  assert.deepEqual(accepted.body, { accepted: true });
  assert.deepEqual((await app.available()).body, { reserved: [saturday], now: new Date(clock).toISOString() });
  assert.equal((await app.request('/api/admin/requests?month=2026-05', { headers: { Origin: origin } })).status, 401);
  const rows = (await app.list()).body.requests;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].phone, original.phone);
  assert.equal(rows[0].description, multiline);
  const confirmation = await app.change(original.requestId, 'confirmed');
  assert.equal(confirmation.body.request.phone, original.phone);
  assert.equal(confirmation.body.request.description, multiline);
});

test('opening the old schema preserves rows, reservations, admin management and exact legacy retries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saber-schedule-migration-'));
  const databasePath = join(dir, 'requests.sqlite');
  const legacy = { requestId: randomUUID(), start: saturday, name: 'Earlier Founder', email: 'earlier@example.invalid' };
  const old = new DatabaseSync(databasePath);
  let app;
  try {
    old.exec(`
      CREATE TABLE requests (
        id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, start TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('requested','confirmed','cancelled')), createdAt TEXT NOT NULL
      );
      CREATE UNIQUE INDEX held_slots ON requests(start) WHERE status <> 'cancelled';
    `);
    old.prepare('INSERT INTO requests VALUES (?,?,?,?,?,?)').run(legacy.requestId, legacy.name, legacy.email,
      legacy.start, 'requested', new Date(clock).toISOString());
    old.close();
    app = await fixture({ databasePath });
    const existing = (await app.list()).body.requests[0];
    assert.equal(existing.id, legacy.requestId);
    assert.equal(existing.phone, null);
    assert.equal(existing.description, null);
    assert.equal((await app.book(legacy)).status, 201);
    assert.equal((await app.book({ ...legacy, requestId: randomUUID() })).status, 422);
    assert.equal((await app.book({ ...inquiry(), ...legacy })).status, 409);
    assert.equal((await app.book(inquiry())).status, 409);
    assert.equal((await app.change(legacy.requestId, 'confirmed')).status, 200);
    assert.equal((await app.change(legacy.requestId, 'cancelled')).status, 200);
    const replacement = inquiry();
    assert.equal((await app.book(replacement)).status, 201);
    await app.close();
    app = await fixture({ databasePath });
    const rows = (await app.list()).body.requests;
    assert.equal(rows.length, 2);
    assert.equal(rows.find(row => row.id === legacy.requestId).status, 'cancelled');
    assert.equal(rows.find(row => row.id === replacement.requestId).phone, replacement.phone);
    const directory = (await app.request('/api/admin/applicants?q=earlier', { headers: staff })).body;
    assert.equal(directory.total, 1);
    assert.equal(directory.applicants[0].phone, null);
    assert.deepEqual(directory.applicants[0].tracking, { stage: 'new', followUp: null, note: '', version: 0, ownerId: null, nextAction: '' });
    assert.equal((await app.request('/api/admin/overview', { headers: staff })).body.allTimeTotal, 2);
    assert.deepEqual((await app.available()).body.reserved, [saturday]);
  } finally {
    if (old.isOpen) old.close();
    await app?.close();
    await unlink(databasePath);
    await rmdir(dir);
  }
});

test('booking bounds use Alaska Standard Time and include weekends except holidays', async t => {
  const app = await fixture();
  t.after(app.close);
  const slots = slotsForDate('2026-05-02', clock);
  assert.equal(slots.length, 24);
  assert.equal(slots[0], saturday);
  assert.equal(slots.at(-1), '2026-05-03T03:30:00.000Z');
  assert.equal(slotsForDate('2026-05-03', clock).length, 24);
  assert.deepEqual(slotsForDate('2026-02-30', clock), []);
  assert.equal(isBookableStart(saturday, Date.parse(saturday)), false);
  for (const date of ['2026-05-25', '2026-07-03', '2026-07-04', '2026-10-18', '2026-10-19']) {
    assert.ok(scheduleHoliday(date), date);
    assert.deepEqual(slotsForDate(date, clock), []);
  }
  assert.ok(scheduleHoliday('2027-12-31')); // Saturday New Year's Day is observed on the preceding Friday.
  for (const time of ['2026-05-02T15:30:00Z', '2026-05-03T04:00:00Z', '2026-05-02T16:15:00Z',
    '2026-05-25T16:00:00Z', '2027-05-04T16:00:00Z']) {
    assert.equal((await app.book(inquiry(time))).status, 422, time);
  }
  assert.equal((await app.available('2027-04')).status, 200);
  assert.equal((await app.available('2027-05')).status, 400);
  assert.equal((await app.available('2026-04')).status, 400);
  assert.equal((await app.book(inquiry(slots.at(-1)))).status, 201);
});

test('overview counts applications at AKST intake boundaries, including cancelled and excluding future receipts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saber-overview-test-'));
  const databasePath = join(dir, 'requests.sqlite');
  const iso = time => new Date(time).toISOString();
  const day = 86_400_000;
  const today = Date.parse('2026-05-01T09:00:00Z');
  const week = today - 6 * day, month = today - 29 * day, year = today - 364 * day;
  const received = [
    [year - 1, 'requested'], [year, 'cancelled'], [month - 1, 'requested'], [month, 'confirmed'],
    [week - 1, 'requested'], [week, 'cancelled'], [today - 1, 'confirmed'], [today, 'requested'],
    [today + 3_600_000, 'confirmed'], [clock, 'cancelled'], [clock + 1, 'requested']
  ];
  let app;
  try {
    app = await fixture({ databasePath });
    const read = () => app.request('/api/admin/overview', { headers: staff });
    const empty = (await read()).body;
    assert.equal(empty.allTimeTotal, 0);
    for (const p of Object.values(empty.periods)) assert.ok(p.series.every(b => b.total === 0));
    const db = new DatabaseSync(databasePath);
    try {
      const add = db.prepare('INSERT INTO requests(id,name,email,start,status,createdAt) VALUES(?,?,?,?,?,?)');
      const track = db.prepare('INSERT INTO applicant_tracking(requestId,stage,followUp,note,version) VALUES(?,?,NULL,?,1)');
      received.forEach(([instant, status], i) => {
        const id = randomUUID();
        add.run(id, 'Synthetic', 'synthetic@example.invalid', iso(today + (i + 1) * day), status, iso(instant));
        const stage = ['closed', 'review', 'discovery', 'partnership', null, 'closed', 'review', null, 'discovery', 'partnership', 'closed'][i];
        if (stage) track.run(id, stage, 'Synthetic note');
      });
    } finally { db.close(); }
    const { status, body } = await read();
    assert.equal(status, 200);
    assert.equal(body.timezone, 'UTC−09:00');
    assert.equal(body.now, iso(clock));
    assert.equal(body.allTimeTotal, 10);
    const expectations = {
      today: [today, 3, 7, { requested: 1, confirmed: 1, cancelled: 1 }],
      week: [week, 5, 7, { requested: 1, confirmed: 2, cancelled: 2 }],
      month: [month, 7, 30, { requested: 2, confirmed: 3, cancelled: 2 }],
      year: [year, 9, 13, { requested: 3, confirmed: 3, cancelled: 3 }]
    };
    for (const [name, [start, total, length, statuses]] of Object.entries(expectations)) {
      const range = body.periods[name];
      assert.equal(range.start, iso(start));
      assert.equal(range.end, iso(clock));
      assert.equal(range.total, total);
      assert.deepEqual(range.status, statuses);
      assert.equal(Object.values(range.stageCounts).reduce((sum, amount) => sum + amount, 0), total);
      assert.equal(range.series.length, length);
      assert.equal(range.series[0].start, range.start);
      assert.equal(range.series.at(-1).end, range.end);
      assert.equal(range.series.reduce((sum, bucket) => sum + bucket.total, 0), total);
      for (let i = 1; i < length; i++) assert.equal(range.series[i - 1].end, range.series[i].start);
    }
    assert.deepEqual(body.periods.today.series.map(b => b.total), [1, 1, 0, 0, 0, 0, 1]);
    assert.deepEqual(body.periods.today.stageCounts, { new: 1, review: 0, discovery: 1, partnership: 1, closed: 0 });
    assert.deepEqual(body.periods.year.stageCounts, { new: 2, review: 2, discovery: 2, partnership: 2, closed: 1 });
    assert.equal(body.periods.year.series[0].end, '2025-06-01T09:00:00.000Z');
    assert.equal(body.periods.year.series.at(-1).start, iso(today));
    assert.ok(!JSON.stringify(body).includes('synthetic@example.invalid'));
  } finally {
    await app?.close();
    await unlink(databasePath);
    await rmdir(dir);
  }
});

test('duplicate submissions count once and a status change stays in the original intake period', async t => {
  let time = Date.parse('2026-05-02T08:59:59.999Z');
  const app = await fixture({ now: () => time });
  t.after(app.close);
  const original = inquiry();
  const read = async () => (await app.request('/api/admin/overview', { headers: staff })).body;
  assert.equal((await app.book(original)).status, 201);
  assert.equal((await app.book(original)).status, 201);
  const before = await read();
  assert.equal(before.periods.today.total, 1);
  assert.equal(before.periods.today.series.length, 24);
  assert.equal(before.periods.today.series.at(-1).total, 1);
  time += 1;
  assert.equal((await app.change(original.requestId, 'cancelled')).status, 200);
  assert.equal((await app.book(inquiry())).status, 201);
  const after = await read();
  assert.equal(after.periods.today.series.length, 1);
  assert.equal(after.periods.today.series[0].total, 1);
  assert.equal(after.allTimeTotal, 2);
  assert.deepEqual(after.periods.today.status, { requested: 1, confirmed: 0, cancelled: 0 });
  assert.deepEqual(after.periods.week.status, { requested: 1, confirmed: 0, cancelled: 1 });
});

test('admin directory searches contact fields over all call months and paginates in intake order', async t => {
  let time = clock;
  const app = await fixture({ now: () => time });
  t.after(app.close);
  const search = async params => (await app.request('/api/admin/applicants?' + new URLSearchParams(params), { headers: staff }));
  const entries = [
    { ...inquiry('2026-06-08T16:00:00Z'), name: 'Élodie Fox', email: 'first@example.invalid' },
    { ...inquiry('2026-05-02T16:00:00Z'), name: 'A% Company', email: 'helper@example.invalid' },
    { ...inquiry('2026-07-02T16:00:00Z'), name: 'East Works', phone: '+44 20 7946 0123' }
  ];
  assert.equal((await app.book(entries[0])).status, 201);
  time += 5_000;
  assert.equal((await app.book(entries[1])).status, 201);
  assert.equal((await app.book(entries[2])).status, 201);
  assert.equal((await app.change(entries[0].requestId, 'confirmed')).status, 200);
  assert.equal((await app.change(entries[1].requestId, 'cancelled')).status, 200);
  const ids = [entries[1].requestId, entries[2].requestId].sort().reverse().concat(entries[0].requestId);
  const all = (await search({})).body;
  assert.equal(all.total, 3);
  assert.equal(all.limit, 25);
  assert.deepEqual(all.applicants.map(r => r.id), ids);
  assert.deepEqual(all.applicants[0].tracking, { stage: 'new', followUp: null, note: '', version: 0, ownerId: null, nextAction: '' });
  const page = (await search({ limit: 1, offset: 1 })).body;
  assert.equal(page.total, 3);
  assert.equal(page.limit, 1);
  assert.equal(page.offset, 1);
  assert.deepEqual(page.applicants.map(r => r.id), [ids[1]]);
  const pastEnd = (await search({ offset: 10 })).body;
  assert.deepEqual(pastEnd.applicants, []);
  assert.equal(pastEnd.total, 3);
  for (const [q, index] of [[' ÉLODIE ', 0], ['HELPER@', 1], ['%', 1], ['7946', 2]]) {
    const result = (await search({ q })).body;
    assert.deepEqual(result.applicants.map(r => r.id), [entries[index].requestId]);
  }
  assert.equal((await search({ q: 'helper', status: 'confirmed' })).body.total, 0);
  assert.equal((await search({ status: 'confirmed', stage: 'new' })).body.total, 1);
  assert.equal((await search({ stage: 'discovery' })).body.total, 0);
  assert.equal((await search({ q: 'Scheduling software' })).body.total, 0);
  for (const value of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: '1e2' }, { status: 'other' },
    { stage: 'invalid' }, { followUp: 'tomorrow' }, { q: 'x'.repeat(255) }]) assert.equal((await search(value)).status, 400);
  for (const path of ['/api/admin/overview', '/api/admin/applicants']) {
    assert.equal((await app.request(path)).status, 401);
    assert.equal((await app.request(path, { headers: { Authorization: 'non-staff' } })).status, 403);
    assert.equal((await app.request(path, { headers: { ...staff, Origin: 'https://holding.sabertechusa.com' } })).status, 403);
    assert.equal((await app.request(path, { headers: staff })).headers.get('cache-control'), 'no-store');
  }
});

test('due follow-ups use the current AKST day, exclude closed stages and combine with search', async t => {
  let time = Date.parse('2026-05-02T08:59:59.999Z');
  const app = await fixture({ now: () => time });
  t.after(app.close);
  const slots = slotsForDate('2026-05-02', time);
  const due = async filters => (await app.request('/api/admin/applicants?' + new URLSearchParams({ followUp: 'due', ...filters }),
    { headers: staff })).body;
  const applicants = [
    ['Earlier', 'review', '2026-04-26'], ['Today', 'discovery', '2026-05-01'],
    ['Tomorrow', 'review', '2026-05-02'], ['Closed', 'closed', '2026-04-01'], ['No date', 'new', null]
  ];
  for (const [i, [name, stage, followUp]] of applicants.entries()) {
    const body = { ...inquiry(slots[i]), name };
    assert.equal((await app.book(body)).status, 201);
    const edit = await app.request('/api/admin/applicants/' + body.requestId, { method: 'PATCH',
      headers: { ...staff, Origin: adminOrigin }, body: { stage, followUp, note: 'Synthetic call note', version: 0 } });
    assert.equal(edit.status, 200);
  }
  assert.deepEqual((await due({})).applicants.map(r => r.name).sort(), ['Earlier', 'Today']);
  const single = (await due({ stage: 'discovery', q: 'TODAY', status: 'requested' })).applicants;
  assert.equal(single.length, 1);
  assert.deepEqual(single[0].tracking, { stage: 'discovery', followUp: '2026-05-01', note: 'Synthetic call note', version: 1, ownerId: null, nextAction: '' });
  time += 1;
  assert.deepEqual((await due({})).applicants.map(r => r.name).sort(), ['Earlier', 'Today', 'Tomorrow']);
});
