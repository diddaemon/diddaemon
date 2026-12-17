// Check that every dependency of package/package.json is pinned to the exact
// version the app pins in package.json, so the published client runs on what
// diddaemon was tested with. Usage: node ops/check-package-deps.mjs
import { readFileSync } from "node:fs";

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url)));
const app = read("package.json").dependencies;
const published = read("package/package.json").dependencies;

const drift = Object.entries(published)
  .filter(([name, version]) => app[name] !== version)
  .map(([name, version]) => `${name}: package ${version}, app ${app[name] ?? "absent"}`);
if (drift.length) {
  console.error(`package/package.json pins differ from package.json:\n${drift.join("\n")}`);
  process.exit(1);
}
