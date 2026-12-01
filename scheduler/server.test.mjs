import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { dialablePhone } from '../dist/discovery-contact.mjs';
import { isBookableStart, scheduleHoliday, slotsForDate } from '../dist/discovery-schedule.mjs';
import { createScheduler } from './server.mjs';

const clock = Date.parse('2026-05-01T15:25:00.000Z');
const saturday = '2026-05-02T16:00:00.000Z'; // 7 a.m. fixed UTC−9
const adminOrigin = 'https://staff.example.test';
const staff = { Authorization: 'test-staff' };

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
