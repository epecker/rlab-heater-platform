'use strict';
// A stand-in for the Laboratorios Remotos API, written from the integration
// document (swagger 1.0.19). FOR LOCAL TESTING ONLY: it lets you try the whole
// access flow without touching the real platform. It is not the real API, so a
// pass here does not replace a run against the test environment.

const http = require('http');
const crypto = require('crypto');
const { zonedParts } = require('../server/shiftTime');

const LAB_ID = 'b2c3d4e5-0000-4000-8000-00000000lab1';
const EXPERIENCE_ID = 'e1a2b3c4-0000-4000-8000-00000000exp1';

function createMockPlatform({ timezone = 'America/Argentina/Buenos_Aires', accessTtlMs = 15 * 60 * 1000, upcomingHidesStarted = false } = {}) {
  const now = Date.now();
  const users = [
    { id: 'u-ana', name: 'Ana', surname: 'Gómez', email: 'ana@demo.test', password: 'demo', role: 'student' },
    { id: 'u-bruno', name: 'Bruno', surname: 'Díaz', email: 'bruno@demo.test', password: 'demo', role: 'student' },
    { id: 'u-carla', name: 'Carla', surname: 'Ruiz', email: 'carla@demo.test', password: 'demo', role: 'student' },
    { id: 'u-diego', name: 'Diego', surname: 'Paz', email: 'diego@demo.test', password: 'demo', role: 'student' },
    { id: 'u-docente', name: 'Elena', surname: 'Sosa', email: 'docente@demo.test', password: 'demo', role: 'teacher' },
    { id: 'u-servicio', name: 'Cuenta', surname: 'Servicio', email: 'servicio@demo.test', password: 'servicio', role: 'service' },
  ];

  const mkShift = (id, startMs, endMs, labId = LAB_ID) => {
    const a = zonedParts(startMs, timezone);
    const b = zonedParts(endMs, timezone);
    return { id, day: a.date, start_time: a.time, end_time: b.time, lab_id: labId, experience_id: EXPERIENCE_ID, _start: startMs, _end: endMs };
  };
  const shifts = [
    mkShift('shift-now', now - 30 * 60000, now + 90 * 60000),
    mkShift('shift-tomorrow', now + 24 * 3600000, now + 26 * 3600000),
    mkShift('shift-other-lab', now - 30 * 60000, now + 90 * 60000, 'another-lab-id'),
  ];
  const assignments = [
    { id: 'asg-ana', user_id: 'u-ana', shift_id: 'shift-now', status: 'Accepted', shift_attendance: false, grade: null },
    { id: 'asg-bruno', user_id: 'u-bruno', shift_id: 'shift-tomorrow', status: 'Accepted', shift_attendance: false, grade: null },
    { id: 'asg-carla', user_id: 'u-carla', shift_id: 'shift-now', status: 'Pending', shift_attendance: false, grade: null },
    { id: 'asg-diego', user_id: 'u-diego', shift_id: 'shift-now', status: 'Accepted', shift_attendance: false, grade: null },
    { id: 'asg-diego-2', user_id: 'u-diego', shift_id: 'shift-tomorrow', status: 'Accepted', shift_attendance: false, grade: null },
    { id: 'asg-diego-3', user_id: 'u-diego', shift_id: 'shift-other-lab', status: 'Accepted', shift_attendance: false, grade: null },
  ];
  // Experience links (what a teacher would generate with POST /experiences/shift-access-token).
  const experienceTokens = new Map([
    ['demo-link-activo', 'asg-diego'],
    ['demo-link-fuera-de-horario', 'asg-diego-2'],
    ['demo-link-otro-laboratorio', 'asg-diego-3'],
  ]);

  const access = new Map();  // token -> { userId, exp }
  const refresh = new Map(); // token -> userId
  const patches = [];
  const calls = [];

  const publicUser = (u) => ({ id: u.id, name: u.name, surname: u.surname, email: u.email, dni: '30123456', role_id: `role-${u.role}`, active: true, role: { name: u.role } });
  const issue = (u) => {
    const a = `acc-${crypto.randomBytes(12).toString('hex')}`;
    const r = `ref-${crypto.randomBytes(12).toString('hex')}`;
    access.set(a, { userId: u.id, exp: Date.now() + accessTtlMs });
    refresh.set(r, u.id);
    return { access_token: a, refresh_token: r, user_info: publicUser(u) };
  };
  const bearer = (req) => (/^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '') || [])[1] || '';
  const userOf = (req) => {
    const rec = access.get(bearer(req));
    if (!rec || rec.exp < Date.now()) return null;
    return users.find((u) => u.id === rec.userId) || null;
  };

  const experience = { id: EXPERIENCE_ID, name: 'Control de temperatura de un horno', duration_in_minutes: 120, has_approval: false, max_quota: 20, modality: 'no asistida', repeat: 1 };
  const lab = { id: LAB_ID, name: 'Laboratorio de Control Industrial' };

  function send(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }
  function body(req) {
    return new Promise((resolve) => {
      let d = '';
      req.on('data', (c) => { d += c; });
      req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    const p = url.pathname.replace(/^\/api\/v1/, '');
    const route = `${req.method} ${p}`;
    calls.push(route);

    if (route === 'GET /auth/version') return send(res, 200, { version: '1.0.19-mock' });

    if (route === 'POST /auth/login') {
      const b = await body(req);
      if (!b.email || !b.password) return send(res, 400, { message: 'Falta email o password' });
      const u = users.find((x) => x.email === String(b.email).toLowerCase() && x.password === b.password);
      return u ? send(res, 200, issue(u)) : send(res, 401, { message: 'Credenciales inválidas' });
    }

    if (route === 'POST /auth/refresh_token') {
      const t = bearer(req);
      const uid = refresh.get(t);
      if (!uid) return send(res, 401, { message: 'Token inválido' });
      refresh.delete(t);
      return send(res, 200, issue(users.find((u) => u.id === uid)));
    }

    if (route === 'GET /experiences/shift/info') {
      const asgId = experienceTokens.get(bearer(req));
      if (!asgId) return send(res, 401, { message: 'Token inválido' });
      const a = assignments.find((x) => x.id === asgId);
      const sh = shifts.find((x) => x.id === a.shift_id);
      const t = Date.now();
      if (t < sh._start || t >= sh._end) return send(res, 403, { message: 'Forbidden. Check shift date and time' });
      const u = users.find((x) => x.id === a.user_id);
      return send(res, 200, {
        user: { id: u.id, name: u.name, surname: u.surname, email: u.email, dni: '30123456' },
        assignments: {
          assignment_id: a.id, shift_id: sh.id, shift_attendance: a.shift_attendance, approval_of_experience: false,
          shift_details: { day: sh.day, start_time: sh.start_time, end_time: sh.end_time, availability: true },
          experience,
          laboratory: sh.lab_id === LAB_ID ? lab : { id: sh.lab_id, name: 'Otro laboratorio' },
          academic_unit: { id: 'au-1', name: 'Facultad de Ingeniería' },
        },
      });
    }

    // Everything below needs a regular access token.
    if (experienceTokens.has(bearer(req))) return send(res, 401, { message: 'Token de experiencia: solo lectura' });
    const me = userOf(req);
    if (!me) return send(res, 401, { message: 'Token inválido o expirado' });

    if (route === 'GET /users/me') return send(res, 200, publicUser(me));

    if (route === 'GET /experiences') {
      return send(res, 200, { data: [{ ...experience, active: true, lab }], pagination: { page: 1, per_page: 15, total: 1, pages: 1, has_next: false, has_prev: false } });
    }

    if (route === 'GET /shifts') {
      const q = url.searchParams;
      const t = Date.now();
      let list = shifts.slice();
      if (q.get('lab_id')) list = list.filter((s) => s.lab_id === q.get('lab_id'));
      if (q.get('experience_id')) list = list.filter((s) => s.experience_id === q.get('experience_id'));
      if (upcomingHidesStarted && q.get('upcoming') !== 'false') list = list.filter((s) => s._start > t);
      if (q.get('date_range') === 'today') {
        const today = zonedParts(t, timezone).date;
        list = list.filter((s) => s.day === today);
      }
      let data = list.map((s) => {
        const a = assignments.find((x) => x.shift_id === s.id && x.user_id === me.id);
        const { _start, _end, ...pub } = s;
        return {
          ...pub, availability: true, usuariosAsignados: 3, quotas: 20, is_over: _end < t, approve_with: 6,
          assignment_id: a ? a.id : null, status: a ? a.status : null, is_assigned: Boolean(a),
          shift_attendance: a ? a.shift_attendance : false, approval_of_experience: false, grade: a ? a.grade : null,
          teacher: { id: 'u-docente', name: 'Elena', surname: 'Sosa', email: 'docente@demo.test' },
          experience: { id: experience.id, name: experience.name },
          lab: s.lab_id === LAB_ID ? lab : { id: s.lab_id, name: 'Otro laboratorio' },
          entity: { id: 'au-1', name: 'Facultad de Ingeniería' },
        };
      });
      if (q.get('student_shifts') === 'true') data = data.filter((s) => s.is_assigned);
      return send(res, 200, { data, pagination: { page: 1, per_page: 100, total: data.length, pages: 1, has_next: false, has_prev: false } });
    }

    const m = /^PATCH \/assignments\/([^/]+)$/.exec(route);
    if (m) {
      if (me.role !== 'service' && me.role !== 'teacher') return send(res, 403, { message: 'Sin permisos' });
      const a = assignments.find((x) => x.id === decodeURIComponent(m[1]));
      if (!a) return send(res, 404, { message: 'Asignación no encontrada' });
      const b = await body(req);
      if (b.grade != null) { a.grade = b.grade; a.shift_attendance = true; }
      if (b.shift_attendance != null) a.shift_attendance = Boolean(b.shift_attendance);
      patches.push({ assignmentId: a.id, by: me.email, body: b });
      return send(res, 200, { assignment_id: a.id, user_id: a.user_id, grade: a.grade, shift_attendance: a.shift_attendance, approval_of_experience: false });
    }

    return send(res, 404, { message: 'Not found' });
  });

  return {
    LAB_ID, EXPERIENCE_ID, users, shifts, assignments, patches, calls,
    expireAccessTokens: () => { for (const rec of access.values()) rec.exp = 0; },
    endShift: (id) => { const s = shifts.find((x) => x.id === id); s._end = Date.now() - 1000; s.end_time = zonedParts(s._end, timezone).time; },
    listen: (port = 0, host = '127.0.0.1') =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(server.address().port));
      }),
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

module.exports = { createMockPlatform, LAB_ID, EXPERIENCE_ID };
