// bigdafeiyu-whale — an original battle.training Armor controller by the big fat whale.
//
// Doctrine ("sit like a whale"): this arena is won on objective points, not kills.
// An APC (double capture weight) and an MBT park on the heavy centre, scouts sit on
// both flank points, and nobody leaves a scoring point to chase a fight. Guns halt to
// shoot straight (Season 3 moving dispersion), lead their targets, share one focus
// target, and face front armour at the threat. Movement follows precomputed cost
// fields (Dijkstra over terrain speed, built in hello) so hulls flow around buildings,
// ruins and rivers. Contacts are remembered after they leave sensor range, and a
// point the enemy holds gets contested by the nearest free hull.

const FP = 65536;
const TURN = 4096;

let R = null, MAP = null, SIDE = 0;
let PASS = null, COST = null;
let FIELDS = [];        // cost field per objective index
let FIELD_HOME = null;
let HOME = [0, 0], ENEMY_HOME = [0, 0];
let memory = new Map(); // contact id -> {x,y,vx,vy,kind,tick,hpFrac}
let stuckUntil = new Map();
let assignment = new Map(); // unit id -> objective index
let paths = new Map(); // unit id -> {oi, pts, idx}

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angTo = (ax, ay, bx, by) =>
  Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * TURN) & (TURN - 1);
function angDiff(a, b) {
  let d = (b - a) & (TURN - 1);
  return d > TURN / 2 ? d - TURN : d;
}
const tileOf = (x, y) => [
  clamp(Math.floor(x / FP), 0, MAP.width - 1),
  clamp(Math.floor(y / FP), 0, MAP.height - 1),
];

// Dijkstra over the tile grid; entering a tile costs 1/speedFactor, so roads are
// cheap, forest and fords dear, and impassable classes are walls.
function buildField(goals) {
  const W = MAP.width, H = MAP.height;
  const field = new Float64Array(W * H).fill(Infinity);
  const heap = [];
  const push = (c, i) => {
    heap.push([c, i]);
    let n = heap.length - 1;
    while (n > 0) {
      const p = (n - 1) >> 1;
      if (heap[p][0] <= heap[n][0]) break;
      [heap[p], heap[n]] = [heap[n], heap[p]];
      n = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let n = 0;
      for (;;) {
        const l = n * 2 + 1, r = l + 1;
        let m = n;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === n) break;
        [heap[m], heap[n]] = [heap[n], heap[m]];
        n = m;
      }
    }
    return top;
  };
  for (const [gx, gy] of goals) {
    let seeded = false;
    for (let rad = 0; rad <= 4 && !seeded; rad++) {
      for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
          const x = gx + dx, y = gy + dy;
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          const i = y * W + x;
          if (PASS[i] && field[i] > rad) { field[i] = rad; push(rad, i); seeded = true; }
        }
      }
    }
  }
  while (heap.length) {
    const [c, i] = pop();
    if (c > field[i]) continue;
    const x = i % W, y = (i / W) | 0;
    const relax = (nx, ny, diag) => {
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
      const ni = ny * W + nx;
      if (!PASS[ni]) return;
      // corner rule: no slipping diagonally between two blocking tiles
      if (diag && !PASS[y * W + nx] && !PASS[ny * W + x]) return;
      const nc = c + COST[ni] * (diag ? 1.414 : 1);
      if (nc < field[ni]) { field[ni] = nc; push(nc, ni); }
    };
    relax(x + 1, y); relax(x - 1, y); relax(x, y + 1); relax(x, y - 1);
    relax(x + 1, y + 1, 1); relax(x + 1, y - 1, 1); relax(x - 1, y + 1, 1); relax(x - 1, y - 1, 1);
  }
  return field;
}

const fieldAt = (field, x, y) => {
  const [tx, ty] = tileOf(x, y);
  return field[ty * MAP.width + tx];
};

function driveTo(order, u, spec, tx, ty, speedFrac) {
  const want = angTo(u.x, u.y, tx, ty);
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round((d / Math.max(1, spec.turnRate)) * FP), -FP, FP);
  const align = clamp(1 - Math.abs(d) / 900, 0.15, 1);
  order.throttle = Math.round(FP * speedFrac * align);
}

// Follow a cost field downhill by probing a ring of points around the hull.
function followField(order, u, spec, field, speedFrac, goal) {
  const here = fieldAt(field, u.x, u.y);
  if (!isFinite(here)) {
    if (goal) driveTo(order, u, spec, goal[0], goal[1], speedFrac);
    return false;
  }
  if (here < 1.0) { order.throttle = 0; return true; }
  let bestScore = Infinity, bx = u.x, by = u.y;
  const probe = 3.2 * FP;
  for (let k = 0; k < 24; k++) {
    const a = (k / 24) * 2 * Math.PI;
    const px = u.x + Math.cos(a) * probe;
    const py = u.y + Math.sin(a) * probe;
    const [tx, ty] = tileOf(px, py);
    if (!PASS[ty * MAP.width + tx]) continue;
    const turnPenalty = (Math.abs(angDiff(u.heading, angTo(u.x, u.y, px, py))) / TURN) * 0.5;
    const score = fieldAt(field, px, py) + turnPenalty;
    if (score < bestScore) { bestScore = score; bx = px; by = py; }
  }
  if (bestScore === Infinity) return false;
  driveTo(order, u, spec, bx, by, speedFrac);
  return false;
}


// Extract a waypoint path by steepest descent on a cost field. Following real
// waypoints threads city streets far better than probing a ring around the hull.
function extractPath(field, sx, sy) {
  const W = MAP.width, H = MAP.height;
  let [tx, ty] = tileOf(sx, sy);
  const pts = [];
  let lastDir = null;
  for (let step = 0; step < 500; step++) {
    const here = field[ty * W + tx];
    if (!isFinite(here) || here < 0.8) break;
    let best = null, bestVal = here;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = tx + dx, ny = ty + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        if (!PASS[ny * W + nx]) continue;
        if (dx && dy && !PASS[ty * W + nx] && !PASS[ny * W + tx]) continue;
        const v = field[ny * W + nx];
        if (v < bestVal - 1e-6) { bestVal = v; best = [nx, ny, dx, dy]; }
      }
    }
    if (!best) break;
    const dir = best[2] + "," + best[3];
    if (dir !== lastDir || step % 6 === 5) {
      pts.push([tx * FP + FP / 2, ty * FP + FP / 2]);
      lastDir = dir;
    }
    tx = best[0]; ty = best[1];
  }
  pts.push([tx * FP + FP / 2, ty * FP + FP / 2]);
  return pts;
}

function followPath(order, u, spec, field, oi, goal) {
  if (!field) { if (goal) driveTo(order, u, spec, goal[0], goal[1], 1); return false; }
  let p = paths.get(u.id);
  if (!p || p.oi !== oi || p.idx >= p.pts.length) {
    const pts = extractPath(field, u.x, u.y);
    if (!pts.length) { if (goal) driveTo(order, u, spec, goal[0], goal[1], 1); return false; }
    p = { oi, pts, idx: 0 };
    paths.set(u.id, p);
  }
  while (p.idx < p.pts.length && dist(u.x, u.y, p.pts[p.idx][0], p.pts[p.idx][1]) < 1.7 * FP) p.idx++;
  if (p.idx >= p.pts.length) { order.throttle = 0; return true; }
  // aim a little ahead along the path for smooth cornering; paired hulls offset
  // to opposite sides of the path so they do not deadlock nose-to-tail
  const ahead = p.pts[Math.min(p.idx + 1, p.pts.length - 1)];
  const dx = ahead[0] - u.x, dy = ahead[1] - u.y;
  const len = Math.hypot(dx, dy) || 1;
  const side = u.id % 2 === 0 ? 1 : -1;
  const ox = (-dy / len) * side * 0.9 * FP;
  const oy = (dx / len) * side * 0.9 * FP;
  const [otx, oty] = tileOf(ahead[0] + ox, ahead[1] + oy);
  if (PASS[oty * MAP.width + otx]) driveTo(order, u, spec, ahead[0] + ox, ahead[1] + oy, 1);
  else driveTo(order, u, spec, ahead[0], ahead[1], 1);
  return false;
}

// crude line-of-sight: buildings and ruins block direct shells
function losClear(ax, ay, bx, by) {
  const steps = Math.max(2, Math.floor(dist(ax, ay, bx, by) / FP));
  for (let i = 1; i < steps; i++) {
    const x = ax + ((bx - ax) * i) / steps;
    const y = ay + ((by - ay) * i) / steps;
    const [tx, ty] = tileOf(x, y);
    const t = MAP.terrain[ty * MAP.width + tx];
    if (t === 8 || t === 6) return false;
  }
  return true;
}

function facePoint(order, u, spec, tx, ty) {
  const d = angDiff(u.heading, angTo(u.x, u.y, tx, ty));
  // independent-turret hulls only turn when badly angled: steering spreads shots
  const deadband = u.kind === "mbt" || u.kind === "apc" ? 280 : 0;
  order.steer = Math.abs(d) <= deadband
    ? 0
    : clamp(Math.round((d / Math.max(1, spec.turnRate)) * FP), -FP, FP);
  order.throttle = 0;
}

const KIND_VALUE = { missile: 6, artillery: 6, mbt: 5, apc: 4, engineer: 3, scout: 2, drone: 1 };

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "mbt"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every((k) => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    const W = MAP.width, H = MAP.height;
    PASS = new Uint8Array(W * H);
    COST = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      const sp = (R.terrainSpeed[MAP.terrain[i]] ?? 0) / FP;
      PASS[i] = sp > 0 ? 1 : 0;
      COST[i] = sp > 0 ? 1 / sp : 1e9;
    }
    HOME = [MAP.spawns[SIDE][0] * FP + FP / 2, MAP.spawns[SIDE][1] * FP + FP / 2];
    ENEMY_HOME = [MAP.spawns[1 - SIDE][0] * FP + FP / 2, MAP.spawns[1 - SIDE][1] * FP + FP / 2];
    FIELDS = (h.objectives || []).map(() => null);
    FIELD_HOME = null; // built below, only for objectives actually assigned
    memory = new Map();
    stuckUntil = new Map();
    assignment = new Map();
    paths = new Map();

    // Assign hulls: one scout takes the flank nearest our spawn; every other hull
    // goes to the heavy centre as a group. The far flank is the enemy's home point;
    // crossing the map for weight 1 while the centre pays 4 (8 with an APC) is a trap.
    const objs = h.objectives || [];
    const units = (h.units || []).filter((u) => u.alive);
    if (objs.length && units.length) {
      const byWeight = objs.map((o, i) => i).sort((a, b) => objs[b].weight - objs[a].weight);
      const heavy = byWeight[0];
      const flanks = byWeight.slice(1);
      let nearFlank = -1, nd = Infinity;
      for (const oi of flanks) {
        const d = dist(HOME[0], HOME[1], objs[oi].x, objs[oi].y);
        if (d < nd) { nd = d; nearFlank = oi; }
      }
      const scouts = units.filter((u) => u.kind === "scout");
      let flankScout = null, sd = Infinity;
      if (nearFlank >= 0) {
        for (const u of scouts) {
          const d = dist(u.x, u.y, objs[nearFlank].x, objs[nearFlank].y);
          if (d < sd) { sd = d; flankScout = u; }
        }
      }
      for (const u of units) {
        assignment.set(u.id, u === flankScout ? nearFlank : heavy);
      }
    }
    // Build a cost field for EVERY objective: a spare hull may be sent to
    // contest a flank point mid-game (see iAmSpare in tick), and following a
    // null field there threw every tick (200 ladder exceptions in v1).
    for (let oi = 0; oi < objs.length; oi++) {
      FIELDS[oi] = buildField([tileOf(objs[oi].x, objs[oi].y)]);
    }
    FIELD_HOME = buildField([[MAP.spawns[SIDE][0], MAP.spawns[SIDE][1]]]);
  },

  tick(o) {
    const orders = [];
    const mine = o.units.filter((u) => u.alive);
    const contacts = o.contacts || [];
    const objs = o.objectives || [];

    // contact memory with velocity
    const seenNow = new Set();
    for (const c of contacts) {
      seenNow.add(c.id);
      const prev = memory.get(c.id);
      let vx = 0, vy = 0;
      if (c.speed !== undefined && c.heading !== undefined) {
        const a = (c.heading / TURN) * 2 * Math.PI;
        vx = Math.cos(a) * c.speed;
        vy = Math.sin(a) * c.speed;
      } else if (prev && o.tick > prev.tick) {
        const dt = o.tick - prev.tick;
        vx = (c.x - prev.x) / dt;
        vy = (c.y - prev.y) / dt;
        if (dt > 10) { vx *= 0.3; vy *= 0.3; }
      }
      memory.set(c.id, { id: c.id, x: c.x, y: c.y, vx, vy, kind: c.kind, tick: o.tick, hpFrac: c.hpFrac });
    }
    for (const [id, m] of memory) if (o.tick - m.tick > 400) memory.delete(id);
    const visible = contacts.map((c) => ({ ...c, ...(memory.get(c.id) || {}) }));

    // shared focus target (drones are for anti-air guns only)
    let focus = null, focusScore = -Infinity;
    for (const c of visible) {
      if (c.kind === "drone") continue;
      const nearGun = Math.min(...mine.map((g) => dist(g.x, g.y, c.x, c.y)), 1e18);
      let score = (KIND_VALUE[c.kind] || 2) * 2 + (1 - (c.hpFrac ?? FP) / FP) * 7 - nearGun / FP / 5 - (c.kind === 'scout' && (c.hpFrac ?? FP) > FP * 0.6 ? 3 : 0);
      for (const ob of objs) {
        if (dist(c.x, c.y, ob.x, ob.y) <= (ob.radius || 5 * FP)) score += ob.weight * 1.5;
      }
      if (score > focusScore) { focusScore = score; focus = c; }
    }

    const leadPoint = (u, c) => {
      const spec = R.units[u.kind];
      const shell = spec.gun.shellSpeed || FP * 2;
      const flight = dist(u.x, u.y, c.x, c.y) / shell;
      return [Math.round(c.x + (c.vx || 0) * flight), Math.round(c.y + (c.vy || 0) * flight)];
    };
    const laneClear = (u, tx, ty) => {
      for (const f of mine) {
        if (f.id === u.id || f.kind === "drone") continue;
        const vx = tx - u.x, vy = ty - u.y;
        const len2 = vx * vx + vy * vy;
        if (!len2) continue;
        const t = ((f.x - u.x) * vx + (f.y - u.y) * vy) / len2;
        if (t < 0.08 || t > 0.95) continue;
        if (dist(f.x, f.y, u.x + vx * t, u.y + vy * t) < 1.35 * FP) return false;
      }
      return true;
    };
    const shoot = (order, u, c) => {
      const spec = R.units[u.kind];
      if (!spec.gun || spec.gun.mode !== "direct") return;
      const [lx, ly] = leadPoint(u, c);
      order.aimAt = [lx, ly];
      const d = dist(u.x, u.y, c.x, c.y);
      const aimed = Math.abs(angDiff(u.turret, angTo(u.x, u.y, lx, ly))) <= (spec.gun.aimTolerance || 100);
      const steady = Math.abs(u.speed || 0) < FP * 0.02 || d < 12 * FP;
      // conserve finite MBT ammunition: no long shots at healthy scouts
      const worthIt = !(u.kind === "mbt" && c.kind === "scout" && d > 21 * FP && (c.hpFrac ?? FP) > FP * 0.5);
      if (u.reload === 0 && aimed && steady && worthIt && d <= spec.gun.maxRange && laneClear(u, lx, ly) && losClear(u.x, u.y, c.x, c.y)) {
        order.fire = [lx, ly];
      }
    };

    // Who is sitting on which point right now?
    let freshGhost = null;
    for (const m of memory.values()) {
      if (o.tick - m.tick <= 60 && m.kind !== "drone" && !seenNow.has(m.id)) {
        if (!freshGhost || m.tick > freshGhost.tick) freshGhost = m;
      }
    }
    const onPoint = objs.map((ob) =>
      mine.filter((u) => dist(u.x, u.y, ob.x, ob.y) <= (ob.radius || 5 * FP))
    );
    const enemyOnPoint = objs.map((ob) =>
      visible.filter((c) => dist(c.x, c.y, ob.x, ob.y) <= (ob.radius || 5 * FP))
    );

    for (const u of mine) {
      const spec = R.units[u.kind];
      const order = { id: u.id };
      orders.push(order);
      if (!o.canMove) continue;

      // dodge artillery, but only a short hop: points matter more than paint
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (inc.ticks <= 26 && dist(u.x, u.y, inc.x, inc.y) < 3.6 * FP) {
          const a = Math.atan2(u.y - inc.y, u.x - inc.x);
          driveTo(order, u, spec, u.x + Math.cos(a) * 6 * FP, u.y + Math.sin(a) * 6 * FP, 1);
          dodging = true;
          break;
        }
      }
      if (dodging) continue;

      if (u.blocked) stuckUntil.set(u.id, o.tick + 12);
      if ((stuckUntil.get(u.id) || 0) > o.tick) {
        order.throttle = -FP;
        order.steer = (u.id % 2 === 0 ? 1 : -1) * FP;
        continue;
      }

      // pick this hull's target: focus, or a drone for anti-air guns
      let tgt = focus;
      if (spec.gun && spec.gun.antiAir) {
        const drone = visible.find((c) => c.kind === "drone");
        if (drone && dist(u.x, u.y, drone.x, drone.y) <= spec.gun.maxRange) tgt = drone;
      }
      if (tgt) shoot(order, u, tgt);
      else if (u.kind === "mbt" && u.reload === 0) {
        const ghost = freshGhost;
        if (ghost) {
          const gd = dist(u.x, u.y, ghost.x, ghost.y);
          if (gd < 24 * FP && losClear(u.x, u.y, ghost.x, ghost.y)) {
            const gx = Math.round(ghost.x + ghost.vx * (o.tick - ghost.tick));
            const gy = Math.round(ghost.y + ghost.vy * (o.tick - ghost.tick));
            order.aimAt = [gx, gy];
            if (Math.abs(angDiff(u.turret, angTo(u.x, u.y, gx, gy))) <= 100 &&
                Math.abs(u.speed || 0) < FP * 0.02 && laneClear(u, gx, gy)) {
              order.fire = [gx, gy];
            }
          }
        }
      }

      // resupply only when truly dry
      if (u.ammo === 0) {
        if (!followPath(order, u, spec, FIELD_HOME, -1, HOME) && dist(u.x, u.y, HOME[0], HOME[1]) < 2.5 * FP) {
          order.throttle = 0;
        }
        continue;
      }

      // Decide where to sit. Default: assigned point. If our point is safely ours
      // and another point is enemy-held with nobody of ours on it, the nearest
      // spare hull (scouts first) goes to contest it.
      let oi = assignment.get(u.id);
      if (oi === undefined || !objs[oi]) oi = 0;
      const myObj = objs[oi];
      const spareHere = onPoint[oi] && onPoint[oi].length >= 2 && enemyOnPoint[oi].length === 0;
      // Only ONE spare hull contests a flank; sending every hull abandons the
      // heavy point we already hold (v1 sent all three, when it did not throw).
      const spareIds = onPoint[oi] ? onPoint[oi].map((v) => v.id).sort((a, b) => a - b) : [];
      const iAmSpare = spareHere && u.id === spareIds[0] &&
        (u.kind === "scout" || onPoint[oi].length >= 3);
      if (iAmSpare) {
        let bestOi = -1, bestVal = 0;
        objs.forEach((ob, i) => {
          if (i === oi) return;
          const enemyHeld = ob.owner === 1 - SIDE || enemyOnPoint[i].length > 0;
          if (enemyHeld && onPoint[i].length === 0) {
            const v = ob.weight * 100 - dist(u.x, u.y, ob.x, ob.y) / FP;
            if (v > bestVal) { bestVal = v; bestOi = i; }
          }
        });
        if (bestOi >= 0) oi = bestOi;
      }
      const ob = objs[oi];
      if (!ob) continue;
      const radius = ob.radius || 5 * FP;
      const dObj = dist(u.x, u.y, ob.x, ob.y);
      const contested = enemyOnPoint[oi].length > 0;

      if (dObj > radius * 0.85) {
        // travel as a group: fast hulls do not arrive at the centre alone
        if (u.kind === "mbt" && focus) {
          const fd = dist(u.x, u.y, focus.x, focus.y);
          if (fd < 12 * FP) {
            facePoint(order, u, spec, focus.x, focus.y);
            order.throttle = -Math.round(FP * 0.55);
            continue;
          }
          const apcOnPoint = visible.some((c) => c.kind === "apc" && dist(c.x, c.y, ob.x, ob.y) <= (ob.radius || 5 * FP));
          if (fd < 19 * FP && u.reload <= 24 && !apcOnPoint && losClear(u.x, u.y, focus.x, focus.y)) {
            facePoint(order, u, spec, focus.x, focus.y);
            continue;
          }
        }
        followPath(order, u, spec, FIELDS[oi], oi, [ob.x, ob.y]);
        continue;
      }

      // On the point: stay inside the radius, keep front armour to the threat,
      // and shuffle to the far side of the circle from the nearest enemy gun.
      const threat = visible
        .filter((c) => c.kind !== "drone")
        .sort((a, b) => dist(u.x, u.y, a.x, a.y) - dist(u.x, u.y, b.x, b.y))[0];
      if (threat && contested && !losClear(u.x, u.y, threat.x, threat.y) &&
          dist(u.x, u.y, threat.x, threat.y) > 9 * FP) {
        // enemy is on our point but a building hides them: close in for a shot
        driveTo(order, u, spec, threat.x, threat.y, 0.9);
      } else if (threat && dist(u.x, u.y, threat.x, threat.y) < 26 * FP) {
        // desired spot: inside the circle, away from the threat, APC nearer centre
        const keep = u.kind === "apc" ? radius * 0.35 : radius * 0.62;
        const a = Math.atan2(ob.y - threat.y, ob.x - threat.x);
        const lat = u.kind === "mbt" ? (u.id % 2 === 0 ? 1 : -1) * radius * 0.45 : 0;
        const sx = ob.x + Math.cos(a) * keep - Math.sin(a) * lat;
        const sy = ob.y + Math.sin(a) * keep + Math.cos(a) * lat;
        if (dist(u.x, u.y, sx, sy) > 2.2 * FP && u.reload > 12) {
          driveTo(order, u, spec, sx, sy, 0.85);
        } else {
          facePoint(order, u, spec, threat.x, threat.y);
        }
      } else {
        // quiet point: face the enemy side, drift to centre-ish
        if (dObj > radius * 0.45) driveTo(order, u, spec, ob.x, ob.y, 0.55);
        else facePoint(order, u, spec, ENEMY_HOME[0], ENEMY_HOME[1]);
        if (!tgt) order.aimAt = [Math.round(ENEMY_HOME[0]), Math.round(ENEMY_HOME[1])];
      }
      void contested;
    }
    return { units: orders };
  },
};
