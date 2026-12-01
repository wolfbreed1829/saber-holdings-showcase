import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createScheduler } from './server.mjs';
import { createApplicantTracking } from './applicant-tracking.mjs';

test('an existing staff note, stage, follow-up, and revision survive the ownership migration', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE requests (id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, description TEXT, start TEXT, status TEXT, createdAt TEXT);
    CREATE TABLE applicant_tracking (requestId TEXT PRIMARY KEY REFERENCES requests(id), stage TEXT, followUp TEXT, note TEXT, version INTEGER);`);
  const id = randomUUID();
  db.prepare('INSERT INTO requests (id, name, email, status, start, createdAt) VALUES (?, ?, ?, ?, ?, ?)').run(
    id, 'Earlier Founder', 'earlier@example.invalid', 'requested', '2026-05-02T16:00:00.000Z', '2026-05-01T15:00:00.000Z');
  db.prepare('INSERT INTO applicant_tracking VALUES (?, ?, ?, ?, ?)').run(id, 'review', '2026-05-04', 'Original note.', 7);
  const tracking = createApplicantTracking(db, { HttpError: Error });
  const records = tracking.directory(new URLSearchParams({ owner: 'unassigned' }), Date.parse('2026-05-01T18:00:00Z'));
  assert.equal(records.total, 1);
  assert.equal(records.applicants[0].id, id);
  assert.deepEqual(records.applicants[0].tracking, {
    stage: 'review', followUp: '2026-05-04', note: 'Original note.', version: 7, ownerId: null, nextAction: ''
  });
});

test('staff tracking is private and keeps the newest changes when edits overlap', async t => {
  // May 2 is a Saturday, open for discovery calls.
  const trustedOrigin = 'https://scheduler.example.test';
  const server = createScheduler({ adminOrigin: trustedOrigin, now: () => Date.parse('2026-05-01T15:25:00Z'),
    adminStatus: req => req.headers.authorization === 'test-staff' ? 200 : 401 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const id = randomUUID();
  const api = base + '/api/admin/applicants/' + id;
  async function edit(data, headers = {}) {
    const res = await fetch(api, { method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Origin: trustedOrigin, Authorization: 'test-staff', ...headers },
      body: JSON.stringify(data) });
    return { status: res.status, data: await res.json() };
  }

  const form = { name: 'Sample Founder', email: 'founder@example.invalid', phone: '+1 907 555 0100',
    description: 'Local scheduling tool', start: '2026-05-02T16:00:00.000Z', requestId: id };
  const book = await fetch(base + '/api/discovery/requests', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) });
  assert.equal(book.status, 201);
  const initialEdit = { stage: 'review', note: 'Send the discovery agenda.', followUp: '2026-05-04', version: 0 };
  assert.equal((await edit(initialEdit, { Authorization: '' })).status, 401);
  assert.equal((await edit(initialEdit, { Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await edit({ ...initialEdit, followUp: '2026-02-31' })).status, 422);
  assert.equal((await edit({ ...initialEdit, stage: 'not-a-stage' })).status, 422);
  assert.equal((await edit({ ...initialEdit, note: 'a'.repeat(1001) })).status, 422);
  const expected = { ...initialEdit, version: 1, ownerId: null, nextAction: '' };
  assert.deepEqual(await edit(initialEdit), { status: 200, data: { tracking: expected } });
  assert.deepEqual(await edit(initialEdit), { status: 200, data: { tracking: expected } });
  const stale = await edit({ ...initialEdit, stage: 'closed' });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.data.tracking, expected);
  const competing = await Promise.all(['discovery', 'partnership'].map(stage => edit({ ...expected, stage })));
  assert.deepEqual(competing.map(result => result.status).sort(), [200,409]);
  const latest = competing.find(result => result.status === 200).data.tracking;
  assert.deepEqual(competing.find(result => result.status === 409).data.tracking, latest);
  assert.equal(latest.version, 2);
  const clear = await edit({ ...latest, note: '', followUp: null });
  assert.equal(clear.status, 200);
  assert.deepEqual(clear.data.tracking, { ...latest, note: '', followUp: null, version: 3 });
  const available = await (await fetch(base + '/api/discovery/availability?month=2026-05')).json();
  assert.deepEqual(available.reserved, [form.start]);
  assert.deepEqual(Object.keys(available).sort(), ['now', 'reserved']);
});

test('queues and ownership filters match open records at Alaska midnight, including older-client edits', async t => {
  const origin = 'https://scheduler.example.test';
  let now = Date.parse('2026-05-01T15:25:00Z');
  const members = [{ id: randomUUID(), name: 'Admin One' }, { id: randomUUID(), name: 'Admin Two' }];
  const server = createScheduler({ adminOrigin: origin, now: () => now, adminAccess: req => {
    const staff = { currentId: req.headers.authorization === 'two' ? members[1].id : members[0].id, members };
    return { status: req.headers.authorization ? 200 : 401, staff };
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(path, method = 'GET', body, user = 'one') {
    const result = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Origin: origin, Authorization: user },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: result.status, data: await result.json() };
  }
  const list = async (query, user) => (await request('/api/admin/applicants?' + query, 'GET', undefined, user)).data;
  const first = randomUUID(), second = randomUUID(), third = randomUUID(), fourth = randomUUID();
  for (const [i, id] of [first, second, third, fourth].entries()) {
    const result = await request('/api/discovery/requests', 'POST', { requestId: id, name: 'Sample ' + i,
      email: 'sample@example.invalid', phone: '+1 907 555 0100', description: 'Example booking tool',
      start: '2026-05-02T' + (16 + i) + ':00:00.000Z' });
    assert.equal(result.status, 201);
  }
  const edit = (id, data) => request('/api/admin/applicants/' + id, 'PATCH', data);
  const initial = { stage: 'review', followUp: '2026-05-01', note: '', version: 0 };
  assert.equal((await edit(first, { ...initial, ownerId: randomUUID() })).status, 422);
  assert.equal((await edit(first, { ...initial, nextAction: 'A'.repeat(241) })).status, 422);
  const mine = { ...initial, ownerId: members[0].id, nextAction: ' Send the agenda. ' };
  const saved = (await edit(first, mine)).data.tracking;
  assert.equal(saved.nextAction, 'Send the agenda.');
  assert.deepEqual((await edit(first, mine)).data.tracking, saved);
  assert.equal((await edit(first, { ...mine, ownerId: members[1].id })).status, 409);
  const legacy = await edit(first, { ...initial, version: saved.version, note: 'Updated by earlier client.' });
  assert.equal(legacy.data.tracking.ownerId, members[0].id);
  assert.equal(legacy.data.tracking.nextAction, 'Send the agenda.');
  await edit(second, { ...initial, ownerId: members[1].id, followUp: '2026-05-02' });
  await edit(third, { ...initial, stage: 'closed' });
  await request('/api/admin/requests/' + first, 'PATCH', { status: 'confirmed' });
  await request('/api/admin/requests/' + third, 'PATCH', { status: 'confirmed' });
  assert.deepEqual((await list('owner=mine')).applicants.map(r => r.id), [first]);
  assert.deepEqual((await list('owner=mine', 'two')).applicants.map(r => r.id), [second]);
  assert.deepEqual((await list('owner=unassigned')).applicants.map(r => r.id).sort(), [third, fourth].sort());
  assert.equal((await request('/api/admin/applicants?queue=other')).status, 400);
  const checkAttention = async expected => {
    const attention = (await request('/api/admin/overview')).data.attention;
    assert.deepEqual(attention, expected);
    for (const [queue, count] of Object.entries(expected)) assert.equal((await list('queue=' + queue)).total, count);
  };
  now = Date.parse('2026-05-02T08:59:59.999Z');
  await checkAttention({ overdue: 0, awaiting: 2, today: 0 });
  now++;
  await checkAttention({ overdue: 1, awaiting: 2, today: 1 });
  assert.deepEqual((await list('queue=today&owner=mine')).applicants.map(r => r.id), [first]);
  const clear = await edit(first, { ...legacy.data.tracking, ownerId: null, nextAction: '' });
  assert.equal(clear.status, 200);
  assert.equal((await list('queue=today&owner=mine')).total, 0);
  now = Date.parse('2026-05-03T09:00:00Z');
  await checkAttention({ overdue: 2, awaiting: 0, today: 0 });
});
