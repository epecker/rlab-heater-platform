'use strict';
// Keeps one connection to the MQTT broker for the whole app: remembers the
// latest value of every signal, keeps a rolling history for the charts, and
// publishes commands. Browsers never talk to the broker or see its credentials.

const { EventEmitter } = require('events');
const signals = require('./signals');

// Node-RED's "auto-detect" turned payloads into numbers; do the same, and read
// true/false (as an on-off output may send) as 1/0.
function parsePayload(buf) {
  const s = buf.toString('utf8').trim();
  if (s === '') return null;
  if (/^true$/i.test(s)) return 1;
  if (/^false$/i.test(s)) return 0;
  const n = Number(s);
  if (Number.isFinite(n)) return n;
  try {
    const j = JSON.parse(s);
    const v = typeof j === 'object' && j !== null ? j.value ?? j.payload : j;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return Number.isFinite(Number(v)) && v !== null ? Number(v) : null;
  } catch {
    return null;
  }
}

function loadClient(kind) {
  if (kind === 'mqttjs') {
    // Optional: the widely used "mqtt" package (npm install mqtt). Same role,
    // adapted to the small interface the bridge needs.
    const mqtt = require('mqtt');
    return (url, opts) => {
      const c = mqtt.connect(url, { ...opts, protocolVersion: 4, clean: true, reconnectPeriod: 3000 });
      const out = new EventEmitter();
      Object.defineProperty(out, 'connected', { get: () => c.connected });
      c.on('connect', () => out.emit('connect'));
      c.on('close', () => out.emit('close'));
      c.on('error', (e) => out.emit('error', e));
      c.on('message', (topic, payload) => out.emit('message', topic, payload));
      out.subscribe = (topics, qos = 1) => c.subscribeAsync(topics, { qos });
      out.publish = (topic, payload, o = {}) =>
        c.connected ? c.publishAsync(topic, String(payload), { qos: o.qos ?? 1, retain: !!o.retain })
          : Promise.reject(new Error('Not connected to the broker'));
      out.end = () => c.end(true);
      return out;
    };
  }
  return require('./mqtt-lite').connect;
}

function createBridge({ mqtt: cfg, historyMs = 30 * 60 * 1000, maxPoints = 6000, plantTimeoutMs = 30000, log = console, now = Date.now }) {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const topicToKey = new Map(Object.entries(signals.telemetry).map(([k, t]) => [t, k]));
  const measured = new Set(signals.measured);
  const state = {};   // key -> { v, t }
  const history = {}; // key -> [[t, v], ...]
  for (const k of Object.keys(signals.telemetry)) history[k] = [];
  let lastHeartbeat = 0;
  let lastError = '';

  const client = loadClient(cfg.client)(cfg.url, {
    username: cfg.username, password: cfg.password, clientId: cfg.clientId, keepalive: 60,
  });

  client.on('connect', () => {
    lastError = '';
    log.info(`[mqtt] connected to ${new URL(cfg.url).host}`);
    client.subscribe([...topicToKey.keys()], 1)
      .then(() => events.emit('status'))
      .catch((e) => {
        lastError = e.message;
        log.error(`[mqtt] ${e.message}`);
        events.emit('status');
      });
  });
  client.on('close', () => {
    log.warn('[mqtt] connection lost, retrying');
    events.emit('status');
  });
  client.on('error', (e) => {
    if (e.message !== lastError) log.error(`[mqtt] ${e.message}`);
    lastError = e.message;
  });
  client.on('message', (topic, payload) => {
    const key = topicToKey.get(topic);
    if (!key) return;
    const v = parsePayload(payload);
    if (v === null) return;
    const t = now();
    state[key] = { v, t };
    if (signals.heartbeat.includes(key)) lastHeartbeat = t;
    const h = history[key];
    if (measured.has(key)) {
      h.push([t, v]);
      const cutoff = t - historyMs;
      let drop = 0;
      while (drop < h.length && (h[drop][0] < cutoff || h.length - drop > maxPoints)) drop++;
      if (drop) h.splice(0, drop);
    } else if (!h.length || h[h.length - 1][1] !== v) {
      // Step-shaped signal: keep changes only, plus the one point that says what
      // the value was at the start of the window.
      h.push([t, v]);
      const cutoff = t - historyMs;
      let drop = 0;
      while (drop < h.length - 1 && h[drop + 1][0] < cutoff) drop++;
      if (drop) h.splice(0, drop);
      if (h.length > maxPoints) h.splice(0, h.length - maxPoints);
    }
    events.emit('sample', key, v, t);
  });

  return {
    events,
    state,
    history,
    get connected() { return client.connected; },
    get lastError() { return lastError; },
    // "Online" means the broker link is up and the plant has spoken recently.
    plantOnline() {
      if (!client.connected) return false;
      if (!plantTimeoutMs) return true;
      return now() - lastHeartbeat < plantTimeoutMs;
    },
    status() {
      return { broker: client.connected, plant: this.plantOnline() };
    },
    publish: (topic, payload) => client.publish(topic, String(payload), { qos: 1 }),
    close: () => client.end(),
  };
}

module.exports = { createBridge, parsePayload };
