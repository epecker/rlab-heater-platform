// Front end of the remote heater-plant lab. Plain ES modules, no build step.
//
// The browser never talks to MQTT or to the Laboratorios Remotos API directly.
// It asks this app's server, which checks the shift and holds every credential.

import { t, getLang, setLang } from './i18n.js';
import { StripChart } from './chart.js';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SID_KEY = 'rlab.sid';
const KEEP_MS = 31 * 60000;       // samples kept in the browser
const CONFIRM_MS = 5000;          // how long to wait for the plant to echo a change
const WINDOWS = [2, 10, 30];      // minutes

const S = {
  cfg: null,
  sid: null,
  session: null,
  offset: 0,            // server clock minus browser clock
  store: {},            // key -> { t: [], v: [] }
  latest: {},           // key -> { v, t }
  status: { broker: false, plant: false },
  activity: [],
  windowMin: 10,
  outTab: 'pid',
  streamUp: false,
  streamEverUp: false,
  streamGen: 0,         // bumped to retire the current stream loop
  streamRunning: false,
  streamConn: null,
  lastByte: 0,
  frozenAt: null,       // charts stop rolling when the shift ends
  modeBusy: null,
  modeTimer: null,
  lastMode: undefined,
  linkToken: null,
  linkError: null,
  screen: 'loading',
};
const P = {};           // parameter key -> row state
let tempChart, outChart, measured = new Set();

// ---------- small helpers ----------

const locale = () => (getLang() === 'es' ? 'es-AR' : 'en-US');
const fmt = (v, digits = 2) => Number(v).toLocaleString(locale(), { maximumFractionDigits: digits, minimumFractionDigits: digits === 1 ? 1 : 0 });
const serverNow = () => Date.now() + S.offset;
const hhmm = (ts) => new Date(ts).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', hour12: false });
const canControl = () => S.session?.access === 'granted' && S.status.broker && S.streamUp;
const modeName = (id) => t(`mode.${id}`);

function store(key) { return (S.store[key] ||= { t: [], v: [] }); }
function readSid() { try { return sessionStorage.getItem(SID_KEY); } catch { return null; } }
function writeSid(v) {
  S.sid = v;
  try { if (v) sessionStorage.setItem(SID_KEY, v); else sessionStorage.removeItem(SID_KEY); } catch { /* storage blocked: keep it in memory */ }
}

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 6000);
}
const errText = (code) => {
  const key = `err.${code}`;
  const s = t(key);
  return s === key ? t('err.generic') : s;
};

async function api(method, path, body) {
  const headers = {};
  if (S.sid) headers.Authorization = `Bearer ${S.sid}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, cache: 'no-store' });
  } catch {
    return { status: 0, data: { error: 'network' } };
  }
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  return { status: res.status, data };
}

function show(name) {
  S.screen = name;
  for (const id of ['loading', 'login', 'wait', 'link', 'lab']) $(`screen-${id}`).hidden = id !== name;
  $('signout-btn').hidden = !S.sid;
  renderHeader();
}

function applyTexts() {
  document.documentElement.lang = getLang();
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  $('lang-btn').textContent = t('lang.switch');
  $('lang-btn').setAttribute('aria-label', t('lang.switchLabel'));
  $('video').title = t('video.title');
  $('window-seg').setAttribute('aria-label', t('chart.window'));
  $('out-tabs').setAttribute('aria-label', t('chart.out'));
  $('csv-btn').title = t('chart.csvHint');
  document.title = S.cfg?.labName || 'RLAB Heater Plant';
}

// ---------- sign in, waiting room, access links ----------

function signedOut(errorCode) {
  stopStream();
  writeSid(null);
  S.session = null;
  $('login-error').hidden = !errorCode;
  if (errorCode) $('login-error').textContent = errText(errorCode);
  show('login');
}

function setSession(session) {
  S.session = session;
  S.offset = session.serverTime - Date.now();
  if (session.plant) S.status = session.plant;
}

function route() {
  const s = S.session;
  if (s.access === 'granted') return S.screen === 'lab' && S.streamRunning ? renderLab() : enterLab();
  if (S.screen === 'lab') return renderLab(); // shift ended while working: keep the data on screen
  renderWait();
  return show('wait');
}

function renderWait() {
  const s = S.session;
  if (!s) return;
  $('wait-title').textContent = t(s.access === 'ended' ? 'wait.titleEnded' : 'wait.title');
  const list = $('wait-list');
  list.textContent = '';
  $('wait-upcoming-title').hidden = !s.upcoming.length;
  $('wait-lead').textContent = s.upcoming.length ? t('wait.lead') : t('wait.none');
  for (const sh of s.upcoming) {
    const li = document.createElement('li');
    const when = document.createElement('div');
    when.className = 'when';
    const day = new Date(sh.start).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' });
    when.textContent = `${day}, ${hhmm(sh.start)} – ${hhmm(sh.end)}`;
    const what = document.createElement('div');
    what.className = 'what';
    what.textContent = [sh.experience, sh.lab].filter(Boolean).join(', ');
    li.append(when, what);
    const st = String(sh.status || '').toLowerCase();
    if (st === 'pending' || st === 'rejected') {
      const state = document.createElement('div');
      state.className = 'state';
      state.textContent = t(`wait.${st}`);
      li.append(state);
    }
    list.append(li);
  }
  const link = $('wait-platform');
  link.hidden = !S.cfg.platformLoginUrl;
  link.href = S.cfg.platformLoginUrl || '#';
}

async function reloadSession() {
  const r = await api('GET', '/api/session');
  if (r.status === 401) return signedOut('session_expired');
  if (r.status !== 200) return r.data.error || 'generic';
  setSession(r.data.session);
  route();
  return null;
}

function renderLinkScreen() {
  const code = S.linkError;
  const key = code === 'link_invalid' ? 'invalid' : code === 'link_outside_shift' ? 'outside' : code === 'wrong_lab' ? 'wrong' : 'error';
  $('link-title').textContent = t(`link.${key}.title`);
  $('link-lead').textContent = key === 'error' ? errText(code) : t(`link.${key}.lead`);
  $('link-retry').hidden = !(key === 'outside' || key === 'error');
}

async function useLink(token) {
  show('loading');
  const r = await api('POST', '/api/session/experience', { token });
  if (r.status === 200) {
    S.linkToken = null;
    writeSid(r.data.sid);
    setSession(r.data.session);
    return route();
  }
  S.linkToken = token; // kept in memory only, for "try again"
  S.linkError = r.data.error;
  renderLinkScreen();
  return show('link');
}

function renderDemoBox() {
  const box = $('demo-box');
  const demo = S.cfg.demo;
  box.hidden = !demo;
  if (!demo) return;
  box.textContent = '';
  const p1 = document.createElement('p');
  p1.textContent = t('login.demo');
  box.append(p1);
  for (const a of demo.accounts) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ghost';
    b.textContent = a.label;
    b.addEventListener('click', () => {
      $('login-email').value = a.email;
      $('login-password').value = a.password;
      $('login-form').requestSubmit();
    });
    box.append(b);
  }
  const p2 = document.createElement('p');
  p2.textContent = t('login.demoLink');
  box.append(p2);
  for (const l of demo.links) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ghost';
    b.textContent = l.label;
    b.addEventListener('click', () => useLink(l.token));
    box.append(b);
  }
}

// ---------- header ----------

function renderHeader() {
  const s = S.session;
  const inLab = S.screen === 'lab';
  $('user-name').textContent = s && S.screen !== 'login' ? `${s.user.name} ${s.user.surname}`.trim() || s.user.email : '';

  const ps = $('plant-status');
  ps.hidden = !inLab;
  const state = !S.status.broker ? 'offline' : !S.status.plant ? 'silent' : 'online';
  ps.className = `status is-${state}`;
  $('plant-status-text').textContent = t(`plant.${state}`);

  const info = $('shift-info');
  const att = $('att-info');
  info.hidden = !(inLab && s);
  if (!inLab || !s) { att.hidden = true; return; }
  const left = $('shift-left');
  if (s.role === 'staff') {
    $('shift-until').textContent = t('head.staff');
    left.textContent = '';
  } else if (s.shift?.end && s.access === 'granted') {
    const ms = Math.max(0, s.shift.end - serverNow());
    const m = Math.floor(ms / 60000), sec = Math.floor((ms % 60000) / 1000);
    const text = m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    $('shift-until').textContent = t('head.shiftUntil', { time: hhmm(s.shift.end) });
    left.textContent = t('head.left', { left: text });
    left.classList.toggle('is-short', ms < 5 * 60000);
  } else {
    $('shift-until').textContent = '';
    left.textContent = '';
  }
  const key = { marked: 'att.marked', pending: 'att.pending', failed: 'att.failed' }[s.attendance];
  att.hidden = !key;
  att.textContent = key ? t(key) : '';
  att.className = `att is-${s.attendance}`;
}

// ---------- lab: building the controls ----------

const GROUPS = [
  { id: 'onoff', modes: [1], keys: ['onoff.lolimit', 'onoff.hilimit'] },
  { id: 'pid', modes: [2, 3], keys: ['pid.setpoint', 'pid.kp', 'pid.ti', 'pid.td', 'pid.ts'] },
  { id: 'ss', modes: [4, 5], keys: ['ss.setpoint', 'ss.k', 'ss.ki', 'ss.kaw', 'ss.ts'] },
];
const OUT_TABS = {
  pid: [
    { key: 'pid.pwmout', label: () => t('s.pwm'), color: '--series-7' },
    { key: 'pid.analogout', label: () => t('s.analog'), color: '--series-6' },
  ],
  ss: [
    { key: 'ss.pwmout', label: () => t('s.pwm'), color: '--series-7' },
    { key: 'ss.analogout', label: () => t('s.analog'), color: '--series-6' },
  ],
  onoff: [{ key: 'onoff.ctrlout', label: () => t('s.relay'), color: '--series-7', step: true }],
};
const tabOfMode = (m) => (m === 1 ? 'onoff' : m === 2 || m === 3 ? 'pid' : m === 4 || m === 5 ? 'ss' : null);
const OUT_OF_MODE = { 1: 'onoff.ctrlout', 2: 'pid.pwmout', 3: 'pid.analogout', 4: 'ss.pwmout', 5: 'ss.analogout' };

function buildLab() {
  // mode sequence
  const track = $('mode-track');
  for (const m of S.cfg.modes) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'station';
    b.dataset.mode = m.id;
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = m.id;
    const name = document.createElement('span');
    name.className = 'name';
    const act = document.createElement('span');
    act.className = 'act';
    b.append(num, name, act);
    b.addEventListener('click', () => sendMode(m.id));
    li.append(b);
    track.append(li);
  }
  $('stop-btn').addEventListener('click', () => sendMode(0));

  // parameters
  const host = $('params');
  for (const g of GROUPS) {
    const box = document.createElement('div');
    box.className = 'group';
    box.dataset.group = g.id;
    const head = document.createElement('div');
    head.className = 'group-head';
    const h = document.createElement('h3');
    h.dataset.i18n = `group.${g.id}`;
    const use = document.createElement('span');
    use.className = 'in-use';
    use.dataset.i18n = 'params.inUse';
    use.hidden = true;
    head.append(h, use);
    box.append(head);
    for (const key of g.keys) box.append(buildParam(key));
    host.append(box);
  }

  // time window and output tabs
  for (const min of WINDOWS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.min = min;
    b.addEventListener('click', () => { S.windowMin = min; renderSegments(); renderCharts(); });
    $('window-seg').append(b);
  }
  for (const id of Object.keys(OUT_TABS)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.tab = id;
    b.dataset.i18n = `tab.${id}`;
    b.addEventListener('click', () => setOutTab(id));
    $('out-tabs').append(b);
  }

  const dash = { step: true, dash: true };
  tempChart = new StripChart($('chart-temp'), {
    series: [
      { key: 'temperature', label: () => t('s.temperature'), color: '--series-1' },
      { key: 'pid.setpoint', label: () => t('s.pid.setpoint'), color: '--series-2', ...dash },
      { key: 'ss.setpoint', label: () => t('s.ss.setpoint'), color: '--series-3', ...dash },
      { key: 'onoff.lolimit', label: () => t('s.onoff.lolimit'), color: '--series-4', ...dash },
      { key: 'onoff.hilimit', label: () => t('s.onoff.hilimit'), color: '--series-5', ...dash },
    ],
    title: () => t('chart.temp'),
    minSpan: 4,
    format: (v) => `${fmt(v, 1)} °C`,
    emptyText: () => t('chart.empty'),
  });
  outChart = new StripChart($('chart-out'), {
    series: OUT_TABS[S.outTab], title: () => t('chart.out'), minSpan: 1, floorZero: true,
    format: (v) => fmt(v, 1), emptyText: () => t('chart.empty'),
  });
  tempChart.showOnly(['temperature']);

  $('csv-btn').addEventListener('click', downloadCsv);
}

function buildParam(key) {
  const spec = S.cfg.parameters[key]; // undefined for read-only values
  const row = document.createElement('form');
  row.className = 'param';
  row.noValidate = true;
  const id = `p-${key.replace('.', '-')}`;
  const label = document.createElement('label');
  label.htmlFor = id;
  label.dataset.i18n = `p.${key}`;
  const input = document.createElement('input');
  input.id = id;
  input.type = 'number';
  input.inputMode = 'decimal';
  input.autocomplete = 'off';
  const note = document.createElement('div');
  note.className = 'note';
  const st = { row, input, note, spec, dirty: false, phase: null, sent: null, timer: null };
  P[key] = st;
  if (!spec) {
    input.disabled = true;
    const ro = document.createElement('span');
    ro.className = 'readonly';
    ro.dataset.i18n = 'params.readonly';
    row.append(label, input, ro);
    return row;
  }
  input.min = spec.min;
  input.max = spec.max;
  input.step = 'any';
  const btn = document.createElement('button');
  btn.type = 'submit';
  btn.className = 'ghost';
  btn.dataset.i18n = 'params.send';
  st.btn = btn;
  input.addEventListener('input', () => {
    const plant = S.latest[key]?.v;
    st.dirty = input.value !== '' && Number(input.value) !== plant;
    if (st.phase === 'range') st.phase = null;
    renderParam(key);
  });
  input.addEventListener('blur', () => renderParam(key));
  row.addEventListener('submit', (e) => { e.preventDefault(); sendParam(key); });
  row.append(label, input, btn, note);
  return row;
}

const inputValue = (v) => String(Math.round(v * 1e4) / 1e4);

function renderParam(key) {
  const st = P[key];
  const plant = S.latest[key]?.v;
  const ok = canControl();
  if (!st.spec) {
    st.input.value = plant === undefined ? '' : inputValue(plant);
    return;
  }
  if (!st.dirty && document.activeElement !== st.input && plant !== undefined) st.input.value = inputValue(plant);
  st.input.disabled = !ok;
  st.btn.disabled = !ok || st.phase === 'sending' || st.phase === 'waiting';
  st.row.classList.toggle('is-dirty', st.dirty);
  let text, cls = '';
  if (st.phase === 'range') { text = t('params.range', { min: st.spec.min, max: st.spec.max }); cls = 'is-bad'; }
  else if (st.phase === 'waiting' || st.phase === 'sending') text = t('params.sent');
  else if (st.phase === 'ok') { text = t('params.confirmed'); cls = 'is-ok'; }
  else if (st.phase === 'bad') { text = t('params.unconfirmed'); cls = 'is-bad'; }
  else text = plant === undefined ? t('params.noValue') : t('params.plant', { v: inputValue(plant) });
  st.note.textContent = text;
  st.note.className = `note ${cls}`;
}

function setPhase(key, phase, clearAfter) {
  const st = P[key];
  clearTimeout(st.timer);
  st.phase = phase;
  if (clearAfter) st.timer = setTimeout(() => { st.phase = null; renderParam(key); }, clearAfter);
  renderParam(key);
}

async function sendParam(key) {
  const st = P[key];
  const raw = st.input.value.trim();
  const value = Number(raw);
  if (raw === '' || !Number.isFinite(value) || value < st.spec.min || value > st.spec.max) return setPhase(key, 'range');
  setPhase(key, 'sending');
  const r = await api('POST', '/api/command', { type: 'param', key, value });
  if (r.status !== 200) {
    setPhase(key, null);
    return commandFailed(r);
  }
  st.sent = value;
  setPhase(key, 'waiting');
  st.timer = setTimeout(() => setPhase(key, 'bad', 8000), CONFIRM_MS);
  return checkEcho(key);
}

// The plant publishes every value it holds; a change is confirmed when the
// value we sent comes back.
function checkEcho(key) {
  const st = P[key];
  if (!st || st.phase !== 'waiting') return;
  const v = S.latest[key]?.v;
  if (v === undefined || Math.abs(v - st.sent) > 1e-4 * Math.max(1, Math.abs(st.sent))) return;
  st.dirty = false;
  setPhase(key, 'ok', 3000);
}

function commandFailed(r) {
  if (r.status === 401) return signedOut('session_expired');
  if (r.status === 403) { reloadSession(); return undefined; }
  return toast(errText(r.data.error));
}

async function sendMode(id) {
  if (!canControl() || S.modeBusy !== null) return;
  S.modeBusy = id;
  renderModes();
  const r = await api('POST', '/api/command', { type: 'mode', mode: id });
  if (r.status !== 200) {
    S.modeBusy = null;
    renderModes();
    commandFailed(r);
    return;
  }
  clearTimeout(S.modeTimer);
  if (S.latest.mode?.v === id) { S.modeBusy = null; renderModes(); return; }
  S.modeTimer = setTimeout(() => {
    if (S.modeBusy === null) return;
    S.modeBusy = null;
    renderModes();
    toast(t('err.mode_unconfirmed'));
  }, CONFIRM_MS);
}

// ---------- lab: rendering ----------

function renderModes() {
  const current = S.latest.mode?.v;
  const ok = canControl();
  const free = S.cfg.modeTransitions === 'free';
  for (const li of $('mode-track').children) {
    const b = li.firstChild;
    const id = Number(b.dataset.mode);
    const isCurrent = id === current;
    const open = current !== undefined && id !== 0 && !isCurrent && (free || id === current + 1);
    li.className = isCurrent ? 'is-current' : open ? 'is-open' : current !== undefined && id < current ? 'is-done' : '';
    const done = !isCurrent && !open && current !== undefined && id < current;
    b.querySelector('.name').textContent = modeName(id);
    b.querySelector('.act').textContent =
      S.modeBusy === id ? t('mode.activating')
      : isCurrent ? t('mode.active')
      : open ? t('mode.activate')
      : done || id === 0 || current === undefined ? ''
      : t('mode.lockedShort');
    b.disabled = !open || !ok || S.modeBusy !== null;
    b.classList.toggle('is-busy', S.modeBusy === id);
    b.title = open ? t('mode.next', { name: modeName(id) }) : !isCurrent && id > 0 && !free ? t('mode.locked', { n: id - 1 }) : '';
    b.setAttribute('aria-label', open ? t('mode.next', { name: modeName(id) }) : `${id}, ${modeName(id)}`);
    if (isCurrent) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
  }
  $('stop-btn').disabled = !ok || S.modeBusy !== null;
  $('stop-btn').title = t('mode.stopHint');
  const hint = $('mode-hint');
  if (current === undefined) hint.textContent = t('mode.unknown');
  else {
    const last = !free && current === S.cfg.modes.length - 1;
    const extra = last ? t('mode.last') : ok ? t('mode.howto') : '';
    hint.textContent = `${t('mode.current')}: ${modeName(current)}.${extra ? ` ${extra}` : ''}`;
  }
  for (const g of GROUPS) {
    const box = document.querySelector(`.group[data-group="${g.id}"]`);
    const active = g.modes.includes(current);
    box.classList.toggle('is-active', active);
    box.querySelector('.in-use').hidden = !active;
  }
}

function renderReadout() {
  const L = S.latest;
  const mode = L.mode?.v;
  $('temp-value').textContent = L.temperature ? fmt(L.temperature.v, 1) : '–';
  let label = t('read.ref'), ref = '–';
  if (mode === 1 && L['onoff.lolimit'] && L['onoff.hilimit']) {
    label = t('read.band');
    ref = `${fmt(L['onoff.lolimit'].v, 1)} – ${fmt(L['onoff.hilimit'].v, 1)} °C`;
  } else if ((mode === 2 || mode === 3) && L['pid.setpoint']) ref = `${fmt(L['pid.setpoint'].v, 1)} °C`;
  else if ((mode === 4 || mode === 5) && L['ss.setpoint']) ref = `${fmt(L['ss.setpoint'].v, 1)} °C`;
  $('ref-label').textContent = label;
  $('ref-value').textContent = ref;
  const out = L[OUT_OF_MODE[mode]];
  $('out-value').textContent = !out ? '–' : mode === 1 && out.v <= 1 ? t(out.v ? 'read.on' : 'read.off') : fmt(out.v, 1);
}

function renderSegments() {
  for (const b of $('window-seg').children) {
    b.textContent = t('chart.min', { n: b.dataset.min });
    b.setAttribute('aria-pressed', String(Number(b.dataset.min) === S.windowMin));
  }
  for (const b of $('out-tabs').children) b.setAttribute('aria-pressed', String(b.dataset.tab === S.outTab));
}

function setOutTab(id) {
  S.outTab = id;
  outChart.series = OUT_TABS[id].map((s) => ({ visible: true, ...s }));
  outChart.buildLegend();
  renderSegments();
  renderCharts();
}

let chartsQueued = false;
function renderCharts() {
  if (S.screen !== 'lab' || !tempChart) return;
  const now = S.frozenAt ?? serverNow();
  tempChart.windowMs = outChart.windowMs = S.windowMin * 60000;
  tempChart.render(S.store, now);
  outChart.render(S.store, now);
}
function queueCharts() {
  if (chartsQueued) return;
  chartsQueued = true;
  requestAnimationFrame(() => { chartsQueued = false; renderCharts(); });
}

function renderBanner() {
  const b = $('banner');
  let key = null, critical = false;
  if (S.session?.access !== 'granted') { key = 'banner.ended'; critical = true; }
  else if (!S.streamUp && S.streamEverUp) key = 'banner.stream';
  else if (!S.status.broker) { key = 'banner.broker'; critical = true; }
  else if (!S.status.plant) key = 'banner.silent';
  b.hidden = !key;
  b.textContent = key ? t(key) : '';
  b.classList.toggle('is-critical', critical);
}

function renderActivity() {
  const ul = $('activity');
  ul.textContent = '';
  if (!S.activity.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = t('act.empty');
    ul.append(li);
    return;
  }
  for (const e of S.activity.slice(-12).reverse()) {
    const li = document.createElement('li');
    const time = document.createElement('time');
    time.textContent = new Date(e.t).toLocaleTimeString(locale(), { hour12: false });
    const text = document.createElement('span');
    if (e.kind === 'mode') text.textContent = t('act.mode', { who: e.who, name: modeName(e.mode) });
    else if (e.kind === 'param') text.textContent = t('act.param', { who: e.who, name: `${t(`group.${e.key.split('.')[0]}`)}, ${t(`p.${e.key}`)}`, value: fmt(e.value, 4) });
    else text.textContent = t('act.autostop');
    li.append(time, text);
    ul.append(li);
  }
}

function renderVideo() {
  const url = S.session?.access === 'granted' ? S.session.videoUrl : '';
  $('video-card').hidden = !url;
  const frame = $('video');
  if (url && frame.getAttribute('src') !== url) frame.setAttribute('src', url);
  if (!url) frame.removeAttribute('src');
}

// Everything that depends on mode, connection or session state.
function renderLab() {
  if (S.session?.access !== 'granted' && S.frozenAt === null) S.frozenAt = serverNow();
  renderHeader();
  renderBanner();
  renderModes();
  renderReadout();
  for (const key of Object.keys(P)) renderParam(key);
  renderVideo();
}

function onModeChange(mode) {
  if (mode === S.lastMode) return;
  S.lastMode = mode;
  const refs = mode === 1 ? ['onoff.lolimit', 'onoff.hilimit'] : mode === 2 || mode === 3 ? ['pid.setpoint'] : mode === 4 || mode === 5 ? ['ss.setpoint'] : [];
  tempChart.showOnly(['temperature', ...refs]);
  const tab = tabOfMode(mode);
  if (tab && tab !== S.outTab) setOutTab(tab);
  if (S.modeBusy === mode) {
    S.modeBusy = null;
    clearTimeout(S.modeTimer);
  }
  renderModes();
}

function enterLab() {
  S.frozenAt = null;
  show('lab');
  applyTexts();
  renderSegments();
  renderActivity();
  renderLab();
  startStream();
}

// ---------- live data ----------

function addSample(key, v, ts) {
  S.latest[key] = { v, t: ts };
  const d = store(key);
  if (!measured.has(key) && d.v.length && d.v[d.v.length - 1] === v) return; // step signal: keep changes only
  d.t.push(ts);
  d.v.push(v);
}

function trimStore() {
  const cutoff = serverNow() - KEEP_MS;
  for (const [key, d] of Object.entries(S.store)) {
    let drop = 0;
    if (measured.has(key)) while (drop < d.t.length && d.t[drop] < cutoff) drop++;
    else while (drop < d.t.length - 1 && d.t[drop + 1] < cutoff) drop++;
    if (drop) { d.t.splice(0, drop); d.v.splice(0, drop); }
  }
}

function onEvent(event, data) {
  if (event === 'init') {
    S.store = {};
    for (const [key, points] of Object.entries(data.history)) {
      S.store[key] = { t: points.map((p) => p[0]), v: points.map((p) => p[1]) };
    }
    S.latest = data.state;
    S.status = data.status;
    S.activity = data.activity;
    setSession(data.session);
    onModeChange(S.latest.mode?.v);
    renderActivity();
    renderLab();
    renderCharts();
  } else if (event === 's') {
    let modeSeen;
    for (const [key, v, ts] of data) {
      addSample(key, v, ts);
      if (key === 'mode') modeSeen = v;
      else if (P[key]) { checkEcho(key); if (P[key].phase === null || P[key].phase === 'ok') renderParam(key); }
    }
    if (modeSeen !== undefined) onModeChange(modeSeen);
    renderReadout();
    queueCharts();
  } else if (event === 'status') {
    S.status = data;
    renderLab();
  } else if (event === 'activity') {
    S.activity.push(data);
    renderActivity();
  } else if (event === 'session') {
    setSession(data);
    renderLab();
  }
}

function stopStream() {
  S.streamGen += 1;
  S.streamUp = false;
  S.streamRunning = false;
  S.streamConn?.abort();
}

// Reads the server's event stream with fetch (EventSource cannot send the
// Authorization header) and reconnects by itself.
async function startStream() {
  stopStream();
  const gen = S.streamGen;
  const current = () => gen === S.streamGen;
  S.streamRunning = true;
  let backoff = 1000;
  while (current()) {
    const conn = new AbortController();
    S.streamConn = conn;
    try {
      const res = await fetch('/api/stream', { headers: { Authorization: `Bearer ${S.sid}` }, signal: conn.signal, cache: 'no-store' });
      if (!current()) return;
      if (res.status === 401) { signedOut('session_expired'); return; }
      if (res.status === 403) { stopStream(); reloadSession(); return; }
      if (!res.ok || !res.body) throw new Error('stream');
      S.streamUp = true;
      S.streamEverUp = true;
      S.lastByte = Date.now();
      backoff = 1000;
      renderLab();
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done || !current()) break;
        S.lastByte = Date.now();
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(frame);
          const body = /^data: (.*)$/m.exec(frame);
          if (ev && body) onEvent(ev[1], JSON.parse(body[1]));
        }
      }
    } catch { /* dropped or aborted: fall through and retry */ }
    if (!current()) return;
    S.streamUp = false;
    renderLab();
    if (S.session?.access !== 'granted') { stopStream(); return; } // the server closed it: the shift is over
    await sleep(backoff);
    backoff = Math.min(backoff * 2, 10000);
  }
}

// ---------- CSV ----------

const CSV_COLUMNS = [
  'temperature', 'mode', 'onoff.lolimit', 'onoff.hilimit', 'onoff.ctrlout',
  'pid.setpoint', 'pid.kp', 'pid.ti', 'pid.td', 'pid.ts', 'pid.pwmout', 'pid.analogout',
  'ss.setpoint', 'ss.k', 'ss.ki', 'ss.kaw', 'ss.ts', 'ss.pwmout', 'ss.analogout',
];

// One row per temperature sample; every other column carries the last value
// received at or before that instant (the same join the Node-RED flow built).
function buildCsv() {
  const T = S.store.temperature;
  if (!T || !T.t.length) return null;
  const cols = CSV_COLUMNS.map((key) => ({ d: S.store[key] || { t: [], v: [] }, i: -1 }));
  const lines = [['time_iso', 'elapsed_s', ...CSV_COLUMNS.map((k) => k.replace('.', '_'))].join(',')];
  const t0 = T.t[0];
  for (let n = 0; n < T.t.length; n++) {
    const ts = T.t[n];
    const row = [new Date(ts).toISOString(), ((ts - t0) / 1000).toFixed(3)];
    for (const c of cols) {
      while (c.i + 1 < c.d.t.length && c.d.t[c.i + 1] <= ts) c.i++;
      row.push(c.i >= 0 ? String(c.d.v[c.i]) : '');
    }
    lines.push(row.join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

function downloadCsv() {
  const csv = buildCsv();
  if (!csv) return toast(t('chart.empty'));
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `rlab-heater-${stamp}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return undefined;
}

// ---------- start ----------

async function boot() {
  applyTexts();
  let cfg;
  for (;;) {
    cfg = await api('GET', '/api/config');
    if (cfg.status === 200) break;
    await sleep(3000);
  }
  S.cfg = cfg.data;
  measured = new Set(S.cfg.measured);
  $('lab-name').textContent = S.cfg.labName;
  const c = S.cfg.contact;
  if (c && (c.name || c.email)) $('footer').textContent = `${t('foot.contact')}: ${[c.name, c.email].filter(Boolean).join(', ')}`;
  const link = $('platform-link');
  link.hidden = !S.cfg.platformLoginUrl;
  link.href = S.cfg.platformLoginUrl || '#';
  applyTexts();
  buildLab();
  applyTexts();
  renderDemoBox();

  // Section 1.2 of the integration document: an access link carries ?token=XXX.
  // Read it once and take it out of the address bar.
  const url = new URL(location.href);
  const token = url.searchParams.get('token');
  if (token) {
    url.searchParams.delete('token');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
    return useLink(token);
  }
  S.sid = readSid();
  if (!S.sid) return show('login');
  const r = await api('GET', '/api/session');
  if (r.status !== 200) return signedOut(r.status === 401 ? null : r.data.error);
  setSession(r.data.session);
  return route();
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('login-submit');
  const err = $('login-error');
  err.hidden = true;
  btn.disabled = true;
  btn.textContent = t('login.busy');
  const r = await api('POST', '/api/session/login', { email: $('login-email').value.trim(), password: $('login-password').value });
  btn.disabled = false;
  btn.textContent = t('login.submit');
  if (r.status !== 200) {
    err.textContent = errText(r.data.error);
    err.hidden = false;
    return;
  }
  $('login-password').value = '';
  writeSid(r.data.sid);
  setSession(r.data.session);
  route();
});

$('signout-btn').addEventListener('click', async () => {
  await api('DELETE', '/api/session');
  signedOut(null);
});

$('wait-check').addEventListener('click', async () => {
  const err = await reloadSession();
  $('wait-error').hidden = !err;
  if (err) $('wait-error').textContent = errText(err);
});
$('link-retry').addEventListener('click', () => S.linkToken && useLink(S.linkToken));
$('link-signin').addEventListener('click', () => signedOut(null));

$('lang-btn').addEventListener('click', () => {
  setLang(getLang() === 'es' ? 'en' : 'es');
  applyTexts();
  if (!S.cfg) return;
  renderDemoBox();
  if (S.screen === 'wait') renderWait();
  if (S.screen === 'link') renderLinkScreen();
  if (S.screen === 'lab') { renderSegments(); renderActivity(); renderLab(); renderCharts(); }
  renderHeader();
});

// Clock: countdown, rolling charts, connection watchdog, waiting-room polling.
let ticks = 0;
setInterval(() => {
  ticks += 1;
  if (!S.session) return;
  if (S.screen === 'lab') {
    renderHeader();
    renderCharts();
    if (ticks % 60 === 0) trimStore();
    // A light request every 4 minutes so a free hosting service (Render) does
    // not go to sleep while someone has the lab open.
    if (ticks % 240 === 0 && document.visibilityState === 'visible') api('GET', '/api/health');
    // The server sends something every 5 s; silence means the link is dead.
    if (S.streamUp && Date.now() - S.lastByte > 20000) S.streamConn?.abort();
    const s = S.session;
    if (s.access === 'granted' && s.shift?.end && serverNow() > s.shift.end + 2000 && ticks % 5 === 0) reloadSession();
  } else if (S.screen === 'wait' && ticks % 30 === 0 && document.visibilityState === 'visible') {
    reloadSession();
  }
}, 1000);

boot();
