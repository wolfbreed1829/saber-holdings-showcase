const byId = id => document.getElementById(id);
const base = '/api/admin/planning';
const detail = Boolean(byId('opportunity-form'));
const params = new URLSearchParams(location.search);
const applicantId = params.get('id') || '';
const states = { draft: 'Draft', awaiting: 'Awaiting decision', proposed: 'Proposal sent', signed: 'Signed', declined: 'Declined' };
const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const dayFormat = new Intl.DateTimeFormat('en-US', { timeZone:'UTC', month:'short', day:'numeric', year:'numeric' });
const dayText = value => dayFormat.format(new Date(value + 'T00:00:00Z'));
const effortText = value => value === null ? 'Unestimated' : format.format(value) + ' engineer-weeks';
const opportunityUrl = id => '/admin/planning/opportunity/?' + new URLSearchParams({ id });
const forms = { capacity: byId('staffing-form'), opportunity: byId('opportunity-form') };
let latest, offset = 0, loading = false;
function make(tag, content, cls) {
  const element = document.createElement(tag);
  if (content !== undefined) element.textContent = content;
  if (cls) element.className = cls;
  return element;
}
async function api(path, options) {
  const response = await fetch(path, { cache: 'no-store', ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || 'Unable to load partnership planning. Try again.');
    error.status = response.status;
    throw error;
  }
  return data;
}
function errorScreen(error) {
  latest = null;
  byId('content').hidden = true;
  const auth = [401,403].includes(error.status);
  byId('retry').hidden = auth || error.status === 404;
  byId('signin').hidden = error.status !== 401;
  byId('logout').hidden = error.status === 401;
  byId('signin').href = '/.auth/login/aad?' + new URLSearchParams({ post_login_redirect_uri: location.pathname + location.search });
  byId('notice').textContent = error.status === 401 ? 'Sign in with your approved Microsoft work account.' :
    error.status === 403 ? 'This account does not have access to partnership planning.' : error.message;
  if (detail) { byId('title').textContent = 'Partnership opportunity'; document.title = 'Partnership opportunity | Saber Holdings'; }
}
function fillForm(form, record) {
  for (const control of form.elements) {
    if (control.name && Object.hasOwn(record,control.name)) control.value = record[control.name] ?? '';
  }
}
function renderOpportunity(data) {
  const { applicant, proposal, capacity, windowWeeks } = data;
  const label = proposal.companyName || applicant.name;
  document.title = label + ' | Saber Holdings';
  byId('title').textContent = label;
  byId('founder-name').textContent = applicant.name;
  const received = new Date(Date.parse(applicant.createdAt) - 9 * 3600000).toISOString().slice(0,10);
  byId('received').textContent = 'Applied ' + dayText(received);
  byId('milestones-link').href = '/admin/conversion/?' + new URLSearchParams({ applicant:applicant.id });
  byId('impact').textContent = effortText(windowWeeks);
  let note = 'Enter effort and delivery dates to estimate this opportunity’s share of the next 90 days.';
  if (windowWeeks !== null) {
    if (proposal.status === 'signed') note = 'Included in signed commitments for this forecast.';
    else if (proposal.status === 'declined') note = 'Excluded from the current forecast.';
    else if (capacity.remainingWeeks !== null) {
      const rest = capacity.remainingWeeks - windowWeeks;
      note = rest < 0 ? 'Signing would exceed available capacity by ' + effortText(-rest) + '.' :
        'Signing would leave ' + effortText(rest) + ' available.';
    } else note = 'Set team availability and estimate signed commitments to see the effect of signing.';
  }
  byId('impact-detail').textContent = note;
  fillForm(forms.opportunity,proposal);
  for (const name of ['signedDate','proposalDate']) {
    forms.opportunity.elements.namedItem(name).min = received;
    forms.opportunity.elements.namedItem(name).max = capacity.from;
  }
  applyRequirements();
}
function applyRequirements() {
  const fields = forms.opportunity.elements;
  const status = fields.namedItem('status').value;
  fields.namedItem('decision').required = status === 'awaiting';
  fields.namedItem('proposalDate').required = status === 'proposed';
  fields.namedItem('signedDate').required = status === 'signed';
  fields.namedItem('deliveryStart').required = Boolean(fields.namedItem('deliveryEnd').value);
  fields.namedItem('deliveryEnd').required = Boolean(fields.namedItem('deliveryStart').value);
  fields.namedItem('deliveryEnd').min = fields.namedItem('deliveryStart').value;
}
function renderList(data) {
  const { capacity: c, staffing, rows, total, limit } = data;
  byId('forecast-window').textContent = dayText(c.from) + ' – ' + dayText(c.through) + ' · Engineer-weeks';
  const metrics = [
    ['Team capacity',c.availableWeeks],['Signed commitments',c.committedWeeks],['Proposed work',c.proposedWeeks],
    [c.remainingWeeks !== null && c.remainingWeeks < 0 ? 'Over capacity by' : 'Available to commit',c.remainingWeeks === null ? null : Math.abs(c.remainingWeeks)]
  ];
  byId('metrics').replaceChildren(...metrics.map(([label,value]) => {
    const row = make('div');
    row.append(make('dt',label),make('dd',value === null ? '—' : format.format(value)));
    return row;
  }));
  const notes = [];
  notes.push(c.asOf ? 'Team availability as of ' + dayText(c.asOf) + '.' : 'Enter team availability to calculate remaining capacity.');
  if (c.unestimatedCommitted || c.unestimatedProposed) {
    notes.push('Missing estimates or delivery dates: ' + c.unestimatedCommitted + ' signed, ' + c.unestimatedProposed + ' proposed.');
  }
  notes.push('Estimates spread evenly over delivery dates. Proposed work includes opportunities awaiting a decision and proposals sent.');
  byId('coverage').textContent = notes.join(' ');
  fillForm(forms.capacity, { weeklyWeeks: staffing.weeklyWeeks, asOf: staffing.asOf ?? c.from });
  forms.capacity.elements.namedItem('asOf').max = c.from;
  const list = byId('opportunity-list');
  list.replaceChildren(...rows.map(row => {
    const item = make('li'), name = make('span'), anchor = make('a',undefined,'deal-row');
    anchor.href = opportunityUrl(row.id);
    name.append(make('strong',row.companyName || row.name));
    if (row.companyName) name.append(make('small',row.name));
    const arrow = make('span','↗','arrow');
    arrow.setAttribute('aria-hidden','true');
    anchor.append(name,make('span',row.decision || row.scope || '', 'detail'),make('span',states[row.status],'status'),arrow);
    item.append(anchor);
    return item;
  }));
  byId('empty').textContent = rows.length ? '' : byId('status-filter').value ?
    'No opportunities with this decision status.' : 'No opportunities recorded. Open an applicant to start a partnership opportunity.';
  byId('paging').hidden = total <= limit && offset === 0;
  byId('prev').disabled = offset === 0;
  byId('next').disabled = offset + limit >= total;
  byId('page-count').textContent = total ? (offset + 1) + '–' + (offset + rows.length) + ' of ' + total : '0 opportunities';
}
async function load() {
  if (loading) return;
  loading = true;
  if (!detail) byId('status-filter').disabled = true;
  try {
    if (detail && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(applicantId)) throw Object.assign(new Error('Choose an applicant to open a partnership opportunity.'),{ status:404 });
    const url = detail ? base + '/' + applicantId : base + '?' + new URLSearchParams({ status: byId('status-filter').value, offset });
    latest = await api(url);
    if (detail) renderOpportunity(latest);
    else renderList(latest);
    byId('notice').textContent = '';
    byId('retry').hidden = byId('signin').hidden = true;
    byId('logout').hidden = byId('content').hidden = false;
  } catch (error) { errorScreen(error); }
  finally { loading = false; if (!detail) byId('status-filter').disabled = false; }
}
function setCapacityOpen(show) {
  forms.capacity.hidden = !show;
  byId('edit-capacity').setAttribute('aria-expanded',String(show));
  if (show) forms.capacity.elements.namedItem('weeklyWeeks').focus();
}
async function save(event) {
  event.preventDefault();
  if (!latest || loading) return;
  const form = event.currentTarget, button = form.querySelector('[type="submit"]');
  if (button.disabled) return;
  const message = byId(detail ? 'proposal-message' : 'capacity-message');
  const data = Object.fromEntries(new FormData(form));
  for (const key of ['equity','effortWeeks','weeklyWeeks']) {
    if (key in data) data[key] = data[key] === '' ? null : Number(data[key]);
  }
  for (const key of ['deliveryStart','deliveryEnd','proposalDate','signedDate']) if (data[key] === '') data[key] = null;
  data.version = detail ? latest.proposal.version : latest.staffing.version;
  message.textContent = 'Saving…';
  button.disabled = true;
  try {
    const result = await api(base + '/' + (detail ? applicantId : 'capacity'), { method: 'PATCH',
      headers: { 'Content-Type':'application/json' }, body:JSON.stringify(data) });
    if (detail) { latest = result; renderOpportunity(result); }
    else { setCapacityOpen(false); await load(); }
    message.textContent = 'Changes saved.';
    if (!detail && latest) byId('notice').textContent = 'Team capacity updated.';
  } catch (error) {
    if ([401,403].includes(error.status)) errorScreen(error);
    else {
      message.textContent = error.message;
      if (error.status === 409) {
        const reload = make('button','Reload saved details');
        reload.type = 'button';
        reload.addEventListener('click',async () => { await load(); message.textContent = 'Saved details loaded.'; });
        message.append(' ',reload);
      }
    }
  } finally { button.disabled = false; }
}
byId('retry').addEventListener('click',load);
if (detail) {
  forms.opportunity.addEventListener('input',applyRequirements);
  forms.opportunity.addEventListener('submit',save);
} else {
  const filter = byId('status-filter');
  if (Object.hasOwn(states,params.get('status'))) filter.value = params.get('status');
  filter.addEventListener('change',() => { offset = 0; history.replaceState(null,'',location.pathname + (filter.value ? '?status=' + filter.value : '')); load(); });
  byId('prev').addEventListener('click',() => { if (!loading) { offset = Math.max(0,offset - latest.limit); load(); } });
  byId('next').addEventListener('click',() => { if (!loading) { offset += latest.limit; load(); } });
  byId('edit-capacity').addEventListener('click',() => { byId('capacity-message').textContent = ''; setCapacityOpen(forms.capacity.hidden); });
  byId('cancel-capacity').addEventListener('click',() => { renderList(latest); setCapacityOpen(false); byId('edit-capacity').focus(); });
  forms.capacity.addEventListener('submit',save);
}
load();
