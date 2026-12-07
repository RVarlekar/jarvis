/* Force-directed knowledge graph on a 2D canvas.
 * Canvas, not SVG: no DOM node per element. Repulsion uses a spatial grid with a
 * distance cutoff, so cost stays near-linear in the number of nodes. */
(function () {
  "use strict";

  const TYPE_COLORS = {
    client: "#4cc9f0", project: "#7f93ff", meeting: "#5d6b80", invoice: "#e8b86a", person: "#8fd4a4",
    idea: "#c58cf0", playbook: "#f08c8c", finance: "#f0d98c", memory: "#e6edf7", note: "#8a94a6",
  };

  // physics
  const CUT = 120;            // repulsion cutoff (px); also the grid cell size
  const CUT2 = CUT * CUT;
  const REP = 70;
  const SPRING_K = 0.07;
  const GRAVITY = 0.0016;
  const DAMPING = 0.8;
  const ALPHA_FLOOR = 0.05;   // never fully cools: the graph keeps breathing
  const PRE_TICKS = 320;
  const PULSE_EVERY = [2600, 4800]; // ms, random between

  const ACCENT = "#4cc9f0";
  const FONT = '11px ui-sans-serif, system-ui, "Segoe UI", sans-serif';

  function mulberry(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  class Graph {
    constructor(canvas) {
      this.cv = canvas; this.c = canvas.getContext("2d");
      this.n = 0; this.zoom = 1; this.panX = 0; this.panY = 0;
      this.hover = -1; this.focus = -1; this.pathIdx = []; this.hiSet = new Set();
      this.alpha = 1; this.pulses = []; this.nextPulse = performance.now() + 1500;
      this.listeners = {}; this.hidden = new Set(); this.panTarget = null;
      this.wcache = new Map();
      this._bind();
      this._resize();
      window.addEventListener("resize", () => this._resize());
      const loop = () => { this._frame(); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    }

    on(evt, fn) { (this.listeners[evt] ||= []).push(fn); }
    _emit(evt, ...a) { (this.listeners[evt] || []).forEach((f) => f(...a)); }

    setData(nodes, edges) {
      const n = (this.n = nodes.length), rnd = mulberry(1337);
      this.ids = nodes.map((d) => d.id); this.titles = nodes.map((d) => d.title);
      this.types = nodes.map((d) => d.type); this.deg = nodes.map((d) => d.deg);
      this.colors = this.types.map((t) => TYPE_COLORS[t] || TYPE_COLORS.note);
      this.r = Float32Array.from(this.deg, (d) => 3 + Math.sqrt(d) * 2.1);
      this.idx = new Map(this.ids.map((id, i) => [id, i]));
      this.x = new Float32Array(n); this.y = new Float32Array(n);
      this.vx = new Float32Array(n); this.vy = new Float32Array(n);
      const R = Math.sqrt(n) * 26;
      for (let i = 0; i < n; i++) { const a = rnd() * 6.2832, d = Math.sqrt(rnd()) * R; this.x[i] = Math.cos(a) * d; this.y[i] = Math.sin(a) * d; }
      this.ea = Int32Array.from(edges, (e) => e[0]); this.eb = Int32Array.from(edges, (e) => e[1]);
      this.adj = Array.from({ length: n }, () => []);
      edges.forEach(([a, b]) => { this.adj[a].push(b); this.adj[b].push(a); });
      this.order = [...Array(n).keys()].sort((a, b) => this.deg[b] - this.deg[a] || a - b);
      this.visible = new Uint8Array(n).fill(1);
      this.alpha = 1;
      const pre = n < 300 ? PRE_TICKS : n < 1000 ? 120 : 40; // big vaults finish settling on screen
      for (let i = 0; i < pre; i++) this._tick();
    }

    fit() {
      if (!this.n) return;
      let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (let i = 0; i < this.n; i++) { x0 = Math.min(x0, this.x[i]); x1 = Math.max(x1, this.x[i]); y0 = Math.min(y0, this.y[i]); y1 = Math.max(y1, this.y[i]); }
      const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);
      this.zoom = Math.min(2.2, Math.max(0.35, Math.min((this.w - 640) / bw, (this.h - 260) / bh)));
      this.panX = -((x0 + x1) / 2) * this.zoom; this.panY = -((y0 + y1) / 2) * this.zoom - 30;
    }

    setVisibleTypes(set) {
      this.hidden = new Set(this.types.filter((t) => !set.has(t)));
      for (let i = 0; i < this.n; i++) this.visible[i] = this.hidden.has(this.types[i]) ? 0 : 1;
    }
    setHighlight(ids) { this.hiSet = new Set(ids.map((id) => this.idx.get(id)).filter((i) => i !== undefined)); }
    setPath(ids) { this.pathIdx = ids.map((id) => this.idx.get(id)).filter((i) => i !== undefined); }
    focusId(id, center) {
      const i = this.idx.get(id);
      this.focus = i === undefined ? -1 : i;
      if (center && i !== undefined) this.panTarget = { x: -this.x[i] * this.zoom, y: -this.y[i] * this.zoom };
    }
    index(id) { return this.idx.get(id); }

    // ---------------------------------------------------------- physics
    _tick() {
      const { n, x, y, vx, vy, r } = this;
      if (!n) return;
      const a = this.alpha;
      const grid = new Map();
      for (let i = 0; i < n; i++) {
        const k = (Math.floor(x[i] / CUT) + 2048) * 4096 + (Math.floor(y[i] / CUT) + 2048);
        const l = grid.get(k); l ? l.push(i) : grid.set(k, [i]);
      }
      for (let i = 0; i < n; i++) {
        const cx = Math.floor(x[i] / CUT) + 2048, cy = Math.floor(y[i] / CUT) + 2048;
        for (let gx = -1; gx <= 1; gx++) for (let gy = -1; gy <= 1; gy++) {
          const l = grid.get((cx + gx) * 4096 + cy + gy);
          if (!l) continue;
          for (const j of l) {
            if (j <= i) continue;
            let dx = x[i] - x[j], dy = y[i] - y[j], d2 = dx * dx + dy * dy;
            if (d2 >= CUT2) continue;
            if (d2 < 0.01) { dx = (Math.random() - 0.5); dy = (Math.random() - 0.5); d2 = dx * dx + dy * dy + 0.01; }
            const d = Math.sqrt(d2);
            const f = (REP * a * (1 - d / CUT) / (d + 10)) * (1 + (r[i] + r[j]) * 0.05);
            const fx = (dx / d) * f, fy = (dy / d) * f;
            vx[i] += fx; vy[i] += fy; vx[j] -= fx; vy[j] -= fy;
          }
        }
      }
      const sa = Math.max(a, 0.3);
      for (let e = 0; e < this.ea.length; e++) {
        const p = this.ea[e], q = this.eb[e];
        const dx = x[q] - x[p], dy = y[q] - y[p], d = Math.sqrt(dx * dx + dy * dy) || 1;
        const L = 36 + (r[p] + r[q]) * 1.5, f = (d - L) * SPRING_K * sa;
        const fx = (dx / d) * f, fy = (dy / d) * f;
        vx[p] += fx; vy[p] += fy; vx[q] -= fx; vy[q] -= fy;
      }
      const breathe = a <= ALPHA_FLOOR * 1.5 ? 0.05 : 0;
      for (let i = 0; i < n; i++) {
        if (i === this.dragging) { vx[i] = vy[i] = 0; continue; }
        vx[i] -= x[i] * GRAVITY; vy[i] -= y[i] * GRAVITY;
        if (breathe) { vx[i] += (Math.random() - 0.5) * breathe; vy[i] += (Math.random() - 0.5) * breathe; }
        vx[i] *= DAMPING; vy[i] *= DAMPING; x[i] += vx[i]; y[i] += vy[i];
      }
      this.alpha = Math.max(ALPHA_FLOOR, a * 0.992);
    }

    // ---------------------------------------------------------- view
    _resize() {
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.w = window.innerWidth; this.h = window.innerHeight;
      this.cv.width = this.w * this.dpr; this.cv.height = this.h * this.dpr;
    }
    _sx(i, t) { return this.x[i] * this.zoom + this.panX + this.w / 2 + Math.sin(t / 1900 + i) * 0.7; }
    _sy(i, t) { return this.y[i] * this.zoom + this.panY + this.h / 2 + Math.cos(t / 2300 + i * 1.7) * 0.7; }
    _rr(i) { return this.r[i] * Math.sqrt(this.zoom); }

    pick(px, py) {
      let best = -1, bd = 1e9;
      for (let i = 0; i < this.n; i++) {
        if (!this.visible[i]) continue;
        const dx = this._sx(i, 0) - px, dy = this._sy(i, 0) - py, d = Math.sqrt(dx * dx + dy * dy);
        if (d <= Math.max(this._rr(i) + 4, 9) && d < bd) { bd = d; best = i; }
      }
      return best;
    }

    _labelW(i) {
      let w = this.wcache.get(i);
      if (w === undefined) { this.c.font = FONT; w = this.c.measureText(this._short(this.titles[i])).width; this.wcache.set(i, w); }
      return w;
    }
    _short(t) { return t.length > 34 ? t.slice(0, 33) + "…" : t; }

    _frame() {
      const t = performance.now();
      if (this.panTarget) {
        this.panX += (this.panTarget.x - this.panX) * 0.12; this.panY += (this.panTarget.y - this.panY) * 0.12;
        if (Math.abs(this.panTarget.x - this.panX) + Math.abs(this.panTarget.y - this.panY) < 0.5) this.panTarget = null;
      }
      this._tick();
      if (this.alpha > 0.35) this._tick();
      this._draw(t);
    }

    _draw(t) {
      const c = this.c, { n, w, h } = this;
      c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      c.clearRect(0, 0, w, h);
      if (!n) return;
      const ctxNode = this.hover >= 0 ? this.hover : this.focus;
      const hasCtx = ctxNode >= 0 || this.hiSet.size > 0 || this.pathIdx.length > 0;
      const lit = new Uint8Array(n);
      if (!hasCtx) lit.fill(1);
      else {
        if (ctxNode >= 0) { lit[ctxNode] = 1; for (const q of this.adj[ctxNode]) lit[q] = 1; }
        this.pathIdx.forEach((i) => (lit[i] = 1)); this.hiSet.forEach((i) => (lit[i] = 1));
      }
      const X = new Float32Array(n), Y = new Float32Array(n);
      for (let i = 0; i < n; i++) { X[i] = this._sx(i, t); Y[i] = this._sy(i, t); }

      // edges in three batches
      const dim = new Path2D(), norm = new Path2D(), strong = new Path2D();
      for (let e = 0; e < this.ea.length; e++) {
        const a = this.ea[e], b = this.eb[e];
        if (!this.visible[a] || !this.visible[b]) continue;
        const p = !hasCtx ? norm : (ctxNode >= 0 && (a === ctxNode || b === ctxNode)) ? strong : (lit[a] && lit[b]) ? norm : dim;
        p.moveTo(X[a], Y[a]); p.lineTo(X[b], Y[b]);
      }
      c.lineWidth = 1;
      c.strokeStyle = "rgba(150,170,200,.025)"; c.stroke(dim);
      c.strokeStyle = hasCtx ? "rgba(150,170,200,.28)" : "rgba(150,170,200,.15)"; c.stroke(norm);
      c.strokeStyle = "rgba(76,201,240,.75)"; c.stroke(strong);

      // path
      if (this.pathIdx.length > 1) {
        c.beginPath(); this.pathIdx.forEach((i, k) => (k ? c.lineTo(X[i], Y[i]) : c.moveTo(X[i], Y[i])));
        c.strokeStyle = ACCENT; c.lineWidth = 2.5; c.shadowColor = ACCENT; c.shadowBlur = 8; c.stroke(); c.shadowBlur = 0; c.lineWidth = 1;
      }

      // idle pulse
      if (t > this.nextPulse && this.ea.length) {
        for (let tries = 0; tries < 8; tries++) {
          const e = (Math.random() * this.ea.length) | 0;
          if (this.visible[this.ea[e]] && this.visible[this.eb[e]]) { this.pulses.push({ e, t0: t, dur: 1300 }); break; }
        }
        this.nextPulse = t + PULSE_EVERY[0] + Math.random() * (PULSE_EVERY[1] - PULSE_EVERY[0]);
      }
      this.pulses = this.pulses.filter((p) => t - p.t0 < p.dur);
      for (const p of this.pulses) {
        const a = this.ea[p.e], b = this.eb[p.e], k = (t - p.t0) / p.dur, fade = Math.sin(k * Math.PI);
        const px = X[a] + (X[b] - X[a]) * k, py = Y[a] + (Y[b] - Y[a]) * k;
        c.beginPath(); c.moveTo(X[a] + (X[b] - X[a]) * Math.max(0, k - 0.18), Y[a] + (Y[b] - Y[a]) * Math.max(0, k - 0.18)); c.lineTo(px, py);
        c.strokeStyle = `rgba(76,201,240,${0.6 * fade})`; c.lineWidth = 1.5; c.stroke();
        c.beginPath(); c.arc(px, py, 2.2, 0, 6.2832); c.fillStyle = `rgba(150,225,250,${fade})`; c.fill();
      }
      c.lineWidth = 1;

      // nodes
      for (let i = 0; i < n; i++) {
        if (!this.visible[i]) continue;
        const rr = this._rr(i) * (i === this.hover ? 1.3 : 1);
        c.globalAlpha = lit[i] ? 1 : 0.1;
        c.beginPath(); c.arc(X[i], Y[i], rr, 0, 6.2832); c.fillStyle = this.colors[i]; c.fill();
        if (i === this.hover || i === this.focus || this.hiSet.has(i) || this.pathIdx.includes(i)) {
          c.beginPath(); c.arc(X[i], Y[i], rr + 3.5, 0, 6.2832);
          c.strokeStyle = i === this.focus ? "#fff" : ACCENT; c.lineWidth = i === this.focus ? 1.6 : 1.2; c.stroke();
        }
      }
      c.globalAlpha = 1; c.lineWidth = 1;

      // labels: most-connected first, reject any that collide with one already placed
      c.font = FONT; c.textBaseline = "top"; c.textAlign = "center";
      const forced = [ctxNode, ...this.pathIdx, ...this.hiSet].filter((i) => i >= 0 && this.visible[i]);
      const seen = new Set(), queue = [];
      for (const i of forced) if (!seen.has(i)) { seen.add(i); queue.push(i); }
      for (const i of this.order) if (!seen.has(i) && this.visible[i] && lit[i]) queue.push(i);
      const placed = []; let count = 0;
      for (const i of queue) {
        const isForced = seen.has(i);
        const rr = this._rr(i);
        if (!isForced && rr < 3.6) break; // order is by degree: the rest are smaller still
        const lw = this._labelW(i) + 8, bx = X[i] - lw / 2, by = Y[i] + rr + 3, bh = 15;
        if (bx < 0 || by < 0 || bx + lw > w || by + bh > h) continue;
        let hit = false;
        for (const p of placed) if (bx < p[0] + p[2] && bx + lw > p[0] && by < p[1] + p[3] && by + bh > p[1]) { hit = true; break; }
        if (hit) continue;
        placed.push([bx, by, lw, bh]);
        c.fillStyle = "rgba(6,8,12,.55)"; c.fillRect(bx, by, lw, bh);
        c.fillStyle = i === this.focus || i === this.hover ? "#fff" : "rgba(214,220,230,.86)";
        c.fillText(this._short(this.titles[i]), X[i], by + 2);
        if (++count > 140) break;
      }
    }

    // ---------------------------------------------------------- input
    _bind() {
      const cv = this.cv; let down = null;
      const pos = (e) => { const b = cv.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
      cv.addEventListener("pointerdown", (e) => {
        const [px, py] = pos(e); cv.setPointerCapture(e.pointerId);
        const hit = this.pick(px, py);
        down = { px, py, hit, moved: 0, shift: e.shiftKey };
        if (hit >= 0) { this.dragging = hit; this.alpha = Math.max(this.alpha, 0.3); } else cv.classList.add("dragging");
        this.panTarget = null;
      });
      cv.addEventListener("pointermove", (e) => {
        const [px, py] = pos(e);
        if (down) {
          const dx = px - down.px, dy = py - down.py; down.moved += Math.abs(dx) + Math.abs(dy);
          if (this.dragging >= 0 && this.dragging !== undefined) {
            const i = this.dragging;
            this.x[i] = (px - this.panX - this.w / 2) / this.zoom; this.y[i] = (py - this.panY - this.h / 2) / this.zoom;
          } else { this.panX += dx; this.panY += dy; }
          down.px = px; down.py = py; return;
        }
        const h = this.pick(px, py);
        if (h !== this.hover) { this.hover = h; cv.classList.toggle("pointer", h >= 0); this._emit("hover", h >= 0 ? this.ids[h] : null); }
      });
      const up = () => {
        if (!down) return;
        if (down.moved < 5) {
          if (down.hit >= 0) this._emit(down.shift ? "path" : "select", this.ids[down.hit]);
          else this._emit("select", null);
        }
        this.dragging = -1; cv.classList.remove("dragging"); down = null;
      };
      cv.addEventListener("pointerup", up); cv.addEventListener("pointercancel", up);
      cv.addEventListener("pointerleave", () => { if (this.hover >= 0) { this.hover = -1; this._emit("hover", null); } });
      cv.addEventListener("wheel", (e) => {
        e.preventDefault();
        const [px, py] = pos(e), z0 = this.zoom, z1 = Math.min(4, Math.max(0.25, z0 * Math.exp(-e.deltaY * 0.0012)));
        const wx = (px - this.w / 2 - this.panX) / z0, wy = (py - this.h / 2 - this.panY) / z0;
        this.zoom = z1; this.panX = px - this.w / 2 - wx * z1; this.panY = py - this.h / 2 - wy * z1; this.panTarget = null;
      }, { passive: false });
      this.dragging = -1;
    }
  }

  window.Graph = Graph;
  window.TYPE_COLORS = TYPE_COLORS;
})();
