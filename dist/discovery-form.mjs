import { alaskaDate, isBookableStart, isOpenMonth, scheduleHoliday, shiftMonth, slotsForDate } from './discovery-schedule.mjs';

const displayMonth = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
const displayDay = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const displayTime = new Intl.DateTimeFormat('en-US', { timeZone: 'Etc/GMT+9', hour: 'numeric', minute: '2-digit' });
const dayName = date => displayDay.format(new Date(date + 'T00:00:00Z'));

function setupCalendar(form) {
  const find = selector => form.querySelector(selector);
  const prev = find('[data-calendar-prev]');
  const next = find('[data-calendar-next]');
  const monthTitle = find('[data-calendar-month]');
  const days = find('[data-calendar-days]');
  const times = find('[data-calendar-slots]');
  const slotHeading = find('[data-slot-heading]');
  const status = find('[data-calendar-status]');
  const retry = find('[data-calendar-retry]');
  const formStatus = find('[data-form-status]');
  const submit = find('[type=submit]');
  const api = form.dataset.apiBase?.trim().replace(/\/+$/, '');
  let clockOffset = 0;
  const now = () => Date.now() + clockOffset;
  let month = alaskaDate().slice(0, 7);
  let chosenDay = '';
  let chosenTime = '';
  let reserved = new Set();
  let daySlots = new Map();
  let ready = false;
  let sending = false;
  let booked = false;
  let attempt = null;
  let uncertain = false;
  let readRequest;
  let lastRead = 0;
  form.elements.name.addEventListener('input', () => form.elements.name.setCustomValidity(''));

  function clearAttempt() {
    attempt = null;
    uncertain = false;
    formStatus.textContent = '';
    controls();
  }
  form.elements.name.addEventListener('input', clearAttempt);
  form.elements.email.addEventListener('input', clearAttempt);

  function controls() {
    submit.disabled = sending || booked || (!uncertain && (!ready || !chosenTime));
    submit.textContent = booked ? 'Request received' : uncertain ? 'Retry request' : 'Request discovery call';
    prev.disabled = sending || booked || !isOpenMonth(shiftMonth(month, -1), now());
    next.disabled = sending || booked || !isOpenMonth(shiftMonth(month, 1), now());
    form.elements.name.readOnly = form.elements.email.readOnly = sending;
    form.setAttribute('aria-busy', String(sending));
  }

  function drawTimes() {
    const focusedTime = times.contains(document.activeElement) ? document.activeElement.dataset.start : null;
    times.replaceChildren();
    slotHeading.textContent = chosenDay ? dayName(chosenDay) : 'Available times';
    for (const start of daySlots.get(chosenDay) ?? []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'calendar-slot';
      button.dataset.start = start;
      button.textContent = displayTime.format(new Date(start));
      button.setAttribute('aria-pressed', String(chosenTime === start));
      button.disabled = sending || booked;
      times.append(button);
    }
    if (focusedTime) {
      const focus = times.querySelector('[data-start="' + focusedTime + '"]:enabled') || times.querySelector('button:enabled');
      focus?.focus({ preventScroll: true });
    }
    controls();
  }

  function drawDays() {
    const [year, number] = month.split('-').map(Number);
    const first = new Date(Date.UTC(year, number - 1, 1));
    const lastDay = new Date(Date.UTC(year, number, 0)).getUTCDate();
    const today = alaskaDate(now());
    const nodes = document.createDocumentFragment();
    const focusedDate = days.contains(document.activeElement) ? document.activeElement.dataset.date : '';
    monthTitle.textContent = displayMonth.format(first);
    for (const weekday of ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']) {
      const header = document.createElement('span');
      header.className = 'calendar-weekday';
      header.textContent = weekday;
      header.setAttribute('aria-hidden', 'true');
      nodes.append(header);
    }
    for (let index = 0; index < first.getUTCDay(); index++) {
      const space = document.createElement('span');
      space.className = 'calendar-empty';
      space.setAttribute('aria-hidden', 'true');
      nodes.append(space);
    }
    daySlots = new Map();
    for (let day = 1; day <= lastDay; day++) {
      const date = month + '-' + String(day).padStart(2, '0');
      const open = ready ? slotsForDate(date, now()).filter(slot => !reserved.has(slot)) : [];
      if (open.length) daySlots.set(date, open);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'calendar-day';
      button.dataset.date = date;
      button.textContent = day;
      button.disabled = !open.length || sending || booked;
      button.tabIndex = -1;
      const holiday = scheduleHoliday(date);
      button.setAttribute('aria-label', dayName(date) + (holiday ? ', ' + holiday : ''));
      if (holiday) button.title = holiday;
      if (date === today) button.setAttribute('aria-current', 'date');
      nodes.append(button);
    }
    if (!daySlots.has(chosenDay)) chosenDay = '';
    if (!daySlots.get(chosenDay)?.includes(chosenTime)) chosenTime = '';
    days.replaceChildren(nodes);
    days.querySelectorAll('button').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.date === chosenDay));
    });
    const entry = days.querySelector('[data-date="' + (focusedDate || chosenDay) + '"]:enabled') || days.querySelector('button:enabled');
    if (entry) {
      entry.tabIndex = 0;
      if (focusedDate) entry.focus({ preventScroll: true });
    }
    drawTimes();
  }

  function selectDay(button) {
    if (!ready || sending || booked || button.disabled) return;
    if (button.dataset.date === chosenDay) return;
    chosenDay = button.dataset.date;
    chosenTime = '';
    for (const day of days.querySelectorAll('button')) {
      day.setAttribute('aria-pressed', String(day === button));
      day.tabIndex = day === button ? 0 : -1;
    }
    formStatus.textContent = '';
    clearAttempt();
    status.textContent = 'Choose a time for your call.';
    drawTimes();
  }

  days.addEventListener('click', event => {
    const day = event.target.closest('button[data-date]');
    if (day) selectDay(day);
  });
  days.addEventListener('keydown', event => {
    const day = event.target.closest('button[data-date]');
    if (!day) return;
    const buttons = [...days.querySelectorAll('button')];
    const index = buttons.indexOf(day);
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 7, ArrowUp: -7 }[event.key];
    let target;
    if (step) {
      for (let i = index + step; i >= 0 && i < buttons.length; i += step) {
        if (!buttons[i].disabled) { target = buttons[i]; break; }
      }
    } else if (event.key === 'Home' || event.key === 'End') {
      const available = buttons.filter(button => !button.disabled);
      target = event.key === 'Home' ? available[0] : available.at(-1);
    } else return;
    event.preventDefault();
    if (target) {
      day.tabIndex = -1;
      target.tabIndex = 0;
      target.focus();
    }
  });
  times.addEventListener('click', event => {
    const button = event.target.closest('button[data-start]');
    if (!button || !ready || sending || booked) return;
    if (!isBookableStart(button.dataset.start, now())) {
      formStatus.textContent = 'That time has passed. Choose another time.';
      loadMonth();
      return;
    }
    if (chosenTime !== button.dataset.start) clearAttempt();
    chosenTime = button.dataset.start;
    times.querySelectorAll('button').forEach(slot => slot.setAttribute('aria-pressed', String(slot === button)));
    status.textContent = dayName(chosenDay) + ' at ' + button.textContent + ' Alaska Standard Time.';
    formStatus.textContent = '';
    controls();
  });

  async function loadMonth(findFirstAvailable = false) {
    readRequest?.abort();
    const request = new AbortController();
    readRequest = request;
    const timeout = setTimeout(() => request.abort(), 90000);
    const slowResponse = setTimeout(() => {
      if (readRequest === request) status.textContent = 'Opening the calendar. Availability may take a moment to load.';
    }, 7000);
    ready = false;
    retry.hidden = true;
    status.textContent = 'Checking availability…';
    const previousDay = chosenDay;
    const previousTime = chosenTime;
    drawDays();
    try {
      if (!api) throw new Error('Missing service');
      const response = await fetch(api + '/availability?month=' + month, {
        headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'omit', signal: request.signal
      });
      if (response.status !== 200) throw new Error('Unavailable');
      const data = await response.json();
      if (!Array.isArray(data?.reserved)) throw new Error('Invalid availability');
      const occupied = new Set(data.reserved.map(value => {
        if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) throw new Error('Invalid time');
        const canonical = new Date(value).toISOString();
        if (canonical.slice(0, 19) !== value.slice(0, 19)) throw new Error('Invalid date');
        return canonical;
      }));
      if (readRequest !== request) return;
      if (data.now != null) {
        const serverTime = Date.parse(data.now);
        if (!Number.isFinite(serverTime)) throw new Error('Invalid server time');
        clockOffset = serverTime - Date.now();
      }
      if (!isOpenMonth(month, now())) {
        month = alaskaDate(now()).slice(0, 7);
        return loadMonth();
      }
      ready = true;
      reserved = occupied;
      chosenDay = previousDay;
      chosenTime = previousTime;
      lastRead = Date.now();
      drawDays();
      if (findFirstAvailable === true && !daySlots.size && isOpenMonth(shiftMonth(month, 1), now())) {
        month = shiftMonth(month, 1);
        return loadMonth(true);
      }
      status.textContent = chosenTime ? dayName(chosenDay) + ' at ' + displayTime.format(new Date(chosenTime)) + ' Alaska Standard Time.'
        : chosenDay ? 'Choose a time for your call.'
        : daySlots.size ? 'Choose an available date.' : 'There are no available times this month.';
    } catch {
      if (readRequest !== request) return;
      status.textContent = 'Availability could not be loaded. Try again to see open dates.';
      retry.hidden = false;
      drawDays();
    } finally {
      clearTimeout(slowResponse);
      clearTimeout(timeout);
      if (readRequest === request) readRequest = null;
    }
  }
  for (const [button, delta] of [[prev, -1], [next, 1]]) {
    button.addEventListener('click', () => {
      const target = shiftMonth(month, delta);
      if (!sending && !booked && isOpenMonth(target, now())) {
        clearAttempt();
        month = target;
        chosenDay = chosenTime = '';
        formStatus.textContent = '';
        loadMonth();
      }
    });
  }
  retry.addEventListener('click', loadMonth);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !booked && !sending && !uncertain && !readRequest && Date.now() - lastRead > 60000) loadMonth();
  });
  let previousHalfHour = Math.floor(now() / 1800000);
  setInterval(() => {
    const halfHour = Math.floor(now() / 1800000);
    if (ready && !document.hidden && !booked && !sending && !uncertain && halfHour !== previousHalfHour) {
      if (!isOpenMonth(month, now())) {
        month = alaskaDate(now()).slice(0, 7);
        loadMonth();
      } else {
        const previous = chosenTime;
        drawDays();
        if (previous && !chosenTime) status.textContent = 'That time has passed. Choose another time.';
      }
    }
    previousHalfHour = halfHour;
  }, 15000);

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (sending || booked || (!uncertain && (!ready || !chosenTime))) return;
    const name = form.elements.name.value.trim();
    const email = form.elements.email.value.trim();
    form.elements.name.setCustomValidity(name ? '' : 'Enter your name.');
    if (!form.reportValidity()) return;
    const start = uncertain ? attempt.start : chosenTime;
    if (!uncertain && (!isBookableStart(start, now()) || reserved.has(start))) {
      formStatus.textContent = 'That time is no longer available. Choose another time.';
      await loadMonth();
      return;
    }
    const humanTime = dayName(alaskaDate(Date.parse(start))) + ' at ' + displayTime.format(new Date(start)) + ' Alaska Standard Time';
    if (!attempt || attempt.name !== name || attempt.email !== email || attempt.start !== start) {
      attempt = { name, email, start, requestId: crypto.randomUUID() };
    }
    sending = true;
    formStatus.textContent = 'Reserving your time…';
    drawDays();
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 20000);
    try {
      const response = await fetch(api + '/requests', {
        method: 'POST', credentials: 'omit', cache: 'no-store', signal: request.signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(attempt)
      });
      if (response.status === 201) {
        booked = true;
        attempt = null;
        uncertain = false;
        form.reset();
        form.elements.name.disabled = form.elements.email.disabled = true;
        status.textContent = '';
        formStatus.textContent = 'We’ve reserved ' + humanTime + ' for your discovery call. Saber Tech will follow up by email with confirmation and call details.';
      } else if (response.status === 409) {
        clearAttempt();
        chosenTime = '';
        formStatus.textContent = 'That time is no longer available. Choose another time for your call.';
        await loadMonth();
      } else if (response.status === 429) {
        formStatus.textContent = 'There have been too many requests. Please wait a moment and try again.';
      } else if (response.status === 400 || response.status === 422) {
        uncertain = false;
        formStatus.textContent = 'Please check your name, email address, and selected time, then try again.';
      } else throw new Error('Unknown booking result');
    } catch {
      // Re-send the same in-memory request ID to recover a lost response, even if
      // the original POST already reserved this slot. The server deduplicates it.
      uncertain = true;
      formStatus.textContent = 'We couldn’t verify whether your request for ' + humanTime + ' was received. Retry to check the same request.';
    } finally {
      clearTimeout(timeout);
      sending = false;
      drawDays();
    }
  });
  loadMonth(true);
}

const form = document.querySelector('#discovery-form');
if (form) setupCalendar(form);
