'use strict';
// A tiny MQTT 3.1.1 broker for LOCAL TESTING ONLY (demo mode and the test
// suite). No persistence, no QoS 2, no access control worth the name. Never
// expose it to a network.

const net = require('net');
const tls = require('tls');
const codec = require('../server/mqtt-codec');

function topicMatches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

function createBroker({ username, password, tls: tlsOptions } = {}) {
  const clients = new Set();
  const retained = new Map();
  let nextId = 1;

  function deliver(c, topic, payload, qos, retain) {
    const q = Math.min(qos, 1);
    nextId = nextId >= 65535 ? 1 : nextId + 1;
    c.socket.write(codec.publish({ topic, payload, qos: q, retain, packetId: nextId }));
  }

  const onSocket = (socket) => {
    const c = { socket, subs: [], ready: false };
    socket.setNoDelay(true);
    const feed = codec.createParser((p) => {
      switch (p.type) {
        case codec.TYPE.CONNECT: {
          const ok = !username || (p.username === username && p.password === password);
          socket.write(codec.connack(ok ? 0 : 4));
          if (!ok) return socket.end();
          c.ready = true;
          c.clientId = p.clientId;
          clients.add(c);
          return;
        }
        case codec.TYPE.SUBSCRIBE:
          socket.write(codec.suback(p.packetId, p.topics.map((t) => Math.min(t.qos, 1))));
          for (const t of p.topics) {
            c.subs.push(t);
            for (const [topic, payload] of retained) {
              if (topicMatches(t.topic, topic)) deliver(c, topic, payload, t.qos, true);
            }
          }
          return;
        case codec.TYPE.PUBLISH:
          if (p.qos === 1) socket.write(codec.puback(p.packetId));
          if (p.retain) {
            if (p.payload.length) retained.set(p.topic, Buffer.from(p.payload));
            else retained.delete(p.topic);
          }
          for (const other of clients) {
            const sub = other.subs.find((s) => topicMatches(s.topic, p.topic));
            if (sub) deliver(other, p.topic, p.payload, Math.min(sub.qos, p.qos), false);
          }
          return;
        case codec.TYPE.PINGREQ:
          socket.write(codec.pingresp());
          return;
        case codec.TYPE.DISCONNECT:
          socket.end();
          return;
        default:
      }
    });
    socket.on('data', (chunk) => {
      try { feed(chunk); } catch { socket.destroy(); }
    });
    socket.on('error', () => {});
    socket.on('close', () => clients.delete(c));
  };
  const server = tlsOptions ? tls.createServer(tlsOptions, onSocket) : net.createServer(onSocket);

  return {
    listen: (port = 0, host = '127.0.0.1') =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(server.address().port));
      }),
    close: () =>
      new Promise((resolve) => {
        for (const c of clients) c.socket.destroy();
        server.close(() => resolve());
      }),
    dropAll: () => { for (const c of clients) c.socket.destroy(); },
    clientCount: () => clients.size,
  };
}

module.exports = { createBroker, topicMatches };

if (require.main === module) {
  const port = Number(process.env.DEV_BROKER_PORT) || 1883;
  createBroker().listen(port).then((p) => console.log(`Local test broker on mqtt://127.0.0.1:${p}`));
}
