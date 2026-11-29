'use strict';
// MQTT 3.1.1 packet encoding and stream parsing.
// Only the subset this app needs: CONNECT, CONNACK, PUBLISH (QoS 0/1), PUBACK,
// SUBSCRIBE, SUBACK, PINGREQ, PINGRESP, DISCONNECT.
// Shared by the built-in client (mqtt-lite.js) and the local test broker.

const TYPE = {
  CONNECT: 1, CONNACK: 2, PUBLISH: 3, PUBACK: 4, PUBREC: 5, PUBREL: 6, PUBCOMP: 7,
  SUBSCRIBE: 8, SUBACK: 9, UNSUBSCRIBE: 10, UNSUBACK: 11,
  PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14,
};

const MAX_REMAINING_LENGTH = 268435455;

function encodeLength(n) {
  if (n < 0 || n > MAX_REMAINING_LENGTH) throw new RangeError('MQTT remaining length out of range');
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

function str(s) {
  const b = Buffer.from(String(s), 'utf8');
  if (b.length > 65535) throw new RangeError('MQTT string too long');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length);
  return Buffer.concat([len, b]);
}

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

function packet(type, flags, body) {
  return Buffer.concat([Buffer.from([(type << 4) | flags]), encodeLength(body.length), body]);
}

function connect({ clientId, username, password, keepalive = 60, clean = true }) {
  let flags = clean ? 0x02 : 0;
  const payload = [str(clientId)];
  if (username != null && username !== '') {
    flags |= 0x80;
    payload.push(str(username));
    if (password != null && password !== '') {
      flags |= 0x40;
      payload.push(str(password));
    }
  }
  const head = Buffer.concat([str('MQTT'), Buffer.from([4, flags]), u16(keepalive)]);
  return packet(TYPE.CONNECT, 0, Buffer.concat([head, ...payload]));
}

function connack(returnCode, sessionPresent = false) {
  return packet(TYPE.CONNACK, 0, Buffer.from([sessionPresent ? 1 : 0, returnCode]));
}

function publish({ topic, payload, qos = 0, retain = false, dup = false, packetId }) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const parts = [str(topic)];
  if (qos > 0) parts.push(u16(packetId));
  parts.push(data);
  const flags = (dup ? 0x08 : 0) | (qos << 1) | (retain ? 0x01 : 0);
  return packet(TYPE.PUBLISH, flags, Buffer.concat(parts));
}

function puback(packetId) {
  return packet(TYPE.PUBACK, 0, u16(packetId));
}

function subscribe(packetId, topics, qos = 1) {
  const parts = [u16(packetId)];
  for (const t of topics) parts.push(str(t), Buffer.from([qos]));
  return packet(TYPE.SUBSCRIBE, 0x02, Buffer.concat(parts));
}

function suback(packetId, codes) {
  return packet(TYPE.SUBACK, 0, Buffer.concat([u16(packetId), Buffer.from(codes)]));
}

const pingreq = () => packet(TYPE.PINGREQ, 0, Buffer.alloc(0));
const pingresp = () => packet(TYPE.PINGRESP, 0, Buffer.alloc(0));
const disconnect = () => packet(TYPE.DISCONNECT, 0, Buffer.alloc(0));

// Decodes the body of one packet into a plain object.
function decode(type, flags, body) {
  const readStr = (off) => {
    const len = body.readUInt16BE(off);
    return [body.toString('utf8', off + 2, off + 2 + len), off + 2 + len];
  };
  switch (type) {
    case TYPE.CONNECT: {
      let [proto, off] = readStr(0);
      const level = body[off];
      const cf = body[off + 1];
      const keepalive = body.readUInt16BE(off + 2);
      off += 4;
      let clientId, username, password;
      [clientId, off] = readStr(off);
      if (cf & 0x04) { // will topic + message: skip
        let skip;
        [skip, off] = readStr(off);
        [skip, off] = readStr(off);
      }
      if (cf & 0x80) [username, off] = readStr(off);
      if (cf & 0x40) [password, off] = readStr(off);
      return { type, proto, level, keepalive, clientId, username, password, clean: !!(cf & 0x02) };
    }
    case TYPE.CONNACK:
      return { type, sessionPresent: !!(body[0] & 1), returnCode: body[1] };
    case TYPE.PUBLISH: {
      const qos = (flags >> 1) & 3;
      let [topic, off] = readStr(0);
      let packetId;
      if (qos > 0) { packetId = body.readUInt16BE(off); off += 2; }
      return { type, topic, qos, retain: !!(flags & 1), dup: !!(flags & 8), packetId, payload: body.subarray(off) };
    }
    case TYPE.PUBACK: case TYPE.PUBREC: case TYPE.PUBREL: case TYPE.PUBCOMP: case TYPE.UNSUBACK:
      return { type, packetId: body.readUInt16BE(0) };
    case TYPE.SUBSCRIBE: {
      const packetId = body.readUInt16BE(0);
      const topics = [];
      let off = 2;
      while (off < body.length) {
        let topic;
        [topic, off] = readStr(off);
        topics.push({ topic, qos: body[off] & 3 });
        off += 1;
      }
      return { type, packetId, topics };
    }
    case TYPE.SUBACK:
      return { type, packetId: body.readUInt16BE(0), codes: [...body.subarray(2)] };
    default:
      return { type };
  }
}

// Incremental parser: feed it TCP chunks, it calls onPacket for each full packet.
function createParser(onPacket, { maxPacketBytes = 1024 * 1024 } = {}) {
  let buf = Buffer.alloc(0);
  return function feed(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 2) return;
      let len = 0, mult = 1, i = 1, done = false;
      for (; i < buf.length && i <= 4; i++) {
        len += (buf[i] & 0x7f) * mult;
        mult *= 128;
        if (!(buf[i] & 0x80)) { done = true; i++; break; }
      }
      if (!done) {
        if (i > 4) throw new Error('Malformed MQTT remaining length');
        return; // need more bytes
      }
      if (len > maxPacketBytes) throw new Error('MQTT packet too large');
      if (buf.length < i + len) return;
      const first = buf[0];
      const body = buf.subarray(i, i + len);
      buf = buf.subarray(i + len);
      onPacket(decode(first >> 4, first & 0x0f, body));
    }
  };
}

module.exports = {
  TYPE, encodeLength, createParser, decode,
  connect, connack, publish, puback, subscribe, suback, pingreq, pingresp, disconnect,
};
