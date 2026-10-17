// Minimal canvas charts: line charts with hover readout and heatmaps. No dependencies.

const css = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

function niceStep(range, target) {
  const raw = range / Math.max(1, target);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10;
  return step * mag;
}

function ticks(min, max, target) {
  if (!(max > min)) return [min];
  const step = niceStep(max - min, target);
  const out = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

function fmt(v) {
  const a = Math.abs(v);
  if (a >= 1000) return v.toFixed(0);
  if (a >= 100) return v.toFixed(0);
  if (a >= 10) return v.toFixed(1).replace(/\.0$/, '');
  if (a >= 1) return v.toFixed(2).replace(/0$/, '').replace(/\.0$/, '');
  return v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

class BaseChart {
  constructor(container, opts) {
    this.container = container;
    this.opts = opts;
    container.classList.add('chart');
    container.innerHTML = '';
    this.head = document.createElement('div');
    this.head.className = 'chart-head';
    if (opts.title) {
      const t = document.createElement('span');
      t.className = 'chart-title';
      t.textContent = opts.title;
      this.head.appendChild(t);
    }
    this.legendEl = document.createElement('span');
    this.legendEl.className = 'chart-legend';
    this.head.appendChild(this.legendEl);
    container.appendChild(this.head);
    this.canvas = document.createElement('canvas');
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', opts.ariaLabel || opts.title || 'chart');
    container.appendChild(this.canvas);
    this.tooltip = document.createElement('div');
    this.tooltip.className = 'chart-tip';
    container.appendChild(this.tooltip);
    this.ctx = this.canvas.getContext('2d');
    this.pad = { l: 52, r: 14, t: 10, b: 36, ...(opts.pad || {}) };
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(container);
    this.canvas.addEventListener('mousemove', (e) => this.onHover(e));
    this.canvas.addEventListener('mouseleave', () => {
      this.hoverX = null;
      this.tooltip.style.opacity = '0';
      this.draw();
    });
  }

  size() {
    const rect = this.container.getBoundingClientRect();
    const w = Math.max(200, Math.floor(rect.width));
    const h = this.opts.height || 260;
    const dpr = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.floor(w * dpr) || this.canvas.height !== Math.floor(h * dpr)) {
      this.canvas.width = Math.floor(w * dpr);
      this.canvas.height = Math.floor(h * dpr);
      this.canvas.style.width = `${w}px`;
      this.canvas.style.height = `${h}px`;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.w = w;
    this.h = h;
    this.plotW = w - this.pad.l - this.pad.r;
    this.plotH = h - this.pad.t - this.pad.b;
  }

  xToPx(x) {
    const [a, b] = this.xRange;
    if (this.opts.xLog) return this.pad.l + ((Math.log10(x) - Math.log10(a)) / (Math.log10(b) - Math.log10(a))) * this.plotW;
    return this.pad.l + ((x - a) / (b - a)) * this.plotW;
  }

  pxToX(px) {
    const [a, b] = this.xRange;
    const f = (px - this.pad.l) / this.plotW;
    if (this.opts.xLog) return Math.pow(10, Math.log10(a) + f * (Math.log10(b) - Math.log10(a)));
    return a + f * (b - a);
  }

  yToPx(y) {
    const [a, b] = this.yRange;
    return this.pad.t + (1 - (y - a) / (b - a)) * this.plotH;
  }

  drawAxes() {
    const { ctx } = this;
    const grid = css('--chart-grid', 'rgba(255,255,255,0.065)');
    const text = css('--muted', '#8e9286');
    ctx.font = '11px ui-sans-serif, system-ui, "Segoe UI", sans-serif';
    ctx.fillStyle = text;
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;

    const xt = this.opts.xLog
      ? [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].filter((v) => v >= this.xRange[0] && v <= this.xRange[1])
      : ticks(this.xRange[0], this.xRange[1], Math.max(3, Math.floor(this.plotW / 80)));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const v of xt) {
      const x = Math.round(this.xToPx(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, this.pad.t);
      ctx.lineTo(x, this.pad.t + this.plotH);
      ctx.stroke();
      ctx.fillText(fmt(v), x, this.pad.t + this.plotH + 6);
    }
    const yt = ticks(this.yRange[0], this.yRange[1], Math.max(3, Math.floor(this.plotH / 45)));
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const v of yt) {
      const y = Math.round(this.yToPx(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(this.pad.l, y);
      ctx.lineTo(this.pad.l + this.plotW, y);
      ctx.stroke();
      ctx.fillText(this.opts.yFormat ? this.opts.yFormat(v) : fmt(v), this.pad.l - 6, y);
    }
    if (this.opts.xLabel) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(this.opts.xLabel, this.pad.l + this.plotW / 2, this.h - 2);
    }
    if (this.opts.yLabel) {
      ctx.save();
      ctx.translate(12, this.pad.t + this.plotH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(this.opts.yLabel, 0, 0);
      ctx.restore();
    }
  }

  destroy() {
    this.ro.disconnect();
    this.container.innerHTML = '';
  }
}

/**
 * series: [{ x: ArrayLike, y: ArrayLike, color, label, width, dash, fill }]
 * opts: { xRange, yRange, xLog, xLabel, yLabel, title, height, markers: [{x, label, color}],
 *         bands: [{x0, x1, color, label}], hLines: [{y, color, dash}], xUnit, yUnit }
 */
export class LineChart extends BaseChart {
  constructor(container, opts) {
    super(container, opts);
    this.series = opts.series || [];
    this.computeRanges();
    this.renderLegend();
    this.draw();
  }

  setSeries(series, rangeOpts = {}) {
    this.series = series;
    Object.assign(this.opts, rangeOpts);
    this.computeRanges();
    this.renderLegend();
    this.draw();
  }

  computeRanges() {
    let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    for (const s of this.series) {
      for (let i = 0; i < s.x.length; i++) {
        const x = s.x[i], y = s.y[i];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (this.opts.xLog && x <= 0) continue;
        if (x < xmin) xmin = x;
        if (x > xmax) xmax = x;
        if (y < ymin) ymin = y;
        if (y > ymax) ymax = y;
      }
    }
    if (!Number.isFinite(xmin)) { xmin = 0; xmax = 1; ymin = 0; ymax = 1; }
    if (ymax === ymin) { ymax += 1; ymin -= 1; }
    const yPad = (ymax - ymin) * 0.06;
    this.xRange = this.opts.xRange || [xmin, xmax];
    this.yRange = this.opts.yRange || [ymin - yPad, ymax + yPad];
  }

  draw() {
    if (!this.container.isConnected) return;
    this.size();
    const { ctx } = this;
    ctx.clearRect(0, 0, this.w, this.h);
    this.drawAxes();

    ctx.save();
    ctx.beginPath();
    ctx.rect(this.pad.l, this.pad.t, this.plotW, this.plotH);
    ctx.clip();

    for (const b of this.opts.bands || []) {
      ctx.fillStyle = b.color;
      const x0 = this.xToPx(Math.max(b.x0, this.xRange[0]));
      const x1 = this.xToPx(Math.min(b.x1, this.xRange[1]));
      ctx.fillRect(x0, this.pad.t, Math.max(1, x1 - x0), this.plotH);
    }
    for (const l of this.opts.hLines || []) {
      ctx.strokeStyle = l.color || css('--muted', '#8e9286');
      ctx.setLineDash(l.dash || [4, 4]);
      ctx.lineWidth = 1;
      const y = Math.round(this.yToPx(l.y)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(this.pad.l, y);
      ctx.lineTo(this.pad.l + this.plotW, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    for (const s of this.series) {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width || 1.6;
      ctx.setLineDash(s.dash || []);
      ctx.globalAlpha = s.alpha ?? 1;
      ctx.beginPath();
      let started = false;
      const n = s.x.length;
      // Decimate to about 2 points per pixel, keeping min/max so spikes survive.
      const stride = Math.max(1, Math.floor(n / (this.plotW * 2)));
      for (let i = 0; i < n; i += stride) {
        let x = s.x[i];
        let y = s.y[i];
        if (stride > 1) {
          let lo = Infinity, hi = -Infinity;
          for (let j = i; j < Math.min(n, i + stride); j++) {
            if (s.y[j] < lo) lo = s.y[j];
            if (s.y[j] > hi) hi = s.y[j];
          }
          if (Number.isFinite(lo)) {
            const px = this.xToPx(x);
            if (!started) { ctx.moveTo(px, this.yToPx(lo)); started = true; }
            ctx.lineTo(px, this.yToPx(lo));
            ctx.lineTo(px, this.yToPx(hi));
          }
          continue;
        }
        if (!Number.isFinite(x) || !Number.isFinite(y) || (this.opts.xLog && x <= 0)) {
          started = false;
          continue;
        }
        const px = this.xToPx(x);
        const py = this.yToPx(y);
        if (!started) {
          ctx.moveTo(px, py);
          started = true;
        } else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
    }

    // Marker labels stack into rows so they never overlap each other.
    const rows = [];
    ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
    const markers = (this.opts.markers || []).filter((m) => m.x >= this.xRange[0] && m.x <= this.xRange[1]).sort((a, b) => a.x - b.x);
    for (const m of markers) {
      const x = Math.round(this.xToPx(m.x)) + 0.5;
      const color = m.color || css('--accent', '#d4ff00');
      ctx.strokeStyle = color;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, this.pad.t);
      ctx.lineTo(x, this.pad.t + this.plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      if (!m.label) continue;
      const w = ctx.measureText(m.label).width + 8;
      const right = x + w > this.pad.l + this.plotW;
      const x0 = right ? x - w : x;
      const x1 = right ? x : x + w;
      let row = 0;
      while (rows[row] && rows[row].some(([a, b]) => x0 < b && x1 > a)) row++;
      (rows[row] ??= []).push([x0, x1]);
      const y = this.pad.t + 4 + row * 13;
      ctx.fillStyle = 'rgba(8,9,7,0.78)';
      ctx.fillRect(x0 + 1, y - 1, w - 2, 12);
      ctx.fillStyle = color;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(m.label, x0 + 4, y);
    }

    if (this.hoverX !== null && this.hoverX !== undefined) {
      const x = Math.round(this.xToPx(this.hoverX)) + 0.5;
      ctx.strokeStyle = css('--muted', '#8e9286');
      ctx.globalAlpha = 0.6;
      ctx.beginPath();
      ctx.moveTo(x, this.pad.t);
      ctx.lineTo(x, this.pad.t + this.plotH);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.restore();

  }

  renderLegend() {
    const labelled = this.opts.legend === false ? [] : this.series.filter((s) => s.label);
    this.legendEl.innerHTML = '';
    for (const s of labelled) {
      const item = document.createElement('span');
      item.className = 'chart-legend-item';
      const swatch = document.createElement('i');
      swatch.style.borderTopColor = s.color;
      swatch.style.borderTopStyle = s.dash ? (s.dash[0] <= 2 ? 'dotted' : 'dashed') : 'solid';
      item.appendChild(swatch);
      item.appendChild(document.createTextNode(s.label));
      this.legendEl.appendChild(item);
    }
    this.head.hidden = !this.opts.title && !labelled.length;
  }

  onHover(e) {
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    if (px < this.pad.l || px > this.pad.l + this.plotW) {
      this.hoverX = null;
      this.tooltip.style.opacity = '0';
      this.draw();
      return;
    }
    const xv = this.pxToX(px);
    this.hoverX = xv;
    const rows = [];
    for (const s of this.series) {
      if (!s.label) continue;
      // Binary search nearest x (x arrays are sorted)
      let lo = 0, hi = s.x.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (s.x[mid] < xv) lo = mid;
        else hi = mid;
      }
      const i = Math.abs(s.x[lo] - xv) < Math.abs(s.x[hi] - xv) ? lo : hi;
      const y = s.y[i];
      if (Number.isFinite(y)) rows.push(`<div><i style="background:${s.color}"></i>${s.label}<b>${fmt(y)}${this.opts.yUnit || ''}</b></div>`);
    }
    this.tooltip.innerHTML = `<div class="chart-tip-x">${fmt(xv)}${this.opts.xUnit || ''}</div>${rows.join('')}`;
    this.tooltip.style.opacity = rows.length ? '1' : '0';
    const tipW = this.tooltip.offsetWidth;
    const left = px + 14 + tipW > this.w ? px - 14 - tipW : px + 14;
    this.tooltip.style.left = `${left}px`;
    this.tooltip.style.top = `${this.canvas.offsetTop + this.pad.t + 6}px`;
    this.draw();
  }
}

// Perceptual colour map (approximation of "inferno"), dark to bright.
const INFERNO = [
  [0, 0, 4], [31, 12, 72], [85, 15, 109], [136, 34, 106], [186, 54, 85],
  [227, 89, 51], [249, 140, 10], [249, 201, 50], [252, 255, 164],
];

function colorAt(t) {
  const x = Math.min(1, Math.max(0, t)) * (INFERNO.length - 1);
  const i = Math.floor(x);
  const f = x - i;
  const a = INFERNO[i];
  const b = INFERNO[Math.min(INFERNO.length - 1, i + 1)];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

/**
 * Heatmap of rows (y bins) by columns (x values).
 * opts: { x: freq array, rows: [{y, values|null, overlay}], yRange:[0,1], zRange, xLabel, yLabel, title,
 *         overlays: [{points:[{x,y}], color, label}] }
 */
export class Heatmap extends BaseChart {
  constructor(container, opts) {
    super(container, { height: 300, ...opts });
    this.head.hidden = !opts.title;
    this.prepare();
    this.draw();
  }

  prepare() {
    const vals = [];
    for (const r of this.opts.rows) if (r.values) for (let i = 1; i < r.values.length; i++) vals.push(r.values[i]);
    vals.sort((a, b) => a - b);
    const p = (q) => vals[Math.min(vals.length - 1, Math.floor(q * (vals.length - 1)))] ?? 0;
    this.zRange = this.opts.zRange || [p(0.05), p(0.995)];
    this.xRange = [this.opts.x[0], this.opts.x[this.opts.x.length - 1]];
    this.yRange = this.opts.yRange || [0, 1];
    // Pre-render the image at data resolution.
    const cols = this.opts.x.length;
    const rows = this.opts.rows.length;
    this.img = document.createElement('canvas');
    this.img.width = cols;
    this.img.height = rows;
    const ictx = this.img.getContext('2d');
    const data = ictx.createImageData(cols, rows);
    const [z0, z1] = this.zRange;
    const empty = [14, 15, 12];
    for (let r = 0; r < rows; r++) {
      const row = this.opts.rows[rows - 1 - r]; // top row = highest throttle
      for (let c = 0; c < cols; c++) {
        const o = (r * cols + c) * 4;
        const rgb = row.values ? colorAt((row.values[c] - z0) / (z1 - z0 || 1)) : empty;
        data.data[o] = rgb[0];
        data.data[o + 1] = rgb[1];
        data.data[o + 2] = rgb[2];
        data.data[o + 3] = 255;
      }
    }
    ictx.putImageData(data, 0, 0);
  }

  draw() {
    if (!this.container.isConnected) return;
    this.size();
    const { ctx } = this;
    ctx.clearRect(0, 0, this.w, this.h);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.img, this.pad.l, this.pad.t, this.plotW, this.plotH);
    this.drawAxes();
    for (const ov of this.opts.overlays || []) {
      if (!ov.points.length) continue;
      ctx.strokeStyle = ov.color;
      ctx.lineWidth = 1.5;
      ctx.setLineDash(ov.dash || [5, 4]);
      ctx.beginPath();
      ov.points.forEach((p, i) => {
        const x = this.xToPx(p.x);
        const y = this.yToPx(p.y);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  onHover(e) {
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    if (px < this.pad.l || px > this.pad.l + this.plotW || py < this.pad.t || py > this.pad.t + this.plotH) {
      this.tooltip.style.opacity = '0';
      return;
    }
    const x = this.pxToX(px);
    const yFrac = 1 - (py - this.pad.t) / this.plotH;
    const rows = this.opts.rows;
    const r = Math.min(rows.length - 1, Math.max(0, Math.floor(yFrac * rows.length)));
    const row = rows[r];
    const freq = this.opts.x;
    let c = 0;
    while (c < freq.length - 1 && freq[c + 1] < x) c++;
    const val = row.values ? row.values[c] : null;
    this.tooltip.innerHTML = `<div class="chart-tip-x">${fmt(freq[c])} Hz at ${(row.y * 100).toFixed(0)}% throttle</div>${val !== null ? `<div>${fmt(val)} dB</div>` : '<div>no data at this throttle</div>'}${row.overlay ? `<div>motor ${fmt(row.overlay)} Hz</div>` : ''}`;
    this.tooltip.style.opacity = '1';
    const tipW = this.tooltip.offsetWidth;
    this.tooltip.style.left = `${px + 14 + tipW > this.w ? px - 14 - tipW : px + 14}px`;
    this.tooltip.style.top = `${this.canvas.offsetTop + Math.max(this.pad.t, py - 30)}px`;
  }
}
