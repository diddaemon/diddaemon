// Generates the landing scene, Ogham, runes, plait and app ridge strips.
// Usage: node web/landing/art/gen.mjs. Rewrites the landing page and the theme SVGs from
// landing.template.html; edit the art here, never the generated files.
import { readFileSync, writeFileSync } from "node:fs";
const repo = new URL("../../..", import.meta.url).pathname.replace(/\/$/, "");
const here = new URL(".", import.meta.url).pathname;
const r = (n) => Math.round(n);
const r1 = (n) => Math.round(n * 10) / 10;

// ---------- seeded rng ----------
let seed = 7;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

// ---------- ridges ----------
// Points: [x,y] straight, or [x,y,cx,cy] reached by a quadratic from the previous point.
const R1 = [[0, 262], [60, 250], [110, 256], [170, 236], [205, 242], [262, 220], [300, 232],
  [350, 226], [410, 246], [470, 238], [540, 256], [600, 248], [660, 262], [720, 246], [770, 250],
  [830, 232], [880, 224], [912, 214], [948, 204], [982, 190], [1012, 204], [1040, 214],
  [1068, 210], [1110, 232], [1170, 224], [1230, 246], [1290, 236], [1350, 256], [1400, 248],
  [1440, 256]];
const R2 = [[0, 346], [50, 334], [100, 340], [150, 322], [190, 328], [240, 310], [280, 318],
  [330, 300], [370, 306], [410, 284], [446, 262], [474, 280], [500, 290], [530, 286],
  [570, 308], [620, 316], [680, 332], [740, 324], [800, 338], [860, 328], [920, 342], [980, 322],
  [1040, 316], [1090, 298], [1130, 306], [1180, 288], [1220, 298], [1270, 316], [1330, 308],
  [1390, 328], [1440, 320]];
const R3 = [[0, 404], [80, 392, 40, 394], [160, 400], [240, 384, 200, 382], [320, 392],
  [400, 378, 360, 376], [480, 394], [560, 388, 520, 384], [640, 402], [720, 394, 680, 392],
  [800, 410], [880, 398, 840, 396], [960, 404], [1040, 390, 1000, 388], [1120, 396],
  [1200, 380, 1160, 378], [1280, 392], [1360, 384, 1320, 380], [1440, 396]];
const R4 = [[0, 452], [90, 444], [180, 456], [270, 448], [360, 466], [450, 474], [540, 466],
  [620, 476], [700, 462], [780, 452], [860, 460], [940, 468], [1020, 456], [1100, 446],
  [1180, 452], [1260, 440], [1350, 448], [1440, 436]];
const R5 = [[0, 486], [80, 490], [160, 498], [240, 506], [330, 520], [420, 538], [500, 546],
  [580, 536], [660, 516], [740, 496], [800, 484], [840, 476], [880, 474], [920, 478],
  [980, 490], [1060, 498], [1140, 494], [1220, 486], [1300, 478], [1380, 472], [1440, 468]];

const ridgePath = (pts, bottom = 660) => {
  let d = `M-40,${pts[0][1]}L${pts[0][0]},${pts[0][1]}`;
  for (const p of pts.slice(1)) {
    d += p.length === 4 ? `Q${p[2]},${p[3]} ${p[0]},${p[1]}` : `L${p[0]},${p[1]}`;
  }
  const last = pts[pts.length - 1];
  return d + `L1480,${last[1]}L1480,${bottom}L-40,${bottom}Z`;
};
const ground = (pts, x) => {
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    if (x <= x1) return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
  }
  return pts[pts.length - 1][1];
};

// Shadowed faces: from a peak down its far-from-the-sun flank to a spur below it.
// Shadowed faces on the two big summits: the crest down to the next notch, back up a spur.
const facets = (pts, peaks, depth) =>
  peaks.map(([i, side]) => {
    const p = pts[i], q = pts[i + side], q2 = pts[i + 2 * side];
    const spur = [p[0] + side * 3, p[1] + depth];
    return `M${p[0]},${p[1]}L${q[0]},${q[1]}L${q2[0]},${q2[1]}L${spur[0]},${spur[1]}Z`;
  }).join("");

// ---------- spruce ----------
const spruce = () => {
  const tiers = 9, right = [];
  for (let i = 0; i < tiers; i++) {
    const t = i / (tiers - 1);
    const tipY = -92 + t * 78; // -92 .. -14
    const w = 3 + 15 * Math.pow(t, .85);
    const notch = [w * .38, tipY - 7];
    right.push(`L${r1(notch[0])},${r1(notch[1])}Q${r1(w * .8)},${r1(tipY - 2)} ${r1(w)},${r1(tipY)}`);
  }
  // Build left side from bottom to top explicitly.
  let l = "";
  for (let i = tiers - 1; i >= 0; i--) {
    const t = i / (tiers - 1);
    const tipY = -92 + t * 78;
    const wl = (3 + 15 * Math.pow(t, .85)) * (i % 2 ? 1.06 : .94);
    l += `L${r1(-wl)},${r1(tipY + 1)}Q${r1(-wl * .8)},${r1(tipY - 1)} ${r1(-wl * .38)},${r1(tipY - 7)}`;
  }
  return `M0,-100${right.join("")}L2.2,-12L2.2,0L-2.2,0L-2.2,-12${l}Z`;
};

// Clumps: [centre x, count, max scale, ridge, spread]
const clumps = [
  [60, 6, 1.5, R5, 120], [250, 4, 1.05, R5, 80], [705, 5, 1.15, R5, 120],
  [1075, 4, .95, R5, 90], [1250, 7, 1.4, R5, 150], [1410, 4, 1.5, R5, 70],
];
const midClumps = [[170, 4, .5, R4, 70], [760, 3, .42, R4, 50], [1170, 5, .55, R4, 90],
  [470, 3, .38, R4, 40]];
const place = (list) => {
  const uses = [];
  for (const [cx, n, smax, pts, spread] of list) {
    const trees = [];
    for (let k = 0; k < n; k++) {
      const off = (k - (n - 1) / 2) / Math.max(1, (n - 1) / 2); // -1..1
      const x = cx + off * spread / 2 + (rand() - .5) * spread * .25;
      const s = smax * (1 - Math.abs(off) * .45) * (.8 + rand() * .3);
      trees.push([x, Math.max(.35, s)]);
    }
    trees.sort((a, b) => a[1] - b[1]); // small behind, big in front
    for (const [x, s] of trees) {
      const y = ground(pts, x) + 3 + s * 2;
      const flip = rand() < .45 ? -1 : 1;
      uses.push(`<use href="#spruce" transform="translate(${r(x)} ${r(y)}) scale(${r1(s * flip)} ${r1(s)})"/>`);
    }
  }
  return uses.join("");
};
const tiny = () => {
  const uses = [];
  for (let k = 0; k < 22; k++) {
    const x = 60 + k * 62 + (rand() - .5) * 30;
    if (x > 820 && x < 900) continue; // keep a gap above the stone
    const s = .25 + rand() * .15;
    uses.push(`<use href="#spruce" transform="translate(${r(x)} ${r(ground(R3, x) + 4)}) scale(${r1(s)})"/>`);
  }
  return uses.join("");
};

// ---------- birds ----------
const bird = (x, y, s) =>
  `M${x - 7 * s},${y - 2 * s}Q${x - 3 * s},${y - 4 * s} ${x},${y}Q${x + 3 * s},${y - 4 * s} ${x + 7 * s},${y - 2 * s}`;

// ---------- the scene ----------
const lg = (id, a, b, x2 = 0, y2 = 1) =>
  `<linearGradient id="${id}" x1="0" y1="0" x2="${x2}" y2="${y2}"><stop offset="0" class="${a}"/><stop offset="1" class="${b}"/></linearGradient>`;
const mistG = `<linearGradient id="g-mist" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="mist-stop" stop-opacity="0"/><stop offset=".5" class="mist-stop"/><stop offset="1" class="mist-stop" stop-opacity="0"/></linearGradient>`;
const scene = `<svg class="scene" viewBox="0 0 1440 600" preserveAspectRatio="xMidYMax slice" aria-hidden="true" focusable="false">
<defs>
<radialGradient id="g-halo"><stop offset="0" class="halo-a"/><stop offset="1" class="halo-b"/></radialGradient>
${lg("g-r1", "r1a", "r1b")}${lg("g-r2", "r2a", "r2b")}${lg("g-r3", "r3a", "r3b")}${lg("g-r4", "r4a", "r4b")}${lg("g-r5", "r5a", "r5b")}
${lg("g-facet", "facet-a", "facet-b")}${lg("g-stone", "stone-a", "stone-b", 1, 0)}${lg("g-fade", "fade-a", "fade-b")}
${mistG}
<path id="spruce" d="${spruce()}"/>
</defs>
<g class="layer layer-sky"><circle class="halo" cx="940" cy="150" r="170"/><circle class="orb" cx="940" cy="150" r="46"/>
<path class="birds" d="${bird(842, 118, 1.3)}${bird(872, 102, 1)}${bird(866, 136, .8)}"/></g>
<g class="layer layer-1"><path class="ridge ridge-1" d="${ridgePath(R1)}"/>
<path class="facet" d="${facets(R1, [[19, 1], [5, 1]], 70)}"/>
<path class="snow" d="M916,213L948,204L982,190L1012,204L1040,214L1030,220L1018,214L1006,226L994,216L984,230L974,218L962,226L952,214L938,222L928,216Z"/></g>
<g class="layer layer-mist-a"><rect class="mist mist-a" x="-80" y="290" width="1600" height="90"/></g>
<g class="layer layer-2"><path class="ridge ridge-2" d="${ridgePath(R2)}"/>
<path class="facet" d="${facets(R2, [[10, 1], [25, 1]], 64)}"/></g>
<g class="layer layer-3"><g class="pines-far">${tiny()}</g><path class="ridge ridge-3" d="${ridgePath(R3)}"/></g>
<g class="layer layer-mist-b"><rect class="mist mist-b" x="-80" y="410" width="1600" height="90"/></g>
<g class="layer layer-4"><path class="ridge ridge-4" d="${ridgePath(R4)}"/><g class="pines pines-mid">${place(midClumps)}</g></g>
<g class="layer layer-5"><path class="ridge ridge-5" d="${ridgePath(R5)}"/>
<ellipse class="stone-shadow" cx="872" cy="480" rx="44" ry="6"/>
<g class="stone" transform="translate(860 480) rotate(3)"><path class="stone-body" d="M-21,4L-17,-94Q-13,-120 3,-123Q18,-118 20,-90L23,4Z"/>
<path class="stone-lit" d="M8,-121Q18,-116 20,-90L23,4L15,4L13,-88Q12,-110 8,-121Z"/>
<path class="stone-edge" d="M-19.6,-6L-16.6,-98"/><path class="stone-cut" d="M-18.6,-44H-10M-18.1,-55H-9.5"/>
</g>
<g class="pines">${place(clumps)}</g>
<rect class="fade" x="-40" y="560" width="1520" height="100"/></g>
</svg>`;

// ---------- Ogham ----------
// Letters: [kind, count]; kinds: up, across, down, diag.
const word = [["up", 2], ["across", 5], ["up", 2], ["up", 2], ["across", 1], ["across", 4],
  ["diag", 1], ["across", 2], ["down", 5]];
const ogham = (letters, { pitch = 6, gap = 16, len = 9, pad = 14 } = {}) => {
  let x = pad + 8, d = "";
  for (const [kind, n] of letters) {
    for (let i = 0; i < n; i++) {
      const sx = x + i * pitch;
      if (kind === "up") d += `M${sx},12V${12 - len}`;
      if (kind === "down") d += `M${sx},12V${12 + len}`;
      if (kind === "across") d += `M${sx},${12 - len}V${12 + len}`;
      if (kind === "diag") d += `M${r1(sx - 4.5)},${r1(12 + 7.8)}L${r1(sx + 4.5)},${r1(12 - 7.8)}`;
    }
    x += (n - 1) * pitch + gap;
  }
  const end = x - gap + 8;
  const width = end + pad;
  // Feather marks: > at the start, < at the end; the stem runs between them.
  d = `M${pad - 4},6L${pad + 4},12L${pad - 4},18M${pad + 4},12H${end - 8}M${end},6L${end - 8},12L${end},18` + d;
  return { d, width };
};
const og = ogham(word);
const oghamSvg = `<svg class="ogham ogham-hero" viewBox="0 0 ${og.width} 24" width="${og.width}" height="24" aria-hidden="true" focusable="false"><path d="${og.d}"/></svg>`;
const tree = (n) => {
  let d = "M12,4V52";
  for (let i = 0; i < n; i++) d += `M12,${34 - i * 6}H22`;
  return `<svg class="tree-letter" viewBox="0 0 34 56" width="34" height="56" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`;
};

// ---------- runes ----------
const runes = {
  d: "M0,0V16M10,0V16M0,0L10,16M10,0L0,16", i: "M5,0V16", a: "M2,0V16M2,0L8,4M2,5L8,9",
  e: "M0,16V0L5,5L10,0V16", m: "M0,16V0L10,8M10,16V0L0,8", o: "M5,0L10,6L0,16M5,0L0,6L10,16",
  n: "M5,0V16M1,5L9,10",
};
const shift = (d, dx) => d.replace(/([MLHV])([-\d.]+)(,([-\d.]+))?/g, (_, c, a, __, b) =>
  c === "V" ? `V${a}` : c === "H" ? `H${+a + dx}` : `${c}${+a + dx}${b === undefined ? "" : "," + b}`);
let rd = "";
[..."diddaemon"].forEach((ch, i) => rd += shift(runes[ch], 40 + i * 17));
const runeW = 40 + 9 * 17 - 7 + 40;
const runeSvg = `<svg class="runes" viewBox="-2 -2 ${runeW + 4} 20" width="${runeW + 4}" height="20" aria-hidden="true" focusable="false"><path d="M0,8H28M${runeW - 28},8H${runeW}${rd}"/></svg>`;

// ---------- plait ----------
const strand = (sign, from, to) => {
  let d = "";
  for (let x = from; x <= to + .001; x += 1.5) {
    const y = 8 + sign * 5 * Math.sin(2 * Math.PI * x / 48);
    d += `${d ? "L" : "M"}${r1(x)},${r1(y)}`;
  }
  return d;
};
// Strand A passes over at x 24 and under at 0 and 48; strand B the reverse.
const plait = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 16" width="48" height="16">
  <path d="${strand(1, 4.5, 43.5)}${strand(-1, -3, 19.5)}${strand(-1, 28.5, 51)}" fill="none" stroke="#b8862b" stroke-width="2" stroke-linecap="round"/>
</svg>
`;

// ---------- app ridge strips ----------
const strip = (c) => {
  const S2 = [[0, 96], [120, 70], [190, 84], [300, 52], [380, 74], [470, 62], [560, 90],
    [680, 76], [760, 98], [880, 64], [960, 42], [1040, 70], [1140, 60], [1240, 86], [1340, 66],
    [1440, 80]];
  const S3 = [[0, 132], [140, 118, 70, 112], [300, 138], [460, 112, 380, 108], [620, 132],
    [800, 120, 710, 112], [980, 140], [1160, 116, 1070, 108], [1320, 132], [1440, 122, 1390, 116]];
  const S4 = [[0, 168], [200, 178], [420, 160], [640, 186], [860, 170], [1080, 160], [1300, 176],
    [1440, 164]];
  const p = (pts) => ridgePath(pts, 260).replace(/^M-40/, "M-40");
  seed = 11;
  const trees = [];
  for (const [cx, n, s] of [[90, 4, .55], [330, 3, .45], [1130, 5, .6], [1370, 4, .5]]) {
    for (let k = 0; k < n; k++) {
      const x = cx + (k - n / 2) * 22 + rand() * 10, sc = s * (.75 + rand() * .45);
      trees.push(`<use href="#t" transform="translate(${r(x)} ${r(ground(S4, x) + 4)}) scale(${r1(sc)})"/>`);
    }
  }
  const g = (id, a, b) =>
    `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1440 220" preserveAspectRatio="xMidYMax slice">
  <defs>
    ${g("a", c.r2, c.r2b)}
    ${g("b", c.r3, c.r3b)}
    ${g("c", c.r4, c.r4b)}
    <path id="t" d="${spruce()}"/>
  </defs>
  <path fill="url(#a)" d="${p(S2)}"/>
  <path fill="url(#b)" d="${p(S3)}"/>
  <path fill="url(#c)" d="${p(S4)}"/>
  <g fill="${c.pine}">${trees.join("")}</g>
</svg>
`;
};
const light = strip({ r2: "#a9c3b5", r2b: "#e9eadb", r3: "#7fa392", r3b: "#d9e0d0", r4: "#4f7d68", r4b: "#9db5a6", pine: "#1f3f31" });
const dark = strip({ r2: "#284840", r2b: "#16261f", r3: "#1d382f", r3b: "#13221c", r4: "#13271f", r4b: "#0e1915", pine: "#08110d" });

// ---------- write ----------
const tpl = readFileSync(here + "landing.template.html", "utf8");
const html = tpl.replace("{{SCENE}}", scene).replace("{{OGHAM}}", oghamSvg)
  .replace("{{TREE_B}}", tree(1)).replace("{{TREE_L}}", tree(2)).replace("{{TREE_F}}", tree(3))
  .replace("{{RUNES}}", runeSvg);
writeFileSync(repo + "/web/landing/index.html", html);
writeFileSync(repo + "/web/src/theme/plait.svg", plait);
writeFileSync(repo + "/web/src/theme/ridge-light.svg", light);
writeFileSync(repo + "/web/src/theme/ridge-dark.svg", dark);
console.log("scene bytes", scene.length, "ogham width", og.width, "html", html.length);
