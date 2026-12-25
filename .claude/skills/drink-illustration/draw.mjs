// Draws stand-in cocktail pictures from a JSON spec. See SKILL.md for the fields.
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";

const W = 1600;
const H = 1200;

// rim: [y, half width]; liquid: [y, half width] of the surface; stem: where the bowl ends, if it has one.
const GLASSES = {
  rocks: {
    outline: "M580 470 L618 880 Q620 905 650 905 L950 905 Q980 905 982 880 L1020 470 Z",
    inner: "M594 470 L630 850 Q632 862 650 862 L950 862 Q968 862 970 850 L1006 470 Z",
    rim: [470, 220], liquid: [570, 203], bottom: 862, peel: [905, 520],
    cubes: [[730, 685, 140, -12], [872, 665, 145, 10], [800, 795, 125, 28]], large: [790, 690, 215, 7],
  },
  highball: {
    outline: "M640 240 L664 880 Q665 905 692 905 L908 905 Q935 905 936 880 L960 240 Z",
    inner: "M653 240 L676 858 Q677 870 692 870 L908 870 Q923 870 924 858 L947 240 Z",
    rim: [240, 160], liquid: [340, 143], bottom: 870, peel: [860, 290],
    cubes: [[742, 460, 117, -10], [861, 545, 118, 13], [745, 655, 114, 18], [859, 755, 105, -8]], large: [800, 560, 205, 6],
  },
  coupe: {
    outline: "M530 400 C540 610 690 670 800 670 C910 670 1060 610 1070 400 Z",
    inner: "M543 400 C555 598 700 657 800 657 C900 657 1045 598 1057 400 Z",
    rim: [400, 270], liquid: [452, 249], bottom: 657, stem: 668, peel: [840, 440],
  },
  martini: {
    outline: "M500 380 L786 690 Q800 704 814 690 L1100 380 Z",
    inner: "M520 380 L790 674 Q800 684 810 674 L1080 380 Z",
    rim: [380, 300], liquid: [440, 224], bottom: 680, stem: 694, peel: [830, 420],
  },
};

const cube = ([x, y, s, turn]) =>
  `<g transform="translate(${x} ${y}) rotate(${turn})"><rect x="${-s / 2}" y="${-s / 2}" width="${s}" height="${s}" rx="${s * 0.14}" fill="#fff" fill-opacity=".3" stroke="#fff" stroke-opacity=".6" stroke-width="4"/><path d="M${-s * 0.32} ${-s * 0.3} L${s * 0.1} ${-s * 0.3} L${-s * 0.32} ${s * 0.12} Z" fill="#fff" fill-opacity=".3"/></g>`;

const leaf = (x, y, turn, scale, color) =>
  `<g transform="translate(${x} ${y}) rotate(${turn}) scale(${scale})"><path d="M0 0 C-52 -38 -46 -112 0 -150 C46 -112 52 -38 0 0 Z" fill="${color}"/><path d="M0 -8 V-132 M0 -45 L-24 -68 M0 -45 L24 -68 M0 -80 L-20 -101 M0 -80 L20 -101" stroke="#2a6b35" stroke-width="4" fill="none"/></g>`;

/** A citrus wheel perched on the right of the rim. */
const wheel = (rind, flesh) => (glass) => {
  const r = 90;
  const segments = Array.from(
    { length: 8 },
    (_, i) => `<path d="M0 ${-r * 0.1} L${-r * 0.27} ${-r * 0.7} Q0 ${-r * 0.92} ${r * 0.27} ${-r * 0.7} Z" fill="${flesh}" transform="rotate(${i * 45})"/>`,
  );
  return `<g transform="translate(${800 + glass.rim[1] - 38} ${glass.rim[0] - 20}) rotate(-12)"><circle r="${r}" fill="${rind}"/><circle r="${r * 0.88}" fill="#fbfbe6"/>${segments.join("")}</g>`;
};

/** A twist of peel over the rim. */
const peel = (rind, pith) => (glass) =>
  `<g transform="translate(${glass.peel[0]} ${glass.peel[1]}) rotate(-10)" fill="none" stroke-linecap="round"><path d="M-95 45 C-60 -75 0 -75 10 0 C18 65 75 55 100 -55" stroke="${pith}" stroke-width="42"/><path d="M-95 38 C-60 -82 0 -82 10 -7 C18 58 75 48 100 -62" stroke="${rind}" stroke-width="30"/></g>`;

const cherry = (glass) => {
  const y = glass.liquid[0] - 12;
  return `<path d="M790 ${y - 30} C800 ${y - 110} 840 ${y - 150} 885 ${y - 165}" stroke="#6d4a2a" stroke-width="7" fill="none"/><circle cx="790" cy="${y}" r="38" fill="#8e1230"/><circle cx="778" cy="${y - 13}" r="9" fill="#fff" fill-opacity=".6"/>`;
};

/** Two olives on a pick that rests on the left of the rim. */
const olives = (glass) => {
  const [y] = glass.liquid;
  const start = [800 - glass.rim[1] + 30, glass.rim[0] - 45];
  const end = [840, y + 25];
  const at = (t) => [start[0] + (end[0] - start[0]) * t, start[1] + (end[1] - start[1]) * t];
  const olive = ([x, oy]) =>
    `<ellipse cx="${x}" cy="${oy}" rx="42" ry="34" fill="#8a9a3a"/><ellipse cx="${x + 30}" cy="${oy + 6}" rx="10" ry="13" fill="#c8402c"/><ellipse cx="${x - 12}" cy="${oy - 13}" rx="12" ry="6" fill="#fff" fill-opacity=".45"/>`;
  return `<path d="M${start} L${end}" stroke="#e8d6b0" stroke-width="8" stroke-linecap="round"/>${olive(at(0.55))}${olive(at(0.84))}`;
};

const mint = (glass) => {
  const y = glass.liquid[0] - 12;
  return leaf(790, y, -38, 1, "#3f9a4b") + leaf(850, y, 36, 1, "#4fae5a") + leaf(820, y + 5, 0, 1.2, "#57ba62");
};

const GARNISHES = {
  "lime-wheel": wheel("#5fa83a", "#a9d667"),
  "lemon-wheel": wheel("#f2c21c", "#fbe36b"),
  "orange-wheel": wheel("#ef7d1a", "#fbb04a"),
  "grapefruit-wheel": wheel("#f0a04b", "#ee6f63"),
  "orange-peel": peel("#f08a1d", "#fbe3b8"),
  "lemon-peel": peel("#f4cf2e", "#fdf5cf"),
  "lime-peel": peel("#6bb13c", "#e6f3c8"),
  cherry,
  olives,
  mint,
};

const FIELDS = ["glass", "liquid", "background", "ice", "garnishes", "rim", "foam", "bubbles"];

/** Reports every problem at once. Colors are checked because they go straight into the SVG. */
function problemsIn(spec) {
  const problems = [];
  const oneOf = (field, value, allowed) => {
    if (!allowed.includes(value)) problems.push(`${field} must be one of: ${allowed.join(", ")}`);
  };
  const colors = (field) => {
    const value = spec[field];
    if (!Array.isArray(value) || value.length !== 2 || !value.every((color) => /^#[0-9a-f]{6}$/i.test(color))) {
      problems.push(`${field} must be two colors like "#a81420"`);
    }
  };
  for (const field of Object.keys(spec)) if (!FIELDS.includes(field)) problems.push(`unknown field: ${field}`);
  oneOf("glass", spec.glass, Object.keys(GLASSES));
  colors("liquid");
  colors("background");
  if (spec.ice !== undefined) oneOf("ice", spec.ice, ["none", "cubes", "large"]);
  if (spec.rim !== undefined) oneOf("rim", spec.rim, ["salt", "sugar"]);
  if (GLASSES[spec.glass]?.stem && (spec.ice ?? "none") !== "none") problems.push(`a ${spec.glass} glass takes no ice`);
  if (spec.garnishes !== undefined && !Array.isArray(spec.garnishes)) problems.push("garnishes must be a list");
  else for (const garnish of spec.garnishes ?? []) oneOf("garnishes", garnish, Object.keys(GARNISHES));
  return problems;
}

/** The same name always gets the same background lights. */
const seedOf = (name) => [...name].reduce((sum, char) => (sum * 31 + char.codePointAt(0)) % 997, 7);

function svg(name, spec) {
  const glass = GLASSES[spec.glass];
  const [top, bottom] = spec.liquid;
  const [liquidY, liquidR] = glass.liquid;
  const [rimY, rimR] = glass.rim;
  const garnishes = spec.garnishes ?? [];
  const surfaceY = spec.foam ? liquidY - 25 : liquidY;
  const seed = seedOf(name);

  const lights = Array.from({ length: 13 }, (_, k) => {
    const n = k * 7 + seed;
    return `<circle cx="${(n * 263) % W}" cy="${60 + ((n * 137) % 640)}" r="${35 + ((n * 31) % 75)}" fill="${k % 3 ? "#ffd9a0" : top}" fill-opacity="${0.05 + (k % 4) * 0.025}"/>`;
  }).join("");
  const stem = glass.stem
    ? `<path d="M788 ${glass.stem - 6} C792 760 792 830 786 880 L814 880 C808 830 808 760 812 ${glass.stem - 6} Z" fill="#fff" fill-opacity=".3"/><ellipse cx="800" cy="892" rx="165" ry="24" fill="#fff" fill-opacity=".2" stroke="#fff" stroke-opacity=".5" stroke-width="4"/>`
    : "";
  // Foam covers the top of the drink, so the ice sits lower under it.
  const drop = spec.foam ? 45 : 0;
  const cubes = spec.ice === "cubes" ? glass.cubes : spec.ice === "large" ? [glass.large] : [];
  const ice = cubes.map(([x, y, s, turn]) => cube([x, y + drop, s, turn])).join("");
  const fizz = spec.bubbles
    ? Array.from({ length: 34 }, (_, i) => {
        const height = glass.bottom - liquidY - 60;
        return `<circle cx="${800 - liquidR + 30 + ((i * 97) % (liquidR * 2 - 60))}" cy="${liquidY + 40 + ((i * 151) % height)}" r="${4 + (i % 4) * 2}" fill="#fff" fill-opacity=".5"/>`;
      }).join("")
    : "";
  const loose = garnishes.includes("mint") && !glass.stem
    ? leaf(720, glass.bottom - 20, 35, 0.6, "#3f9a4b") + leaf(885, 665, -50, 0.6, "#3f9a4b")
    : "";
  const foam = spec.foam ? `<rect x="400" y="${surfaceY}" width="800" height="85" fill="#fdf3da"/>` : "";
  const rim = spec.rim
    ? `stroke-opacity=".95" stroke-width="17" stroke-dasharray="7 4"`
    : `stroke-opacity=".6" stroke-width="5"`;
  const shine = glass.stem
    ? `M600 ${rimY + 45} Q625 555 700 610`
    : `M${848 - rimR} ${rimY + 50} L${872 - rimR} 810`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs>
<radialGradient id="bg" cx=".5" cy=".42" r=".8"><stop offset="0" stop-color="${spec.background[0]}"/><stop offset="1" stop-color="${spec.background[1]}"/></radialGradient>
<linearGradient id="table" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6b4528"/><stop offset="1" stop-color="#24140b"/></linearGradient>
<linearGradient id="liquid" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient>
<radialGradient id="glow"><stop offset="0" stop-color="${top}" stop-opacity=".45"/><stop offset="1" stop-color="${top}" stop-opacity="0"/></radialGradient>
<filter id="soft"><feGaussianBlur stdDeviation="9"/></filter><filter id="softer"><feGaussianBlur stdDeviation="16"/></filter>
<clipPath id="inside"><path d="${glass.inner}"/></clipPath></defs>
<rect width="${W}" height="${H}" fill="url(#bg)"/><g filter="url(#soft)">${lights}</g>
<rect y="820" width="${W}" height="380" fill="url(#table)"/><rect y="820" width="${W}" height="5" fill="#fff" fill-opacity=".12"/>
<ellipse cx="800" cy="560" rx="560" ry="460" fill="url(#glow)"/>
<ellipse cx="825" cy="918" rx="${glass.stem ? 200 : 235}" ry="30" fill="#000" fill-opacity=".55" filter="url(#softer)"/>
<ellipse cx="800" cy="985" rx="260" ry="34" fill="${top}" fill-opacity=".2" filter="url(#softer)"/>
${stem}<path d="${glass.outline}" fill="#fff" fill-opacity=".12"/>
<g clip-path="url(#inside)"><rect x="400" y="${liquidY}" width="800" height="${glass.bottom - liquidY + 10}" fill="url(#liquid)" fill-opacity=".94"/>${ice}${loose}${fizz}${foam}</g>
<ellipse cx="800" cy="${surfaceY}" rx="${liquidR + (spec.foam ? 2 : 0)}" ry="${glass.stem ? 26 : 20}" fill="${spec.foam ? "#fffaf0" : top}" stroke="#fff" stroke-opacity=".4" stroke-width="3"/>
<path d="${glass.outline}" fill="none" stroke="#fff" stroke-opacity=".5" stroke-width="5"/>
<ellipse cx="800" cy="${rimY}" rx="${rimR}" ry="${glass.stem ? 30 : 23}" fill="none" stroke="#fff" ${rim}/>
${garnishes.map((garnish) => GARNISHES[garnish](glass)).join("")}
<g clip-path="url(#inside)"><path d="${shine}" stroke="#fff" stroke-opacity=".38" stroke-width="17" stroke-linecap="round" fill="none"/></g></svg>`;
}

const fileName = (name) =>
  `${name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "drink"}.jpg`;

const [specPath, outDir] = process.argv.slice(2);
if (!specPath || !outDir) {
  console.error("Usage: node draw.mjs <specs.json> <output-folder>");
  process.exit(2);
}

const drinks = Object.entries(JSON.parse(await readFile(specPath, "utf8")));
const problems = drinks.flatMap(([name, spec]) => problemsIn(spec).map((problem) => `${name}: ${problem}`));
const files = drinks.map(([name]) => fileName(name));
if (drinks.length === 0) problems.push("the spec has no drinks");
if (new Set(files).size !== files.length) problems.push("two drink names give the same file name");
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}

await mkdir(outDir, { recursive: true });
const tiles = [];
for (const [index, [name, spec]] of drinks.entries()) {
  const path = join(outDir, files[index]);
  await sharp(Buffer.from(svg(name, spec))).jpeg({ quality: 90 }).toFile(path);
  tiles.push({ input: await sharp(path).resize(480, 360).toBuffer(), left: (index % 4) * 490, top: Math.floor(index / 4) * 370 });
  console.log(`${name}: ${path}`);
}
const sheet = join(outDir, "sheet.png");
await sharp({
  create: {
    width: Math.min(drinks.length, 4) * 490 - 10,
    height: Math.ceil(drinks.length / 4) * 370 - 10,
    channels: 3,
    background: "#fff",
  },
}).composite(tiles).png().toFile(sheet);
console.log(`contact sheet: ${sheet}`);
