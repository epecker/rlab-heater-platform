'use strict';
// Reads settings from environment variables (see .env.example).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Minimal .env reader: KEY=value lines, # comments, optional quotes.
// Variables already set in the environment win.
function loadEnvFile(file = path.join(__dirname, '..', '.env')) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
  return true;
}

const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
const list = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

// Secrets can also come from a file (Docker/Swarm secrets): when KEY is empty
// and KEY_FILE is set, the value is the content of that file, trimmed.
const SECRET_KEYS = ['MQTT_USERNAME', 'MQTT_PASSWORD', 'SERVICE_EMAIL', 'SERVICE_PASSWORD'];

function readSecretFiles(env, problems) {
  const out = { ...env };
  for (const key of SECRET_KEYS) {
    const file = env[`${key}_FILE`];
    if (!file || (env[key] !== undefined && env[key] !== '')) continue;
    try {
      out[key] = fs.readFileSync(file, 'utf8').trim();
    } catch (e) {
      problems.push(`${key}_FILE points to "${file}", which cannot be read (${e.code || e.message})`);
    }
  }
  return out;
}

function buildConfig(rawEnv = process.env) {
  const problems = [];
  const warnings = [];
  const env = readSecretFiles(rawEnv, problems);

  const cfg = {
    port: num(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    labName: env.LAB_NAME || 'RLAB Heater Plant - FIUBA',
    contact: { name: env.CONTACT_NAME || '', email: env.CONTACT_EMAIL || '' },
    videoUrl: env.VIDEO_URL || '',
    frameAncestors: env.FRAME_ANCESTORS || "'self' https://laboratorios-remotos-test.fi.uba.ar https://plataformalabrem.fi.uba.ar",
    trustProxy: bool(env.TRUST_PROXY, false),
    modeTransitions: env.MODE_TRANSITIONS === 'free' ? 'free' : 'sequential',
    autoStopOnShiftEnd: bool(env.AUTO_STOP_ON_SHIFT_END, false),
    historyMs: num(env.HISTORY_MINUTES, 30) * 60000,
    plantTimeoutMs: num(env.PLANT_TIMEOUT_SECONDS, 30) * 1000,
    platform: {
      apiUrl: (env.PLATFORM_API_URL || '').replace(/\/+$/, ''),
      loginUrl: env.PLATFORM_LOGIN_URL || '',
      labId: env.LAB_ID || '',
      experienceId: env.EXPERIENCE_ID || '',
      timezone: env.LAB_TIMEZONE || 'America/Argentina/Buenos_Aires',
      staffEmails: list(env.STAFF_EMAILS),
      serviceEmail: env.SERVICE_EMAIL || '',
      servicePassword: env.SERVICE_PASSWORD || '',
      markAttendance: bool(env.MARK_ATTENDANCE, true),
      attendanceGrade: env.ATTENDANCE_GRADE === undefined || env.ATTENDANCE_GRADE === '' ? null : num(env.ATTENDANCE_GRADE, null),
      earlyMs: num(env.SHIFT_EARLY_MINUTES, 0) * 60000,
    },
    mqtt: {
      url: env.MQTT_URL || '',
      username: env.MQTT_USERNAME || '',
      password: env.MQTT_PASSWORD || '',
      clientId: env.MQTT_CLIENT_ID || `rlab-web-${crypto.randomBytes(5).toString('hex')}`,
      client: env.MQTT_CLIENT === 'mqttjs' ? 'mqttjs' : 'builtin',
    },
  };

  if (!cfg.platform.apiUrl) problems.push('PLATFORM_API_URL is missing (e.g. https://laboratorios-remotos-test.fi.uba.ar/api/v1)');
  if (!cfg.platform.labId && !cfg.platform.experienceId) {
    problems.push('Set LAB_ID (and optionally EXPERIENCE_ID). Without it, a shift in any other lab of the platform would open this plant. Run "npm run platform:list" to find the ids.');
  }
  if (!cfg.mqtt.url) problems.push('MQTT_URL is missing (e.g. mqtts://<cluster>.s1.eu.hivemq.cloud:8883)');
  else {
    try { new URL(cfg.mqtt.url); } catch { problems.push('MQTT_URL is not a valid URL'); }
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: cfg.platform.timezone });
  } catch {
    problems.push(`LAB_TIMEZONE "${cfg.platform.timezone}" is not a valid IANA time zone`);
  }
  if (cfg.platform.markAttendance && !(cfg.platform.serviceEmail && cfg.platform.servicePassword)) {
    warnings.push('SERVICE_EMAIL / SERVICE_PASSWORD are not set: attendance will NOT be recorded on the platform.');
  }
  if (!cfg.videoUrl) warnings.push('VIDEO_URL is not set: the live video panel will be hidden.');

  return { config: cfg, problems, warnings };
}

module.exports = { buildConfig, loadEnvFile };
