'use strict';
// The single place that answers "who is this user and may they operate the
// plant right now?" (sections 1 and 9 of the integration document).
//
//   regular login     -> POST /auth/login, then GET /shifts?lab_id=..&student_shifts=true
//   experience link   -> GET /experiences/shift/info (the API checks the time window)
//
// Platform tokens stay in this process. The browser only holds an opaque
// session id, which it sends back in the Authorization header.

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PlatformError } = require('./platform');
const { shiftWindow } = require('./shiftTime');

class AccessError extends Error {
  constructor(code, status = 403) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const IDLE_LIMIT_MS = 12 * 3600 * 1000;
const RESOLVE_EVERY_MS = 10 * 1000;
const RECHECK_LINK_EVERY_MS = 60 * 1000;
const ATTENDANCE_MAX_TRIES = 5;

function createAccess({ config, platform, service, bridge, log = console, now = Date.now }) {
  const sessions = new Map();
  const events = new EventEmitter();
  const { labId, experienceId, timezone, staffEmails, markAttendance, attendanceGrade, earlyMs } = config.platform;

  const sameId = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
  const pickUser = (u = {}) => ({ id: u.id ?? null, name: u.name || '', surname: u.surname || '', email: u.email || '' });
  const isStaff = (email) => staffEmails.includes(String(email || '').toLowerCase());
  const listOf = (r) => (Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : []);

  function create(data) {
    const s = {
      id: crypto.randomBytes(32).toString('base64url'),
      createdAt: now(), lastSeen: now(),
      role: 'student', shift: null, upcoming: [], hadShift: false, ended: false, endNotified: false,
      attendance: 'off', attendanceTries: 0, marking: false,
      lastResolve: 0, lastCheck: 0, streams: 0, refreshing: null,
      ...data,
    };
    sessions.set(s.id, s);
    return s;
  }

  function normalizeShift(raw) {
    const win = shiftWindow(raw, timezone);
    return {
      id: raw.id ?? raw.shift_id ?? null,
      assignmentId: raw.assignment_id ?? null,
      start: win ? win.start : null,
      end: win ? win.end : null,
      status: String(raw.status || ''),
      assigned: raw.is_assigned,
      attended: raw.shift_attendance === true,
      experience: raw.experience?.name || '',
      lab: raw.lab?.name || raw.laboratory?.name || '',
      labId: raw.lab_id ?? raw.lab?.id ?? raw.laboratory?.id ?? null,
      experienceId: raw.experience_id ?? raw.experience?.id ?? null,
    };
  }

  const accepted = (x) => (x.status ? /^accepted$/i.test(x.status) : x.assigned === true);
  const activeAt = (x, t) => x.start != null && t >= x.start - earlyMs && t < x.end;

  function setShift(s, shift) {
    const same = s.shift && sameId(s.shift.id, shift.id);
    s.shift = shift;
    s.hadShift = true;
    s.ended = false;
    s.endNotified = false;
    if (same && s.attendance !== 'off') return;
    s.attendanceTries = 0;
    if (shift.attended) s.attendance = 'marked';
    else if (!markAttendance || !service.configured) s.attendance = 'off';
    else if (!shift.assignmentId) {
      s.attendance = 'off';
      log.warn(`[access] shift ${shift.id} came without assignment_id; attendance will not be marked`);
    } else s.attendance = 'pending';
  }

  // Section 1.4: on a 401 with a regular token, refresh once and retry.
  function refreshTokens(s) {
    if (!s.refreshing) {
      s.refreshing = platform.refresh(s.refreshToken)
        .then((r) => {
          s.accessToken = r.access_token;
          if (r.refresh_token) s.refreshToken = r.refresh_token;
        }, (e) => {
          if (e instanceof PlatformError && (e.status === 401 || e.status === 404)) {
            destroy(s.id);
            throw new AccessError('session_expired', 401);
          }
          throw e;
        })
        .finally(() => { s.refreshing = null; });
    }
    return s.refreshing;
  }

  async function authed(s, fn) {
    try {
      return await fn(s.accessToken);
    } catch (e) {
      if (!(e instanceof PlatformError) || e.status !== 401 || !s.refreshToken) throw e;
      await refreshTokens(s);
      return fn(s.accessToken);
    }
  }

  // The meaning of the `upcoming` filter for a shift already in progress is not
  // spelled out in the document, so ask both ways and merge.
  async function fetchShifts(s) {
    const base = { lab_id: labId, experience_id: experienceId, student_shifts: true, per_page: 100 };
    const results = await Promise.allSettled([
      authed(s, (t) => platform.shifts(t, base)),
      authed(s, (t) => platform.shifts(t, { ...base, date_range: 'today', upcoming: false })),
    ]);
    if (results.every((r) => r.status === 'rejected')) throw results[0].reason;
    const byId = new Map();
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      for (const item of listOf(r.value)) {
        const n = normalizeShift(item);
        if (n.id != null && !byId.has(n.id)) byId.set(n.id, n);
      }
    }
    return [...byId.values()];
  }

  async function resolveRegular(s) {
    s.lastResolve = now();
    if (isStaff(s.user.email)) {
      s.role = 'staff';
      return;
    }
    const shifts = await fetchShifts(s);
    const t = now();
    const mine = shifts.filter((x) =>
      x.assigned !== false &&
      (!labId || x.labId == null || sameId(x.labId, labId)) &&
      (!experienceId || x.experienceId == null || sameId(x.experienceId, experienceId)));
    s.upcoming = mine.filter((x) => x.end != null && x.end > t).sort((a, b) => a.start - b.start).slice(0, 10);
    const active = mine.find((x) => accepted(x) && activeAt(x, t));
    if (active) setShift(s, active);
  }

  async function loginRegular(email, password) {
    let r;
    try {
      r = await platform.login(email, password);
    } catch (e) {
      if (e instanceof PlatformError && (e.status === 400 || e.status === 401)) throw new AccessError('bad_credentials', 401);
      throw e;
    }
    if (!r || !r.access_token) throw new PlatformError(502, 'Login response had no access_token');
    const s = create({
      type: 'regular', accessToken: r.access_token, refreshToken: r.refresh_token || null,
      user: pickUser(r.user_info),
    });
    try {
      if (!r.user_info) s.user = pickUser(await authed(s, (t) => platform.me(t)));
      await resolveRegular(s);
    } catch (e) {
      destroy(s.id);
      throw e;
    }
    return s;
  }

  function linkError(e) {
    if (e instanceof PlatformError) {
      if (e.status === 403) return new AccessError('link_outside_shift', 403);
      if (e.status === 401 || e.status === 404) return new AccessError('link_invalid', 401);
    }
    return e;
  }

  async function loginExperience(token) {
    let info;
    try {
      info = await platform.shiftInfo(token);
    } catch (e) {
      throw linkError(e);
    }
    const a = Array.isArray(info?.assignments) ? info.assignments[0] : info?.assignments;
    if (!a) throw new AccessError('link_invalid', 401);
    const shift = normalizeShift({
      ...(a.shift_details || {}),
      id: a.shift_id, assignment_id: a.assignment_id, shift_attendance: a.shift_attendance,
      experience: a.experience, laboratory: a.laboratory, status: 'Accepted',
    });
    // A valid link for some other lab must not open this plant.
    if (labId && !sameId(shift.labId, labId)) throw new AccessError('wrong_lab', 403);
    if (experienceId && !sameId(shift.experienceId, experienceId)) throw new AccessError('wrong_lab', 403);
    const t = now();
    if (shift.end == null || !(t >= shift.start - earlyMs && t < shift.end)) {
      // The API accepted the link, so the shift is active. If our own reading of
      // the times disagrees, LAB_TIMEZONE is probably wrong: fall back to
      // re-checking with the API instead of using a local end time.
      if (shift.end != null) log.warn('[access] platform says the shift is active but local times disagree; check LAB_TIMEZONE');
      shift.start = null;
      shift.end = null;
    }
    const s = create({ type: 'experience', accessToken: token, refreshToken: null, user: pickUser(info.user) });
    s.lastCheck = t;
    setShift(s, shift);
    return s;
  }

  function accessOf(s) {
    if (s.role === 'staff') return 'granted';
    if (s.shift && !s.ended && (s.shift.end == null || now() < s.shift.end)) return 'granted';
    return s.hadShift ? 'ended' : 'no_shift';
  }

  // Called when the browser asks for its session: people waiting for their
  // shift get picked up as soon as it starts.
  async function refresh(s) {
    if (s.type !== 'regular' || accessOf(s) === 'granted') return;
    if (now() - s.lastResolve < RESOLVE_EVERY_MS) return;
    await resolveRegular(s);
  }

  function get(id) {
    const s = id ? sessions.get(id) : null;
    if (s) s.lastSeen = now();
    return s || null;
  }

  function destroy(id) {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    s.ended = true;
    events.emit('closed', s);
  }

  function view(s) {
    const slim = (x) => ({ start: x.start, end: x.end, experience: x.experience, lab: x.lab, status: x.status });
    return {
      user: { name: s.user.name, surname: s.user.surname, email: s.user.email },
      type: s.type,
      role: s.role,
      access: accessOf(s),
      shift: s.shift ? slim(s.shift) : null,
      upcoming: s.upcoming.map(slim),
      attendance: s.attendance,
      serverTime: now(),
    };
  }

  // Section 9, step 19: leave a record once the student is really in the lab.
  async function tryMarkAttendance(s) {
    if (s.attendance !== 'pending' || s.marking) return;
    if (accessOf(s) !== 'granted' || !bridge.plantOnline()) return;
    s.marking = true;
    try {
      await service.markAttendance(s.shift.assignmentId, attendanceGrade);
      s.attendance = 'marked';
      log.info(`[access] attendance marked for assignment ${s.shift.assignmentId}`);
    } catch (e) {
      s.attendanceTries += 1;
      const final = s.attendanceTries >= ATTENDANCE_MAX_TRIES || [400, 403, 404].includes(e.status);
      log.error(`[access] could not mark attendance for assignment ${s.shift.assignmentId}: ${e.status || ''} ${e.message}${final ? ' (giving up)' : ''}`);
      if (final) s.attendance = 'failed';
    } finally {
      s.marking = false;
      events.emit('changed', s);
    }
  }

  // Periodic housekeeping: end sessions whose shift is over, re-check links,
  // retry attendance, forget idle sessions.
  async function tick() {
    const t = now();
    for (const s of [...sessions.values()]) {
      if (s.streams === 0 && t - s.lastSeen > IDLE_LIMIT_MS) {
        sessions.delete(s.id);
        continue;
      }
      if (accessOf(s) === 'granted') {
        if (s.type === 'experience' && s.streams > 0 && t - s.lastCheck > RECHECK_LINK_EVERY_MS) {
          s.lastCheck = t;
          try {
            await platform.shiftInfo(s.accessToken);
          } catch (e) {
            if (e instanceof PlatformError && [401, 403, 404].includes(e.status)) s.ended = true;
          }
        }
        if (s.streams > 0) await tryMarkAttendance(s);
      }
      if (s.hadShift && accessOf(s) !== 'granted' && !s.endNotified) {
        s.endNotified = true;
        events.emit('ended', s);
      }
    }
  }

  const anyoneOperating = () => [...sessions.values()].some((s) => s.streams > 0 && accessOf(s) === 'granted');

  return {
    events, loginRegular, loginExperience, refresh, get, destroy, view, accessOf,
    tryMarkAttendance, tick, anyoneOperating, count: () => sessions.size,
  };
}

module.exports = { createAccess, AccessError };
