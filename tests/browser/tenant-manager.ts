/**
 * The tenant side of a browser spec, in the spec's Node process: the operator and a tenant's
 * manager, each holding a plain seed signer, calling diddaemon through the caller's library
 * (`src/tenancy/client.ts`). The repository names cesr-ts `cesr`; a resolve hook maps it before
 * anything that needs it is imported, as `tests/node/tenant-client.ts` does.
 */
import { registerHooks } from "node:module";

registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier === "cesr" ? "cesr-ts" : specifier, context),
});

const { Signer } = await import("cesr-ts");
const { messagize } = await import("keri-ts/runtime");
const { edgeInception } = await import("../../src/client/edge-evidence.ts");
const { PROTOCOL } = await import("../../src/keri/protocol.ts");
const library = await import("../../src/tenancy/client.ts");
export const {
  pinSchema,
  putSignupGrant,
  readRotation,
  registerTenant,
  startRotation,
  tenantClient,
} = library;
/** The schemas the specs pin, inline, before their issuers sign up. */
export const { identity, address } = await import("../helpers/schemas.ts");
type Siger = import("cesr-ts").Siger;
export type TenantClient = import("../../src/tenancy/client.ts").TenantClient;

/**
 * The browser runs' operator seed. `ops/test-browser.sh` sets `DIDDAEMON_OPERATOR_INCEPTION` to
 * its inception: `node tests/browser/tenant-manager.ts` prints it.
 */
const OPERATOR_SEED = new Uint8Array(32).fill(7);

/** A non-transferable signer and its signed inception, base64 CESR. */
function seedSigner(raw: Uint8Array) {
  const signer = new Signer({ code: "A", raw, transferable: false });
  const event = edgeInception(signer.verfer.qb64);
  const sigers = [signer.sign(event.raw, { index: 0 }) as Siger];
  const wire = messagize(event, { sigers, gvrsn: PROTOCOL });
  return { aid: signer.verfer.qb64, signer, inception: Buffer.from(wire).toString("base64") };
}

/** The manager of `default`, whose inception the browser runs' server was started with. */
export function operator(origin: string): TenantClient {
  const { aid, signer } = seedSigner(OPERATOR_SEED);
  return tenantClient({ origin, tenant: "default", aid, signer });
}

/** A new manager for the tenant `name`: its client and the inception the operator registers. */
export function newManager(origin: string, name: string) {
  const { aid, signer, inception } = seedSigner(crypto.getRandomValues(new Uint8Array(32)));
  return { client: tenantClient({ origin, tenant: name, aid, signer }), inception };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(seedSigner(OPERATOR_SEED).inception);
}
