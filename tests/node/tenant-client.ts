/**
 * A relying party's Node 24 server runs the caller's library with keri-ts from npm: it opens an
 * LMDB keystore, makes its transferable single-key AID, exports the signed inception the operator
 * registers, and signs a tenant read that diddaemon's verifier accepts. No Deno or browser API.
 *
 *   node tests/node/tenant-client.ts
 *
 * The repository names cesr-ts `cesr` (Deno's import map, Vite's alias); the published package
 * does not. This script, run in place, maps it with a resolve hook before importing anything that
 * needs it.
 */
import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier === "cesr" ? "cesr-ts" : specifier, context),
});

const { call, run } = await import("effection");
const { createHabery } = await import("keri-ts/db/lmdb");
const { Verfer } = await import("cesr-ts");
const { verifyHttpRequest } = await import("../../src/signing/http.ts");
const { validateControllerEvidence } = await import("../../src/tenancy/evidence.ts");
const { habInception, habSigner, readTenant, tenantClient } = await import(
  "../../src/tenancy/client.ts"
);

assert.match(process.versions.node, /^24\./, `Node 24 required, this is ${process.version}`);
const origin = "https://diddaemon.example";
const dir = await mkdtemp(join(tmpdir(), "diddaemon-node-tenant-"));
try {
  await run(function* () {
    const hby = yield* createHabery({
      name: "acme",
      headDirPath: dir,
      skipConfig: true,
      bran: "nodeTenantClientBran0123",
    });
    try {
      const hab = hby.habByName("acme") ?? hby.makeHab("acme");
      // What the operator registers: the host binds the tenant to this inception's key.
      const evidence = validateControllerEvidence(habInception(hab));
      assert.equal(evidence.aid, hab.pre);

      // Stand in for the host: verify the signed read exactly as the gateway does.
      globalThis.fetch = async (input) => {
        const verified = await verifyHttpRequest(input as Request, {
          expectedDestination: origin,
          maxBodyBytes: 0,
          requiredCoveredHeaders: ["diddaemon-tenant"],
          resolveVerifier: (resource, keyid) =>
            resource === evidence.aid && keyid === evidence.key
              ? new Verfer({ qb64: evidence.key })
              : null,
        });
        assert.equal(verified.tenant, "acme");
        return Response.json({ name: "acme", aid: verified.resource });
      };
      const acme = tenantClient({ origin, tenant: "acme", ...habSigner(hab) });
      assert.deepEqual(yield* call(() => readTenant(acme)), { name: "acme", aid: hab.pre });
      console.log(`ok: Node ${process.version}, keri-ts LMDB keystore, tenant AID ${hab.pre}`);
    } finally {
      yield* hby.close(true);
    }
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}
