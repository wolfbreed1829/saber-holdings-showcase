import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createScheduler } from './server.mjs';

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
  const expected = { ...initialEdit, version: 1 };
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
