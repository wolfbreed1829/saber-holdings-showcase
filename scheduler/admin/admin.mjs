import { dialablePhone } from '/admin/discovery-contact.mjs';

const byId = (id) => document.getElementById(id);
const alaskaTime = { timeZone: 'Etc/GMT+9' };
const dayFormat = new Intl.DateTimeFormat('en-US', { ...alaskaTime, weekday: 'short', month: 'short', day: 'numeric' });
const hourFormat = new Intl.DateTimeFormat('en-US', { ...alaskaTime, hour: 'numeric', minute: '2-digit' });
const monthFormat = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const statusLabels = new Map([['requested', 'Requested'], ['confirmed', 'Confirmed'], ['cancelled', 'Cancelled']]);
const months = ['previous', 'next', 'refresh'];

const initialQuery = new URLSearchParams(location.search);
const linkedMonth = initialQuery.get('month');
let month = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(linkedMonth) ? linkedMonth : new Date(Date.now() - 9 * 3600000).toISOString().slice(0, 7);
let linkedRequest = initialQuery.get('request');
byId('login').href = '/.auth/login/aad?' + new URLSearchParams({ post_login_redirect_uri: location.pathname + location.search });
let requests = [];
let cancelTarget = null;
let activeRequest = null;
let busy = false;

function element(tag, content, className) {
  const item = document.createElement(tag);
  item.textContent = content;
  if (className) item.className = className;
  return item;
}

function notice(message, kind = 'status') {
  byId('notice').textContent = message;
  byId('notice').dataset.kind = kind;
}

function setBusy(value) {
  busy = value;
  byId('workspace').setAttribute('aria-busy', String(value));
  for (const id of months) byId(id).disabled = value;
  for (const button of byId('requests').querySelectorAll('button')) button.disabled = value;
  byId('retry').disabled = value;
}

function clearRows() {
  requests = [];
  byId('requests').replaceChildren();
  byId('requested-count').textContent = '—';
  byId('confirmed-count').textContent = '—';
  byId('empty').hidden = true;
  dismissCancel();
}

function showAccess(code) {
  clearRows();
  byId('workspace').hidden = true;
  byId('retry').hidden = true;
  byId('access').hidden = false;
  const needsLogin = code === 401;
  byId('login').hidden = !needsLogin;
  byId('logout').hidden = needsLogin;
  byId('access-title').textContent = needsLogin ? 'Staff sign-in' : 'Access restricted';
  byId('access-message').textContent = needsLogin
    ? 'Sign in with your authorized Microsoft account to manage requests.'
    : 'This Microsoft account does not have scheduler access. Sign out to use another account.';
  notice('');
}

function checkAccess(response) {
  if (response.type === 'opaqueredirect' || response.status === 401) {
    showAccess(401);
    return false;
  }
  if (response.status === 403) {
    showAccess(403);
    return false;
  }
  return true;
}

function validRequest(item) {
  return item && typeof item.id === 'string' && item.id.length > 0 &&
    typeof item.name === 'string' && typeof item.email === 'string' &&
    typeof item.start === 'string' && Number.isFinite(Date.parse(item.start)) &&
    statusLabels.has(item.status);
}

function action(label, id, destructive = false) {
  const button = element('button', label, destructive ? 'destructive' : '');
  button.type = 'button';
  button.dataset.requestId = id;
  button.dataset.action = destructive ? 'cancelled' : 'confirmed';
  return button;
}

function contactLine(item) {
  const line = element('div', '', 'contact-line');
  line.append(element('span', item.email, 'email'));
  const address = document.createElement('input');
  address.type = 'email';
  address.required = true;
  address.value = item.email;
  if (address.value === item.email && item.email.length <= 254 && address.validity.valid) {
    const draft = element('a', 'Email applicant');
    const recipient = item.email.split('@').map(encodeURIComponent).join('@');
    draft.href = 'mailto:' + recipient + '?subject=Saber%20Holdings%20discovery%20call';
    draft.setAttribute('aria-label', 'Email applicant ' + item.name);
    line.append(draft);
  }
  return line;
}

function requestRow(item) {
  const row = element('li', '', 'request');
  row.id = 'call-' + item.id;
  row.tabIndex = -1;
  const date = new Date(item.start);
  const time = element('time', '');
  time.dateTime = item.start;
  time.append(element('strong', dayFormat.format(date)), element('span', hourFormat.format(date), 'time'));
  const person = element('div', '', 'person');
  person.append(element('strong', item.name), contactLine(item));
  if (item.phone) {
    const line = element('div', '', 'contact-line');
    const dial = dialablePhone(item.phone);
    const number = element(dial ? 'a' : 'span', item.phone);
    if (dial) {
      number.href = 'tel:' + dial;
      number.setAttribute('aria-label', 'Call ' + item.name + ' at ' + item.phone);
    }
    line.append(element('span', 'Phone', 'contact-label'), number);
    person.append(line);
  }
  const actions = element('div', '', 'actions');
  actions.setAttribute('role', 'group');
  actions.setAttribute('aria-label', 'Actions for ' + item.name);
  if (item.status === 'requested') actions.append(action('Confirm', item.id));
  if (item.status !== 'cancelled') actions.append(action('Cancel', item.id, true));
  row.append(time, person, element('span', statusLabels.get(item.status), 'status ' + item.status), actions);
  if (item.description) {
    const details = element('div', '', 'request-description');
    details.append(element('strong', 'Founder’s description'), element('p', item.description));
    row.append(details);
  } else if (!item.phone) {
    row.append(element('p', 'Phone and description were not collected on this earlier request.', 'request-description legacy'));
  }
  return row;
}

function displayRequests() {
  requests.sort((left, right) => Date.parse(left.start) - Date.parse(right.start) || left.id.localeCompare(right.id));
  byId('requested-count').textContent = String(requests.filter((entry) => entry.status === 'requested').length);
  byId('confirmed-count').textContent = String(requests.filter((entry) => entry.status === 'confirmed').length);
  byId('requests').replaceChildren(...requests.map(requestRow));
  byId('empty').hidden = requests.length > 0;
  byId('workspace').hidden = false;
  byId('access').hidden = true;
  byId('retry').hidden = true;
  byId('logout').hidden = false;
  byId('month').textContent = monthFormat.format(new Date(month + '-15T12:00:00Z'));
}

const fetchOptions = { cache: 'no-store', credentials: 'same-origin', redirect: 'manual' };

async function loadRequests(announcement = '') {
  activeRequest?.abort();
  const controller = new AbortController();
  activeRequest = controller;
  clearRows();
  setBusy(true);
  byId('retry').hidden = true;
  byId('month').textContent = monthFormat.format(new Date(month + '-15T12:00:00Z'));
  notice('Loading requests…');
  try {
    const response = await fetch('/api/admin/requests?month=' + encodeURIComponent(month), {
      ...fetchOptions, signal: controller.signal, headers: { Accept: 'application/json' }
    });
    if (controller.signal.aborted || !checkAccess(response)) return;
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (controller.signal.aborted) return;
    if (!Array.isArray(data.requests) || !data.requests.every(validRequest)) throw new Error();
    requests = data.requests;
    displayRequests();
    notice(announcement);
    if (linkedRequest) {
      byId('call-' + linkedRequest)?.focus();
      linkedRequest = null;
    }
  } catch {
    if (controller.signal.aborted) return;
    clearRows();
    byId('workspace').hidden = true;
    byId('access').hidden = true;
    byId('retry').hidden = false;
    notice('Could not load this month’s requests. Try again.', 'error');
  } finally {
    if (activeRequest === controller) {
      activeRequest = null;
      setBusy(false);
    }
  }
}

function dismissCancel() {
  cancelTarget = null;
  byId('cancel-detail').textContent = '';
  if (byId('cancel-dialog').open) byId('cancel-dialog').close();
}

function askCancel(item) {
  cancelTarget = item.id;
  const date = new Date(item.start);
  byId('cancel-detail').textContent = 'Cancelling the call for ' + item.name + ' on ' +
    dayFormat.format(date) + ' at ' + hourFormat.format(date) + ' Alaska Standard Time releases the slot for booking.';
  byId('cancel-dialog').showModal();
}

async function changeStatus(id, status) {
  if (busy) return;
  const item = requests.find((entry) => entry.id === id);
  if (!item || item.status === 'cancelled' || item.status === status) return;
  setBusy(true);
  notice('Saving the request…');
  const controller = new AbortController();
  activeRequest = controller;
  try {
    const response = await fetch('/api/admin/requests/' + encodeURIComponent(id), {
      ...fetchOptions, method: 'PATCH', signal: controller.signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status })
    });
    if (controller.signal.aborted || !checkAccess(response)) return;
    if (response.status === 409) {
      await loadRequests('This request changed. The list has been refreshed.');
      return;
    }
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (controller.signal.aborted) return;
    if (!validRequest(data.request) || data.request.id !== id || data.request.status !== status) throw new Error();
    requests = requests.map((entry) => entry.id === id ? data.request : entry);
    displayRequests();
    notice(status === 'confirmed' ? 'Request confirmed.' : 'Request cancelled. The slot has been released.');
    byId('list-title').focus({ preventScroll: true });
  } catch {
    if (controller.signal.aborted) return;
    await loadRequests('The update could not be verified. Check the refreshed status before trying again.');
  } finally {
    if (activeRequest === controller) {
      activeRequest = null;
      setBusy(false);
    }
  }
}

function moveMonth(delta) {
  if (busy) return;
  const date = new Date(month + '-15T12:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + delta);
  month = date.toISOString().slice(0, 7);
  linkedRequest = null;
  history.replaceState(null, '', location.pathname + '?' + new URLSearchParams({ month }));
  byId('login').href = '/.auth/login/aad?' + new URLSearchParams({ post_login_redirect_uri: location.pathname + location.search });
  void loadRequests();
}

byId('previous').addEventListener('click', () => moveMonth(-1));
byId('next').addEventListener('click', () => moveMonth(1));
byId('refresh').addEventListener('click', () => void loadRequests('Requests refreshed.'));
byId('retry').addEventListener('click', () => void loadRequests());
byId('requests').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-request-id]');
  if (!button || busy) return;
  const item = requests.find((entry) => entry.id === button.dataset.requestId);
  if (!item) return;
  if (button.dataset.action === 'cancelled') askCancel(item);
  else void changeStatus(item.id, 'confirmed');
});
byId('keep').addEventListener('click', dismissCancel);
byId('release').addEventListener('click', () => {
  const id = cancelTarget;
  dismissCancel();
  if (id !== null) void changeStatus(id, 'cancelled');
});
byId('cancel-dialog').addEventListener('cancel', dismissCancel);
window.addEventListener('pagehide', () => {
  activeRequest?.abort();
  clearRows();
  byId('workspace').hidden = true;
  notice('');
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) void loadRequests();
});

void loadRequests();
