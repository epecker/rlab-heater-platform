'use strict';
// End-to-end tests: the real server, talking MQTT to a local test broker with
// a simulated plant, and HTTP to a mock of the Laboratorios Remotos API.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/app');
const { buildConfig } = require('../server/config');
const { createBroker } = require('../tools/dev-broker');
const { createSimPlant } = require('../tools/sim-plant');
const { createMockPlatform } = require('../tools/mock-platform');

const quiet = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

async function start({ env = {}, mock: mockOpts = {} } = {}) {
  const broker = createBroker();
  const brokerPort = await broker.listen();
  const mock = createMockPlatform(mockOpts);
  const mockPort = await mock.listen();
  const sim = createSimPlant({ url: `mqtt://127.0.0.1:${brokerPort}`, periodMs: 80 });
  const { config, problems } = buildConfig({
    PLATFORM_API_URL: `http://127.0.0.1:${mockPort}/api/v1`,
    LAB_ID: mock.LAB_ID,
    MQTT_URL: `mqtt://127.0.0.1:${brokerPort}`,
    SERVICE_EMAIL: 'servicio@demo.test', SERVICE_PASSWORD: 'servicio',
    STAFF_EMAILS: 'docente@demo.test',
    VIDEO_URL: 'https://video.example/stream.html?src=webcam',
    HOST: '127.0.0.1',
    ...env,
  });
  assert.deepEqual(problems, []);
  const app = createApp({ config, log: quiet });
  const port = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  await until(() => app.bridge.plantOnline(), 'plant online');

  const call = async (method, path, { sid, body } = {}) => {
    const headers = {};
    if (sid) headers.Authorization = `Bearer ${sid}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
  const login = async (email, password = 'demo') => (await call('POST', '/api/session/login', { body: { email, password } }));
  // Opens the live stream and collects its events.
  const openStream = async (sid) => {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/stream`, { headers: { Authorization: `Bearer ${sid}` }, signal: ctrl.signal });
    const events = [];
    const st = { status: res.status, events, closed: false, close: () => ctrl.abort() };
    if (res.status !== 200) return st;
    (async () => {
      const dec = new TextDecoder();
      let buf = '';
      try {
        for await (const chunk of res.body) {
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const ev = /^event: (.*)$/m.exec(frame);
            const data = /^data: (.*)$/m.exec(frame);
            if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
          }
        }
      } catch { /* aborted */ }
      st.closed = true;
    })();
    await until(() => events.some((e) => e.event === 'init'), 'stream init');
    return st;
  };
  const stop = async () => {
    sim.close();
    await app.close();
    await mock.close();
    await broker.close();
  };
  return { app, broker, mock, sim, call, login, openStream, stop, base };
}

test('student with an active shift: sees the plant, commands reach it, attendance is recorded', async () => {
  const h = await start();
  try {
    const r = await h.login('ana@demo.test');
    assert.equal(r.status, 200);
    const { sid, session } = r.data;
    assert.equal(session.access, 'granted');
    assert.equal(session.user.name, 'Ana');
    assert.equal(session.shift.experience, 'Control de temperatura de un horno');
    assert.ok(session.shift.start < Date.now() && session.shift.end > Date.now());
    assert.equal(session.videoUrl, 'https://video.example/stream.html?src=webcam');
    assert.equal(JSON.stringify(r.data).includes('acc-'), false, 'platform tokens must not reach the browser');

    const st = await h.openStream(sid);
    const init = st.events.find((e) => e.event === 'init').data;
    assert.equal(typeof init.state.temperature.v, 'number');
    assert.equal(init.state.mode.v, 0);
    assert.ok(init.history.temperature.length > 0);
    assert.deepEqual(init.status, { broker: true, plant: true });

    // A parameter write reaches the plant and comes back as telemetry.
    const cmd = await h.call('POST', '/api/command', { sid, body: { type: 'param', key: 'pid.setpoint', value: 52.5 } });
    assert.deepEqual([cmd.status, cmd.data], [200, { ok: true }]);
    await until(() => h.sim.state.pidSp === 52.5, 'plant to receive the setpoint');
    await until(() => st.events.some((e) => e.event === 's' && e.data.some(([k, v]) => k === 'pid.setpoint' && v === 52.5)), 'setpoint echoed on the stream');
    const act = await until(() => st.events.find((e) => e.event === 'activity'), 'activity entry');
    assert.deepEqual([act.data.who, act.data.key, act.data.value], ['Ana G.', 'pid.setpoint', 52.5]);

    // Modes follow the same order as the Node-RED buttons.
    assert.equal((await h.call('POST', '/api/command', { sid, body: { type: 'mode', mode: 2 } })).status, 409);
    assert.equal((await h.call('POST', '/api/command', { sid, body: { type: 'mode', mode: 1 } })).status, 200);
    await until(() => h.app.bridge.state.mode.v === 1, 'mode 1');
    assert.equal((await h.call('POST', '/api/command', { sid, body: { type: 'mode', mode: 2 } })).status, 200);
    await until(() => h.app.bridge.state.mode.v === 2, 'mode 2');
    assert.equal((await h.call('POST', '/api/command', { sid, body: { type: 'mode', mode: 0 } })).status, 200);
    await until(() => h.app.bridge.state.mode.v === 0, 'stop');

    // Refused before anything is published.
    const bad = [
      [{ type: 'param', key: 'pid.setpoint', value: 150 }, 'out_of_range'],
      [{ type: 'param', key: 'pid.ts', value: 2 }, 'bad_parameter'],
      [{ type: 'param', key: 'pid.kp', value: '3' }, 'bad_value'],
      [{ type: 'raw', topic: 'plc/control/enableMode5', payload: 'true' }, 'bad_request'],
    ];
    for (const [body, code] of bad) {
      const x = await h.call('POST', '/api/command', { sid, body });
      assert.deepEqual([x.status, x.data.error], [400, code]);
    }

    // Attendance was written by the service account, not with the student's token.
    await until(() => h.mock.patches.length === 1, 'attendance patch');
    assert.deepEqual(h.mock.patches[0], { assignmentId: 'asg-ana', by: 'servicio@demo.test', body: { shift_attendance: true } });
    assert.equal((await h.call('GET', '/api/session', { sid })).data.session.attendance, 'marked');
    await sleep(100);
    assert.equal(h.mock.patches.length, 1, 'attendance is marked once');

    // Logging out closes the stream and the session.
    assert.equal((await h.call('DELETE', '/api/session', { sid })).status, 200);
    await until(() => st.closed, 'stream to close');
    assert.equal((await h.call('GET', '/api/session', { sid })).status, 401);
  } finally {
    await h.stop();
  }
});

test('no session, wrong password, no shift, pending approval: no control and no data', async () => {
  const h = await start();
  try {
    for (const [m, p] of [['GET', '/api/session'], ['GET', '/api/stream'], ['POST', '/api/command']]) {
      const x = await h.call(m, p, { body: m === 'POST' ? { type: 'mode', mode: 0 } : undefined });
      assert.deepEqual([x.status, x.data.error], [401, 'not_signed_in'], `${m} ${p}`);
    }
    const wrong = await h.login('ana@demo.test', 'nope');
    assert.deepEqual([wrong.status, wrong.data.error], [401, 'bad_credentials']);

    const bruno = await h.login('bruno@demo.test');
    assert.equal(bruno.data.session.access, 'no_shift');
    assert.equal(bruno.data.session.upcoming.length, 1);
    assert.equal(bruno.data.session.videoUrl, undefined, 'video link is only given with access');
    assert.equal((await h.call('POST', '/api/command', { sid: bruno.data.sid, body: { type: 'mode', mode: 0 } })).status, 403);
    assert.equal((await h.openStream(bruno.data.sid)).status, 403);

    const carla = await h.login('carla@demo.test');
    assert.equal(carla.data.session.access, 'no_shift');
    assert.equal(carla.data.session.upcoming[0].status, 'Pending');

    await sleep(150);
    assert.equal(h.mock.patches.length, 0);
    assert.equal(h.sim.state.mode, 0);
  } finally {
    await h.stop();
  }
});

test('staff account operates without a shift and leaves no attendance record', async () => {
  const h = await start();
  try {
    const r = await h.login('docente@demo.test');
    assert.deepEqual([r.data.session.access, r.data.session.role, r.data.session.shift], ['granted', 'staff', null]);
    const st = await h.openStream(r.data.sid);
    assert.equal((await h.call('POST', '/api/command', { sid: r.data.sid, body: { type: 'param', key: 'onoff.hilimit', value: 48 } })).status, 200);
    await until(() => h.sim.state.hi === 48, 'limit to reach the plant');
    await sleep(100);
    assert.equal(h.mock.patches.length, 0);
    st.close();
  } finally {
    await h.stop();
  }
});

test('experience link (?token=): active, outside the shift, invalid, and for another lab', async () => {
  const h = await start();
  try {
    const ok = await h.call('POST', '/api/session/experience', { body: { token: 'demo-link-activo' } });
    assert.equal(ok.status, 200);
    assert.deepEqual([ok.data.session.access, ok.data.session.type, ok.data.session.user.name], ['granted', 'experience', 'Diego']);
    const st = await h.openStream(ok.data.sid);
    await until(() => h.mock.patches.length === 1, 'attendance patch');
    assert.equal(h.mock.patches[0].assignmentId, 'asg-diego');
    assert.ok(!h.mock.calls.includes('GET /users/me'), 'experience tokens use /experiences/shift/info, never /users/me');
    st.close();

    const out = await h.call('POST', '/api/session/experience', { body: { token: 'demo-link-fuera-de-horario' } });
    assert.deepEqual([out.status, out.data.error], [403, 'link_outside_shift']);
    const bad = await h.call('POST', '/api/session/experience', { body: { token: 'made-up' } });
    assert.deepEqual([bad.status, bad.data.error], [401, 'link_invalid']);
    const other = await h.call('POST', '/api/session/experience', { body: { token: 'demo-link-otro-laboratorio' } });
    assert.deepEqual([other.status, other.data.error], [403, 'wrong_lab']);
  } finally {
    await h.stop();
  }
});

test('expired tokens: student token is refreshed once, service token logs in again', async () => {
  const h = await start();
  try {
    const bruno = await h.login('bruno@demo.test');
    h.mock.expireAccessTokens();
    h.app.access.get(bruno.data.sid).lastResolve = 0; // skip the 10 s throttle
    const again = await h.call('GET', '/api/session', { sid: bruno.data.sid });
    assert.equal(again.status, 200);
    assert.equal(again.data.session.upcoming.length, 1);
    assert.equal(h.mock.calls.filter((c) => c === 'POST /auth/refresh_token').length, 1);

    // Service account: first marks Ana, then its token expires, then marks Diego.
    const ana = await h.login('ana@demo.test');
    const s1 = await h.openStream(ana.data.sid);
    await until(() => h.mock.patches.length === 1, 'first attendance');
    h.mock.expireAccessTokens();
    const diego = await h.call('POST', '/api/session/experience', { body: { token: 'demo-link-activo' } });
    const s2 = await h.openStream(diego.data.sid);
    await until(() => h.mock.patches.length === 2, 'second attendance after re-login');
    assert.equal(h.mock.calls.filter((c) => c === 'POST /auth/login').length, 4); // bruno, service, ana, service again
    s1.close();
    s2.close();
  } finally {
    await h.stop();
  }
});

test('a shift already in progress is found even if the API hides it from "upcoming"', async () => {
  const h = await start({ mock: { upcomingHidesStarted: true } });
  try {
    assert.equal((await h.login('ana@demo.test')).data.session.access, 'granted');
  } finally {
    await h.stop();
  }
});

test('when the shift ends, control stops; with AUTO_STOP_ON_SHIFT_END the plant is stopped', async () => {
  const h = await start({ env: { AUTO_STOP_ON_SHIFT_END: 'true' } });
  try {
    const { sid } = (await h.login('ana@demo.test')).data;
    const st = await h.openStream(sid);
    await h.call('POST', '/api/command', { sid, body: { type: 'mode', mode: 1 } });
    await until(() => h.sim.state.mode === 1, 'mode 1');

    h.app.access.get(sid).shift.end = Date.now() - 1; // the shift is over
    await h.app.access.tick();
    await until(() => st.closed, 'stream to close');
    const last = st.events.filter((e) => e.event === 'session').pop();
    assert.equal(last.data.access, 'ended');
    assert.equal((await h.call('POST', '/api/command', { sid, body: { type: 'mode', mode: 2 } })).status, 403);
    await until(() => h.sim.state.mode === 0, 'automatic STOP');
  } finally {
    await h.stop();
  }
});

test('broker outage: commands fail visibly, then everything recovers', async () => {
  const h = await start();
  try {
    const { sid } = (await h.login('ana@demo.test')).data;
    const st = await h.openStream(sid);
    h.broker.dropAll();
    await until(() => !h.app.bridge.connected, 'bridge to notice');
    const x = await h.call('POST', '/api/command', { sid, body: { type: 'mode', mode: 0 } });
    assert.deepEqual([x.status, x.data.error], [503, 'broker_offline']);
    await until(() => h.app.bridge.connected, 'bridge to reconnect', 6000);
    await until(async () => (await h.call('POST', '/api/command', { sid, body: { type: 'param', key: 'pid.kp', value: 3 } })).status === 200, 'command after recovery', 6000);
    await until(() => h.sim.state.kp === 3, 'plant to receive the gain', 6000);
    st.close();
  } finally {
    await h.stop();
  }
});

test('plant silent: the app reports it and does not record attendance', async () => {
  const h = await start({ env: { PLANT_TIMEOUT_SECONDS: '0.3' } });
  try {
    h.sim.pause();
    await until(() => !h.app.bridge.plantOnline(), 'plant to be reported offline');
    const { sid, session } = (await h.login('ana@demo.test')).data;
    assert.deepEqual(session.plant, { broker: true, plant: false });
    const st = await h.openStream(sid);
    await sleep(200);
    assert.equal(h.mock.patches.length, 0);
    st.close();
  } finally {
    await h.stop();
  }
});

test('repeated wrong passwords on one account are slowed down, without locking out the class', async () => {
  const h = await start();
  try {
    let last;
    for (let i = 0; i < 9; i++) last = await h.login('ana@demo.test', 'guess');
    assert.deepEqual([last.status, last.data.error], [429, 'too_many_attempts']);
    assert.equal(h.mock.calls.filter((c) => c === 'POST /auth/login').length, 8, 'the 9th guess never reaches the platform');
    assert.equal((await h.login('bruno@demo.test')).status, 200, 'other students on the same address still get in');
  } finally {
    await h.stop();
  }
});

test('static files, security headers and path traversal', async () => {
  const h = await start();
  try {
    const home = await fetch(`${h.base}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    const csp = home.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-src https:\/\/video\.example/);
    assert.match(csp, /frame-ancestors 'self' https:\/\/laboratorios-remotos-test\.fi\.uba\.ar/);
    assert.equal(home.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    for (const p of ['/..%2fserver/config.js', '/%2e%2e/package.json', '/../.env']) {
      assert.equal((await fetch(h.base + p)).status, 404, p);
    }
    const cfg = await h.call('GET', '/api/config');
    assert.equal(cfg.data.modes.length, 6);
    assert.equal(cfg.data.parameters['pid.kp'].min, -100);
    assert.equal(JSON.stringify(cfg.data).includes('servicio'), false);
  } finally {
    await h.stop();
  }
});
