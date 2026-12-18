'use strict';
const { Plugin, PluginSettingTab, Setting, Notice } = require('obsidian');

const DEFAULT_SETTINGS = {
  enabled: true,
  density: 25,          // 1..100
  pixelSize: 3,         // screen px per "snow pixel"
  wind: 30,             // 0..100
  fallSpeed: 50,        // 10..100
  accumulate: true,     // snow piles up on the floor
  maxPile: 14,          // max pile height in snow pixels
  cursorInteraction: true,
  caretCollision: true, // snow bounces off the text caret in the editor
  opacity: 100,         // 20..100
  palette: 'auto',      // auto | white | ice | frost
};

const SIZE_SPEED = [0.8, 1.1, 1.5]; // bigger flakes fall faster (parallax feel)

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
    this.canvas = null; this.ctx = null; this.img = null; this.buf32 = null;
    this.W = 0; this.H = 0; this.ps = 0; this.floorY = 0;
    this.h = new Int32Array(0);
    this.flakes = []; this.extra = 0;
    this.time = 0; this.last = 0; this.raf = 0; this.frame = 0;
    this.scatter = true;
    this.boostUntil = 0;
    this.digCarry = 0;
    this.caret = null; // text caret box in cells: {x0, x1, y0, y1}
    this.P = null;
    this.mouse = { x: 0, y: 0, px: 0, py: 0, svx: 0, svy: 0, active: false, had: false };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'pixel-snowfall-canvas';
    document.body.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.ps = this.getSettings().pixelSize;
    this.flakes = []; this.extra = 0; this.scatter = true;
    this.resize(false);
    this.buildPalette();
    this.last = performance.now();
    this.raf = requestAnimationFrame((t) => this.loop(t));
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    if (this.canvas) this.canvas.remove();
    this.canvas = null; this.ctx = null;
    this.flakes = []; this.extra = 0;
    this.h = new Int32Array(0);
  }

  applySettings() {
    if (!this.running) return;
    const s = this.getSettings();
    if (s.pixelSize !== this.ps) {
      this.ps = s.pixelSize;
      this.flakes = []; this.extra = 0; this.scatter = true;
      this.resize(false);
    }
    this.buildPalette();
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
    this.img = this.ctx.createImageData(W, H);
    this.buf32 = new Uint32Array(this.img.data.buffer);
    this.measureFloor();
  }

  onResize() { if (this.running) this.resize(true); }

  measureFloor() {
    // snow lands on top of the status bar when it is visible, otherwise on the window bottom
    let fp = window.innerHeight;
    const sb = document.querySelector('.status-bar');
    if (sb) {
      const r = sb.getBoundingClientRect();
      if (r.height > 0 && r.top > window.innerHeight * 0.5 && r.top <= window.innerHeight) fp = r.top;
    }
    this.floorY = Math.max(1, Math.min(this.H, Math.floor(fp / this.ps)));
  }

  onMouse(e) {
    if (!this.running) return;
    const m = this.mouse;
    m.x = e.clientX / this.ps; m.y = e.clientY / this.ps;
    if (!m.had) { m.px = m.x; m.py = m.y; m.had = true; }
    m.active = true;
  }
  onMouseLeave() { this.mouse.active = false; this.mouse.svx = 0; this.mouse.svy = 0; }

  // find the editing caret (CodeMirror's primary cursor, or a collapsed DOM selection) and turn it into a solid box
  updateCaret(on) {
    if (!on) { this.caret = null; return; }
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
    if (!b || b.bottom < 0 || b.top > window.innerHeight) { this.caret = null; return; }
    const ps = this.ps;
    const cx = (b.left + b.right) / 2 / ps;
    const half = Math.max(1, b.width / ps / 2 + 0.5); // the real caret is ~1px wide: give it a solid body
    this.caret = { x0: cx - half, x1: cx + half, y0: b.top / ps, y1: b.bottom / ps };
  }

  clearSnow() { this.h.fill(0); }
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
  relax(x0) {
    const h = this.h, W = this.W;
    const stack = [x0];
    let guard = 200;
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
    const h = this.h, W = this.W, max = this.getSettings().maxPile;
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
    if (++this.frame % 20 === 0) this.measureFloor();
    if (this.frame % 2 === 0) this.updateCaret(s.caretCollision);
    const boost = performance.now() < this.boostUntil;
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

      const cx = f.x | 0;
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

    // piles: lit top, soft mid tone, dithered body, optional outline for light themes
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

    const put = (x, y, c) => { if (x >= 0 && x < W && y >= 0 && y < H) buf[y * W + x] = c; };
    const fl = this.flakes;
    for (let i = 0; i < fl.length; i++) {
      const f = fl[i];
      const x = f.x | 0, y = Math.floor(f.y);
      if (f.size === 1) put(x, y, P.f1);
      else if (f.size === 2) { put(x, y, P.f2); put(x + 1, y, P.f2); put(x, y + 1, P.f2); put(x + 1, y + 1, P.f2); }
      else { put(x, y, P.f3); put(x - 1, y, P.f3); put(x + 1, y, P.f3); put(x, y - 1, P.f3); put(x, y + 1, P.f3); }
    }
    this.ctx.putImageData(this.img, 0, 0);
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

    new Setting(containerEl).setName('Snowfall').setDesc('Turn the snow on or off.')
      .addToggle((t) => t.setValue(p.settings.enabled).onChange((v) => p.setEnabled(v)));

    const slider = (name, desc, key, min, max, step) =>
      new Setting(containerEl).setName(name).setDesc(desc)
        .addSlider((sl) => sl.setLimits(min, max, step).setValue(p.settings[key]).setDynamicTooltip()
          .onChange(async (v) => { p.settings[key] = v; await p.saveSettings(); }));

    slider('Density', 'How many flakes are in the air.', 'density', 1, 100, 1);
    slider('Pixel size', 'Size of one snow pixel on screen (bigger = chunkier).', 'pixelSize', 2, 8, 1);
    slider('Wind', 'Strength of the drifting gusts.', 'wind', 0, 100, 1);
    slider('Fall speed', 'How fast flakes fall.', 'fallSpeed', 10, 100, 1);
    slider('Opacity', 'Snow transparency.', 'opacity', 20, 100, 1);

    new Setting(containerEl).setName('Accumulate snow').setDesc('Flakes pile up on the bottom of the window (on top of the status bar) and slide into drifts.')
      .addToggle((t) => t.setValue(p.settings.accumulate).onChange(async (v) => { p.settings.accumulate = v; await p.saveSettings(); }));

    slider('Max pile height', 'Tallest the snow can get, in snow pixels.', 'maxPile', 2, 40, 1);

    new Setting(containerEl).setName('Cursor interaction').setDesc('The cursor pushes flakes away and shovels through the piles.')
      .addToggle((t) => t.setValue(p.settings.cursorInteraction).onChange(async (v) => { p.settings.cursorInteraction = v; await p.saveSettings(); }));

    new Setting(containerEl).setName('Text cursor collision').setDesc('Snow lands on and bounces off the blinking caret while you edit a note.')
      .addToggle((t) => t.setValue(p.settings.caretCollision).onChange(async (v) => { p.settings.caretCollision = v; await p.saveSettings(); }));

    new Setting(containerEl).setName('Palette').setDesc('Auto uses white snow in dark themes and icy blue with an outline in light themes.')
      .addDropdown((d) => d.addOptions({ auto: 'Auto', white: 'Snow white', ice: 'Ice blue', frost: 'Frost (light themes)' })
        .setValue(p.settings.palette).onChange(async (v) => { p.settings.palette = v; await p.saveSettings(); }));

    new Setting(containerEl).setName('Actions')
      .addButton((b) => b.setButtonText('Clear snow').onClick(() => p.engine.clearSnow()))
      .addButton((b) => b.setButtonText('Blizzard').onClick(() => p.settings.enabled && p.engine.blizzard(12)));
  }
}
