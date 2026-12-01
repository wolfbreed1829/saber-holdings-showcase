import { dialablePhone } from '/admin/discovery-contact.mjs';

const byId = id => document.getElementById(id);
const stages = new Map([['new', 'New'], ['review', 'In review'], ['discovery', 'Discovery'], ['partnership', 'Partnership review'], ['closed', 'Closed']]);
const callStatuses = new Map([['requested', 'Requested'], ['confirmed', 'Confirmed'], ['cancelled', 'Cancelled']]);
const dayFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const receivedFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'Etc/GMT+9' });
const callFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Etc/GMT+9' });
const fetchOptions = { cache: 'no-store', credentials: 'same-origin', redirect: 'manual' };
const filters = byId('filters');
const limit = 25;
const drafts = new Map();
const filterNames = ['stage', 'status', 'queue', 'owner'];
let staff = { currentId: null, members: [] };
let total = 0;
let offset = 0;
let reader;
let writer;

function message(text, error = false) {
  byId('notice').textContent = text;
  byId('notice').dataset.kind = error ? 'error' : 'status';
}

function clearRows() {
  byId('applicants').replaceChildren();
  byId('count').textContent = '';
  byId('empty').hidden = true;
}

function clearPrivate() {
  reader?.abort();
  writer?.abort();
  drafts.clear();
  staff = { currentId: null, members: [] };
  filters.reset();
  offset = total = 0;
  clearRows();
  byId('directory').hidden = true;
  byId('logout').hidden = true;
  message('');
}

function authorized(response) {
  const signedOut = response.type === 'opaqueredirect' || response.status === 401;
  if (!signedOut && response.status !== 403) return true;
  clearPrivate();
  byId('access').hidden = false;
  byId('retry').hidden = true;
  byId('login').hidden = !signedOut;
  byId('logout').hidden = signedOut;
  byId('access-title').textContent = signedOut ? 'Staff sign-in' : 'Access restricted';
  byId('access-message').textContent = signedOut ? 'Sign in with your authorized Microsoft account to view applicants.' : 'This Microsoft account does not have staff access. Sign out to use another account.';
  return false;
}

function validTracking(tracking) {
  return tracking && stages.has(tracking.stage) && typeof tracking.note === 'string' &&
    (tracking.ownerId === null || typeof tracking.ownerId === 'string') && typeof tracking.nextAction === 'string' &&
    Number.isSafeInteger(tracking.version) && tracking.version >= 0 &&
    (tracking.followUp === null || (typeof tracking.followUp === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(tracking.followUp) && Number.isFinite(Date.parse(tracking.followUp))));
}

function validApplicant(item) {
  return item && typeof item.id === 'string' && item.id && typeof item.name === 'string' && typeof item.email === 'string' &&
    callStatuses.has(item.status) && Number.isFinite(Date.parse(item.start)) && Number.isFinite(Date.parse(item.createdAt)) &&
    validTracking(item.tracking);
}

function contact(node, text, href) {
  if (!href) { node.textContent = text || 'Not provided'; return; }
  const link = document.createElement('a');
  link.textContent = text;
  link.href = href;
  node.append(link);
}

function emailLink(email) {
  const input = document.createElement('input');
  input.type = 'email';
  input.value = email;
  if (!email || input.value !== email || email.length > 254 || !input.validity.valid) return null;
  return 'mailto:' + email.split('@').map(encodeURIComponent).join('@');
}

function formatFollowUp(day) {
  return day ? dayFormat.format(new Date(day + 'T00:00:00Z')) : 'None';
}

function sameFields(a, b) {
  return a.stage === b.stage && a.followUp === b.followUp && a.note === b.note &&
    a.ownerId === b.ownerId && a.nextAction === b.nextAction;
}

function ownerName(id) {
  if (!id) return 'Unassigned';
  return staff.members.find(member => member.id === id)?.name ?? 'Former administrator';
}

function navigation() {
  const busy = Boolean(reader || writer);
  byId('directory').setAttribute('aria-busy', String(busy));
  byId('previous').disabled = busy || offset === 0;
  byId('next').disabled = busy || offset + limit >= total;
  for (const field of filters.elements) field.disabled = busy;
  byId('retry').disabled = busy;
}

function applicantRow(item) {
  const row = byId('applicant-template').content.firstElementChild.cloneNode(true);
  const find = selector => row.querySelector(selector);
  const form = find('.tracking-form');
  const feedback = find('.edit-feedback');
  const name = find('[data-name]');
  name.textContent = item.name;
  find('[data-received]').textContent = 'Received ' + receivedFormat.format(new Date(item.createdAt));
  const status = find('[data-status]');
  status.textContent = callStatuses.get(item.status);
  status.classList.add(item.status);
  const call = find('[data-call]');
  call.dateTime = item.start;
  call.textContent = callFormat.format(new Date(item.start)) + ' AKST';
  contact(find('[data-email]'), item.email, emailLink(item.email));
  const number = dialablePhone(item.phone);
  contact(find('[data-phone]'), item.phone, number && 'tel:' + number);
  find('[data-description]').textContent = item.description || 'Not provided';
  const callMonth = new Date(Date.parse(item.start) - 9 * 3600000).toISOString().slice(0, 7);
  find('[data-schedule]').href = '/admin/calls/?' + new URLSearchParams({ month: callMonth, request: item.id });
  find('[data-opportunity]').href = '/admin/planning/opportunity/?id=' + encodeURIComponent(item.id);
  find('[data-milestones]').href = '/admin/conversion/?applicant=' + encodeURIComponent(item.id);
  for (const [value, label] of stages) form.elements.stage.add(new Option(label, value));
  for (const member of staff.members) form.elements.ownerId.add(new Option(member.name, member.id));
  let latest = item.tracking;
  let base = drafts.get(item.id)?.base ?? latest;

  function writeFields(tracking) {
    form.elements.stage.value = tracking.stage;
    if (tracking.ownerId && ![...form.elements.ownerId.options].some(option => option.value === tracking.ownerId)) {
      form.elements.ownerId.add(new Option(ownerName(tracking.ownerId), tracking.ownerId));
    }
    form.elements.ownerId.value = tracking.ownerId ?? '';
    form.elements.nextAction.value = tracking.nextAction;
    form.elements.followUp.value = tracking.followUp || '';
    form.elements.note.value = tracking.note;
  }
  function values() {
    return { stage: form.elements.stage.value, followUp: form.elements.followUp.value || null, note: form.elements.note.value,
      ownerId: form.elements.ownerId.value || null, nextAction: form.elements.nextAction.value };
  }
  function update() {
    const conflict = base.version !== latest.version;
    const draft = values();
    if (conflict || !sameFields(draft, base)) drafts.set(item.id, { base, values: draft });
    else drafts.delete(item.id);
    find('[data-stage]').textContent = stages.get(latest.stage);
    find('[data-owner]').textContent = latest.ownerId ? 'Lead · ' + ownerName(latest.ownerId) : 'Unassigned';
    find('[data-follow]').textContent = latest.followUp ? 'Follow up ' + formatFollowUp(latest.followUp) : '';
    const panel = find('.conflict');
    panel.hidden = !conflict;
    if (conflict) {
      find('[data-saved-stage]').textContent = stages.get(latest.stage);
      find('[data-saved-owner]').textContent = ownerName(latest.ownerId);
      find('[data-saved-action]').textContent = latest.nextAction || 'None';
      find('[data-saved-date]').textContent = formatFollowUp(latest.followUp);
      find('[data-saved-note]').textContent = latest.note || 'None';
    }
    find('button[type=submit]').disabled = Boolean(writer) || conflict || sameFields(draft, base);
  }
  function announce(text, isError = false) {
    feedback.textContent = text;
    feedback.toggleAttribute('data-error', isError);
  }
  writeFields(drafts.get(item.id)?.values ?? latest);
  update();
  form.addEventListener('input', () => { announce(''); update(); });
  find('[data-use-saved]').addEventListener('click', () => {
    base = latest;
    writeFields(latest);
    update();
    announce('Saved details loaded.');
    form.elements.stage.focus();
  });
  find('[data-keep-edits]').addEventListener('click', () => {
    const merged = values();
    for (const key of ['stage', 'followUp', 'note', 'ownerId', 'nextAction']) {
      if (merged[key] === base[key]) merged[key] = latest[key];
    }
    base = latest;
    writeFields(merged);
    update();
    announce('Your edits are ready to save.');
    form.elements.stage.focus();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (writer || reader || base.version !== latest.version || !form.reportValidity()) return;
    const draft = values();
    if (sameFields(draft, base)) return;
    const controller = new AbortController();
    writer = controller;
    navigation();
    for (const field of form.elements) field.disabled = true;
    announce('Saving tracking…');
    try {
      const response = await fetch('/api/admin/applicants/' + encodeURIComponent(item.id), {
        ...fetchOptions, signal: controller.signal, method: 'PATCH',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...draft, version: base.version })
      });
      if (controller.signal.aborted || !authorized(response)) return;
      if (response.status === 422) {
        const result = await response.json();
        announce(result.error || 'Check these tracking details and try again.', true);
        return;
      }
      if (response.status !== 200 && response.status !== 409) throw new Error();
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!validTracking(data.tracking)) throw new Error();
      latest = data.tracking;
      if (response.status === 409) {
        update();
        announce('Your edits are still here. Review the saved details before continuing.', true);
        return;
      }
      base = latest;
      writeFields(latest);
      update();
      announce('Tracking saved.');
      if ((filters.elements.stage.value && filters.elements.stage.value !== latest.stage) || filters.elements.followUp.checked ||
          filters.elements.queue.value || filters.elements.owner.value) {
        writer = null;
        await loadDirectory('Tracking saved. The filtered directory has been refreshed.');
      }
    } catch {
      if (!controller.signal.aborted) announce('Could not verify the update. Your edits are still here. Try saving again.', true);
    } finally {
      if (writer === controller) writer = null;
      for (const field of form.elements) field.disabled = false;
      if (!controller.signal.aborted && row.isConnected) update();
      navigation();
    }
  });
  return row;
}

async function loadDirectory(announcement = '') {
  reader?.abort();
  const controller = new AbortController();
  reader = controller;
  navigation();
  clearRows();
  byId('retry').hidden = true;
  message('Loading applications…');
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  for (const name of ['q', ...filterNames]) {
    const value = filters.elements[name].value.trim();
    if (value) query.set(name, value);
  }
  if (filters.elements.followUp.checked) query.set('followUp', 'due');
  try {
    const response = await fetch('/api/admin/applicants?' + query, { ...fetchOptions, signal: controller.signal, headers: { Accept: 'application/json' } });
    if (controller.signal.aborted || !authorized(response)) return;
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (controller.signal.aborted) return;
    if (!Array.isArray(data.applicants) || !data.applicants.every(validApplicant) || !Number.isSafeInteger(data.total) || data.total < 0 ||
        !Array.isArray(data.staff?.members) || !data.staff.members.every(member => typeof member.id === 'string' && typeof member.name === 'string')) throw new Error();
    staff = data.staff;
    total = data.total;
    if (offset > 0 && offset >= total) {
      offset = total ? Math.floor((total - 1) / limit) * limit : 0;
      return loadDirectory(announcement);
    }
    byId('applicants').replaceChildren(...data.applicants.map(applicantRow));
    byId('count').textContent = total ? (offset + 1) + '–' + (offset + data.applicants.length) + ' of ' + total : '0 applications';
    byId('empty').textContent = ['q', ...filterNames, 'followUp'].some(name => query.has(name))
      ? 'No applications match these filters.' : 'No applications have been received yet.';
    byId('empty').hidden = data.applicants.length > 0;
    byId('directory').hidden = false;
    byId('logout').hidden = false;
    byId('access').hidden = true;
    message(announcement);
  } catch {
    if (controller.signal.aborted) return;
    clearRows();
    byId('directory').hidden = true;
    byId('access').hidden = true;
    byId('retry').hidden = false;
    message('Could not load the applicant directory. Try again.', true);
  } finally {
    if (reader === controller) reader = null;
    navigation();
  }
}

function restoreFilters() {
  const params = new URLSearchParams(location.search);
  for (const name of filterNames) {
    const select = filters.elements[name];
    const value = params.get(name);
    select.value = [...select.options].some(option => option.value === value) ? value : '';
  }
  filters.elements.followUp.checked = params.get('followUp') === 'due';
  byId('login').href = '/.auth/login/aad?' + new URLSearchParams({ post_login_redirect_uri: location.pathname + location.search });
}

function search() {
  const params = new URLSearchParams();
  for (const name of filterNames) if (filters.elements[name].value) params.set(name, filters.elements[name].value);
  if (filters.elements.followUp.checked) params.set('followUp', 'due');
  history.replaceState(null, '', location.pathname + (params.size ? '?' + params : ''));
  restoreFilters();
  offset = 0;
  void loadDirectory();
}
filters.addEventListener('submit', event => { event.preventDefault(); search(); });
for (const field of [...filterNames, 'followUp']) filters.elements[field].addEventListener('change', search);
byId('previous').addEventListener('click', () => { offset = Math.max(0, offset - limit); void loadDirectory(); });
byId('next').addEventListener('click', () => { offset += limit; void loadDirectory(); });
byId('retry').addEventListener('click', () => void loadDirectory());
window.addEventListener('pagehide', clearPrivate);
window.addEventListener('pageshow', event => { if (event.persisted) { restoreFilters(); void loadDirectory(); } });
restoreFilters();
void loadDirectory();
