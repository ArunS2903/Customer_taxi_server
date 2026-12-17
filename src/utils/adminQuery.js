'use strict';

/**
 * Small helpers shared by the admin list endpoints - the Customers page, the
 * Activity Logs page and the admin audit trail.
 *
 * They live here rather than being redefined per controller because the three
 * pages have to agree on what "today" and "the last 7 days" mean. A page that
 * counted from `Date.now() - 24h` while its neighbour counted from midnight
 * would show two different "active today" figures for the same data, and the
 * discrepancy would be read as a bug in the data rather than in the boundary.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Midnight today in the server's timezone - the basis every "today" uses. */
function startOfToday() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date;
}

/** End of today, for a range whose upper bound was given as a bare date. */
function endOfToday() {
  const date = new Date();
  date.setHours(23, 59, 59, 999);
  return date;
}

/**
 * A rolling window, not a calendar one: `daysAgo(7)` is this moment minus
 * seven days. Rolling is what "active in the last 7 days" means to an
 * operator, and it does not jump at midnight the way a calendar window does.
 */
function daysAgo(days) {
  return new Date(Date.now() - days * MS_PER_DAY);
}

/**
 * Escapes a user-supplied search term for use in a `$regex`.
 *
 * Without this, a search for "a.b" matches "axb", and a stray "(" pasted from
 * a phone number throws an invalid-regex error at the driver rather than
 * returning no results.
 */
function safeRegex(search) {
  return String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The server's UTC offset as "+HH:MM", for MongoDB's `$dateToString`.
 *
 * Day buckets in a chart have to be cut at the operator's midnight, not UTC's,
 * or a booking made at 1am IST lands in the previous day's column and the
 * chart disagrees with the table beside it.
 */
function timezoneOffsetString(referenceDate = new Date()) {
  const offsetMinutes = -referenceDate.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hours = String(Math.floor(abs / 60)).padStart(2, '0');
  const minutes = String(abs % 60).padStart(2, '0');
  return `${sign}${hours}:${minutes}`;
}

/** `YYYY-MM-DD` in local time, matching the keys `$dateToString` produces. */
function formatYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Every day from `start` to `end` inclusive, as `YYYY-MM-DD`.
 *
 * A chart is built from this rather than from the grouped rows, so a day on
 * which nothing happened is a zero in the series instead of a gap. Without it
 * a quiet week renders as a line that skips from Monday to Friday and implies
 * continuous activity in between.
 */
function dayKeysBetween(start, end) {
  const keys = [];
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const last = new Date(end.getFullYear(), end.getMonth(), end.getDate());

  while (cursor <= last) {
    keys.push(formatYmd(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }

  return keys;
}

module.exports = {
  MS_PER_DAY,
  startOfToday,
  endOfToday,
  daysAgo,
  safeRegex,
  timezoneOffsetString,
  formatYmd,
  dayKeysBetween,
};
