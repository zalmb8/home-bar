// Uploads one illustration to the local Home Bar app. See SKILL.md.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

const API = "http://localhost:3000/api/v1";
const args = process.argv.slice(2);
const replace = args.includes("--replace");
const [name, path] = args.filter((arg) => arg !== "--replace");

const stop = (message, code = 1) => {
  console.error(message);
  process.exit(code);
};
if (!name || !path) stop('Usage: node upload.mjs "<Cocktail name>" <picture.jpg> [--replace]', 2);

let token;
try {
  token = execFileSync("security", ["find-generic-password", "-s", "homebar-local-api-token", "-w"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
} catch {
  stop('No token in the Keychain. See "Local API Access" in CLAUDE.md.');
}

async function api(method, route, makeBody, headers = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(API + route, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...headers },
      body: makeBody?.(),
    }).catch(() => stop(`Can't reach ${API}. Is the dev server running?`));
    if ([429, 503].includes(response.status) && attempt < 5) {
      const seconds = Math.min(60, Number(response.headers.get("retry-after")) || 5);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      continue;
    }
    if (!response.ok) stop(`${method} ${route} failed: ${response.status} ${await response.text()}`);
    return response.json();
  }
}

const matches = [];
for (let offset = 0, more = true; more; offset += 100) {
  const page = await api("GET", `/cocktails?makeableOnly=false&limit=100&offset=${offset}`);
  matches.push(...page.items.filter((cocktail) => cocktail.name === name));
  more = page.pagination.hasMore;
}
if (matches.length !== 1) stop(`${matches.length} Cocktails are named exactly "${name}".`);

const [{ id }] = matches;
const { photos } = await api("GET", `/cocktails/${id}`);
const isIllustration = (photo) => /\billustration\b/i.test(photo.altText ?? "");
if (photos.some((photo) => !isIllustration(photo))) stop(`"${name}" already has a real photo. Nothing was changed.`);
if (photos.length > 0 && !replace) stop(`"${name}" already has an illustration. Pass --replace to swap it.`);

const bytes = await readFile(path);
const altText = `${[...name].slice(0, 180).join("")} (illustration)`;
await api(
  "POST",
  `/cocktails/${id}/photos`,
  () => {
    const form = new FormData();
    form.set("file", new Blob([bytes], { type: "image/jpeg" }), "illustration.jpg");
    form.set("altText", altText);
    form.set("isHero", "true");
    return form;
  },
  { "Idempotency-Key": randomUUID() },
);
// Only after the new one is in, so a failed upload leaves the old picture in place.
for (const photo of photos) await api("DELETE", `/cocktails/${id}/photos/${photo.id}`);
console.log(`${name}: uploaded${photos.length > 0 ? `, replaced ${photos.length}` : ""}`);
