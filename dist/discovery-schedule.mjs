// Alaska Standard Time is UTC−9 throughout the year for this calendar.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const AKST_OFFSET = 9 * HOUR;
const HALF_HOUR = HOUR / 2;

const keyOf = time => new Date(time).toISOString().slice(0, 10);
export const alaskaDate = (time = Date.now()) => keyOf(Number(time) - AKST_OFFSET);

export function shiftMonth(month, count) {
  const [year, number] = month.split('-').map(Number);
  return keyOf(Date.UTC(year, number - 1 + count, 1)).slice(0, 7);
}

export function monthBounds(month) {
  if (typeof month !== 'string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) return null;
  const [year, number] = month.split('-').map(Number);
  return {
    start: new Date(Date.UTC(year, number - 1, 1) + AKST_OFFSET).toISOString(),
    end: new Date(Date.UTC(year, number, 1) + AKST_OFFSET).toISOString()
  };
}

export function isOpenMonth(month, now = Date.now()) {
  const first = alaskaDate(now).slice(0, 7);
  return Boolean(monthBounds(month)) && month >= first && month < shiftMonth(first, 12);
}

const calendarYears = new Map();

function yearHolidays(year) {
  if (calendarYears.has(year)) return calendarYears.get(year);
  const holidays = new Map();
  // Nationwide federal holidays plus Alaska's public holidays. Sources:
  // https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/
  // https://doa.alaska.gov/dof/payroll/calendars.html
  function fixed(name, month, day, holidayYear = year) {
    const actual = Date.UTC(holidayYear, month - 1, day);
    const weekday = new Date(actual).getUTCDay();
    holidays.set(keyOf(actual), name);
    if (weekday === 6 || weekday === 0) {
      holidays.set(keyOf(actual + (weekday === 6 ? -DAY : DAY)), name + ' (observed)');
    }
  }
  function weekday(name, month, target, occurrence) {
    const last = occurrence === -1;
    const anchor = Date.UTC(year, last ? month : month - 1, last ? 0 : 1);
    const day = new Date(anchor).getUTCDay();
    const offset = last ? -((day - target + 7) % 7) : (target - day + 7) % 7 + 7 * (occurrence - 1);
    holidays.set(keyOf(anchor + offset * DAY), name);
  }
  fixed('New Year’s Day', 1, 1);
  fixed('New Year’s Day', 1, 1, year + 1); // Saturday January 1 is observed on December 31.
  weekday('Martin Luther King Jr. Day', 1, 1, 3);
  weekday('Presidents’ Day', 2, 1, 3);
  weekday('Seward’s Day', 3, 1, -1);
  weekday('Memorial Day', 5, 1, -1);
  fixed('Juneteenth', 6, 19);
  fixed('Independence Day', 7, 4);
  weekday('Labor Day', 9, 1, 1);
  weekday('Columbus Day', 10, 1, 2);
  fixed('Alaska Day', 10, 18);
  fixed('Veterans Day', 11, 11);
  weekday('Thanksgiving Day', 11, 4, 4);
  fixed('Christmas Day', 12, 25);
  calendarYears.set(year, holidays);
  return holidays;
}

export function scheduleHoliday(date) {
  return yearHolidays(Number(date.slice(0, 4))).get(date) ?? null;
}

export function slotsForDate(date, now = Date.now()) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !isOpenMonth(date.slice(0, 7), now)) return [];
  const midnight = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || keyOf(midnight) !== date || scheduleHoliday(date)) return [];
  const start = midnight + AKST_OFFSET + 7 * HOUR;
  const end = midnight + AKST_OFFSET + 19 * HOUR;
  const slots = [];
  for (let time = start; time < end; time += HALF_HOUR) {
    if (time > now) slots.push(new Date(time).toISOString());
  }
  return slots;
}

export function isBookableStart(start, now = Date.now()) {
  if (typeof start !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?Z$/.test(start)) return false;
  const time = Date.parse(start);
  if (!Number.isFinite(time) || time <= now) return false;
  const canonical = new Date(time).toISOString();
  if (canonical !== start.replace(/:00Z$/, ':00.000Z')) return false;
  return slotsForDate(alaskaDate(time), now).includes(canonical);
}
