'use strict';
// Shift times come from the platform as a calendar day plus wall-clock times
// ("2026-09-10", "14:00:00") with no time zone. These helpers turn them into
// absolute instants using the lab's time zone.

const fmtCache = new Map();
function formatter(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

// Wall-clock parts of an instant in a time zone.
function zonedParts(ts, tz) {
  const p = {};
  for (const part of formatter(tz).formatToParts(new Date(ts))) p[part.type] = part.value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}:${p.second}`,
    asUtc: Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second),
  };
}

// Instant for a wall-clock date and time in a time zone.
function zonedToInstant(date, time, tz) {
  const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date || ''));
  const t = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(time || ''));
  if (!d || !t) return null;
  const wall = Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1], +t[2], +(t[3] || 0));
  const offsetAt = (ts) => zonedParts(ts, tz).asUtc - Math.floor(ts / 1000) * 1000;
  let ts = wall - offsetAt(wall);
  const again = wall - offsetAt(ts); // second pass covers DST boundaries
  if (again !== ts) ts = again;
  return ts;
}

// { start, end } in epoch milliseconds, or null when the fields are unusable.
// Accepts both spellings the API uses: day/start_time/end_time on shifts and
// dia/horario_inicio/horario_fin on assignments.
function shiftWindow(shift, tz) {
  if (!shift) return null;
  const day = shift.day ?? shift.dia;
  const start = zonedToInstant(day, shift.start_time ?? shift.horario_inicio, tz);
  let end = zonedToInstant(day, shift.end_time ?? shift.horario_fin, tz);
  if (start == null || end == null) return null;
  if (end <= start) end += 24 * 3600 * 1000; // a shift that runs past midnight
  return { start, end };
}

module.exports = { zonedParts, zonedToInstant, shiftWindow };
