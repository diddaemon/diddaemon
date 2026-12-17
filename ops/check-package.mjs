// Check the built package in package/dist as a consumer's Node would load it: no resolve hook and
// no alias. Every module the README lists as running under Node imports, `./issuer` exports what
// docs/integration.md names, and the issuer's whole relative import graph names no `node:` module
// and touches no browser global, so a server bundler takes it as it is.
// Usage: node ops/check-package.mjs (after ops/build-package.sh has built package/dist)
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package/package.json"), "utf8"));
const target = (name) => join(root, "package", manifest.exports[name].default);

const failures = [];
const NODE_MODULES = [
  "./issuer",
  "./tenancy/client",
  "./tenancy/name",
  "./signing/http",
  "./edge",
  "./edge-evidence",
  "./email",
];
for (const name of NODE_MODULES) {
  try {
    await import(pathToFileURL(target(name)).href);
  } catch (error) {
    failures.push(`${name} does not load under Node: ${error.message}`);
  }
}

const issuer = await import(pathToFileURL(target("./issuer")).href);
for (const name of ["createIssuerClient", "DiddaemonError"]) {
  if (typeof issuer[name] !== "function") failures.push(`./issuer does not export ${name}`);
}
const tenancy = await import(pathToFileURL(target("./tenancy/client")).href);
for (
  const name of [
    "listRecipientGrants",
    "readRecipientGrant",
    "grantRecipient",
    "deleteRecipientGrant",
    "listPinnedIssuers",
    "readPinnedIssuer",
    "pinIssuer",
    "unpinIssuer",
  ]
) {
  if (typeof tenancy[name] !== "function") {
    failures.push(`./tenancy/client does not export ${name}`);
  }
}

// The issuer's relative import graph: no `node:` import, no browser global.
const BROWSER = /\b(window|document|localStorage|sessionStorage|indexedDB|navigator)\b/;
const IMPORT = /(?:from |import\()\s*"([^"]+)"/g;
const seen = new Set();
const pending = [target("./issuer")];
while (pending.length) {
  const file = pending.pop();
  if (seen.has(file)) continue;
  seen.add(file);
  const code = readFileSync(file, "utf8").replace(/\/\/# sourceMappingURL=.*$/m, "");
  const body = code.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
  for (const [, specifier] of body.matchAll(IMPORT)) {
    if (specifier.startsWith("node:")) failures.push(`${file} imports ${specifier}`);
    if (specifier.startsWith(".")) pending.push(resolve(dirname(file), specifier));
  }
  const global = BROWSER.exec(body);
  if (global) failures.push(`${file} names the browser global ${global[1]}`);
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(
  `package/dist ${manifest.version}: ${NODE_MODULES.length} Node modules load; ` +
    `the issuer's ${seen.size} files import no node: module and no browser global`,
);
