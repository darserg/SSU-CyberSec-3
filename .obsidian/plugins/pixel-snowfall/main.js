'use strict';
const { Plugin, PluginSettingTab, Setting, Notice } = require('obsidian');

const DEFAULT_SETTINGS = {
  enabled: true,
  gpu: true,              // render with WebGL (falls back to 2D canvas automatically)
  density: 25,            // 1..100
  pixelSize: 3,           // screen px per "snow pixel"
  wind: 30,               // 0..100
  fallSpeed: 50,          // 10..100
  accumulate: true,       // snow piles up
  maxPilePct: 4,          // 1..100, pile height limit in % of window height
  floorMode: 'window',    // window | statusbar
  textCollision: 'all',   // all | notes | off
  cursorInteraction: true,
  caretCollision: true,   // snow bounces off the text caret in the editor
  trailPhysics: true,     // the caret's movement trail (Ninja Cursor style) sweeps flakes away
  opacity: 100,           // 20..100
  palette: 'auto',        // auto | white | ice | frost
};

const SIZE_SPEED = [0.8, 1.1, 1.5]; // bigger flakes fall faster (parallax feel)

// every line of text that snow can land on
const BLOCKS = 'h1, h2, h3, h4, h5, h6, p, li, td, th, pre, summary';
const NOTE_SELECTOR = [
  '.cm-line',
  '.inline-title',
  '.markdown-preview-view :is(' + BLOCKS + ')',
  '.markdown-rendered :is(' + BLOCKS + ')',
].join(', ');
const UI_SELECTOR = '.tree-item-inner, .workspace-tab-header-inner-title, .view-header-title, .view-header-title-parent, .status-bar-item';
const CLIP_SELECTOR = '.cm-scroller, .markdown-preview-view, .markdown-rendered, .nav-files-container';
const LI_SKIP = { UL: 1, OL: 1, P: 1, DIV: 1, BLOCKQUOTE: 1, PRE: 1, TABLE: 1 };

function pack(hex, a) {
  const r = (hex >> 16) & 255, g = (hex >> 8) & 255, b = hex & 255;
  return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0; // little-endian ABGR
}

const PALETTES = {
  white: { f1: 0xcfdcec, f2: 0xeaf2fb, f3: 0xffffff, top: 0xffffff, mid: 0xe7f0fa, base: 0xc9d9ee, out: null },
  ice:   { f1: 0x9fd0f5, f2: 0xc4e4fb, f3: 0xeaf6ff, top: 0xeaf6ff, mid: 0xbcdcf7, base: 0x8fbbe6, out: null },
  frost: { f1: 0x8db6e2, f2: 0x6f9fd6, f3: 0x4f86c6, top: 0xffffff, mid: 0xe6f0fb, base: 0xc5dbf3, out: 0x7fa6d4 },
};

class SnowEngine {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.running = false;
    this.canvas = null; this.ctx = null; this.img = null;
    this.gl = null; this.glLost = false; this.tex = null; this.gpuWanted = true;
    this.buf32 = null; this.bytes = null;
    this.W = 0; this.H = 0; this.ps = 0; this.floorY = 0;
    this.h = new Int32Array(0);
    this.flakes = []; this.extra = 0;
    this.time = 0; this.last = 0; this.raf = 0; this.frame = 0;
    this.scatter = true;
    this.boostUntil = 0;
    this.scrollUntil = 0;
    this.digCarry = 0;
    this.caret = null;                          // text caret box in cells: {x0, x1, y0, y1}
    this.lastCaret = null; this.lastScroll = 0; // previous caret sample, used to build the movement trail
    this.trails = [];                           // moving "blades" left by caret jumps
    this.ledges = [];                           // lines of text, each with its own little snow pile
    this.ledgeMap = new Map();
    this.P = null;
    this.mouse = { x: 0, y: 0, px: 0, py: 0, svx: 0, svy: 0, active: false, had: false };
  }

  // ---------------------------------------------------------------- lifecycle

  start() {
    if (this.running) return;
    this.running = true;
    this.ps = this.getSettings().pixelSize;
    this.flakes = []; this.extra = 0; this.scatter = true;
    this.createCanvas();
    this.resize(false);
    this.buildPalette();
    this.last = performance.now();
    this.raf = requestAnimationFrame((t) => this.loop(t));
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    if (this.canvas) this.canvas.remove();
    this.canvas = null; this.ctx = null; this.gl = null;
    this.flakes = []; this.extra = 0;
    this.h = new Int32Array(0);
    this.trails = []; this.ledges = []; this.ledgeMap.clear();
    this.caret = null; this.lastCaret = null;
  }

  applySettings() {
    if (!this.running) return;
    const s = this.getSettings();
    if (s.gpu !== this.gpuWanted) this.recreateCanvas();
    if (s.pixelSize !== this.ps) {
      this.ps = s.pixelSize;
      this.flakes = []; this.extra = 0; this.scatter = true;
      this.trails = []; this.ledges = []; this.ledgeMap.clear();
      this.lastCaret = null; this.caret = null;
      this.resize(false);
    }
    this.measureFloor();
    const mc = this.maxCells();
    for (let i = 0; i < this.h.length; i++) if (this.h[i] > mc) this.h[i] = mc;
    this.buildPalette();
    this.updateLedges(s);
  }

  // ---------------------------------------------------------------- rendering (WebGL with 2D fallback)

  createCanvas() {
    const s = this.getSettings();
    this.gpuWanted = s.gpu;
    this.gl = null; this.ctx = null; this.glLost = false;
    const make = () => {
      const c = document.createElement('canvas');
      c.className = 'pixel-snowfall-canvas';
      return c;
    };
    let canvas = make();
    if (s.gpu) {
      let gl = null;
      try {
        gl = canvas.getContext('webgl', {
          alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false,
          desynchronized: true, powerPreference: 'high-performance',
        });
      } catch (e) { gl = null; }
      if (gl && this.setupGL(gl)) {
        this.gl = gl;
        canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.glLost = true; });
        canvas.addEventListener('webglcontextrestored', () => {
          if (this.setupGL(gl)) { this.allocTex(); this.glLost = false; }
        });
      } else {
        canvas = make(); // a canvas that already has a webgl context cannot become 2D
      }
    }
    if (!this.gl) this.ctx = canvas.getContext('2d', { alpha: true, desynchronized: true });
    this.canvas = canvas;
    document.body.appendChild(canvas);
  }

  recreateCanvas() {
    if (this.canvas) this.canvas.remove();
    this.createCanvas();
    this.resize(true);
  }

  // one textured full-screen quad; the CPU simulation writes pixels, the GPU uploads and scales them
  setupGL(gl) {
    const vs = 'attribute vec2 p;varying vec2 uv;void main(){uv=vec2(p.x*0.5+0.5,0.5-p.y*0.5);gl_Position=vec4(p,0.0,1.0);}';
    const fs = 'precision mediump float;uniform sampler2D t;varying vec2 uv;void main(){vec4 c=texture2D(t,uv);gl_FragColor=vec4(c.rgb*c.a,c.a);}';
    const compile = (type, src) => {
      const o = gl.createShader(type);
      gl.shaderSource(o, src); gl.compileShader(o);
      return gl.getShaderParameter(o, gl.COMPILE_STATUS) ? o : null;
    };
    const v = compile(gl.VERTEX_SHADER, vs), f = compile(gl.FRAGMENT_SHADER, fs);
    if (!v || !f) return false;
    const prog = gl.createProgram();
    gl.attachShader(prog, v); gl.attachShader(prog, f); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return false;
    gl.useProgram(prog);
    const vb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(gl.getUniformLocation(prog, 't'), 0);
    gl.disable(gl.BLEND);
    this.tex = tex;
    return true;
  }

  allocTex() {
    const gl = this.gl;
    if (!gl || !this.tex || !this.W) return;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.W, this.H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.viewport(0, 0, this.W, this.H);
  }

  buildPalette() {
    const s = this.getSettings();
    const a = Math.round(255 * s.opacity / 100);
    let mode = s.palette;
    if (mode === 'auto') mode = document.body.classList.contains('theme-light') ? 'frost' : 'white';
    const p = PALETTES[mode] || PALETTES.white;
    this.P = {
      f1: pack(p.f1, a), f2: pack(p.f2, a), f3: pack(p.f3, a),
      top: pack(p.top, a), mid: pack(p.mid, a), base: pack(p.base, a),
      out: p.out === null ? null : pack(p.out, a),
    };
  }

  resize(keepPile) {
    const ps = this.ps;
    const W = Math.max(1, Math.ceil(window.innerWidth / ps));
    const H = Math.max(1, Math.ceil(window.innerHeight / ps));
    const nh = new Int32Array(W);
    if (keepPile) nh.set(this.h.subarray(0, Math.min(W, this.h.length)));
    this.W = W; this.H = H; this.h = nh;
    this.canvas.width = W; this.canvas.height = H;
    this.canvas.style.width = (W * ps) + 'px';
    this.canvas.style.height = (H * ps) + 'px';
    if (this.gl) {
      this.buf32 = new Uint32Array(W * H);
      this.bytes = new Uint8Array(this.buf32.buffer);
      this.allocTex();
    } else {
      this.img = this.ctx.createImageData(W, H);
      this.buf32 = new Uint32Array(this.img.data.buffer);
    }
    this.measureFloor();
  }

  onResize() { if (this.running) this.resize(true); }
  onScroll() { this.scrollUntil = performance.now() + 250; }

  measureFloor() {
    let fp = window.innerHeight; // by default snow fills all the way to the window edge, no margins
    if (this.getSettings().floorMode === 'statusbar') {
      const sb = document.querySelector('.status-bar');
      if (sb) {
        const r = sb.getBoundingClientRect();
        if (r.height > 0 && r.top > window.innerHeight * 0.5 && r.top <= window.innerHeight) fp = r.top;
      }
    }
    this.floorY = Math.max(1, Math.min(this.H, Math.floor(fp / this.ps)));
  }

  maxCells() {
    return Math.max(1, Math.round(this.getSettings().maxPilePct / 100 * this.floorY));
  }

  // ---------------------------------------------------------------- input

  onMouse(e) {
    if (!this.running) return;
    const m = this.mouse;
    m.x = e.clientX / this.ps; m.y = e.clientY / this.ps;
    if (!m.had) { m.px = m.x; m.py = m.y; m.had = true; }
    m.active = true;
  }
  onMouseLeave() { this.mouse.active = false; this.mouse.svx = 0; this.mouse.svy = 0; }

  // find the editing caret (CodeMirror's primary cursor, or a collapsed DOM selection)
  updateCaret(s) {
    const wantBox = s.caretCollision, wantTrail = s.trailPhysics;
    if (!wantBox && !wantTrail) { this.caret = null; this.lastCaret = null; return; }
    let b = null;
    const el = document.querySelector('.cm-focused .cm-cursor-primary');
    if (el) {
      const r = el.getBoundingClientRect();
      if (r.height > 0) b = r;
    }
    if (!b) {
      const a = document.activeElement;
      if (a && a.isContentEditable) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount && sel.isCollapsed) {
          const rs = sel.getRangeAt(0).getClientRects();
          if (rs.length && rs[0].height > 0) b = rs[0];
        }
      }
    }
    if (!b || b.bottom < 0 || b.top > window.innerHeight) { this.caret = null; this.lastCaret = null; return; }
    const ps = this.ps;
    const cx = (b.left + b.right) / 2 / ps;

    // movement trail, like Ninja Cursor: a bar travelling from the old caret position to the new one in ~75ms
    const base = el || document.activeElement;
    const scroller = base && base.closest ? base.closest('.cm-scroller, .markdown-preview-view') : null;
    const st = scroller ? scroller.scrollTop : 0;
    const cur = { x: cx, y: b.top / ps, h: b.height / ps };
    const last = this.lastCaret;
    if (wantTrail && last && st === this.lastScroll && this.trails.length < 8 &&
        (Math.abs(cur.x - last.x) > 0.3 || Math.abs(cur.y - last.y) > 0.3)) {
      this.trails.push({ ax: last.x, ay: last.y, bx: cur.x, by: cur.y, w: Math.max(2, 8 / ps), h: cur.h, t: 0, s: 0, dur: 0.075 });
    }
    this.lastCaret = cur; this.lastScroll = st; // scrolling moves the caret too, but that is not a "jump"

    if (wantBox) {
      const half = Math.max(1, b.width / ps / 2 + 0.5); // the real caret is ~1px wide: give it a solid body
      this.caret = { x0: cx - half, x1: cx + half, y0: b.top / ps, y1: b.bottom / ps };
    } else {
      this.caret = null;
    }
  }

  // ---------------------------------------------------------------- text as ledges

  // client rects of the text inside an element (list items skip their nested lists, those are their own elements)
  textRects(el, range) {
    const out = [];
    const push = (rs) => { for (let i = 0; i < rs.length; i++) out.push(rs[i]); };
    if (el.tagName === 'LI') {
      for (let n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) range.selectNodeContents(n);
        else if (n.nodeType === 1 && !LI_SKIP[n.tagName]) range.selectNodeContents(n);
        else continue;
        push(range.getClientRects());
      }
    } else {
      range.selectNodeContents(el);
      push(range.getClientRects());
    }
    return out;
  }

  // every visible line of text becomes a ledge (one per wrapped line) that carries its own tiny snow pile
  updateLedges(s) {
    const mode = s.textCollision;
    if (mode === 'off') {
      if (this.ledges.length) { this.ledges = []; this.ledgeMap.clear(); }
      return;
    }
    const ps = this.ps, vh = window.innerHeight, vw = window.innerWidth;
    const max = Math.max(1, Math.min(6, Math.round(this.maxCells() / 4)));
    const els = document.querySelectorAll(mode === 'all' ? NOTE_SELECTOR + ', ' + UI_SELECTOR : NOTE_SELECTOR);
    const range = document.createRange();
    const newMap = new Map(), flat = [], clips = new Map(), seen = new Map();

    for (const el of els) {
      if (flat.length >= 700) break;
      const q = el.getBoundingClientRect();
      if (q.width === 0 || q.height === 0 || q.bottom < 0 || q.top > vh || q.right < 0 || q.left > vw) continue;
      const sc = el.closest(CLIP_SELECTOR);
      let clip = null;
      if (sc) {
        clip = clips.get(sc);
        if (!clip) { clip = sc.getBoundingClientRect(); clips.set(sc, clip); }
      }

      // cluster the text rects into visual lines
      const rects = this.textRects(el, range);
      const groups = [];
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r.width < 1 || r.height < 1) continue;
        let g = null;
        for (let k = 0; k < groups.length; k++) {
          const c = groups[k];
          const ov = Math.min(r.bottom, c.b) - Math.max(r.top, c.t);
          if (ov > 0.5 * Math.min(r.height, c.b - c.t)) { g = c; break; }
        }
        if (g) { g.l = Math.min(g.l, r.left); g.r = Math.max(g.r, r.right); g.t = Math.min(g.t, r.top); g.b = Math.max(g.b, r.bottom); }
        else groups.push({ l: r.left, r: r.right, t: r.top, b: r.bottom });
      }

      const prev = this.ledgeMap.get(el) || [];
      const mine = [];
      for (let gi = 0; gi < groups.length && mine.length < 8; gi++) {
        const g = groups[gi];
        if (clip) {
          if (g.t < clip.top - 1 || g.b > clip.bottom + 1) continue; // partially scrolled out of its pane
          g.l = Math.max(g.l, clip.left); g.r = Math.min(g.r, clip.right);
        }
        if (g.r - g.l < 1 || g.b < 0 || g.t > vh) continue;

        // the same line can be reported by a parent and a child element: keep one
        const key = Math.round(g.t / 4);
        let dup = false;
        for (let kk = key - 1; kk <= key + 1 && !dup; kk++) {
          const arr = seen.get(kk);
          if (!arr) continue;
          for (let a = 0; a < arr.length; a++) {
            const o = arr[a];
            const ov = Math.min(g.r, o.r) - Math.max(g.l, o.l);
            if (Math.abs(o.t - g.t) < 4 && ov > 0.5 * Math.min(g.r - g.l, o.r - o.l)) { dup = true; break; }
          }
        }
        if (dup) continue;
        let arr = seen.get(key);
        if (!arr) { arr = []; seen.set(key, arr); }
        arr.push({ l: g.l, r: g.r, t: g.t });

        const x0 = Math.floor(g.l / ps), x1 = Math.max(x0 + 1, Math.ceil(g.r / ps));
        const y0 = Math.floor((g.t + 0.12 * (g.b - g.t)) / ps); // rest slightly inside the line box
        const y1 = Math.ceil(g.b / ps);
        const w = x1 - x0;
        let L = prev[mine.length];
        if (!L) L = { h: new Int32Array(w) };
        else if (L.h.length !== w) {
          const nh = new Int32Array(w);
          nh.set(L.h.subarray(0, Math.min(w, L.h.length)));
          L.h = nh;
        }
        L.x0 = x0; L.x1 = x1; L.y0 = y0; L.y1 = y1; L.max = max;
        for (let i = 0; i < w; i++) if (L.h[i] > max) L.h[i] = max;
        mine.push(L); flat.push(L);
      }
      if (mine.length) newMap.set(el, mine);
    }
    this.ledgeMap = newMap; this.ledges = flat;
  }

  depositLedge(L, col, size) {
    const h = L.h, w = h.length, max = L.max;
    const add = (c) => { if (c >= 0 && c < w && h[c] < max) h[c]++; };
    if (size === 1) { add(col); this.relax(col, h); }
    else if (size === 2) { add(col); add(col + 1); this.relax(col, h); this.relax(col + 1, h); }
    else { add(col - 1); add(col); add(col + 1); this.relax(col - 1, h); this.relax(col, h); this.relax(col + 1, h); }
  }

  // ---------------------------------------------------------------- simulation

  clearSnow() {
    this.h.fill(0);
    for (const L of this.ledges) L.h.fill(0);
  }
  blizzard(seconds) { this.boostUntil = performance.now() + seconds * 1000; }

  initFlake(f, y) {
    const r = Math.random();
    f.size = r < 0.68 ? 1 : r < 0.92 ? 2 : 3;
    f.x = Math.random() * this.W;
    f.y = y;
    f.vx = 0; f.vy = 0;
    f.phase = Math.random() * 6.283;
    f.freq = 1 + Math.random() * 1.8;
    f.amp = (10 + Math.random() * 22) / this.ps;
    f.temp = false;
    return f;
  }

  adjustCount(density) {
    const target = Math.min(4000, Math.round(density * this.W * this.H / 8000));
    const base = this.flakes.length - this.extra;
    if (base < target) {
      const n = this.scatter ? target - base : Math.min(target - base, 25);
      for (let i = 0; i < n; i++) {
        const y = this.scatter ? Math.random() * this.floorY : -1 - Math.random() * 6;
        this.flakes.push(this.initFlake({}, y));
      }
      this.scatter = false;
    } else if (base > target) {
      let toRemove = Math.min(base - target, 15);
      for (let i = this.flakes.length - 1; i >= 0 && toRemove > 0; i--) {
        if (!this.flakes[i].temp) {
          this.flakes[i] = this.flakes[this.flakes.length - 1];
          this.flakes.pop();
          toRemove--;
        }
      }
    }
  }

  // sand-pile style settling: snow slides to a lower neighbour when the slope is too steep
  relax(x0, arr) {
    const h = arr || this.h, W = h.length;
    const stack = [x0];
    let guard = 400;
    while (stack.length && guard-- > 0) {
      const x = stack.pop();
      if (x < 0 || x >= W) continue;
      const hx = h[x];
      const L = x > 0 ? h[x - 1] : hx;
      const R = x < W - 1 ? h[x + 1] : hx;
      const dl = hx - L, dr = hx - R;
      if (dl >= 2 || dr >= 2) {
        const goLeft = (dl >= 2 && dr >= 2) ? Math.random() < 0.5 : dl >= 2;
        const nx = goLeft ? x - 1 : x + 1;
        h[x]--; h[nx]++;
        stack.push(x, nx);
      }
    }
  }

  deposit(cx, size) {
    const h = this.h, W = this.W, max = this.maxCells();
    const add = (x) => { if (x >= 0 && x < W && h[x] < max) h[x]++; };
    if (size === 1) { add(cx); this.relax(cx); }
    else if (size === 2) { add(cx); add(cx + 1); this.relax(cx); this.relax(cx + 1); }
    else { add(cx - 1); add(cx); add(cx + 1); this.relax(cx - 1); this.relax(cx); this.relax(cx + 1); }
  }

  // the cursor acts like a round bulldozer: it carves the pile and kicks up loose flakes
  dig(r) {
    const m = this.mouse, h = this.h, W = this.W, fy = this.floorY, ps = this.ps;
    if (m.y > fy) return;
    const x0 = Math.max(0, Math.floor(m.x - r)), x1 = Math.min(W - 1, Math.ceil(m.x + r));
    let removed = 0;
    for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - m.x;
      if (dx * dx >= r * r) continue;
      const reach = Math.sqrt(r * r - dx * dx);
      const limit = Math.max(0, Math.floor(fy - m.y - reach));
      if (h[x] > limit) { removed += h[x] - limit; h[x] = limit; }
    }
    if (removed === 0) return;
    this.digCarry += removed * 0.5;
    while (this.digCarry >= 1) {
      this.digCarry--;
      if (this.extra >= 500) continue;
      const x = x0 + Math.random() * (x1 - x0);
      const xi = Math.min(W - 1, Math.max(0, x | 0));
      const f = this.initFlake({}, fy - h[xi] - 1);
      f.size = 1; f.temp = true; f.x = x;
      f.vx = ((x - m.x) / r) * 50 / ps + m.svx * 0.15 + (Math.random() - 0.5) * 20 / ps;
      f.vy = -(30 + Math.random() * 60) / ps;
      this.flakes.push(f); this.extra++;
    }
    for (let x = x0 - 1; x <= x1 + 1; x++) this.relax(x);
  }

  step(dt) {
    const s = this.getSettings();
    const ps = this.ps, W = this.W, H = this.H, h = this.h;
    const t = (this.time += dt);
    const nowMs = performance.now();
    if (++this.frame % 20 === 0) this.measureFloor();
    if (this.frame % 2 === 0) this.updateCaret(s);
    // while scrolling the text moves every frame, so the ledges are re-measured every frame to stay glued to it
    if (nowMs < this.scrollUntil || this.frame % 12 === 0) this.updateLedges(s);

    const boost = nowMs < this.boostUntil;
    const gust = Math.sin(t * 0.23) * 0.6 + Math.sin(t * 0.71 + 1.3) * 0.4; // -1..1
    const windC = s.wind * 1.2 * (0.25 + 0.75 * gust) * (boost ? 3 : 1) / ps;
    const termC = (30 + s.fallSpeed * 1.2) * (boost ? 1.3 : 1) / ps;
    this.adjustCount(s.density * (boost ? 3 : 1));

    // cursor velocity (cells/s), smoothed
    const m = this.mouse;
    if (m.active) {
      m.svx += ((m.x - m.px) / dt - m.svx) * 0.3;
      m.svy += ((m.y - m.py) / dt - m.svy) * 0.3;
    }
    m.px = m.x; m.py = m.y;
    const inter = s.cursorInteraction && m.active;
    const r = 70 / ps, r2 = r * r;
    if (inter && s.accumulate) this.dig(r * 0.55);

    // caret trails -> moving blades that sweep flakes along with them
    const ease = (u) => 1 - (1 - u) * (1 - u);
    const vmax = 500 / ps;
    const blades = [];
    for (let k = this.trails.length - 1; k >= 0; k--) {
      const tr = this.trails[k];
      const e0 = ease(tr.s);
      tr.t += dt; tr.s = Math.min(1, tr.t / tr.dur);
      const e1 = ease(tr.s);
      const bx0 = tr.ax + (tr.bx - tr.ax) * e0, by0 = tr.ay + (tr.by - tr.ay) * e0;
      const bx1 = tr.ax + (tr.bx - tr.ax) * e1, by1 = tr.ay + (tr.by - tr.ay) * e1;
      const hw = tr.w / 2 + 0.5;
      blades.push({
        x0: Math.min(bx0, bx1) - hw, x1: Math.max(bx0, bx1) + hw,
        y0: Math.min(by0, by1) - 0.5, y1: Math.max(by0, by1) + tr.h + 0.5,
        vx: Math.max(-vmax, Math.min(vmax, (bx1 - bx0) / dt)),
        vy: Math.max(-vmax, Math.min(vmax, (by1 - by0) / dt)),
        n: 30 / ps,
      });
      if (tr.s >= 1) this.trails.splice(k, 1);
    }
    const ledges = this.ledges;

    const fy = this.floorY;
    const fl = this.flakes;
    const spring1 = Math.min(1, dt * 1.8), spring2 = Math.min(1, dt * 1.5);
    for (let i = fl.length - 1; i >= 0; i--) {
      const f = fl[i];
      const tvx = windC * (0.5 + 0.25 * f.size) + Math.sin(t * f.freq + f.phase) * f.amp;
      const tvy = termC * SIZE_SPEED[f.size - 1];
      f.vx += (tvx - f.vx) * spring1;
      f.vy += (tvy - f.vy) * spring2;

      if (inter) {
        const dx = f.x - m.x, dy = f.y - m.y, d2 = dx * dx + dy * dy;
        if (d2 < r2 && d2 > 1e-4) {
          const d = Math.sqrt(d2), p = 1 - d / r;
          const k = p * p * 1200 / ps * dt;
          f.vx += (dx / d) * k + m.svx * p * 8 * dt;
          f.vy += (dy / d) * k + m.svy * p * 8 * dt;
        }
      }

      for (let k = 0; k < blades.length; k++) {
        const bl = blades[k];
        if (f.x > bl.x0 && f.x < bl.x1 && f.y > bl.y0 && f.y < bl.y1) {
          f.vx += (bl.vx - f.vx) * 0.7 + (Math.random() - 0.5) * bl.n;
          f.vy += (bl.vy - f.vy) * 0.7 + (Math.random() - 0.5) * bl.n;
        }
      }

      const py = f.y;
      f.x += f.vx * dt; f.y += f.vy * dt;
      if (f.x < 0) f.x += W; else if (f.x >= W) f.x -= W;

      // text caret is a solid box: flakes land on it, scatter sideways, or bounce off its sides
      const c = this.caret;
      if (c && f.x > c.x0 && f.x < c.x1 && f.y > c.y0 && f.y < c.y1) {
        const dL = f.x - c.x0, dR = c.x1 - f.x, dT = f.y - c.y0, dB = c.y1 - f.y;
        const mn = Math.min(dL, dR, dT, dB);
        const kick = (10 + Math.random() * 10) / ps;
        if (mn === dT) { f.y = c.y0; f.vy = -Math.abs(f.vy) * 0.25; f.vx += (f.x < (c.x0 + c.x1) / 2 ? -1 : 1) * kick; }
        else if (mn === dB) { f.y = c.y1; f.vy = Math.abs(f.vy) * 0.2; }
        else if (mn === dL) { f.x = c.x0; f.vx = -Math.abs(f.vx) * 0.5 - kick * 0.3; }
        else { f.x = c.x1; f.vx = Math.abs(f.vx) * 0.5 + kick * 0.3; }
      }

      // lines of text: land on top and pile up; a full spot makes the flake slide off the end; side hits bounce out
      let landed = false;
      if (ledges.length) {
        const cxl = f.x | 0;
        for (let k = 0; k < ledges.length; k++) {
          const L = ledges[k];
          if (cxl < L.x0 || cxl >= L.x1 || f.y < L.y0 - L.max - 1 || f.y >= L.y1) continue;
          const col = cxl - L.x0;
          const ltop = L.y0 - (s.accumulate ? L.h[col] : 0);
          if (f.y < ltop) continue;
          if (py < ltop) {
            if (s.accumulate && L.h[col] >= L.max) {
              f.y = ltop - 0.01; f.vy *= 0.2;
              f.vx = (col < (L.x1 - L.x0) / 2 ? -1 : 1) * (60 + Math.random() * 60) / ps;
            } else {
              if (s.accumulate) this.depositLedge(L, col, f.size);
              landed = true;
            }
          } else {
            const left = f.x < (L.x0 + L.x1) / 2;
            f.x = left ? L.x0 - 0.01 : L.x1 + 0.01;
            f.vx = (left ? -1 : 1) * Math.abs(f.vx) * 0.5;
          }
          break;
        }
      }
      if (landed) {
        if (f.temp) { fl[i] = fl[fl.length - 1]; fl.pop(); this.extra--; }
        else this.initFlake(f, -1 - Math.random() * 6);
        continue;
      }

      const cx = Math.min(W - 1, Math.max(0, f.x | 0));
      const top = fy - (s.accumulate ? h[cx] : 0);
      if (f.y >= top || f.y > H + 2) {
        if (s.accumulate && f.y < fy + 2) this.deposit(cx, f.size);
        if (f.temp) {
          fl[i] = fl[fl.length - 1]; fl.pop(); this.extra--;
        } else {
          this.initFlake(f, -1 - Math.random() * 6);
        }
      }
    }
  }

  draw() {
    const W = this.W, H = this.H, buf = this.buf32, P = this.P, h = this.h, fy = this.floorY;
    buf.fill(0);

    // floor piles: lit top, soft mid tone, dithered body, optional outline for light themes
    for (let x = 0; x < W; x++) {
      const hx = Math.min(h[x], fy);
      if (hx <= 0) continue;
      const yTop = fy - hx;
      for (let j = 0; j < hx; j++) {
        const y = yTop + j;
        if (y >= H) break;
        buf[y * W + x] = j === 0 ? P.top : j === 1 ? P.mid : ((((x * 7 + y * 13) & 7) === 0) ? P.mid : P.base);
      }
      if (P.out !== null && yTop - 1 >= 0) buf[(yTop - 1) * W + x] = P.out;
    }

    // snow resting on lines of text
    const ledges = this.ledges;
    for (let k = 0; k < ledges.length; k++) {
      const L = ledges[k];
      for (let c = 0; c < L.h.length; c++) {
        const hh = L.h[c], x = L.x0 + c;
        if (hh <= 0 || x < 0 || x >= W) continue;
        const yTop = L.y0 - hh;
        for (let j = 0; j < hh; j++) {
          const y = yTop + j;
          if (y < 0 || y >= H) continue;
          buf[y * W + x] = j === 0 ? P.top : j === 1 ? P.mid : ((((x * 7 + y * 13) & 7) === 0) ? P.mid : P.base);
        }
        if (P.out !== null && yTop - 1 >= 0 && yTop - 1 < H) buf[(yTop - 1) * W + x] = P.out;
      }
    }

    const put = (x, y, c) => { if (x >= 0 && x < W && y >= 0 && y < H) buf[y * W + x] = c; };
    const fl = this.flakes;
    for (let i = 0; i < fl.length; i++) {
      const f = fl[i];
      const x = f.x | 0, y = Math.floor(f.y);
      if (f.size === 1) put(x, y, P.f1);
      else if (f.size === 2) { put(x, y, P.f2); put(x + 1, y, P.f2); put(x, y + 1, P.f2); put(x + 1, y + 1, P.f2); }
      else { put(x, y, P.f3); put(x - 1, y, P.f3); put(x + 1, y, P.f3); put(x, y - 1, P.f3); put(x, y + 1, P.f3); }
    }

    const gl = this.gl;
    if (gl) {
      if (this.glLost) return;
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, this.bytes);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else {
      this.ctx.putImageData(this.img, 0, 0);
    }
  }

  loop(now) {
    if (!this.running) return;
    let dt = (now - this.last) / 1000;
    this.last = now;
    if (dt > 0.05) dt = 0.05;
    if (dt < 0.001) dt = 0.001;
    this.step(dt);
    this.draw();
    this.raf = requestAnimationFrame((t) => this.loop(t));
  }
}

module.exports = class PixelSnowfallPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.engine = new SnowEngine(() => this.settings);

    this.addSettingTab(new SnowSettingTab(this.app, this));
    this.addRibbonIcon('snowflake', 'Toggle snowfall', () => this.setEnabled(!this.settings.enabled));

    this.addCommand({ id: 'toggle-snowfall', name: 'Toggle snowfall', callback: () => this.setEnabled(!this.settings.enabled) });
    this.addCommand({ id: 'clear-snow', name: 'Clear snow piles', callback: () => this.engine.clearSnow() });
    this.addCommand({
      id: 'blizzard', name: 'Blizzard (12 seconds)',
      callback: () => {
        if (!this.settings.enabled) return new Notice('Turn snowfall on first');
        this.engine.blizzard(12);
      },
    });

    this.registerDomEvent(document, 'mousemove', (e) => this.engine.onMouse(e));
    this.registerDomEvent(document.documentElement, 'mouseleave', () => this.engine.onMouseLeave());
    // scroll events do not bubble: listen in the capture phase to catch every pane and the sidebar
    this.registerDomEvent(document, 'scroll', () => this.engine.onScroll(), { capture: true, passive: true });
    this.registerDomEvent(document, 'wheel', () => this.engine.onScroll(), { capture: true, passive: true });
    let timer = null;
    this.registerDomEvent(window, 'resize', () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => this.engine.onResize(), 100);
    });
    this.registerEvent(this.app.workspace.on('css-change', () => this.engine.running && this.engine.buildPalette()));

    this.app.workspace.onLayoutReady(() => { if (this.settings.enabled) this.engine.start(); });
  }

  onunload() { if (this.engine) this.engine.stop(); }

  setEnabled(on) {
    this.settings.enabled = on;
    this.saveData(this.settings);
    if (on) this.engine.start(); else this.engine.stop();
  }

  async loadSettings() { this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData()); }
  async saveSettings() { await this.saveData(this.settings); this.engine.applySettings(); }
};

class SnowSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    const p = this.plugin;
    containerEl.empty();

    const toggle = (name, desc, key) =>
      new Setting(containerEl).setName(name).setDesc(desc)
        .addToggle((t) => t.setValue(p.settings[key]).onChange(async (v) => { p.settings[key] = v; await p.saveSettings(); }));
    const slider = (name, desc, key, min, max, step) =>
      new Setting(containerEl).setName(name).setDesc(desc)
        .addSlider((sl) => sl.setLimits(min, max, step).setValue(p.settings[key]).setDynamicTooltip()
          .onChange(async (v) => { p.settings[key] = v; await p.saveSettings(); }));
    const dropdown = (name, desc, key, options) =>
      new Setting(containerEl).setName(name).setDesc(desc)
        .addDropdown((d) => d.addOptions(options).setValue(p.settings[key]).onChange(async (v) => { p.settings[key] = v; await p.saveSettings(); }));

    new Setting(containerEl).setName('Snowfall').setDesc('Turn the snow on or off.')
      .addToggle((t) => t.setValue(p.settings.enabled).onChange((v) => p.setEnabled(v)));

    toggle('Hardware acceleration', 'Render on the GPU with WebGL for smoother scrolling. Falls back to a 2D canvas if WebGL is unavailable.', 'gpu');

    slider('Density', 'How many flakes are in the air.', 'density', 1, 100, 1);
    slider('Pixel size', 'Size of one snow pixel on screen (bigger = chunkier).', 'pixelSize', 2, 8, 1);
    slider('Wind', 'Strength of the drifting gusts.', 'wind', 0, 100, 1);
    slider('Fall speed', 'How fast flakes fall.', 'fallSpeed', 10, 100, 1);
    slider('Opacity', 'Snow transparency.', 'opacity', 20, 100, 1);

    toggle('Accumulate snow', 'Flakes pile up and slide into drifts.', 'accumulate');
    slider('Max pile height', 'Tallest the snow can get, in % of the window height (100 = the whole window). Piles on lines of text are a quarter of this, up to 6 snow pixels.', 'maxPilePct', 1, 100, 1);
    dropdown('Snow floor', 'Where the snow on the ground starts.', 'floorMode',
      { window: 'Bottom of the window (no margin)', statusbar: 'On top of the status bar' });
    dropdown('Text collision', 'Which text is solid: snow lands and piles up on every line.', 'textCollision',
      { all: 'All text (notes, sidebar, tabs, titles)', notes: 'Note text only', off: 'Off' });

    toggle('Cursor interaction', 'The mouse pushes flakes away and shovels through the piles.', 'cursorInteraction');
    toggle('Text cursor collision', 'Snow lands on and bounces off the blinking caret while you edit a note.', 'caretCollision');
    toggle('Cursor trail physics', 'When the text caret jumps, its trail (like Ninja Cursor draws) sweeps nearby flakes along.', 'trailPhysics');

    dropdown('Palette', 'Auto uses white snow in dark themes and icy blue with an outline in light themes.', 'palette',
      { auto: 'Auto', white: 'Snow white', ice: 'Ice blue', frost: 'Frost (light themes)' });

    new Setting(containerEl).setName('Actions')
      .addButton((b) => b.setButtonText('Clear snow').onClick(() => p.engine.clearSnow()))
      .addButton((b) => b.setButtonText('Blizzard').onClick(() => p.settings.enabled && p.engine.blizzard(12)));
  }
}
