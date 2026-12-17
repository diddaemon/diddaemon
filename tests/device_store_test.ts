/** What the client library keeps on the device: store, read, clear, and the switch. */
import { strict as assert } from "node:assert";
import { mapStorage } from "./helpers/storage.ts";
import {
  deviceStorage,
  forgetEdge,
  keepEdgeSecret,
  keepsEdgeSecret,
  storedEdgeSecret,
  storedSeed,
  storeEdgeSecret,
  storeSeed,
} from "../src/client/device-store.ts";

const A = "https://a.example", B = "https://b.example";
const T = "default";
const relay = {
  aid: "Eagent",
  oobi: "https://a.example/keri/custody/Eagent/oobi/Eagent/controller",
};
const kept = { seed: "Aseed", root: "Eroot", relay };
const salt = () => crypto.getRandomValues(new Uint8Array(16));

function fresh() {
  localStorage.clear();
  keepEdgeSecret(true, localStorage);
}

Deno.test("the edge secret and the seed are stored, read back and kept per origin", () => {
  fresh();
  const secret = salt();
  storeEdgeSecret(localStorage, A, T, { email: "a@example.test", edge: "Bedge", salt: secret });
  storeSeed(localStorage, A, T, "Bedge", kept);
  const read = storedEdgeSecret(localStorage, A, T)!;
  assert.deepEqual(read, { email: "a@example.test", edge: "Bedge", salt: secret });
  assert.deepEqual(storedSeed(localStorage, A, T, "Bedge"), kept);
  assert.equal(storedEdgeSecret(localStorage, B, T), undefined);
  assert.equal(storedSeed(localStorage, B, T, "Bedge"), undefined);
  assert.equal(storedSeed(localStorage, A, T, "Bother"), undefined);
  // What is stored is the salt, as base64url, and the seed as received, with the root and relay.
  assert.deepEqual(Object.keys(localStorage).sort(), [
    `diddaemon/edge-secret/${A}/${T}`,
    `diddaemon/seed/${A}/${T}/Bedge`,
  ]);
  // Signing in as another account in the tenant replaces the edge secret.
  storeEdgeSecret(localStorage, A, T, { email: "b@example.test", edge: "Bnext", salt: salt() });
  assert.equal(storedEdgeSecret(localStorage, A, T)!.edge, "Bnext");
});

Deno.test("each tenant on an origin keeps its own edge secret and seeds", () => {
  fresh();
  storeEdgeSecret(localStorage, A, T, { email: "a@example.test", edge: "Bedge", salt: salt() });
  storeSeed(localStorage, A, T, "Bedge", kept);
  assert.equal(storedEdgeSecret(localStorage, A, "acme"), undefined);
  assert.equal(storedSeed(localStorage, A, "acme", "Bedge"), undefined);
  storeEdgeSecret(localStorage, A, "acme", {
    email: "a@example.test",
    edge: "Bother",
    salt: salt(),
  });
  assert.equal(storedEdgeSecret(localStorage, A, T)!.edge, "Bedge");
  forgetEdge(localStorage, A, "acme", "Bother");
  assert.equal(storedEdgeSecret(localStorage, A, "acme"), undefined);
  assert.equal(storedEdgeSecret(localStorage, A, T)!.edge, "Bedge");
  assert.deepEqual(storedSeed(localStorage, A, T, "Bedge"), kept);
  localStorage.clear();
});

Deno.test("forgetting an edge clears its seed and its edge secret, and nothing else", () => {
  fresh();
  storeEdgeSecret(localStorage, A, T, { email: "a@example.test", edge: "Bedge", salt: salt() });
  storeSeed(localStorage, A, T, "Bedge", kept);
  storeSeed(localStorage, A, T, "Bolder", kept);
  storeEdgeSecret(localStorage, B, T, { email: "a@example.test", edge: "Bedge", salt: salt() });
  // Another edge (a wrong password's) leaves the account's edge secret alone.
  forgetEdge(localStorage, A, T, "Bwrong");
  assert.ok(storedEdgeSecret(localStorage, A, T));
  forgetEdge(localStorage, A, T, "Bedge");
  assert.equal(storedEdgeSecret(localStorage, A, T), undefined);
  assert.equal(storedSeed(localStorage, A, T, "Bedge"), undefined);
  assert.deepEqual(storedSeed(localStorage, A, T, "Bolder"), kept);
  assert.ok(storedEdgeSecret(localStorage, B, T));
});

Deno.test("switched off, no edge secret is kept or read, and those kept are deleted", () => {
  fresh();
  storeEdgeSecret(localStorage, A, T, { email: "a@example.test", edge: "Bedge", salt: salt() });
  storeEdgeSecret(localStorage, B, T, { email: "a@example.test", edge: "Bedge", salt: salt() });
  storeSeed(localStorage, A, T, "Bedge", kept);
  keepEdgeSecret(false, localStorage);
  assert.equal(keepsEdgeSecret(), false);
  assert.equal(localStorage.getItem(`diddaemon/edge-secret/${A}/${T}`), null);
  assert.equal(localStorage.getItem(`diddaemon/edge-secret/${B}/${T}`), null);
  storeEdgeSecret(localStorage, A, T, { email: "a@example.test", edge: "Bedge", salt: salt() });
  assert.equal(storedEdgeSecret(localStorage, A, T), undefined);
  assert.equal(localStorage.getItem(`diddaemon/edge-secret/${A}/${T}`), null);
  // The seed is still kept: only the edge secret is switched.
  assert.deepEqual(storedSeed(localStorage, A, T, "Bedge"), kept);
  keepEdgeSecret(true, localStorage);
  storeEdgeSecret(localStorage, A, T, { email: "a@example.test", edge: "Bedge", salt: salt() });
  assert.ok(storedEdgeSecret(localStorage, A, T));
  localStorage.clear();
});

Deno.test("a malformed seed record is cleared, not used", () => {
  fresh();
  localStorage.setItem(`diddaemon/seed/${A}/${T}/Bbad`, "Aseed");
  assert.equal(storedSeed(localStorage, A, T, "Bbad"), undefined);
  assert.equal(localStorage.getItem(`diddaemon/seed/${A}/${T}/Bbad`), null);
  localStorage.clear();
});

Deno.test("a malformed edge secret is cleared, not used", () => {
  fresh();
  localStorage.setItem(`diddaemon/edge-secret/${A}/${T}`, "{not json");
  assert.equal(storedEdgeSecret(localStorage, A, T), undefined);
  assert.equal(localStorage.getItem(`diddaemon/edge-secret/${A}/${T}`), null);
});

Deno.test("an injected storage holds what is kept, and localStorage holds nothing", () => {
  fresh();
  const items = new Map<string, string>();
  const storage = mapStorage(items);
  storeEdgeSecret(storage, A, T, { email: "a@example.test", edge: "Bedge", salt: salt() });
  storeSeed(storage, A, T, "Bedge", kept);
  assert.equal(localStorage.length, 0);
  assert.equal(storedEdgeSecret(storage, A, T)!.edge, "Bedge");
  assert.deepEqual(storedSeed(storage, A, T, "Bedge"), kept);
  keepEdgeSecret(false, storage);
  assert.deepEqual([...items.keys()], [`diddaemon/seed/${A}/${T}/Bedge`]);
  keepEdgeSecret(true, storage);
  forgetEdge(storage, A, T, "Bedge");
  assert.equal(items.size, 0);
});

Deno.test("with no storage given, the library uses this runtime's localStorage", () => {
  assert.equal(deviceStorage(), localStorage);
});
