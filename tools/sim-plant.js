'use strict';
// A simulated heater plant that speaks the same MQTT topics as the PLC, so the
// web app can be tried without the real hardware. FOR LOCAL TESTING ONLY.
// The physics is a plain first-order lag with dead time; it is not a model of
// the real plant and its numbers mean nothing for controller tuning.

const mqtt = require('../server/mqtt-lite');
const signals = require('../server/signals');

function createSimPlant({ url, username, password, periodMs = 1000, speed = 1, log = () => {} }) {
  const p = {
    mode: 0, temp: 24, ambient: 22,
    lo: 40, hi: 45, relay: 0,
    pidSp: 45, kp: 8, ti: 30, td: 0, pidTs: 1, pidInt: 0, lastErr: 0,
    ssSp: 45, k: 2, ki: 0.3, kaw: 1, ssTs: 1, ssInt: 0,
    u: 0,
  };
  const delay = new Array(3).fill(0); // dead time, in steps
  const client = mqtt.connect(url, { username, password, clientId: `sim-plant-${process.pid}-${Math.floor(Math.random() * 1e6)}` });
  let timer = null;

  const setters = {
    'plc/control/onoff/set/lolimit': (v) => { p.lo = v; },
    'plc/control/onoff/set/hilimit': (v) => { p.hi = v; },
    'plc/control/pid/set/setpoint': (v) => { p.pidSp = v; },
    'plc/control/pid/set/kp': (v) => { p.kp = v; },
    'plc/control/pid/set/ti': (v) => { p.ti = v; },
    'plc/control/pid/set/td': (v) => { p.td = v; },
    'plc/control/ss/set/setpoint': (v) => { p.ssSp = v; },
    'plc/control/ss/set/k': (v) => { p.k = v; },
    'plc/control/ss/set/ki': (v) => { p.ki = v; },
    'plc/control/ss/set/kaw': (v) => { p.kaw = v; },
  };

  client.on('connect', () => {
    log('sim plant connected');
    client.subscribe([...Object.keys(setters), 'plc/control/+'], 1).catch(() => {});
    publishAll();
  });
  client.on('error', () => {});
  client.on('message', (topic, payload) => {
    const text = payload.toString();
    const m = /^plc\/control\/enableMode(\d)$/.exec(topic);
    if (m) {
      const id = Number(m[1]);
      // Same sequencing as the dashboard buttons: N is reachable only from N-1.
      if (text === 'true' && id <= 5 && (id === 0 || p.mode === id - 1)) {
        p.mode = id;
        p.pidInt = 0; p.ssInt = 0; p.lastErr = 0;
        publishAll();
      }
      return;
    }
    const set = setters[topic];
    const v = Number(text);
    if (set && Number.isFinite(v)) {
      set(v);
      publishAll();
    }
  });

  const clamp = (x) => Math.max(0, Math.min(100, x));

  function step() {
    const dt = (periodMs / 1000) * speed;
    let u = 0;
    if (p.mode === 1) {
      if (p.temp < p.lo) p.relay = 1;
      else if (p.temp > p.hi) p.relay = 0;
      u = p.relay * 100;
    } else if (p.mode === 2 || p.mode === 3) {
      const e = p.pidSp - p.temp;
      const d = (e - p.lastErr) / dt;
      p.lastErr = e;
      const raw = p.kp * (e + (p.ti > 0 ? p.pidInt / p.ti : 0) + p.td * d);
      u = clamp(raw);
      if (raw === u || Math.sign(e) !== Math.sign(raw - u)) p.pidInt += e * dt; // simple anti-windup
    } else if (p.mode === 4 || p.mode === 5) {
      const e = p.ssSp - p.temp;
      const raw = -p.k * (p.temp - p.ambient) + p.ki * p.ssInt + p.k * (p.ssSp - p.ambient);
      u = clamp(raw);
      p.ssInt += (e + p.kaw * (u - raw)) * dt;
    }
    if (p.mode !== 1) p.relay = 0;
    p.u = u;
    delay.push(u);
    const applied = delay.shift();
    p.temp += ((-(p.temp - p.ambient) + 0.6 * applied) / 60) * dt + (Math.random() - 0.5) * 0.06;
    publishAll();
  }

  function publishAll() {
    if (!client.connected) return;
    const r = (x, n = 2) => Number(x.toFixed(n));
    const values = {
      temperature: r(p.temp), mode: p.mode,
      'onoff.lolimit': p.lo, 'onoff.hilimit': p.hi, 'onoff.ctrlout': p.relay,
      'pid.setpoint': p.pidSp, 'pid.kp': p.kp, 'pid.ti': p.ti, 'pid.td': p.td, 'pid.ts': p.pidTs,
      'pid.pwmout': p.mode === 2 ? r(p.u, 1) : 0, 'pid.analogout': p.mode === 3 ? r(p.u, 1) : 0,
      'ss.setpoint': p.ssSp, 'ss.k': p.k, 'ss.ki': p.ki, 'ss.kaw': p.kaw, 'ss.ts': p.ssTs,
      'ss.pwmout': p.mode === 4 ? r(p.u, 1) : 0, 'ss.analogout': p.mode === 5 ? r(p.u, 1) : 0,
    };
    for (const [key, v] of Object.entries(values)) client.publish(signals.telemetry[key], String(v), { qos: 0 }).catch(() => {});
  }

  timer = setInterval(step, periodMs);

  return {
    state: p,
    client,
    pause: () => { clearInterval(timer); timer = null; },
    close: () => { clearInterval(timer); client.end(); },
  };
}

module.exports = { createSimPlant };

if (require.main === module) {
  const url = process.env.SIM_MQTT_URL || 'mqtt://127.0.0.1:1883';
  createSimPlant({ url, speed: Number(process.env.SIM_SPEED) || 1, log: console.log });
  console.log(`Simulated plant publishing to ${url}`);
}
