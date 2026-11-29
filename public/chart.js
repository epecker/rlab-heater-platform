// A small rolling time-series chart drawn on a canvas. No dependencies.
// One y-axis, a legend that toggles series, and a crosshair with a tooltip.
//
// Two kinds of series:
//   measured (step: false) - a line through the samples, broken across gaps
//   held     (step: true)  - a stepped line that keeps its last value until now
//                            (setpoints, limits)

const GAP_MS = 15000; // a measured line is not drawn across silences longer than this

function lowerBound(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}

function niceStep(span, target) {
  const raw = span / Math.max(1, target);
  const pow = 10 ** Math.floor(Math.log10(raw));
  const f = raw / pow;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * pow;
}

const TIME_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800].map((s) => s * 1000);

export class StripChart {
  // root: element that receives the canvas, tooltip and legend
  // series: [{ key, label(), color: '--series-1', step, dash }]
  constructor(root, { series, title, minSpan = 1, floorZero = false, format, emptyText }) {
    this.root = root;
    this.series = series.map((s) => ({ visible: true, ...s }));
    this.title = title || (() => '');
    this.minSpan = minSpan;
    this.floorZero = floorZero;
    this.format = format || ((v) => String(v));
    this.emptyText = emptyText || (() => '');
    this.windowMs = 10 * 60000;
    this.cursor = null; // time under the pointer, or null
    this.store = {};
    this.now = Date.now();

    this.plot = document.createElement('div');
    this.plot.className = 'chart-plot';
    this.canvas = document.createElement('canvas');
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('role', 'img');
    this.tip = document.createElement('div');
    this.tip.className = 'chart-tip';
    this.tip.hidden = true;
    this.plot.append(this.canvas, this.tip);
    this.legend = document.createElement('div');
    this.legend.className = 'chart-legend';
    root.append(this.plot, this.legend);
    this.buildLegend();

    this.canvas.addEventListener('pointermove', (e) => this.setCursorFromX(e.offsetX));
    this.canvas.addEventListener('pointerleave', () => { if (document.activeElement !== this.canvas) this.clearCursor(); });
    this.canvas.addEventListener('blur', () => this.clearCursor());
    this.canvas.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') return this.clearCursor();
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return undefined;
      e.preventDefault();
      const stepMs = this.windowMs / 100;
      const from = this.cursor ?? this.now - this.windowMs / 2;
      this.cursor = Math.min(this.now, Math.max(this.now - this.windowMs, from + (e.key === 'ArrowLeft' ? -stepMs : stepMs)));
      return this.draw();
    });
    new ResizeObserver(() => this.draw()).observe(this.plot);
  }

  buildLegend() {
    this.legend.textContent = '';
    this.items = new Map();
    for (const s of this.series) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'legend-item';
      const sw = document.createElement('span');
      sw.className = `swatch${s.dash ? ' dashed' : ''}`;
      sw.style.setProperty('--swatch', `var(${s.color})`);
      const name = document.createElement('span');
      name.className = 'legend-name';
      const val = document.createElement('span');
      val.className = 'legend-value';
      b.append(sw, name, val);
      b.addEventListener('click', () => this.setVisible(s.key, !s.visible));
      this.legend.append(b);
      this.items.set(s.key, { b, name, val });
    }
  }

  setVisible(key, visible) {
    const s = this.series.find((x) => x.key === key);
    if (!s || s.visible === visible) return;
    s.visible = visible;
    this.draw();
  }

  // Shows only the listed series (used when the tab or the control mode changes).
  showOnly(keys) {
    for (const s of this.series) s.visible = keys.includes(s.key);
    this.draw();
  }

  setWindow(ms) { this.windowMs = ms; this.draw(); }

  setCursorFromX(px) {
    const g = this.geom;
    if (!g || px < g.l || px > g.l + g.w) return this.clearCursor();
    this.cursor = g.t0 + ((px - g.l) / g.w) * this.windowMs;
    return this.draw();
  }

  clearCursor() {
    if (this.cursor === null) return;
    this.cursor = null;
    this.draw();
  }

  render(store, now) {
    this.store = store;
    this.now = now;
    this.draw();
  }

  // Value of a series at time t, or null when it has none there.
  valueAt(s, t) {
    const d = this.store[s.key];
    if (!d || !d.t.length) return null;
    const i = lowerBound(d.t, t + 1) - 1; // last sample at or before t
    if (s.step) return i >= 0 ? d.v[i] : null;
    let best = -1;
    if (i >= 0) best = i;
    if (i + 1 < d.t.length && (best < 0 || d.t[i + 1] - t < t - d.t[best])) best = i + 1;
    return best >= 0 && Math.abs(d.t[best] - t) <= GAP_MS ? d.v[best] : null;
  }

  draw() {
    const css = getComputedStyle(this.root);
    const color = (name) => css.getPropertyValue(name).trim();
    const W = this.plot.clientWidth, H = this.plot.clientHeight;
    if (!W || !H) return;
    const dpr = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(W * dpr) || this.canvas.height !== Math.round(H * dpr)) {
      this.canvas.width = Math.round(W * dpr);
      this.canvas.height = Math.round(H * dpr);
    }
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.font = `12px ${css.fontFamily}`;

    const t1 = this.now, t0 = t1 - this.windowMs;
    const visible = this.series.filter((s) => s.visible);

    // y range from what is on screen
    let lo = Infinity, hi = -Infinity, any = false;
    for (const s of visible) {
      const d = this.store[s.key];
      if (!d || !d.t.length) continue;
      let i = lowerBound(d.t, t0);
      if (s.step && i > 0) i -= 1; // the value held when the window starts
      for (; i < d.t.length && d.t[i] <= t1; i++) {
        any = true;
        if (d.v[i] < lo) lo = d.v[i];
        if (d.v[i] > hi) hi = d.v[i];
      }
    }
    if (!any) { lo = 0; hi = this.minSpan; }
    if (this.floorZero) lo = Math.min(lo, 0);
    if (hi - lo < this.minSpan) {
      const mid = (hi + lo) / 2;
      lo = this.floorZero ? lo : mid - this.minSpan / 2;
      hi = lo + this.minSpan;
    }
    const step = niceStep(hi - lo, Math.max(2, Math.floor(H / 56)));
    const y0 = Math.floor(lo / step + 1e-9) * step;
    let y1 = Math.ceil(hi / step - 1e-9) * step;
    if (y1 <= y0) y1 = y0 + step;
    const decimals = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));

    // geometry
    const ticks = [];
    for (let v = y0; v <= y1 + step / 2; v += step) ticks.push(v);
    const labels = ticks.map((v) => v.toFixed(decimals));
    const l = Math.ceil(Math.max(...labels.map((s) => ctx.measureText(s).width))) + 12;
    const r = 10, top = 8, bottom = 24;
    const w = W - l - r, h = H - top - bottom;
    const X = (t) => l + ((t - t0) / this.windowMs) * w;
    const Y = (v) => top + (1 - (v - y0) / (y1 - y0)) * h;
    this.geom = { l, w, t0 };

    // grid and axes: solid hairlines, labels in muted ink
    ctx.lineWidth = 1;
    ctx.fillStyle = color('--muted');
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    ticks.forEach((v, i) => {
      const y = Math.round(Y(v)) + 0.5;
      ctx.strokeStyle = i === 0 ? color('--axis') : color('--grid');
      ctx.beginPath(); ctx.moveTo(l, y); ctx.lineTo(l + w, y); ctx.stroke();
      ctx.fillText(labels[i], l - 8, y);
    });
    const tStep = TIME_STEPS.find((s) => this.windowMs / s <= Math.max(2, Math.floor(w / 90))) || TIME_STEPS[TIME_STEPS.length - 1];
    const tzOff = new Date(t1).getTimezoneOffset() * 60000;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let t = Math.ceil((t0 - tzOff) / tStep) * tStep + tzOff; t <= t1; t += tStep) {
      const x = X(t);
      if (x < l + 18 || x > l + w - 18) continue;
      const d = new Date(t);
      const hh = String(d.getHours()).padStart(2, '0'), mm = String(d.getMinutes()).padStart(2, '0'), ss = String(d.getSeconds()).padStart(2, '0');
      ctx.fillText(tStep < 60000 ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`, x, top + h + 7);
    }

    // marks
    ctx.save();
    ctx.beginPath(); ctx.rect(l, top - 2, w + 1, h + 4); ctx.clip();
    ctx.lineJoin = 'round';
    for (const s of visible) {
      const d = this.store[s.key];
      if (!d || !d.t.length) continue;
      ctx.strokeStyle = color(s.color);
      ctx.lineWidth = s.step ? 1.5 : 2;
      ctx.setLineDash(s.dash ? [6, 4] : []);
      ctx.beginPath();
      let i = lowerBound(d.t, t0);
      if (i > 0) i -= 1;
      if (s.step) {
        let started = false;
        for (; i < d.t.length && d.t[i] <= t1; i++) {
          const x = X(Math.max(d.t[i], t0)), y = Y(d.v[i]);
          if (!started) { ctx.moveTo(x, y); started = true; } else { ctx.lineTo(x, Y(d.v[i - 1])); ctx.lineTo(x, y); }
        }
        if (started) ctx.lineTo(X(t1), Y(d.v[i - 1]));
      } else {
        let prev = null;
        for (; i < d.t.length && d.t[i] <= t1; i++) {
          const x = X(d.t[i]), y = Y(d.v[i]);
          if (prev === null || d.t[i] - prev > GAP_MS) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          prev = d.t[i];
        }
      }
      ctx.stroke();
    }
    ctx.restore();
    ctx.setLineDash([]);

    if (!any) {
      ctx.fillStyle = color('--muted');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `14px ${css.fontFamily}`;
      ctx.fillText(this.emptyText(), l + w / 2, top + h / 2);
    }

    this.canvas.setAttribute('aria-label', this.title());

    // legend: names, latest values, on/off state
    for (const s of this.series) {
      const it = this.items.get(s.key);
      const d = this.store[s.key];
      const last = d && d.t.length ? d.v[d.v.length - 1] : null;
      it.name.textContent = s.label();
      it.val.textContent = last === null ? '' : this.format(last);
      it.b.classList.toggle('off', !s.visible);
      it.b.setAttribute('aria-pressed', String(s.visible));
    }

    // crosshair and tooltip
    if (this.cursor === null || !any) {
      this.tip.hidden = true;
      return;
    }
    const cx = Math.round(X(this.cursor)) + 0.5;
    ctx.strokeStyle = color('--axis');
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(cx, top); ctx.lineTo(cx, top + h); ctx.stroke();
    const rows = [];
    for (const s of visible) {
      const v = this.valueAt(s, this.cursor);
      if (v === null) continue;
      rows.push([s, v]);
      ctx.beginPath(); ctx.arc(cx, Y(v), 6, 0, Math.PI * 2); ctx.fillStyle = color('--panel'); ctx.fill();
      ctx.beginPath(); ctx.arc(cx, Y(v), 4, 0, Math.PI * 2); ctx.fillStyle = color(s.color); ctx.fill();
    }
    this.tip.textContent = '';
    const head = document.createElement('div');
    head.className = 'tip-time';
    head.textContent = new Date(this.cursor).toLocaleTimeString([], { hour12: false });
    this.tip.append(head);
    for (const [s, v] of rows) {
      const row = document.createElement('div');
      row.className = 'tip-row';
      const sw = document.createElement('span');
      sw.className = `swatch${s.dash ? ' dashed' : ''}`;
      sw.style.setProperty('--swatch', `var(${s.color})`);
      const name = document.createElement('span');
      name.textContent = s.label();
      const val = document.createElement('strong');
      val.textContent = this.format(v);
      row.append(sw, name, val);
      this.tip.append(row);
    }
    this.tip.hidden = rows.length === 0;
    if (!rows.length) return;
    const tw = this.tip.offsetWidth;
    const left = cx + 14 + tw > W ? cx - 14 - tw : cx + 14;
    this.tip.style.left = `${Math.max(4, left)}px`;
    this.tip.style.top = `${top + 4}px`;
  }
}
