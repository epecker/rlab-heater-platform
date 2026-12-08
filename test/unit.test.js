'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../server/mqtt-codec');
const mqtt = require('../server/mqtt-lite');
const { createBroker, topicMatches } = require('../tools/dev-broker');
const { zonedToInstant, shiftWindow, zonedParts } = require('../server/shiftTime');
const { buildCommand } = require('../server/commands');
const { parsePayload } = require('../server/bridge');
const { buildConfig } = require('../server/config');

const hex = (b) => b.toString('hex');
const once = (em, ev, ms = 3000) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${ev}`)), ms);
    em.once(ev, (...a) => { clearTimeout(t); resolve(a); });
  });

test('MQTT packets match the bytes required by the 3.1.1 specification', () => {
  assert.equal(hex(codec.connect({ clientId: 'abc', keepalive: 60 })), '100f00044d5154540402003c0003616263');
  assert.equal(hex(codec.connect({ clientId: 'abc', keepalive: 60, username: 'u', password: 'p' })),
    '101500044d51545404c2003c0003616263000175000170');
  assert.equal(hex(codec.subscribe(1, ['a/b'], 1)), '820800010003612f6201');
  assert.equal(hex(codec.publish({ topic: 'a/b', payload: 'hi', qos: 1, packetId: 10 })), '32090003612f62000a6869');
  assert.equal(hex(codec.publish({ topic: 'a/b', payload: 'hi', qos: 0 })), '30070003612f626869');
  assert.equal(hex(codec.puback(10)), '4002000a');
  assert.equal(hex(codec.pingreq()), 'c000');
  assert.equal(hex(codec.disconnect()), 'e000');
});

test('remaining-length encoding at the boundaries', () => {
  assert.equal(hex(codec.encodeLength(0)), '00');
  assert.equal(hex(codec.encodeLength(127)), '7f');
  assert.equal(hex(codec.encodeLength(128)), '8001');
  assert.equal(hex(codec.encodeLength(16383)), 'ff7f');
  assert.equal(hex(codec.encodeLength(16384)), '808001');
  assert.equal(hex(codec.encodeLength(268435455)), 'ffffff7f');
});

test('parser copes with packets split and merged across TCP chunks', () => {
  const big = 'x'.repeat(300); // forces a two-byte remaining length
  const stream = Buffer.concat([
    codec.connack(0),
    codec.publish({ topic: 'plc/sensors/temperature', payload: '41.5', qos: 1, packetId: 7 }),
    codec.publish({ topic: 't', payload: big, qos: 0 }),
    codec.pingresp(),
  ]);
  for (const size of [1, 2, 3, 7, 64, stream.length]) {
    const got = [];
    const feed = codec.createParser((p) => got.push(p));
    for (let i = 0; i < stream.length; i += size) feed(stream.subarray(i, i + size));
    assert.equal(got.length, 4, `chunk size ${size}`);
    assert.equal(got[0].returnCode, 0);
    assert.deepEqual([got[1].topic, got[1].payload.toString(), got[1].qos, got[1].packetId], ['plc/sensors/temperature', '41.5', 1, 7]);
    assert.equal(got[2].payload.toString(), big);
    assert.equal(got[3].type, codec.TYPE.PINGRESP);
  }
});

test('topic filters', () => {
  assert.ok(topicMatches('plc/control/+', 'plc/control/mode'));
  assert.ok(!topicMatches('plc/control/+', 'plc/control/pid/kp'));
  assert.ok(topicMatches('plc/#', 'plc/control/pid/kp'));
  assert.ok(!topicMatches('plc/control/mode', 'plc/control/mode/x'));
});

test('client: subscribe, QoS 1 round trip, reconnect after the broker drops it', async () => {
  const broker = createBroker();
  const port = await broker.listen();
  const a = mqtt.connect(`mqtt://127.0.0.1:${port}`);
  const b = mqtt.connect(`mqtt://127.0.0.1:${port}`);
  await Promise.all([once(a, 'connect'), once(b, 'connect')]);
  await a.subscribe(['lab/+'], 1);
  const got = once(a, 'message');
  await b.publish('lab/x', '12.5', { qos: 1 });
  const [topic, payload] = await got;
  assert.equal(topic, 'lab/x');
  assert.equal(payload.toString(), '12.5');

  const closed = once(a, 'close');
  broker.dropAll();
  await closed;
  assert.equal(a.connected, false);
  await assert.rejects(a.publish('lab/x', '1'), /Not connected/);
  await once(a, 'connect', 5000); // automatic reconnect
  a.end();
  b.end();
  await broker.close();
});

test('client: an unacknowledged command fails instead of being sent late', async () => {
  const net = require('node:net');
  // A broker that accepts the connection but never acknowledges publishes.
  const server = net.createServer((sock) => {
    const feed = codec.createParser((p) => { if (p.type === codec.TYPE.CONNECT) sock.write(codec.connack(0)); });
    sock.on('data', feed);
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const c = mqtt.connect(`mqtt://127.0.0.1:${server.address().port}`, { ackTimeoutMs: 200 });
  c.on('error', () => {});
  await once(c, 'connect');
  await assert.rejects(c.publish('plc/control/pid/set/setpoint', '50'), /not acknowledged/);
  c.end();
  server.close();
});

test('client: wrong broker credentials are reported clearly', async () => {
  const broker = createBroker({ username: 'lab', password: 'secret' });
  const port = await broker.listen();
  const c = mqtt.connect(`mqtt://127.0.0.1:${port}`, { username: 'lab', password: 'nope' });
  const [err] = await once(c, 'error');
  assert.match(err.message, /bad username or password/);
  assert.equal(c.connected, false);
  c.end();
  const ok = mqtt.connect(`mqtt://127.0.0.1:${port}`, { username: 'lab', password: 'secret' });
  await once(ok, 'connect');
  ok.end();
  await broker.close();
});

test('client: TLS connection with server-name check (the mqtts:// path)', async (t) => {
  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlab-tls-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
  } catch {
    t.skip('openssl is not available to create a test certificate');
    return;
  }
  const key = fs.readFileSync(path.join(dir, 'k.pem'));
  const cert = fs.readFileSync(path.join(dir, 'c.pem'));
  const broker = createBroker({ tls: { key, cert }, username: 'lab', password: 'secret' });
  const port = await broker.listen();
  const c = mqtt.connect(`mqtts://localhost:${port}`, { ca: cert, username: 'lab', password: 'secret' });
  await once(c, 'connect');
  await c.subscribe(['plc/#'], 1);
  const got = once(c, 'message');
  await c.publish('plc/sensors/temperature', '40.1', { qos: 1 });
  assert.equal((await got)[1].toString(), '40.1');
  c.end();
  // An untrusted certificate must be refused, not silently accepted.
  const bad = mqtt.connect(`mqtts://localhost:${port}`, { username: 'lab', password: 'secret' });
  const [err] = await once(bad, 'error');
  assert.match(String(err.code || err.message), /SELF_SIGNED|self.signed|UNABLE_TO_VERIFY/i);
  bad.end();
  await broker.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('shift times are read in the lab time zone', () => {
  const tz = 'America/Argentina/Buenos_Aires'; // UTC-3, no DST
  assert.equal(new Date(zonedToInstant('2026-09-10', '14:00:00', tz)).toISOString(), '2026-09-10T17:00:00.000Z');
  assert.equal(new Date(zonedToInstant('2026-09-10', '22:30', tz)).toISOString(), '2026-09-11T01:30:00.000Z');
  // A zone with daylight saving, on both sides of the change.
  assert.equal(new Date(zonedToInstant('2026-03-07', '12:00:00', 'America/New_York')).toISOString(), '2026-03-07T17:00:00.000Z');
  assert.equal(new Date(zonedToInstant('2026-03-09', '12:00:00', 'America/New_York')).toISOString(), '2026-03-09T16:00:00.000Z');
  const w = shiftWindow({ day: '2026-09-10', start_time: '14:00:00', end_time: '16:00:00' }, tz);
  assert.equal(w.end - w.start, 2 * 3600 * 1000);
  const night = shiftWindow({ dia: '2026-09-10', horario_inicio: '23:00', horario_fin: '01:00' }, tz);
  assert.equal(night.end - night.start, 2 * 3600 * 1000);
  assert.equal(shiftWindow({ day: 'soon' }, tz), null);
  const p = zonedParts(Date.UTC(2026, 8, 11, 1, 30, 0), tz);
  assert.deepEqual([p.date, p.time], ['2026-09-10', '22:30:00']);
});

test('commands: only listed parameters, inside their range, in mode order', () => {
  const state = { mode: { v: 1 } };
  assert.deepEqual(buildCommand({ type: 'param', key: 'pid.kp', value: 2.5 }, state),
    { topic: 'plc/control/pid/set/kp', payload: '2.5', entry: { kind: 'param', key: 'pid.kp', value: 2.5 } });
  assert.equal(buildCommand({ type: 'mode', mode: 2 }, state).topic, 'plc/control/enableMode2');
  assert.equal(buildCommand({ type: 'mode', mode: 2 }, state).payload, 'true');
  assert.equal(buildCommand({ type: 'mode', mode: 0 }, {}).topic, 'plc/control/enableMode0');
  const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'no error'; };
  assert.equal(code(() => buildCommand({ type: 'mode', mode: 3 }, state)), 'mode_out_of_sequence');
  assert.equal(code(() => buildCommand({ type: 'mode', mode: 1 }, {})), 'mode_unknown');
  assert.equal(buildCommand({ type: 'mode', mode: 5 }, state, { modeTransitions: 'free' }).topic, 'plc/control/enableMode5');
  assert.equal(code(() => buildCommand({ type: 'mode', mode: 6 }, state)), 'bad_mode');
  assert.equal(code(() => buildCommand({ type: 'param', key: 'pid.setpoint', value: 100.1 }, state)), 'out_of_range');
  assert.equal(code(() => buildCommand({ type: 'param', key: 'pid.setpoint', value: '50' }, state)), 'bad_value');
  assert.equal(code(() => buildCommand({ type: 'param', key: 'pid.setpoint', value: NaN }, state)), 'bad_value');
  assert.equal(code(() => buildCommand({ type: 'param', key: 'pid.ts', value: 1 }, state)), 'bad_parameter'); // read-only
  assert.equal(code(() => buildCommand({ type: 'param', key: '__proto__', value: 1 }, state)), 'bad_parameter');
  assert.equal(code(() => buildCommand({ type: 'publish', topic: 'x' }, state)), 'bad_request');
});

test('payload parsing', () => {
  assert.equal(parsePayload(Buffer.from('41.25')), 41.25);
  assert.equal(parsePayload(Buffer.from(' 3 \n')), 3);
  assert.equal(parsePayload(Buffer.from('true')), 1);
  assert.equal(parsePayload(Buffer.from('false')), 0);
  assert.equal(parsePayload(Buffer.from('{"value": 7}')), 7);
  assert.equal(parsePayload(Buffer.from('hello')), null);
  assert.equal(parsePayload(Buffer.from('')), null);
});

test('configuration refuses to start without a lab to protect', () => {
  const base = { PLATFORM_API_URL: 'https://x/api/v1', MQTT_URL: 'mqtts://h:8883' };
  assert.ok(buildConfig(base).problems.some((p) => p.includes('LAB_ID')));
  assert.equal(buildConfig({ ...base, LAB_ID: 'abc' }).problems.length, 0);
  assert.ok(buildConfig({ ...base, LAB_ID: 'abc' }).warnings.some((w) => w.includes('attendance')));
  assert.ok(buildConfig({ LAB_ID: 'abc' }).problems.length >= 2);
  assert.ok(buildConfig({ ...base, LAB_ID: 'abc', LAB_TIMEZONE: 'Mars/Olympus' }).problems.some((p) => p.includes('LAB_TIMEZONE')));
});

test('secrets can be read from files (Docker secrets)', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlab-secret-'));
  const file = path.join(dir, 'mqtt_password');
  fs.writeFileSync(file, 's3cret\n');
  const base = { PLATFORM_API_URL: 'https://x/api/v1', MQTT_URL: 'mqtts://h:8883', LAB_ID: 'abc' };
  assert.equal(buildConfig({ ...base, MQTT_PASSWORD_FILE: file }).config.mqtt.password, 's3cret');
  // a value given directly wins over the file
  assert.equal(buildConfig({ ...base, MQTT_PASSWORD: 'direct', MQTT_PASSWORD_FILE: file }).config.mqtt.password, 'direct');
  assert.ok(buildConfig({ ...base, SERVICE_PASSWORD_FILE: path.join(dir, 'missing') }).problems.some((p) => p.includes('SERVICE_PASSWORD_FILE')));
  fs.rmSync(dir, { recursive: true, force: true });
});
