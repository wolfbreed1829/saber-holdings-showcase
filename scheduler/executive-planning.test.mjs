import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createExecutivePlanning } from './executive-planning.mjs';

const timestamp = Date.parse('2026-12-01T18:00:00Z');
const origin = 'https://staff.example.invalid';
const base = '/api/admin/planning';
class HttpError extends Error {
  constructor(status,message) { super(message); this.status=status; }
}
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE requests(id TEXT PRIMARY KEY,name TEXT,createdAt TEXT);
    CREATE TABLE applicant_milestones(requestId TEXT PRIMARY KEY,firstResponseAt TEXT,discoveryAt TEXT)`);
  const planning = createExecutivePlanning(db);
  function applicant(name = 'Founder') {
    const id = randomUUID();
    db.prepare('INSERT INTO requests VALUES (?, ?, ?)').run(id,name,'2026-10-01T18:00:00Z');
    return id;
  }
  async function api(path,body,{ now = timestamp, site = origin } = {}) {
    const req = { url:path,method:body === undefined ? 'GET' : 'PATCH',headers:{ origin:site } };
    let result;
    const ctx = { adminOrigin:origin,readJson:async () => body,HttpError,timestamp:now,json:(_res,status,payload) => {
      assert.equal(status,200); result=payload;
    } };
    assert.equal(await planning.handle(req,{},path.split('?')[0],ctx),true);
    return result;
  }
  return { planning,db,applicant,api };
}
test('90-day forecast allocates effort across inclusive Alaska dates and separates commitments, outstanding proposals and unknowns', async t => {
  const { applicant,api,planning } = fixture(t);
  const signed = applicant(), deciding = applicant('Second founder'), missing = applicant();
  const p = (await api(base+'/'+signed)).proposal;
  const before = planning.summary(timestamp);
  assert.equal(before.capacity.availableWeeks,null);
  assert.equal(before.capacity.remainingWeeks,null);
  assert.equal(before.capacity.from,'2026-12-01');
  assert.equal(before.capacity.through,'2027-02-28');
  const staffing = { asOf:'2026-11-29',weeklyWeeks:1.4,version:0 };
  await api(base+'/capacity',staffing);
  const committed = { ...p,status:'signed',signedDate:'2026-11-28',effortWeeks:20,deliveryStart:'2026-12-01',deliveryEnd:'2027-05-29' };
  await api(base+'/'+signed,committed);
  await api(base+'/'+deciding,{ ...p,status:'awaiting',companyName:'Example company',decision:'Approve delivery scope',
    effortWeeks:2,deliveryStart:'2027-02-28',deliveryEnd:'2027-03-01' });
  await api(base+'/'+missing,{ ...p,status:'proposed',proposalDate:'2026-11-15' });
  const summary = planning.summary(timestamp);
  assert.equal(summary.awaitingCount,1);
  assert.equal(summary.decisions[0].companyName,'Example company');
  assert.equal(summary.decisions[0].windowWeeks,1);
  assert.equal(summary.capacity.committedWeeks,10);
  assert.equal(summary.capacity.proposedWeeks,1);
  assert.equal(summary.capacity.unestimatedProposed,1);
  assert.equal(summary.capacity.unestimatedCommitted,0);
  assert.ok(Math.abs(summary.capacity.availableWeeks-18)<1e-9);
  assert.ok(Math.abs(summary.capacity.remainingWeeks-8)<1e-9);
  await api(base+'/'+signed,{ ...committed,effortWeeks:null,version:1 });
  assert.equal(planning.summary(timestamp).capacity.remainingWeeks,null);
  assert.equal(planning.summary(timestamp).capacity.unestimatedCommitted,1);
  assert.equal(planning.summary(Date.parse('2027-06-01T16:00Z')).capacity.unestimatedCommitted,0);
  const filtered = await api(base+'?status=awaiting');
  assert.deepEqual(filtered.rows.map(row=>row.id),[deciding]);
});
test('planning changes validate event ordering, validate terms, survive retries and preserve concurrent edits',async t => {
  const { applicant,api,db } = fixture(t);
  const id = applicant(), path = base+'/'+id;
  const { proposal }=await api(path);
  const pending = { ...proposal,status:'awaiting',decision:'Choose the product scope' };
  assert.equal((await api(path,pending)).proposal.version,1);
  assert.equal((await api(path,pending)).proposal.version,1);
  await assert.rejects(api(path,{ ...pending,scope:'Stale edit' }),{ status:409 });
  await assert.rejects(api(path,{ ...pending,version:1 },{ site:'https://elsewhere.invalid' }),{ status:403 });
  assert.equal((await api(path)).proposal.decision,pending.decision);
  db.prepare('INSERT INTO applicant_milestones VALUES (?, ?, ?)').run(id,'2026-10-01T19:00:00Z','2026-11-04T08:00:00Z');
  for (const change of [
    { status:'awaiting',decision:' ' },{ equity:101 },{ effortWeeks:-1 },{ deliveryStart:'2026-12-08' },
    { deliveryStart:'2026-12-08',deliveryEnd:'2026-12-01' },{ status:'proposed',proposalDate:'2026-11-02' },
    { status:'proposed',proposalDate:'2026-12-02' },{ status:'signed' },{ signedDate:'2026-11-08' },
    { status:'signed',proposalDate:'2026-11-08',signedDate:'2026-11-07' },{ status:'live' },
    { proposalDate:'2026-02-30' }
  ]) await assert.rejects(api(path,{ ...pending,...change,version:1 }),{ status:422 });
  assert.equal((await api(path,{ ...pending,version:1,status:'proposed',proposalDate:'2026-11-03' })).proposal.version,2);
  const terms = { asOf:'2026-11-01',weeklyWeeks:0,version:0 };
  assert.equal((await api(base+'/capacity',terms)).staffing.version,1);
  assert.equal((await api(base+'/capacity',terms)).staffing.version,1);
  await assert.rejects(api(base+'/capacity',{ ...terms,weeklyWeeks:2 }),{ status:409 });
  await assert.rejects(api(base+'/capacity',{ ...terms,weeklyWeeks:-1 }),{ status:422 });
  await assert.rejects(api(base+'/'+randomUUID()),{ status:404 });
});
