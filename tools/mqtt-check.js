'use strict';
// First thing to run against the real broker:  npm run mqtt:check
// Connects with the settings in .env, subscribes to the plant's topics and
// prints what arrives for 15 seconds. It never publishes anything.

const { buildConfig, loadEnvFile } = require('../server/config');
const signals = require('../server/signals');

loadEnvFile();
const { config } = buildConfig();
if (!config.mqtt.url) {
  console.error('MQTT_URL is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

const kind = config.mqtt.client;
let connect;
if (kind === 'mqttjs') {
  const mqtt = require('mqtt');
  connect = (url, o) => {
    const c = mqtt.connect(url, { ...o, protocolVersion: 4 });
    c.subscribeP = (topics) => c.subscribeAsync(topics, { qos: 1 });
    return c;
  };
} else {
  const lite = require('../server/mqtt-lite');
  connect = (url, o) => {
    const c = lite.connect(url, o);
    c.subscribeP = (topics) => c.subscribe(topics, 1);
    return c;
  };
}

const host = new URL(config.mqtt.url).host;
console.log(`Connecting to ${host} as "${config.mqtt.username || '(no user)'}" with the ${kind} client…`);
const client = connect(config.mqtt.url, { username: config.mqtt.username, password: config.mqtt.password, clientId: `${config.mqtt.clientId}-check` });
const seen = new Map();
const topics = Object.values(signals.telemetry);

client.on('error', (e) => console.error(`  error: ${e.message}`));
client.on('connect', () => {
  console.log('  connected. Subscribing to the plant topics…');
  client.subscribeP(topics)
    .then(() => console.log(`  subscribed to ${topics.length} topics. Listening for 15 s (nothing is published).\n`))
    .catch((e) => console.error(`  subscribe failed: ${e.message}`));
});
client.on('message', (topic, payload) => {
  const first = !seen.has(topic);
  seen.set(topic, (seen.get(topic) || 0) + 1);
  if (first) console.log(`  ${topic.padEnd(30)} ${payload.toString().slice(0, 60)}`);
});

setTimeout(() => {
  console.log('');
  const missing = topics.filter((x) => !seen.has(x));
  if (!client.connected) console.log('RESULT: could not connect. Check MQTT_URL, MQTT_USERNAME and MQTT_PASSWORD.');
  else if (!seen.size) console.log('RESULT: connected, but no messages arrived. Is the Raspberry Pi publishing? Do these credentials have permission to subscribe?');
  else {
    console.log(`RESULT: connected, received ${[...seen.values()].reduce((a, b) => a + b, 0)} messages on ${seen.size} of ${topics.length} topics.`);
    if (missing.length) console.log(`No data on: ${missing.join(', ')}`);
  }
  client.end();
  setTimeout(() => process.exit(client.connected || seen.size ? 0 : 1), 300);
}, 15000);
