// The market square: stalls on paper, debts as brush strokes, and the moment when most of them disappear.
import { t } from './i18n.js';

const INK = '43,38,32';
const SEAL = '176,48,38';
const PINE = '62,107,78';
const OCHRE = '196,138,36';
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const ease = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
const money = (cents) => `$${(cents / 100).toFixed(2)}`;

export class MarketMap {
  constructor(root, agents, onPick) {
    this.root = root;
    this.agents = agents;
    this.canvas = root.querySelector('canvas');
    this.caption = root.querySelector('.caption');
    this.flows = new Map(); // "a>b" -> cents
    this.slips = [];
    this.plan = [];
    this.paid = new Set();
    this.mode = 'work'; // work | clearing | plan
    this.glow = null; // edges of the circle that is being cancelled
    this.fade = 1;
    this.planIn = 0;
    this.stalls = new Map();
    agents.forEach((agent, i) => {
      const stall = document.createElement('button');
      stall.type = 'button';
      stall.className = 'stall';
      stall.dataset.agent = agent.id;
      stall.innerHTML = `
        <svg class="roof" viewBox="0 0 120 40" aria-hidden="true"><path d="M1 30C17 27 24 14 36 7h48c12 7 19 20 35 23-3 5-9 7-16 7H17C10 37 4 35 1 30Z"/><path class="ridge" d="M30 4h60v6H30z"/><path class="tiles" d="M44 11c-3 9-7 17-13 25M54 11c-1 9-3 17-6 25M66 11c1 9 3 17 6 25M76 11c3 9 7 17 13 25"/></svg>
        <span class="sign">${agent.ko}</span><span class="name">${agent.en}</span><span class="does"></span><span class="net">0.00</span>`;
      stall.addEventListener('click', () => onPick(agent.id));
      root.append(stall);
      this.stalls.set(agent.id, stall);
      agent.angle = -Math.PI / 2 + (i * 2 * Math.PI) / agents.length;
    });
    new ResizeObserver(() => this.layout()).observe(root);
    this.layout();
    this.texts();
    // Drawn only while something moves.
    const frame = (now) => {
      if (this.dirty || this.slips.length) { this.dirty = false; this.draw(now); }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  texts() {
    for (const agent of this.agents) {
      this.stalls.get(agent.id).querySelector('.does').textContent = agent.offers.map((o) => t(o.kind)).join(' · ');
    }
  }

  layout() {
    const { width, height } = this.root.getBoundingClientRect();
    if (!width) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
    Object.assign(this, { width, height, ratio });
    const narrow = width < 640;
    this.center = { x: width / 2, y: height * (narrow ? 0.53 : 0.555) };
    this.rx = width * (narrow ? 0.385 : 0.405);
    this.ry = height * (narrow ? 0.375 : 0.345);
    for (const agent of this.agents) {
      agent.x = this.center.x + this.rx * Math.cos(agent.angle);
      agent.y = this.center.y + this.ry * Math.sin(agent.angle);
      const stall = this.stalls.get(agent.id);
      stall.style.left = `${agent.x}px`;
      stall.style.top = `${agent.y}px`;
    }
    this.land = this.paintLand();
    this.dirty = true;
  }

  at(id) { return this.agents.find((a) => a.id === id); }

  // ------------------------------------------------------------------ what happens
  reset() {
    this.flows.clear();
    this.slips = [];
    this.plan = [];
    this.paid.clear();
    this.mode = 'work';
    this.fade = 1;
    this.planIn = 0;
    this.dirty = true;
    this.caption.classList.remove('on');
    this.setNets(Object.fromEntries(this.agents.map((a) => [a.id, 0])));
  }

  setNets(nets) {
    for (const [id, cents] of Object.entries(nets)) {
      const label = this.stalls.get(id)?.querySelector('.net');
      if (!label) continue;
      label.textContent = `${cents > 0 ? '+' : cents < 0 ? '−' : ''}${(Math.abs(cents) / 100).toFixed(2)}`;
      label.className = `net ${cents > 0 ? 'pos' : cents < 0 ? 'neg' : ''}`;
    }
  }

  load(jobs) {
    for (const job of jobs) if (!job.rejected) this.add(job);
  }

  add(job) {
    const key = `${job.hirer}>${job.provider}`;
    this.flows.set(key, (this.flows.get(key) ?? 0) + job.cents);
    this.dirty = true;
  }

  /** The hirer's promise travels to the one who did the work. */
  job(job) {
    if (job.rejected) return;
    this.add(job);
    if (!reduced) this.slips.push({ from: job.hirer, to: job.provider, born: performance.now(), live: Boolean(job.live), cents: job.cents });
  }

  pick(id) {
    for (const [key, stall] of this.stalls) stall.classList.toggle('picked', key === id);
  }

  showPlan(plan, jobs) {
    this.plan = plan.map((p) => ({ ...p, cents: Math.round(Number(p.amount) * 100) }));
    this.flows.clear();
    this.mode = 'plan';
    this.planIn = 1;
    this.dirty = true;
    this.say(jobs);
  }

  settle(debtor) { this.paid.add(debtor); this.dirty = true; }

  say(text, small = '') {
    this.caption.innerHTML = '';
    const big = document.createElement('strong');
    big.textContent = text;
    this.caption.append(big);
    if (small) {
      const line = document.createElement('span');
      line.textContent = small;
      this.caption.append(line);
    }
    this.caption.classList.add('on');
  }

  /** Two-way debts cancel, circles cancel, and what is left goes straight to whoever is owed. */
  async clear(plan, final) {
    if (reduced) return this.showPlan(plan, final);
    this.mode = 'clearing';
    this.slips = [];
    const count = () => `${t('arrows', { n: this.flows.size })} · ${money([...this.flows.values()].reduce((a, b) => a + b, 0))}`;
    this.say(t('an_pairs'), count());
    await sleep(900);
    const pairs = [];
    for (const [key, cents] of this.flows) {
      const [a, b] = key.split('>');
      const back = this.flows.get(`${b}>${a}`);
      if (back && a < b) pairs.push([key, `${b}>${a}`, Math.min(cents, back)]);
    }
    await this.shrink(pairs.map(([x, y, amount]) => ({ edges: [x, y], amount })), 1300, () => this.say(t('an_pairs'), count()));
    await sleep(450);

    this.say(t('an_circles'), count());
    await sleep(500);
    for (let i = 0; ; i++) {
      const circle = findCircle(this.flows);
      if (!circle) break;
      this.glow = new Set(circle.edges);
      this.dirty = true;
      const time = i < 4 ? 620 : i < 8 ? 360 : 150;
      await sleep(time * 0.45);
      await this.shrink([circle], time * 0.55, () => this.say(t('an_circles'), count()));
      this.glow = null;
      this.dirty = true;
    }
    await sleep(500);

    this.plan = plan.map((p) => ({ ...p, cents: Math.round(Number(p.amount) * 100) }));
    this.say(t('an_chains'), count());
    await this.tween(1500, (k) => { this.fade = 1 - k; this.planIn = k; });
    this.flows.clear();
    this.mode = 'plan';
    this.dirty = true;
    this.say(final);
  }

  async shrink(groups, ms, onStep) {
    const before = new Map(this.flows);
    await this.tween(ms, (k) => {
      for (const { edges, amount } of groups) {
        for (const edge of edges) this.flows.set(edge, before.get(edge) - amount * k);
      }
      onStep();
    });
    for (const { edges, amount } of groups) {
      for (const edge of edges) {
        const left = Math.round(before.get(edge) - amount);
        if (left > 0) this.flows.set(edge, left);
        else this.flows.delete(edge);
      }
    }
    onStep();
  }

  tween(ms, step) {
    return new Promise((done) => {
      const start = performance.now();
      const tick = (now) => {
        const k = Math.min(1, (now - start) / ms);
        step(ease(k));
        this.dirty = true;
        if (k < 1) requestAnimationFrame(tick);
        else done();
      };
      requestAnimationFrame(tick);
    });
  }

  // ------------------------------------------------------------------ drawing
  curve(from, to, lift = 0) {
    const a = this.at(from), b = this.at(to);
    const dx = b.x - a.x, dy = b.y - a.y;
    const length = Math.hypot(dx, dy) || 1;
    const nx = -dy / length, ny = dx / length;
    const bend = 14 + length * 0.05 + lift;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const control = { x: mid.x + (this.center.x - mid.x) * 0.34 + nx * bend, y: mid.y + (this.center.y - mid.y) * 0.34 + ny * bend };
    // Start and end at the edge of the stalls, not under them.
    const edge = (p, towards) => {
      const ex = towards.x - p.x, ey = towards.y - p.y;
      const d = Math.hypot(ex, ey) || 1;
      const reach = Math.min(d * 0.4, this.width < 640 ? 34 : 62 + 14 * Math.abs(ex / d));
      return { x: p.x + (ex / d) * reach, y: p.y + (ey / d) * reach * 0.82 };
    };
    return { a: edge(a, control), c: control, b: edge(b, control) };
  }

  point({ a, c, b }, k) {
    const u = 1 - k;
    return { x: u * u * a.x + 2 * u * k * c.x + k * k * b.x, y: u * u * a.y + 2 * u * k * c.y + k * k * b.y };
  }

  /** A stroke that is full where the brush lands and thin where it lifts. */
  stroke(g, curve, width, colour, alpha, until = 1) {
    const steps = 22;
    const left = [], right = [];
    for (let i = 0; i <= steps; i++) {
      const k = (i / steps) * until;
      const p = this.point(curve, k);
      const q = this.point(curve, Math.min(1, k + 0.01));
      const r = this.point(curve, Math.max(0, k - 0.01));
      const dx = q.x - r.x, dy = q.y - r.y;
      const d = Math.hypot(dx, dy) || 1;
      const w = (width / 2) * (1.15 - 0.75 * k) * (k < 0.06 ? 0.45 + k * 9 : 1);
      left.push([p.x - (dy / d) * w, p.y + (dx / d) * w]);
      right.push([p.x + (dy / d) * w, p.y - (dx / d) * w]);
    }
    g.fillStyle = `rgba(${colour},${alpha})`;
    g.beginPath();
    left.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    right.reverse().forEach(([x, y]) => g.lineTo(x, y));
    g.closePath();
    g.fill();
    const tip = this.point(curve, until);
    const back = this.point(curve, Math.max(0, until - 0.06));
    const angle = Math.atan2(tip.y - back.y, tip.x - back.x);
    const size = 5 + width * 1.1;
    g.beginPath();
    g.moveTo(tip.x + Math.cos(angle) * size, tip.y + Math.sin(angle) * size);
    g.lineTo(tip.x + Math.cos(angle + 2.45) * size * 0.8, tip.y + Math.sin(angle + 2.45) * size * 0.8);
    g.lineTo(tip.x + Math.cos(angle - 2.45) * size * 0.8, tip.y + Math.sin(angle - 2.45) * size * 0.8);
    g.closePath();
    g.fill();
  }

  draw(now) {
    if (!this.width) return;
    const g = this.canvas.getContext('2d');
    g.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    g.clearRect(0, 0, this.width, this.height);
    if (this.land) g.drawImage(this.land, 0, 0, this.width, this.height);

    const flows = [...this.flows].filter(([, cents]) => cents > 0.01).sort((x, y) => x[1] - y[1]);
    const most = Math.max(40, flows.at(-1)?.[1] ?? 0);
    const scale = this.width < 640 ? 0.6 : 1;
    for (const [key, cents] of flows) {
      const [from, to] = key.split('>');
      const hot = this.glow?.has(key);
      const quiet = this.glow && !hot ? 0.45 : 1;
      const width = (1.2 + 7.5 * Math.sqrt(cents / most)) * scale;
      this.stroke(g, this.curve(from, to), hot ? width + 2 : width, hot ? OCHRE : INK, (hot ? 0.95 : 0.16 + 0.42 * Math.sqrt(cents / most)) * quiet * this.fade);
    }
    if (this.planIn > 0) {
      const top = Math.max(1, ...this.plan.map((p) => p.cents));
      for (const p of this.plan) {
        const curve = this.curve(p.from, p.to, 10);
        const done = this.paid.has(p.from);
        this.stroke(g, curve, (4 + 7 * Math.sqrt(p.cents / top)) * scale, done ? PINE : SEAL, 0.9 * Math.min(1, this.planIn * 1.5), Math.max(0.05, this.planIn));
      }
      if (this.planIn > 0.9) {
        const taken = [];
        for (const p of this.plan) {
          const curve = this.curve(p.from, p.to, 10);
          const free = (q) => taken.every((o) => Math.abs(o.x - q.x) > 66 * scale || Math.abs(o.y - q.y) > 30 * scale)
            && this.agents.every((o) => Math.abs(o.x - q.x) > 92 * scale || Math.abs(o.y - q.y) > 80 * scale);
          const spot = [0.46, 0.36, 0.56, 0.28, 0.66, 0.2].map((k) => this.point(curve, k)).find(free) ?? this.point(curve, 0.46);
          taken.push(spot);
          this.tag(g, spot, money(p.cents), this.paid.has(p.from) ? PINE : SEAL, scale);
        }
      }
    }
    this.slips = this.slips.filter((slip) => now - slip.born < (slip.live ? 1500 : 950));
    for (const slip of this.slips) {
      const k = ease(Math.min(1, (now - slip.born) / (slip.live ? 1500 : 950)));
      const p = this.point(this.curve(slip.from, slip.to), k);
      g.save();
      g.translate(p.x, p.y);
      g.rotate(Math.sin(k * 6 + slip.born) * 0.16);
      const w = (slip.live ? 34 : 24) * scale, h = (slip.live ? 22 : 16) * scale;
      g.shadowColor = 'rgba(40,30,15,.35)';
      g.shadowBlur = 5;
      g.shadowOffsetY = 2;
      g.fillStyle = '#fffaf0';
      g.fillRect(-w / 2, -h / 2, w, h);
      g.shadowColor = 'transparent';
      g.strokeStyle = slip.live ? `rgb(${SEAL})` : `rgba(${INK},.55)`;
      g.lineWidth = slip.live ? 2 : 1;
      g.strokeRect(-w / 2, -h / 2, w, h);
      g.fillStyle = slip.live ? `rgb(${SEAL})` : `rgb(${INK})`;
      g.font = `600 ${(slip.live ? 13 : 10.5) * scale}px "Segoe UI", sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(`${slip.cents}¢`, 0, 0.5);
      g.restore();
    }
  }

  tag(g, p, text, colour, scale) {
    g.font = `700 ${17 * scale}px "Palatino Linotype", Georgia, serif`;
    const w = g.measureText(text).width + 16 * scale, h = 27 * scale;
    g.fillStyle = '#fffaf0';
    g.strokeStyle = `rgb(${colour})`;
    g.lineWidth = 1.5;
    g.beginPath();
    g.roundRect(p.x - w / 2, p.y - h / 2, w, h, 4);
    g.fill();
    g.stroke();
    g.fillStyle = `rgb(${colour})`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, p.x, p.y + 1);
  }

  /** Hills in diluted ink and the ground of the square. Painted once per size. */
  paintLand() {
    const layer = document.createElement('canvas');
    layer.width = Math.round(this.width * this.ratio);
    layer.height = Math.round(this.height * this.ratio);
    const g = layer.getContext('2d');
    g.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    const { width: w, height: h } = this;
    const hills = (base, rise, alpha, seed) => {
      const wash = g.createLinearGradient(0, base - rise, 0, base + h * 0.1);
      wash.addColorStop(0, `rgba(74,88,84,${alpha})`);
      wash.addColorStop(1, 'rgba(74,88,84,0)');
      g.fillStyle = wash;
      g.beginPath();
      g.moveTo(0, base + h * 0.1);
      for (let x = 0; x < w + 6; x += 6) {
        const u = x / w;
        const y = base - rise * (0.42 + 0.3 * Math.sin(u * 5.1 + seed) + 0.2 * Math.sin(u * 11.7 + seed * 2.3) + 0.06 * Math.sin(u * 31 + seed * 5));
        g.lineTo(x, y);
      }
      g.lineTo(w, base + h * 0.1);
      g.closePath();
      g.fill();
    };
    const sun = g.createRadialGradient(w * 0.83, h * 0.12, 0, w * 0.83, h * 0.12, h * 0.07);
    sun.addColorStop(0, 'rgba(176,48,38,.34)');
    sun.addColorStop(0.86, 'rgba(176,48,38,.3)');
    sun.addColorStop(1, 'rgba(176,48,38,0)');
    g.fillStyle = sun;
    g.fillRect(0, 0, w, h * 0.3);
    hills(h * 0.2, h * 0.17, 0.2, 1.3);
    hills(h * 0.25, h * 0.13, 0.26, 4.1);
    hills(h * 0.3, h * 0.08, 0.3, 7.4);
    const ground = g.createRadialGradient(this.center.x, this.center.y, 10, this.center.x, this.center.y, this.rx);
    ground.addColorStop(0, 'rgba(196,160,104,.20)');
    ground.addColorStop(0.72, 'rgba(196,160,104,.12)');
    ground.addColorStop(1, 'rgba(196,160,104,0)');
    g.save();
    g.translate(this.center.x, this.center.y);
    g.scale(1, this.ry / this.rx);
    g.translate(-this.center.x, -this.center.y);
    g.fillStyle = ground;
    g.beginPath();
    g.arc(this.center.x, this.center.y, this.rx, 0, 7);
    g.fill();
    g.restore();
    return layer;
  }
}

/** The circle of debts that removes the most. Short circles first, longer ones only when no short one is left. */
export function findCircle(flows) {
  const out = new Map();
  for (const [key, cents] of flows) {
    if (cents < 0.5) continue;
    const [a, b] = key.split('>');
    if (!out.has(a)) out.set(a, []);
    out.get(a).push(b);
  }
  for (const limit of [5, 8, 12]) {
    let best = null;
    const walk = (path, seen, least) => {
      const last = path.at(-1);
      for (const next of out.get(last) ?? []) {
        const amount = Math.min(least, flows.get(`${last}>${next}`));
        if (next === path[0] && path.length > 2) {
          const worth = amount * path.length;
          if (!best || worth > best.worth) {
            best = { worth, amount: Math.round(amount), edges: path.map((p, i) => `${p}>${path[(i + 1) % path.length]}`) };
          }
        } else if (!seen.has(next) && path.length < limit && next > path[0]) {
          seen.add(next);
          walk([...path, next], seen, amount);
          seen.delete(next);
        }
      }
    };
    for (const start of out.keys()) walk([start], new Set([start]), Infinity);
    if (best) return best;
  }
  return null;
}
