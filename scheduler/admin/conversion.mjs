const byId = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const id = params.get('applicant');
const periods = ['today', 'week', 'month', 'year'];
const period = periods.includes(params.get('period')) ? params.get('period') : 'month';
const stageLabels = { new: 'New', review: 'In review', discovery: 'Discovery', partnership: 'Partnership review', closed: 'Closed' };
const milestoneLabels = { signups: 'Signed up', firstResponse: 'Received a first response', discovery: 'Completed discovery', proposal: 'Received a proposal', signed: 'Signed a partnership' };
const timingLabels = { response: 'Signup to first response', discovery: 'First response to discovery', proposal: 'Discovery to proposal', signing: 'Proposal to signature' };
const countFormat = new Intl.NumberFormat('en-US');
const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'Etc/GMT+9' });
const dayFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const options = { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' };
const localInput = value => value ? new Date(Date.parse(value) - 9 * 3_600_000).toISOString().slice(0, 19) : '';
let applicant = null;

function hidePrivate() {
  applicant = null;
  for (const item of ['report', 'editor', 'back', 'logout', 'login', 'reload', 'access']) byId(item).hidden = true;
  for (const item of ['context', 'milestone-rows', 'timing-rows', 'stages', 'coverage', 'proposal-date', 'signed-date', 'feedback']) byId(item).replaceChildren();
  byId('heading').textContent = id ? 'Applicant milestones' : 'Applicant conversion';
  byId('edit-form').reset();
  byId('planning').href = '/admin/planning/';
}

async function request(path, changes = {}) {
  const response = await fetch(path, { ...options, ...changes });
  if (response.status === 401 || response.status === 403 || response.type === 'opaqueredirect') {
    hidePrivate();
    const login = response.status !== 403;
    byId('access').hidden = false;
    byId('login').hidden = !login;
    byId('logout').hidden = login;
    byId('login').href = '/.auth/login/aad?post_login_redirect_uri=' + encodeURIComponent(location.pathname + location.search);
    byId('notice').textContent = login ? 'Sign in with your approved Microsoft work account.' : 'This account does not have access to the staff portal.';
    return null;
  }
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'The report could not be loaded.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function row(label, ...values) {
  const tr = document.createElement('tr');
  const th = document.createElement('th');
  th.scope = 'row';
  th.textContent = label;
  tr.append(th);
  for (const value of values) {
    const cell = document.createElement('td');
    cell.textContent = value;
    tr.append(cell);
  }
  return tr;
}

function duration({ median, unit }) {
  if (median === null) return '—';
  if (unit === 'hours' && median > 0 && median < 1) return number.format(median * 60) + ' min';
  return number.format(median) + (unit === 'hours' ? ' hr' : median === 1 ? ' day' : ' days');
}

function renderReport(data) {
  const total = data.counts.signups;
  const first = dateFormat.format(new Date(data.start));
  const last = dateFormat.format(new Date(data.end));
  byId('context').textContent = (first === last ? first : first + ' – ' + last) + ' · Alaska Standard Time';
  byId('window').value = data.key;
  byId('milestone-rows').replaceChildren(...Object.entries(milestoneLabels).map(([key, label]) =>
    row(label, countFormat.format(data.counts[key]), total ? percent.format(data.counts[key] / total) : '—')));
  byId('timing-rows').replaceChildren(...Object.entries(timingLabels).map(([key, label]) =>
    row(label, duration(data.timings[key]), countFormat.format(data.timings[key].samples))));
  byId('coverage').textContent = !total ? 'No applicants signed up in this period.' :
    'Milestone dates recorded for ' + countFormat.format(data.applicantsWithHistory) + ' of ' + countFormat.format(total) + ' applicants. Earlier activity may be unrecorded.';
  byId('stages').replaceChildren(...Object.entries(stageLabels).map(([key, label]) => {
    const group = document.createElement('div');
    const term = document.createElement('dt');
    term.textContent = label;
    const dd = document.createElement('dd');
    const meter = document.createElement('progress');
    meter.setAttribute('aria-hidden', 'true');
    meter.max = total || 1;
    meter.value = data.stages[key];
    const value = document.createElement('span');
    value.textContent = countFormat.format(data.stages[key]);
    dd.append(meter, value);
    group.append(term, dd);
    return group;
  }));
  byId('report').hidden = false;
}

function renderApplicant(data) {
  applicant = data.applicant;
  byId('heading').textContent = applicant.name;
  byId('context').textContent = 'Applicant milestones · Signed up ' + dateFormat.format(new Date(applicant.createdAt));
  byId('first-response').value = localInput(applicant.firstResponseAt);
  byId('discovery').value = localInput(applicant.discoveryAt);
  for (const [element, date] of [['proposal-date', applicant.proposalDate], ['signed-date', applicant.signedDate]]) {
    byId(element).textContent = date ? dayFormat.format(new Date(date + 'T00:00:00Z')) : 'Unrecorded';
  }
  byId('planning').href = '/admin/planning/opportunity/?id=' + encodeURIComponent(applicant.id);
  byId('editor').hidden = false;
  byId('save').disabled = false;
}

async function load() {
  hidePrivate();
  byId('notice').textContent = 'Loading…';
  try {
    const data = await request(id !== null ? '/api/admin/milestones/' + encodeURIComponent(id) : '/api/admin/conversion?period=' + period);
    if (!data) return;
    if (id !== null) renderApplicant(data);
    else renderReport(data);
    byId('notice').textContent = '';
    byId('back').hidden = byId('logout').hidden = false;
  } catch (error) {
    byId('notice').textContent = error.status ? error.message : 'The staff report could not be loaded. Try again.';
    byId('access').hidden = false;
    byId('reload').hidden = error.status === 404;
    byId('back').hidden = false;
  }
}

// Return the exact stored timestamp if the control is unchanged, including any fractional seconds.
function readInstant(control, previous) {
  if (!control.value) return null;
  const original = localInput(previous);
  const time = new Date(control.value + '-09:00').toISOString();
  return original && time === new Date(original + '-09:00').toISOString() ? previous : time;
}

byId('edit-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!applicant || byId('save').disabled) return;
  byId('save').disabled = true;
  byId('feedback').textContent = 'Saving…';
  try {
    const body = {
      firstResponseAt: readInstant(byId('first-response'), applicant.firstResponseAt),
      discoveryAt: readInstant(byId('discovery'), applicant.discoveryAt), version: applicant.version
    };
    const data = await request('/api/admin/milestones/' + encodeURIComponent(applicant.id), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!data) return;
    renderApplicant(data);
    byId('feedback').textContent = 'Milestones saved.';
  } catch (error) {
    byId('feedback').textContent = error.status ? error.message : 'Unable to save milestones. Try again.';
    if (error.status === 409) {
      byId('reload').hidden = byId('access').hidden = false;
      byId('reload').focus();
    } else byId('save').disabled = false;
  }
});
byId('reload').addEventListener('click', load);
byId('window').addEventListener('change', event => { location.assign('/admin/conversion/?period=' + event.target.value); });
byId('cohort').addEventListener('submit', event => event.preventDefault());
window.addEventListener('pagehide', hidePrivate);
window.addEventListener('pageshow', event => { if (event.persisted) load(); });
load();
