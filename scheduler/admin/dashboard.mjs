const byId = id => document.getElementById(id);
const windows = { today: 'today', week: 'the past 7 days', month: 'the past 30 days', year: 'the past 365 days' };
const formatNumber = new Intl.NumberFormat('en-US');
const compactNumber = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const format = options => new Intl.DateTimeFormat('en-US', { timeZone: 'Etc/GMT+9', ...options });
const dateFull = format({ month: 'short', day: 'numeric', year: 'numeric' });
const stamp = format({ month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const dateShort = format({ month: 'short', day: 'numeric' });
const monthFull = format({ month: 'short', year: 'numeric' });
const monthShort = format({ month: 'short' });
const hour = format({ hour: 'numeric' });
const periods = [...document.querySelectorAll('[data-period]')];
const plot = byId('trend-svg');
const analytics = byId('analytics');
const refresh = byId('refresh');
const notice = byId('notice');
let active = 'month';
let result;
let pending = false;

function validResponse(data) {
  const isCount = n => Number.isSafeInteger(n) && n >= 0;
  const isDate = s => typeof s === 'string' && Number.isFinite(Date.parse(s));
  if (!data || !isDate(data.now) || !['overdue', 'awaiting', 'today'].every(key => isCount(data.attention?.[key]))) return false;
  if (!Array.isArray(data.planning?.decisions) || !isCount(data.planning.awaitingCount) || !data.planning.capacity) return false;
  return Object.keys(windows).every(key => {
    const p = data.periods?.[key];
    if (!p || !isCount(p.total) || !isDate(p.start) || !isDate(p.end)) return false;
    if (!isCount(p.previous?.total) || !isDate(p.previous.start) || !isDate(p.previous.end)) return false;
    return Array.isArray(p.series) && p.series.length > 0 &&
      p.series.every(bucket => bucket && isDate(bucket.start) && isDate(bucket.end) && isCount(bucket.total)) &&
      p.series.reduce((n, bucket) => n + bucket.total, 0) === p.total;
  });
}

function svgNode(name, attrs, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}

function bucketLabel(bucket, short = false) {
  const start = new Date(bucket.start);
  if (active === 'today') return hour.format(start);
  if (active === 'year') return (short ? monthShort : monthFull).format(start);
  return (short ? dateShort : dateFull).format(start);
}

function gridScale(peak) {
  if (peak < 4) return { top: Math.max(1, peak), step: 1 };
  const roughStep = peak / 3;
  const power = 10 ** Math.floor(Math.log10(roughStep));
  const step = [1, 2, 5, 10].find(n => n * power >= roughStep) * power;
  return { top: Math.ceil(peak / step) * step, step };
}

function renderTrend() {
  if (!result || analytics.hidden) return;
  const p = result.periods[active];
  const buckets = p.series;
  const width = Math.round(plot.clientWidth);
  const height = Math.round(plot.clientHeight);
  if (!width || !height) return;
  const { top, step } = gridScale(Math.max(...buckets.map(bucket => bucket.total)));
  const left = compactNumber.format(top).length > 3 ? 40 : 29;
  const right = width - 10;
  const bottom = height - 29;
  const y = value => bottom - (bottom - 12) * value / top;
  const x = index => buckets.length === 1 ? (left + right) / 2 : left + (right - left) * index / (buckets.length - 1);
  const nodes = document.createDocumentFragment();
  nodes.append(svgNode('title', { id: 'trend-description' },
    formatNumber.format(p.total) + ' signups for ' + windows[active] + '. The chart data table gives values for each interval.'));
  plot.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
  for (let v = 0; v <= top; v += step) {
    nodes.append(svgNode('line', { x1: left, y1: y(v), x2: right, y2: y(v), class: 'grid-line' }));
    nodes.append(svgNode('text', { x: left - 8, y: y(v) + 4, 'text-anchor': 'end', class: 'axis-label' }, compactNumber.format(v)));
  }
  const points = buckets.map((bucket,i) => [x(i), y(bucket.total)]);
  const line = points.map(([x, y], i) => (i ? 'L' : 'M') + x + ' ' + y).join(' ');
  if (p.total) nodes.append(svgNode('path', { d: line + ' L' + x(buckets.length - 1) + ' ' + bottom + ' L' + x(0) + ' ' + bottom + ' Z', class: 'trend-fill' }));
  nodes.append(svgNode('path', { d: line, class: p.total ? 'trend-line' : 'trend-line is-empty' }));
  for (const [i, bucket] of buckets.entries()) {
    if (bucket.total || buckets.length === 1) {
      const dot = svgNode('circle', { cx: x(i), cy: y(bucket.total), r: 3.2, class: 'trend-point' });
      dot.append(svgNode('title', {}, bucketLabel(bucket) + ' · ' + formatNumber.format(bucket.total) + ' signups'));
      nodes.append(dot);
    }
  }
  const labelCount = Math.min(buckets.length, Math.max(2, Math.min(6, Math.floor((right - left) / 64))));
  const indices = new Set(Array.from({ length: labelCount }, (_, i) => labelCount === 1 ? 0 : Math.round(i * (buckets.length - 1) / (labelCount - 1))));
  for (const i of indices) {
    const anchor = buckets.length === 1 ? 'middle' : i === 0 ? 'start' : i === buckets.length - 1 ? 'end' : 'middle';
    nodes.append(svgNode('text', { x: x(i), y: height - 6, 'text-anchor': anchor, class: 'axis-label' }, bucketLabel(buckets[i], true)));
  }
  plot.replaceChildren(nodes);
  byId('trend-empty').hidden = p.total !== 0;
}

const weeks = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

function renderExecutiveSummary() {
  const { planning, attention } = result;
  for (const key of ['overdue', 'awaiting', 'today']) {
    byId(key + '-count').textContent = formatNumber.format(attention[key]);
  }
  byId('decision-count').textContent = formatNumber.format(planning.awaitingCount);
  byId('decision-count').setAttribute('aria-label', formatNumber.format(planning.awaitingCount) + ' partnerships awaiting a decision');
  const list = document.createDocumentFragment();
  for (const opportunity of planning.decisions.slice(0, 3)) {
    const row = document.createElement('li');
    const link = document.createElement('a');
    link.href = '/admin/planning/opportunity/?' + new URLSearchParams({ id: opportunity.id });
    link.textContent = opportunity.companyName || opportunity.name;
    const reason = document.createElement('span');
    reason.textContent = opportunity.decision;
    row.append(link, reason);
    list.append(row);
  }
  byId('decision-list').replaceChildren(list);
  byId('decision-empty').hidden = planning.awaitingCount !== 0;
  const c = planning.capacity;
  let value, detail;
  if (c.availableWeeks == null) {
    value = 'Capacity not set';
    detail = 'Enter weekly availability to start the forecast.';
  } else if (c.remainingWeeks == null) {
    value = 'Estimates needed';
    detail = 'Add effort estimates for signed partnerships to calculate remaining capacity.';
  } else {
    value = weeks.format(Math.abs(c.remainingWeeks)) + (c.remainingWeeks < 0 ? ' engineer-weeks over capacity' : ' engineer-weeks available');
    detail = weeks.format(c.committedWeeks) + ' committed of ' + weeks.format(c.availableWeeks) + ' planned engineer-weeks.';
  }
  byId('capacity-value').textContent = value;
  byId('capacity-detail').textContent = detail;
}

function renderSelected(announce = false) {
  const p = result.periods[active];
  for (const button of periods) {
    const key = button.dataset.period;
    const total = result.periods[key].total;
    button.setAttribute('aria-pressed', String(key === active));
    button.querySelector('strong').textContent = formatNumber.format(total);
    button.setAttribute('aria-label', button.querySelector('span').textContent + ', ' + formatNumber.format(total) + (total === 1 ? ' signup' : ' signups'));
  }
  const startLabel = dateFull.format(new Date(p.start));
  const endLabel = dateFull.format(new Date(p.end));
  const dates = startLabel === endLabel ? startLabel : startLabel + ' – ' + endLabel;
  const unit = active === 'today' ? 'hour' : active === 'year' ? 'month' : 'day';
  byId('range-label').textContent = dates + ' · Requests submitted per ' + unit;
  const prior = p.previous.total;
  const change = p.total - prior;
  const priorLabel = active === 'today' ? 'yesterday' : 'in the previous ' + ({ week: '7', month: '30', year: '365' })[active] + ' days';
  const changeLabel = change === 0 ? 'No change' : formatNumber.format(Math.abs(change)) + (change > 0 ? ' more' : ' fewer') + (Math.abs(change) === 1 ? ' signup' : ' signups');
  byId('comparison').textContent = changeLabel + ' ? ' + formatNumber.format(prior) + ' ' + priorLabel + ' by this time';
  byId('bucket-header').textContent = active === 'today' ? 'Hour (AKST)' : active === 'year' ? 'Month' : 'Date';
  byId('data-caption').textContent = 'Signup counts · ' + dates + ' (AKST)';
  const rows = document.createDocumentFragment();
  for (const bucket of p.series) {
    const row = document.createElement('tr');
    const label = document.createElement('th');
    label.scope = 'row';
    label.textContent = bucketLabel(bucket);
    const count = document.createElement('td');
    count.textContent = formatNumber.format(bucket.total);
    row.append(label, count);
    rows.append(row);
  }
  byId('data-rows').replaceChildren(rows);
  renderTrend();
  if (announce) byId('period-announcement').textContent = 'Showing ' + windows[active] + ', ' + formatNumber.format(p.total) + (p.total === 1 ? ' signup.' : ' signups.');
}

function hideData() {
  analytics.hidden = true;
  result = undefined;
  for (const button of periods) {
    button.querySelector('strong').textContent = '';
    button.removeAttribute('aria-label');
  }
  for (const id of ['as-of', 'period-announcement', 'trend-svg', 'data-rows', 'range-label', 'comparison', 'data-caption', 'decision-list', 'decision-count', 'capacity-value', 'capacity-detail', 'today-count', 'overdue-count', 'awaiting-count']) byId(id).replaceChildren();
  refresh.hidden = true;
}

function showAccess(code) {
  hideData();
  const unauthorized = code === 401;
  const forbidden = code === 403;
  byId('access-title').textContent = unauthorized ? 'Staff sign-in' : forbidden ? 'Access restricted' : 'Overview unavailable';
  byId('access-message').textContent = unauthorized ? 'Sign in with your authorized Microsoft account to view the executive overview.'
    : forbidden ? 'This account does not have access to the Saber Holdings staff portal.' : 'The executive overview could not be loaded. Please try again.';
  byId('logout').hidden = !forbidden;
  byId('login').hidden = !unauthorized;
  byId('retry').hidden = unauthorized || forbidden;
  byId('access').hidden = false;
  notice.textContent = '';
}

async function load() {
  if (pending) return;
  pending = true;
  refresh.disabled = true;
  byId('retry').disabled = true;
  notice.textContent = result ? 'Refreshing figures…' : 'Checking staff access…';
  try {
    const response = await fetch('/api/admin/overview', { cache: 'no-store', credentials: 'same-origin',
      headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    if (!response.ok) return showAccess(response.status);
    const data = await response.json();
    if (!validResponse(data)) throw new Error('Invalid overview response');
    result = data;
    byId('access').hidden = true;
    analytics.hidden = false;
    refresh.hidden = false;
    byId('logout').hidden = false;
    byId('as-of').textContent = 'Updated ' + stamp.format(new Date(data.now)) + ' AKST';
    renderExecutiveSummary();
    renderSelected();
    notice.textContent = '';
  } catch {
    showAccess(0);
  } finally {
    refresh.disabled = false;
    byId('retry').disabled = false;
    pending = false;
  }
}

for (const button of periods) button.addEventListener('click', () => {
  if (!result || active === button.dataset.period) return;
  active = button.dataset.period;
  renderSelected(true);
});
refresh.addEventListener('click', load);
byId('retry').addEventListener('click', load);
new ResizeObserver(renderTrend).observe(plot);
window.addEventListener('pageshow', event => { if (event.persisted) { hideData(); load(); } });
load();
