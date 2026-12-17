// Check the built landing page (web/dist/landing/index.html) against what its CSP and hosting
// need: no script, no inline style, SVG files without style, no external URL other than the app
// and the canonical apex, and a transfer budget. Run after `npm run build:web`.
import { readdirSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const dist = new URL("../web/dist/", import.meta.url);
const BUDGET = 150 * 1024;
const failures = [];
const html = readFileSync(new URL("landing/index.html", dist), "utf8");

for (
  const [pattern, what] of [[/<script/i, "a <script>"], [/<style/i, "a <style>"], [
    /\sstyle=/i,
    "a style= attribute",
  ]]
) {
  if (pattern.test(html)) failures.push(`landing/index.html has ${what}`);
}
for (const name of readdirSync(new URL("assets/", dist)).filter((n) => n.endsWith(".svg"))) {
  const svg = readFileSync(new URL(`assets/${name}`, dist), "utf8");
  if (/<style|\sstyle=/i.test(svg)) failures.push(`assets/${name} carries a style`);
}
for (const [url] of html.matchAll(/(?:https?:)?\/\/[^\s"'<>)]+/g)) {
  if (url !== "https://diddaemon.com/" && !url.startsWith("https://app.diddaemon.com/")) {
    failures.push(`landing/index.html links to ${url}`);
  }
}

// The page plus every asset it references, directly or from its stylesheets.
const seen = new Set();
const references = (text) => [...text.matchAll(/\/assets\/[A-Za-z0-9_.-]+/g)].map(([p]) => p);
const queue = references(html);
let total = gzipSync(html).length;
const sizes = [`landing/index.html ${gzipSync(html).length}`];
while (queue.length) {
  const path = queue.shift();
  if (seen.has(path)) continue;
  seen.add(path);
  const bytes = readFileSync(new URL(path.slice(1), dist));
  const size = gzipSync(bytes).length;
  total += size;
  sizes.push(`${path.slice(1)} ${size}`);
  if (path.endsWith(".css")) queue.push(...references(bytes.toString("utf8")));
}
console.log(sizes.join("\n"));
console.log(`landing transfer (gzip): ${total} bytes of ${BUDGET}`);
if (total >= BUDGET) failures.push(`landing transfer ${total} bytes is over the ${BUDGET} budget`);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("Landing page checks pass.");
