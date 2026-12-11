// One Image: The Fridge at 3 A.M. — "The Cake Pretends It Was Never Touched".
// A program that draws ONE flat-vector illustration (1024x1024 PNG) with its own
// tiny SDF rasterizer + PNG encoder. No dependencies, no network, no randomness
// (fixed-seed PRNG only), so the run is fully deterministic.
// The scene: inside a fridge at 3 a.m., a cake in sunglasses and a fake moustache
// pretends its missing slice never happened — while the slice sits served on its
// own plate with a fork, crumbs on the plate, a strawberry points in shock, the
// milk whispers, and three watchers stare down from the top shelf. No words.
// Entry: node main.ts  ->  $MAKEFUN_OUTPUT_DIR/entry.png (default /output/entry.png)
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";

const LW = 1024;
const LH = 1024;
const SS = 2; // supersample factor (render 2048, downsample to 1024)
const W = LW * SS;
const H = LH * SS;
const img = new Uint8ClampedArray(W * H * 4);

// ---- deterministic PRNG (fixed seed) ----
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261211);

type RGBA = [number, number, number, number]; // r,g,b 0..255, a 0..1
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
function mix(c1: RGBA, c2: RGBA, t: number): RGBA {
  return [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t), lerp(c1[3], c2[3], t)];
}

// ---- pixel blending ----
function blendPx(x: number, y: number, r: number, g: number, b: number, a: number): void {
  if (a <= 0 || x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  const ia = 1 - a;
  img[i] = r * a + img[i] * ia;
  img[i + 1] = g * a + img[i + 1] * ia;
  img[i + 2] = b * a + img[i + 2] * ia;
  img[i + 3] = 255;
}

// Generic SDF painter: dist in logical units (negative inside), 1-device-px AA edge.
function paint(
  x0: number, y0: number, x1: number, y1: number,
  dist: (x: number, y: number) => number,
  col: (x: number, y: number) => RGBA | null,
): void {
  const dx0 = Math.max(0, Math.floor(x0 * SS));
  const dy0 = Math.max(0, Math.floor(y0 * SS));
  const dx1 = Math.min(W - 1, Math.ceil(x1 * SS));
  const dy1 = Math.min(H - 1, Math.ceil(y1 * SS));
  for (let py = dy0; py <= dy1; py++) {
    const y = (py + 0.5) / SS;
    for (let px = dx0; px <= dx1; px++) {
      const x = (px + 0.5) / SS;
      const d = dist(x, y);
      if (d > 0.5 / SS) continue;
      const c = col(x, y);
      if (!c) continue;
      const edge = clamp(0.5 - d * SS, 0, 1);
      blendPx(px, py, c[0], c[1], c[2], c[3] * edge);
    }
  }
}

// Soft painter: per-pixel colour/alpha, no hard edge (gradients, glows, vignette).
function soft(
  x0: number, y0: number, x1: number, y1: number,
  col: (x: number, y: number) => RGBA | null,
): void {
  const dx0 = Math.max(0, Math.floor(x0 * SS));
  const dy0 = Math.max(0, Math.floor(y0 * SS));
  const dx1 = Math.min(W - 1, Math.ceil(x1 * SS));
  const dy1 = Math.min(H - 1, Math.ceil(y1 * SS));
  for (let py = dy0; py <= dy1; py++) {
    const y = (py + 0.5) / SS;
    for (let px = dx0; px <= dx1; px++) {
      const x = (px + 0.5) / SS;
      const c = col(x, y);
      if (!c || c[3] <= 0) continue;
      blendPx(px, py, c[0], c[1], c[2], c[3]);
    }
  }
}

// ---- signed-distance helpers (logical coords) ----
function dCircle(cx: number, cy: number, r: number): (x: number, y: number) => number {
  return (x, y) => Math.hypot(x - cx, y - cy) - r;
}
function dEllipse(
  cx: number, cy: number, rx: number, ry: number, rot = 0,
): (x: number, y: number) => number {
  const c = Math.cos(-rot);
  const s = Math.sin(-rot);
  return (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const ux = (dx * c - dy * s) / rx;
    const uy = (dx * s + dy * c) / ry;
    return (Math.hypot(ux, uy) - 1) * Math.min(rx, ry);
  };
}
function dRRect(x: number, y: number, w: number, h: number, r: number): (x: number, y: number) => number {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const hx = w / 2 - r;
  const hy = h / 2 - r;
  return (px, py) => {
    const qx = Math.abs(px - cx) - hx;
    const qy = Math.abs(py - cy) - hy;
    const ox = Math.max(qx, 0);
    const oy = Math.max(qy, 0);
    return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
  };
}
function dSeg(x0: number, y0: number, x1: number, y1: number, half: number): (x: number, y: number) => number {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  return (x, y) => {
    let t = len2 === 0 ? 0 : ((x - x0) * dx + (y - y0) * dy) / len2;
    t = clamp(t, 0, 1);
    const px = x0 + dx * t;
    const py = y0 + dy * t;
    return Math.hypot(x - px, y - py) - half;
  };
}
function dPoly(pts: Array<[number, number]>): (x: number, y: number) => number {
  return (x, y) => {
    let inside = false;
    let minD = Infinity;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
      const d = dSeg(xi, yi, xj, yj, 0)(x, y);
      if (d < minD) minD = d;
    }
    return inside ? -minD : minD;
  };
}

// ---- shape wrappers ----
function solid(c: RGBA): (x: number, y: number) => RGBA {
  return () => c;
}
function disc(cx: number, cy: number, r: number, c: RGBA | ((x: number, y: number) => RGBA)): void {
  const f = typeof c === "function" ? c : solid(c);
  paint(cx - r - 1, cy - r - 1, cx + r + 1, cy + r + 1, dCircle(cx, cy, r), f);
}
function ell(
  cx: number, cy: number, rx: number, ry: number, rot: number,
  c: RGBA | ((x: number, y: number) => RGBA),
): void {
  const f = typeof c === "function" ? c : solid(c);
  paint(cx - rx - ry - 1, cy - rx - ry - 1, cx + rx + ry + 1, cy + rx + ry + 1, dEllipse(cx, cy, rx, ry, rot), f);
}
function rr(
  x: number, y: number, w: number, h: number, r: number,
  c: RGBA | ((x: number, y: number) => RGBA),
): void {
  const f = typeof c === "function" ? c : solid(c);
  paint(x - 1, y - 1, x + w + 1, y + h + 1, dRRect(x, y, w, h, r), f);
}
function seg(
  x0: number, y0: number, x1: number, y1: number, w: number,
  c: RGBA | ((x: number, y: number) => RGBA),
): void {
  const f = typeof c === "function" ? c : solid(c);
  const m = w / 2 + 1;
  paint(Math.min(x0, x1) - m, Math.min(y0, y1) - m, Math.max(x0, x1) + m, Math.max(y0, y1) + m, dSeg(x0, y0, x1, y1, w / 2), f);
}
function poly(pts: Array<[number, number]>, c: RGBA | ((x: number, y: number) => RGBA)): void {
  const f = typeof c === "function" ? c : solid(c);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  paint(x0 - 1, y0 - 1, x1 + 1, y1 + 1, dPoly(pts), f);
}
// Arc stroke: polyline through arc points (round caps via seg()).
function arc(cx: number, cy: number, r: number, a0: number, a1: number, w: number, c: RGBA): void {
  const n = Math.max(4, Math.ceil(Math.abs(a1 - a0) * r / 6));
  let px = cx + r * Math.cos(a0);
  let py = cy + r * Math.sin(a0);
  for (let i = 1; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    const qx = cx + r * Math.cos(a);
    const qy = cy + r * Math.sin(a);
    seg(px, py, qx, qy, w, c);
    px = qx;
    py = qy;
  }
}
// Vertical gradient rect (opaque).
function vgrad(x: number, y: number, w: number, h: number, stops: Array<[number, RGBA]>): void {
  soft(x, y, x + w, y + h, (px, py) => {
    const t = clamp((py - y) / h, 0, 1);
    let a = stops[0];
    let b = stops[stops.length - 1];
    for (let i = 0; i < stops.length - 1; i++) {
      if (t >= stops[i][0] && t <= stops[i + 1][0]) { a = stops[i]; b = stops[i + 1]; break; }
    }
    const tt = b[0] === a[0] ? 0 : clamp((t - a[0]) / (b[0] - a[0]), 0, 1);
    const m = mix(a[1], b[1], tt);
    return [m[0], m[1], m[2], 1];
  });
}

// ---- palette ----
const INK: RGBA = [38, 32, 44, 1];
const BULB: RGBA = [255, 240, 190, 1];
const WHITE: RGBA = [250, 250, 246, 1];

// ---- small face helpers (no text anywhere in the image) ----
function eye(cx: number, cy: number, r: number, lookX: number, lookY: number): void {
  ell(cx, cy, r, r * 1.25, 0, WHITE);
  disc(cx + lookX * r * 0.45, cy + lookY * r * 0.45, r * 0.52, INK);
  disc(cx + lookX * r * 0.45 - r * 0.18, cy + lookY * r * 0.45 - r * 0.2, r * 0.16, WHITE);
}
function closedEye(cx: number, cy: number, r: number): void {
  arc(cx, cy, r, Math.PI * 0.15, Math.PI * 0.85, 5, INK);
}
function smile(cx: number, cy: number, r: number, open = false): void {
  if (open) {
    ell(cx, cy + r * 0.25, r * 0.55, r * 0.42, 0, [90, 30, 40, 1]);
  } else {
    arc(cx, cy, r, Math.PI * 0.15, Math.PI * 0.85, 5, INK);
  }
}

// ---- the fridge shell: dark kitchen, glowing interior, bulb, clock, shelves ----
function fridgeShell(): void {
  // dark kitchen outside
  vgrad(0, 0, LW, LH, [[0, [7, 10, 26, 1]], [1, [4, 6, 16, 1]]]);
  // fridge door frame
  rr(44, 32, 936, 952, 30, [22, 30, 56, 1]);
  // interior back wall: warm at the bulb, cool blue at the floor
  soft(60, 48, 964, 968, (x, y) => {
    const t = clamp((y - 48) / 920, 0, 1);
    const top: RGBA = [255, 232, 182, 1];
    const mid: RGBA = [238, 222, 180, 1];
    const bot: RGBA = [150, 185, 205, 1];
    const m = t < 0.45 ? mix(top, mid, t / 0.45) : mix(mid, bot, (t - 0.45) / 0.55);
    return m;
  });
  // side shading (walls curve away from the light)
  soft(60, 48, 964, 968, (x, y) => {
    const edge = Math.min(x - 60, 964 - x) / 180;
    const a = clamp(0.28 - edge * 0.28, 0, 0.28);
    return [30, 50, 80, a];
  });
  // bulb glow
  soft(60, 48, 964, 968, (x, y) => {
    const d = Math.hypot(x - 512, y - 96) / 430;
    const a = Math.max(0, 1 - d) * 0.5;
    return [255, 226, 150, a * a];
  });
  // light cone from the bulb
  poly([[468, 108], [556, 108], [730, 720], [294, 720]], [255, 226, 150, 0.07]);
  // bulb fixture + bulb
  rr(468, 50, 88, 26, 8, [70, 70, 84, 1]);
  disc(512, 92, 24, BULB);
  disc(512, 92, 24, [255, 255, 255, 0.25]);
  // wall clock: hands at 3:00, no numbers, no words
  disc(856, 172, 46, [40, 44, 60, 1]);
  disc(856, 172, 41, [255, 253, 244, 1]);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const r0 = i % 3 === 0 ? 33 : 36;
    seg(856 + r0 * Math.cos(a), 172 + r0 * Math.sin(a), 856 + 38 * Math.cos(a), 172 + 38 * Math.sin(a), 3, INK);
  }
  seg(856, 172, 856 + 24, 172, 6, INK); // hour hand -> 3
  seg(856, 172, 856, 172 - 32, 4, INK); // minute hand -> 12
  disc(856, 172, 5, INK);
  // shelves
  for (const sy of [428, 712]) {
    rr(88, sy, 848, 20, 6, [238, 246, 250, 1]);
    seg(88, sy + 2, 936, sy + 2, 3, [255, 255, 255, 1]);
    soft(88, sy + 20, 936, sy + 34, () => [40, 60, 85, 0.18]);
  }
  // condensation dots on the back wall (fixed-seed, subtle)
  for (let i = 0; i < 26; i++) {
    const x = 110 + rnd() * 800;
    const y = 120 + rnd() * 780;
    disc(x, y, 2 + rnd() * 2.5, [255, 255, 255, 0.14]);
  }
}

// ---- top shelf: the watchers, awake and looking down at the cake ----
function topShelf(): void {
  // jam jar awake, staring down
  rr(168, 330, 96, 98, 14, [196, 62, 62, 1]);
  rr(168, 330, 96, 98, 14, [255, 255, 255, 0.12]);
  rr(176, 312, 80, 22, 8, [120, 90, 60, 1]);
  eye(196, 372, 10, 0.6, 1);
  eye(232, 372, 10, 0.6, 1);
  smile(214, 396, 10, true);
  // cheese wedge awake, staring down
  poly([[430, 428], [590, 428], [560, 330], [470, 330]], [244, 196, 66, 1]);
  disc(505, 392, 7, [210, 160, 40, 1]);
  disc(540, 372, 5, [210, 160, 40, 1]);
  eye(498, 388, 10, 0.4, 1);
  eye(530, 388, 10, 0.4, 1);
  smile(514, 406, 10, true);
  // yogurt cup awake, staring down
  poly([[700, 428], [790, 428], [778, 348], [712, 348]], [240, 240, 235, 1]);
  rr(706, 336, 78, 18, 8, [90, 140, 200, 1]);
  eye(730, 388, 9, -0.4, 1);
  eye(760, 388, 9, -0.4, 1);
  smile(745, 404, 9, true);
}

// ---- middle shelf: the cake, pretending it was never touched ----
function cakeScene(): void {
  // warm light pool on the cake
  soft(300, 460, 724, 716, (x, y) => {
    const d = Math.hypot((x - 512) / 230, (y - 600) / 130);
    const a = Math.max(0, 1 - d) * 0.16;
    return [255, 220, 140, a];
  });
  // strawberry witness (left): pointing at the cake, shocked
  ell(196, 606, 52, 62, -0.15, [214, 58, 58, 1]);
  poly([[168, 548], [224, 548], [196, 516]], [90, 170, 80, 1]);
  disc(176, 580, 4, [255, 200, 190, 1]);
  disc(214, 596, 4, [255, 200, 190, 1]);
  disc(196, 620, 4, [255, 200, 190, 1]);
  disc(210, 566, 4, [255, 200, 190, 1]);
  eye(178, 590, 11, 1, 0.3);
  eye(214, 590, 11, 1, 0.3);
  smile(196, 622, 12, true);
  seg(240, 620, 300, 590, 12, [214, 58, 58, 1]); // pointing arm
  disc(300, 590, 8, [214, 58, 58, 1]);
  // milk witness (right): hand over its mouth, whispering
  rr(800, 560, 96, 140, 14, [250, 250, 246, 1]);
  rr(800, 560, 96, 22, 10, [70, 130, 200, 1]);
  eye(824, 606, 10, -1, 0);
  eye(860, 606, 10, -1, 0);
  smile(842, 632, 11, true);
  seg(884, 640, 852, 616, 11, [198, 204, 214, 1]); // hand to mouth (grey-blue so it reads on white)
  disc(852, 616, 7, [198, 204, 214, 1]);
  // plate under the cake
  ell(512, 692, 252, 34, 0, [240, 240, 235, 1]);
  ell(512, 688, 252, 34, 0, [252, 252, 248, 1]);
  // THE CAKE: big, frosted, wearing sunglasses + a fake moustache,
  // a whole wedge missing from its right side
  rr(360, 500, 240, 186, 22, [255, 236, 220, 1]); // sponge body
  rr(360, 500, 240, 40, 20, [255, 150, 175, 1]); // pink frosting top
  // frosting drips
  disc(392, 542, 14, [255, 150, 175, 1]);
  disc(440, 550, 16, [255, 150, 175, 1]);
  disc(496, 544, 13, [255, 150, 175, 1]);
  disc(548, 548, 15, [255, 150, 175, 1]);
  // cherry on top
  disc(440, 486, 14, [214, 58, 58, 1]);
  seg(440, 474, 456, 456, 4, [60, 140, 70, 1]);
  // cut face: the missing wedge, layers exposed (right side of the body)
  rr(560, 520, 40, 166, 6, [196, 130, 80, 1]); // sponge layer
  rr(560, 556, 40, 18, 6, [255, 190, 200, 1]); // cream layer
  rr(560, 612, 40, 18, 6, [255, 190, 200, 1]);
  // the missing slice, served on its own little plate to the right
  ell(724, 682, 66, 14, 0, [240, 240, 235, 1]);
  poly([[690, 682], [758, 682], [742, 622], [706, 622]], [196, 130, 80, 1]);
  poly([[690, 682], [758, 682], [750, 652], [698, 652]], [255, 190, 200, 1]);
  poly([[706, 622], [742, 622], [738, 606], [710, 606]], [255, 150, 175, 1]);
  disc(724, 600, 8, [214, 58, 58, 1]);
  // fork beside the slice, with crumbs on it
  seg(790, 640, 790, 690, 6, [180, 185, 195, 1]);
  seg(784, 640, 784, 664, 4, [180, 185, 195, 1]);
  seg(790, 640, 790, 664, 4, [180, 185, 195, 1]);
  seg(796, 640, 796, 664, 4, [180, 185, 195, 1]);
  // crumbs scattered on the plate: the evidence
  disc(392, 690, 5, [196, 130, 80, 1]);
  disc(420, 696, 4, [196, 130, 80, 1]);
  disc(636, 694, 5, [255, 150, 175, 1]);
  disc(660, 688, 4, [196, 130, 80, 1]);
  disc(778, 694, 4, [196, 130, 80, 1]);
  disc(800, 690, 4, [255, 150, 175, 1]);
  // sunglasses on the cake face
  rr(392, 560, 56, 34, 10, [30, 30, 38, 1]);
  rr(472, 560, 56, 34, 10, [30, 30, 38, 1]);
  seg(448, 574, 472, 574, 7, [30, 30, 38, 1]);
  seg(400, 568, 424, 566, 4, [255, 255, 255, 0.7]);
  seg(480, 568, 504, 566, 4, [255, 255, 255, 0.7]);
  // fake moustache
  ell(436, 626, 26, 10, 0.25, [52, 40, 34, 1]);
  ell(488, 626, 26, 10, -0.25, [52, 40, 34, 1]);
  // smug little smile under the moustache
  arc(462, 646, 14, Math.PI * 0.15, Math.PI * 0.85, 5, INK);
  // cake arms, folded nonchalantly
  seg(360, 620, 322, 648, 12, [255, 236, 220, 1]);
  seg(600, 620, 638, 648, 12, [255, 236, 220, 1]);
}

// ---- bottom shelf: more sleepers ----
function bottomShelf(): void {
  // milk carton lying down, tucked under a lettuce-leaf blanket
  rr(150, 892, 180, 66, 14, [250, 250, 246, 1]);
  rr(150, 914, 180, 22, 8, [70, 130, 200, 1]); // label stripe
  rr(150, 892, 26, 66, 10, [70, 130, 200, 1]); // cap end
  poly([[196, 892], [232, 892], [214, 862]], [70, 110, 190, 1]); // nightcap
  disc(214, 858, 7, [250, 250, 245, 1]);
  closedEye(256, 922, 9);
  closedEye(290, 922, 9);
  ell(268, 950, 78, 20, 0, [110, 180, 90, 1]); // lettuce blanket
  // eggs in their carton, asleep
  rr(420, 918, 190, 44, 10, [150, 105, 60, 1]);
  ell(462, 906, 26, 34, 0, [252, 240, 214, 1]);
  ell(515, 900, 26, 34, 0, [252, 240, 214, 1]);
  ell(568, 906, 26, 34, 0, [252, 240, 214, 1]);
  closedEye(456, 902, 7);
  closedEye(509, 896, 7);
  closedEye(562, 902, 7);
  // carrot lying down with a blanket
  poly([[700, 940], [860, 918], [858, 942], [706, 956]], [232, 122, 44, 1]);
  poly([[856, 918], [884, 892], [892, 918], [872, 936]], [90, 170, 80, 1]);
  closedEye(748, 928, 8);
  closedEye(782, 924, 8);
  ell(800, 946, 60, 14, 0.1, [110, 180, 90, 1]); // blanket
}

// ---- vignette: dark corners, focus stays on the cake ----
function vignette(): void {
  soft(0, 0, LW, LH, (x, y) => {
    const dx = (x - 512) / 512;
    const dy = (y - 512) / 512;
    const d = Math.hypot(dx, dy);
    const a = clamp((d - 0.72) * 0.9, 0, 0.5);
    return [4, 6, 18, a];
  });
}

// ---- PNG encoding (truecolour, filter 0, zlib level 9) ----
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function encodePNG(): Buffer {
  // downsample 2x2 box -> 1024x1024 RGBA
  const out = Buffer.alloc(LW * LH * 4);
  for (let y = 0; y < LH; y++) {
    for (let x = 0; x < LW; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const i = (((y * SS + sy) * W + (x * SS + sx)) * 4);
          r += img[i];
          g += img[i + 1];
          b += img[i + 2];
        }
      }
      const o = (y * LW + x) * 4;
      out[o] = Math.round(r / 4);
      out[o + 1] = Math.round(g / 4);
      out[o + 2] = Math.round(b / 4);
      out[o + 3] = 255;
    }
  }
  const raw = Buffer.alloc(LH * (1 + LW * 4));
  for (let y = 0; y < LH; y++) {
    raw[y * (1 + LW * 4)] = 0;
    out.copy(raw, y * (1 + LW * 4) + 1, y * LW * 4, (y + 1) * LW * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(LW, 0);
  ihdr.writeUInt32BE(LH, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function main(): void {
  fridgeShell();
  topShelf();
  cakeScene();
  bottomShelf();
  vignette();
  const png = encodePNG();
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  mkdirSync(outDir, { recursive: true });
  writeFileSync(`${outDir}/entry.png`, png);
  console.log(`wrote ${outDir}/entry.png (${png.length} bytes, ${LW}x${LH})`);
}

main();
