'use strict';
// Minimal MQTT 3.1.1 client with no dependencies: TLS or plain TCP, clean
// session, QoS 0/1 publish, QoS 1 subscribe, keepalive and automatic reconnect.
//
// Deliberate behaviour for a control application: a QoS 1 publish that is not
// acknowledged before the connection drops is rejected, never re-sent later.
// A setpoint that arrives a minute late is worse than one that fails visibly.

const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const codec = require('./mqtt-codec');

const CONNACK_REASONS = {
  1: 'unacceptable protocol version',
  2: 'client identifier rejected',
  3: 'broker unavailable',
  4: 'bad username or password',
  5: 'not authorized',
};

function connect(url, opts = {}) {
  const u = new URL(url);
  const secure = u.protocol === 'mqtts:' || u.protocol === 'ssl:' || u.protocol === 'tls:';
  if (!secure && u.protocol !== 'mqtt:' && u.protocol !== 'tcp:') {
    throw new Error(`Unsupported MQTT URL scheme "${u.protocol}" (use mqtts:// or mqtt://)`);
  }
  const host = u.hostname;
  const port = Number(u.port) || (secure ? 8883 : 1883);
  const keepalive = opts.keepalive ?? 60;
  const ackTimeoutMs = opts.ackTimeoutMs ?? 8000;
  const clientId = opts.clientId || `rlab-web-${crypto.randomBytes(5).toString('hex')}`;

  const client = new EventEmitter();
  client.connected = false;
  client.clientId = clientId;

  let socket = null;
  let closed = false;
  let backoff = 1000;
  let reconnectTimer = null;
  let pingTimer = null;
  let connackTimer = null;
  let lastRx = 0;
  let nextId = 1;
  const pending = new Map(); // packetId -> { resolve, reject, timer }

  // An EventEmitter throws on 'error' when nobody listens; a dropped socket
  // must never take the process down.
  const reportError = (e) => { if (!closed && client.listenerCount('error')) client.emit('error', e); };

  const newId = () => {
    do { nextId = nextId >= 65535 ? 1 : nextId + 1; } while (pending.has(nextId));
    return nextId;
  };

  function failPending(reason) {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    pending.clear();
  }

  function awaitAck(id, what) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${what} not acknowledged by the broker`));
      }, ackTimeoutMs);
      pending.set(id, { resolve, reject, timer });
    });
  }

  function settle(id, value) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(value);
  }

  function onPacket(p) {
    lastRx = Date.now();
    switch (p.type) {
      case codec.TYPE.CONNACK:
        clearTimeout(connackTimer);
        if (p.returnCode !== 0) {
          const reason = CONNACK_REASONS[p.returnCode] || `code ${p.returnCode}`;
          backoff = 30000; // wrong credentials will not fix themselves quickly
          reportError(new Error(`Broker refused the connection: ${reason}`));
          socket.destroy();
          return;
        }
        backoff = 1000;
        client.connected = true;
        pingTimer = setInterval(() => {
          if (Date.now() - lastRx > keepalive * 1500) {
            reportError(new Error('Broker stopped responding (keepalive timeout)'));
            socket.destroy();
          } else {
            socket.write(codec.pingreq());
          }
        }, Math.max(1000, keepalive * 500));
        client.emit('connect');
        return;
      case codec.TYPE.PUBLISH:
        if (p.qos === 1) socket.write(codec.puback(p.packetId));
        client.emit('message', p.topic, p.payload, p);
        return;
      case codec.TYPE.PUBACK:
        settle(p.packetId);
        return;
      case codec.TYPE.SUBACK:
        settle(p.packetId, p.codes);
        return;
      default:
        return; // PINGRESP and anything unexpected
    }
  }

  function open() {
    reconnectTimer = null;
    if (closed) return;
    const s = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: opts.rejectUnauthorized !== false, ca: opts.ca })
      : net.connect({ host, port });
    socket = s;
    s.setNoDelay(true);
    const feed = codec.createParser(onPacket);
    s.once(secure ? 'secureConnect' : 'connect', () => {
      lastRx = Date.now();
      s.write(codec.connect({ clientId, username: opts.username, password: opts.password, keepalive }));
      connackTimer = setTimeout(() => {
        reportError(new Error('Broker did not answer the connection request'));
        s.destroy();
      }, 10000);
    });
    s.on('data', (chunk) => {
      try {
        feed(chunk);
      } catch (e) {
        reportError(e);
        s.destroy();
      }
    });
    s.on('error', reportError);
    s.on('close', () => {
      if (socket !== s) return;
      clearInterval(pingTimer);
      clearTimeout(connackTimer);
      const was = client.connected;
      client.connected = false;
      failPending('Connection to the broker was lost');
      if (was) client.emit('close');
      if (!closed) {
        reconnectTimer = setTimeout(open, backoff);
        backoff = Math.min(backoff * 2, 30000);
      }
    });
  }

  client.subscribe = (topics, qos = 1) => {
    if (!client.connected) return Promise.reject(new Error('Not connected to the broker'));
    const list = Array.isArray(topics) ? topics : [topics];
    const id = newId();
    const ack = awaitAck(id, 'Subscription').then((codes) => {
      const refused = list.filter((_, i) => codes[i] === 0x80);
      if (refused.length) throw new Error(`Broker refused subscription to: ${refused.join(', ')}`);
      return codes;
    });
    socket.write(codec.subscribe(id, list, qos));
    return ack;
  };

  client.publish = (topic, payload, { qos = 1, retain = false } = {}) => {
    if (!client.connected) return Promise.reject(new Error('Not connected to the broker'));
    if (qos === 0) {
      socket.write(codec.publish({ topic, payload, qos: 0, retain }));
      return Promise.resolve();
    }
    const id = newId();
    const ack = awaitAck(id, 'Message');
    socket.write(codec.publish({ topic, payload, qos: 1, retain, packetId: id }));
    return ack;
  };

  client.end = () => {
    closed = true;
    clearTimeout(reconnectTimer);
    clearInterval(pingTimer);
    clearTimeout(connackTimer);
    if (socket && !socket.destroyed) {
      if (client.connected) socket.write(codec.disconnect());
      socket.end();
      const s = socket;
      setTimeout(() => s.destroy(), 500).unref();
    }
    client.connected = false;
    failPending('Client closed');
  };

  open();
  return client;
}

module.exports = { connect };
