'use strict';
// HTTP server: static front end + a small JSON API + one live event stream.
// Built on node:http so the app runs with no installed packages.

const http = require('http');
const fs = require('fs');
const path = require('path');
const signals = require('./signals');
const { createPlatform, createServiceAccount, PlatformError } = require('./platform');
const { createBridge } = require('./bridge');
const { createAccess, AccessError } = require('./access');
const { buildCommand, CommandError } = require('./commands');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

function createApp({ config, log = console, platform: injectedPlatform }) {
  const platform = injectedPlatform || createPlatform({ apiUrl: config.platform.apiUrl });
  const service = createServiceAccount(platform, { email: config.platform.serviceEmail, password: config.platform.servicePassword });
  const bridge = createBridge({
    mqtt: config.mqtt, historyMs: config.historyMs, plantTimeoutMs: config.plantTimeoutMs, log,
  });
  const access = createAccess({ config, platform, service, bridge, log });

  const streams = new Set(); // { res, session }
  const activity = [];       // last commands, shown to everyone in the lab
  let queue = [];            // samples waiting for the next flush
  let lastStatus = JSON.stringify(bridge.status());

  // ---------- helpers ----------

  const videoOrigin = (() => {
    try { return config.videoUrl ? new URL(config.videoUrl).origin : ''; } catch { return ''; }
  })();
  const csp = [
    "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
    "connect-src 'self'", `frame-src ${videoOrigin || "'none'"}`, "object-src 'none'", "base-uri 'none'",
    `frame-ancestors ${config.frameAncestors}`,
  ].join('; ');

  function baseHeaders(res) {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer'); // an access link must not leak through Referer
  }

  function json(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data) });
    res.end(data);
  }

  function readJson(req, limit = 16 * 1024) {
    return new Promise((resolve, reject) => {
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reject(new AccessError('bad_request', 400));
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(new AccessError('bad_request', 413));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new AccessError('bad_request', 400)); }
      });
      req.on('error', reject);
    });
  }

  const hits = new Map();
  function allow(key, max, windowMs) {
    const t = Date.now();
    const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (list.length >= max) {
      hits.set(key, list);
      return false;
    }
    list.push(t);
    hits.set(key, list);
    return true;
  }

  const clientIp = (req) =>
    (config.trustProxy && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '';

  function sessionOf(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    return access.get(m && m[1]);
  }

  function sessionPayload(s) {
    const v = access.view(s);
    v.plant = bridge.status();
    if (v.access === 'granted') v.videoUrl = config.videoUrl || '';
    return v;
  }

  // A browser that stops reading must not make the server buffer without limit.
  const MAX_BACKLOG = 2 * 1024 * 1024;
  function write(st, frame) {
    if (st.res.writableLength > MAX_BACKLOG) st.res.destroy();
    else st.res.write(frame);
  }
  function send(st, event, data) {
    write(st, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  function broadcast(event, data) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const st of streams) write(st, frame);
  }

  // ---------- live wiring ----------

  bridge.events.on('sample', (key, v, t) => {
    queue.push([key, v, t]);
    if (signals.heartbeat.includes(key)) pushStatus(); // the plant may have just come back
  });

  function pushStatus() {
    const s = JSON.stringify(bridge.status());
    if (s === lastStatus) return;
    lastStatus = s;
    broadcast('status', bridge.status());
  }
  bridge.events.on('status', pushStatus);

  access.events.on('changed', (s) => {
    for (const st of streams) if (st.session === s) send(st, 'session', sessionPayload(s));
  });

  function closeStreamsOf(s) {
    for (const st of [...streams]) {
      if (st.session !== s) continue;
      send(st, 'session', sessionPayload(s));
      st.res.end();
    }
  }
  access.events.on('closed', closeStreamsOf);
  access.events.on('ended', (s) => {
    closeStreamsOf(s);
    log.info(`[access] shift ended for ${s.user.email}`);
    if (config.autoStopOnShiftEnd && bridge.connected && !access.anyoneOperating()) {
      bridge.publish(signals.modeTopic(0), 'true')
        .then(() => {
          log.info('[plant] STOP sent because the shift ended and nobody is operating');
          addActivity({ who: '', kind: 'autostop' });
        })
        .catch((e) => log.error(`[plant] automatic STOP failed: ${e.message}`));
    }
  });

  function addActivity(entry) {
    const e = { t: Date.now(), ...entry };
    activity.push(e);
    if (activity.length > 50) activity.shift();
    broadcast('activity', e);
  }

  const timers = [
    setInterval(() => {
      if (!queue.length) return;
      const batch = queue;
      queue = [];
      broadcast('s', batch);
    }, 250),
    setInterval(() => {
      for (const st of streams) write(st, ': keep-alive\n\n');
      pushStatus();
    }, 5000),
    setInterval(() => {
      access.tick().catch((e) => log.error(`[access] ${e.message}`));
      const t = Date.now();
      for (const [k, list] of hits) if (!list.some((x) => t - x < 600000)) hits.delete(k);
    }, 15000),
  ];

  // ---------- routes ----------

  const publicConfig = () => ({
    labName: config.labName,
    platformLoginUrl: config.platform.loginUrl,
    contact: config.contact,
    modes: signals.modes,
    parameters: Object.fromEntries(Object.entries(signals.parameters).map(([k, p]) => [k, { min: p.min, max: p.max, step: p.step }])),
    modeTransitions: config.modeTransitions,
    measured: signals.measured,
    demo: config.demo || null,
  });

  async function api(req, res, url) {
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /api/config') return json(res, 200, publicConfig());
    if (route === 'GET /api/health') return json(res, 200, { ok: true, ...bridge.status(), sessions: access.count() });

    if (route === 'POST /api/session/login') {
      // A whole class may sit behind one address (school network, tunnel), so the
      // per-address limit is loose and the per-account limit does the real work.
      if (!allow(`login:${clientIp(req)}`, 120, 5 * 60 * 1000)) return json(res, 429, { error: 'too_many_attempts' });
      const body = await readJson(req);
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!email || !password || email.length > 320 || password.length > 1024) return json(res, 400, { error: 'bad_credentials' });
      if (!allow(`login-as:${email.toLowerCase()}`, 8, 5 * 60 * 1000)) return json(res, 429, { error: 'too_many_attempts' });
      const s = await access.loginRegular(email, password);
      return json(res, 200, { sid: s.id, session: sessionPayload(s) });
    }

    if (route === 'POST /api/session/experience') {
      if (!allow(`link:${clientIp(req)}`, 120, 5 * 60 * 1000)) return json(res, 429, { error: 'too_many_attempts' });
      const body = await readJson(req);
      if (typeof body.token !== 'string' || !body.token || body.token.length > 4096) return json(res, 400, { error: 'link_invalid' });
      const s = await access.loginExperience(body.token);
      return json(res, 200, { sid: s.id, session: sessionPayload(s) });
    }

    const s = sessionOf(req);
    if (!s) return json(res, 401, { error: 'not_signed_in' });

    if (route === 'GET /api/session') {
      await access.refresh(s);
      return json(res, 200, { session: sessionPayload(s) });
    }

    if (route === 'DELETE /api/session') {
      access.destroy(s.id);
      return json(res, 200, { ok: true });
    }

    if (route === 'GET /api/stream') {
      if (access.accessOf(s) !== 'granted') return json(res, 403, { error: 'no_access' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      });
      const st = { res, session: s };
      streams.add(st);
      s.streams += 1;
      send(st, 'init', { state: bridge.state, history: bridge.history, status: bridge.status(), activity, session: sessionPayload(s) });
      res.on('close', () => {
        if (streams.delete(st)) s.streams -= 1;
      });
      access.tryMarkAttendance(s);
      return undefined;
    }

    if (route === 'POST /api/command') {
      if (access.accessOf(s) !== 'granted') return json(res, 403, { error: 'no_access' });
      if (!allow(`cmd:${s.id}`, 20, 10000)) return json(res, 429, { error: 'too_many_commands' });
      const body = await readJson(req);
      if (!bridge.connected) return json(res, 503, { error: 'broker_offline' });
      let cmd;
      try {
        cmd = buildCommand(body, bridge.state, config);
      } catch (e) {
        if (e instanceof CommandError) return json(res, e.code === 'mode_out_of_sequence' || e.code === 'mode_unknown' ? 409 : 400, { error: e.code, detail: e.detail });
        throw e;
      }
      try {
        await bridge.publish(cmd.topic, cmd.payload);
      } catch (e) {
        log.error(`[plant] publish to ${cmd.topic} failed: ${e.message}`);
        return json(res, 502, { error: 'publish_failed' });
      }
      const who = `${s.user.name} ${s.user.surname ? `${s.user.surname[0]}.` : ''}`.trim() || s.user.email;
      log.info(`[plant] ${s.user.email} -> ${cmd.topic} = ${cmd.payload}`);
      addActivity({ who, ...cmd.entry });
      json(res, 200, { ok: true });
      access.tryMarkAttendance(s);
      return undefined;
    }

    return json(res, 404, { error: 'not_found' });
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      return res.end();
    }
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { rel = '/'; }
    if (rel === '/') rel = '/index.html';
    const file = path.join(PUBLIC_DIR, path.normalize(rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(404);
      return res.end();
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
    return undefined;
  }

  function fail(res, e) {
    if (res.headersSent) return res.end();
    if (e instanceof AccessError) return json(res, e.status, { error: e.code });
    if (e instanceof PlatformError) {
      log.error(`[platform] ${e.status || 'network'}: ${e.message}`);
      return json(res, 502, { error: e.status === 0 || e.status >= 500 ? 'platform_unreachable' : 'platform_error' });
    }
    log.error(e);
    return json(res, 500, { error: 'server_error' });
  }

  const server = http.createServer((req, res) => {
    baseHeaders(res);
    const url = new URL(req.url, 'http://localhost');
    Promise.resolve()
      .then(() => (url.pathname.startsWith('/api/') ? api(req, res, url) : serveStatic(req, res, url)))
      .catch((e) => fail(res, e));
  });

  return {
    server, bridge, access,
    listen: (port = config.port, host = config.host) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(server.address().port));
      }),
    close: () =>
      new Promise((resolve) => {
        timers.forEach(clearInterval);
        for (const st of streams) st.res.end();
        bridge.close();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

module.exports = { createApp };
