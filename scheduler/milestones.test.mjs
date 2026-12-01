import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createScheduler } from './server.mjs';

const clock = Date.parse('2026-12-01T18:25:00.000Z');
const origin = 'http://staff.example.test';
const staff = { Authorization: 'fixture-staff' };
const first = '2026-11-28T17:00:00.000Z';
const done = '2026-11-29T07:00:00.000Z'; // November 28 in AKST

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'saber-conversion-'));
  const path = join(dir, 'test.sqlite');
  const server = createScheduler({ databasePath: path, now: () => clock, adminOrigin: origin,
    adminStatus: req => req.headers.authorization === staff.Authorization ? 200 : 401 });
  const db = new DatabaseSync(path);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    db.close();
    await new Promise(resolve => server.close(resolve));
    await unlink(path);
    await rmdir(dir);
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(path, body, headers = staff) {
    const options = body ? { method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { headers };
    const response = await fetch(base + path, options);
    return { status: response.status, data: await response.json() };
  }
  function signup(at) {
    const id = randomUUID();
    db.prepare(`INSERT INTO requests (id,name,email,start,status,createdAt) VALUES (?,'Test Applicant','founder@example.invalid',?,'cancelled',?)`).run(id,at,at);
    return id;
  }
  return { request, signup, db, write: (id, body) => request('/api/admin/milestones/' + id, body, { ...staff, Origin: origin }) };
}

test('only approved, same-origin writes record actual milestones and stale edits cannot replace them', async t => {
  const app = await fixture(t);
  const id = app.signup('2026-11-28T16:00:00.000Z');
  const path = '/api/admin/milestones/' + id;
  const initial = { firstResponseAt: first, discoveryAt: done, version: 0 };
  assert.equal((await app.request(path, undefined, {})).status, 401);
  assert.equal((await app.request('/api/admin/conversion', undefined, {})).status, 401);
  assert.equal((await app.request(path, initial)).status, 403);
  assert.equal((await app.request(path, initial, { ...staff, Origin: 'https://holding.example.test' })).status, 403);
  assert.equal((await app.request(path)).data.applicant.version, 0);
  assert.equal((await app.write(id, initial)).data.applicant.version, 1);
  assert.equal((await app.write(id, initial)).data.applicant.version, 1);
  assert.equal((await app.write(id, { ...initial, discoveryAt: null })).status, 409);
  for (const change of [{ firstResponseAt: '2026-10-01T12:00:00.000Z' }, { discoveryAt: '2026-12-02T12:00:00.000Z' },
    { discoveryAt: '2026-11-28T16:10:00.000Z' }, { firstResponseAt: '2026-11-31T15:00:00.000Z' }]) {
    assert.equal((await app.write(id, { ...initial, ...change, version: 1 })).status, 422);
  }
  assert.equal((await app.request(path)).data.applicant.discoveryAt, done);
  assert.equal((await app.request('/api/admin/conversion?period=bogus')).status, 400);
});

test('signup cohorts use explicitly recorded outcomes and medians only where both dates exist', async t => {
  const app = await fixture(t);
  const id = app.signup('2026-11-28T16:00:00.000Z');
  const second = app.signup('2026-11-28T14:00:00.000Z');
  app.signup('2026-11-28T18:00:00.000Z');
  const old = app.signup('2026-09-01T15:00:00.000Z');
  assert.equal((await app.write(id, { firstResponseAt: first, discoveryAt: done, version: 0 })).status, 200);
  assert.equal((await app.write(second, { firstResponseAt: first, discoveryAt: null, version: 0 })).status, 200);
  assert.equal((await app.write(old, { firstResponseAt: first, discoveryAt: done, version: 0 })).status, 200);
  app.db.prepare(`INSERT INTO executive_proposals (requestId,companyName,scope,decision,status,proposalDate,signedDate,version,updatedAt)
    VALUES (?,'Example','','','signed','2026-11-29','2026-12-01',1,?)`).run(id, new Date(clock).toISOString());
  const { data } = await app.request('/api/admin/conversion?period=week');
  assert.deepEqual(data.counts, { signups: 3, firstResponse: 2, discovery: 1, proposal: 1, signed: 1 });
  assert.equal(data.applicantsWithHistory, 2);
  assert.equal(data.stages.new, 3);
  assert.deepEqual(data.timings.response, { median: 2, samples: 2, unit: 'hours' });
  assert.deepEqual(data.timings.discovery, { median: 14, samples: 1, unit: 'hours' });
  assert.deepEqual(data.timings.proposal, { median: 1, samples: 1, unit: 'days' });
  assert.deepEqual(data.timings.signing, { median: 2, samples: 1, unit: 'days' });
  assert.equal(JSON.stringify(data).includes(id), false);
  const empty = (await app.request('/api/admin/conversion?period=today')).data;
  assert.equal(empty.counts.signups, 0);
  assert.deepEqual(empty.timings.response, { median: null, samples: 0, unit: 'hours' });
  assert.equal((await app.write(id, { firstResponseAt: first, discoveryAt: '2026-12-01T12:00:00.000Z', version: 1 })).status, 422);
});

test('previous signup windows end at the same AKST clock time and exclude the rest of the prior day', async t => {
  const app = await fixture(t);
  const day = 86_400_000;
  const midnight = Date.parse('2026-12-01T09:00:00Z');
  for (const days of [1,7,30,365]) {
    const start = midnight - (days * 2 - 1) * day;
    const end = clock - days * day;
    const boundaries = [start - 1,start,end,end + 1];
    const ids = boundaries.map(t => app.signup(new Date(t).toISOString()));
    const key = { 1:'today', 7:'week', 30:'month', 365:'year' }[days];
    const { data } = await app.request('/api/admin/overview');
    assert.deepEqual(data.periods[key].previous, { start: new Date(start).toISOString(), end: new Date(end).toISOString(), total: 2 });
    for (const id of ids) app.db.prepare('DELETE FROM requests WHERE id=?').run(id);
  }
});
