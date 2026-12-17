/**
 * A holder presents a credential long after it was issued, as residents do: minutes or days later.
 *
 * The only clock on the holder's side of a presentation is the issuance exchange's: KRAM gives the
 * issuer's Grant a lifetime (15 minutes on a server) and keeps its record past that. keri-ts's
 * check that the selected credential is currently true (`requireGraph`) reads no clock: it re-walks
 * the retained Grant and reads the issuer's key state, the registry and the schema. So these tests
 * shorten the exchange lifetime and present once just past it, from the issuer's own tenant and
 * from another tenant. The verifier's Apply, Agree and Admit are new exchanges, each with its own
 * lifetime.
 */
import { strict as assert } from "node:assert";
import { call, run, sleep } from "effection";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import { enroll, openWorld, SERVICE_ACCOUNT, type World } from "./helpers/kernel.ts";
import { ATTRIBUTES, HOLDER, present, receiveCredential } from "./helpers/relay.ts";
import { SERVER_KRAM } from "../src/keri/kram.ts";
import { writing } from "./helpers/unit-of-work.ts";
import { putSignupGrant } from "../src/tenancy/signup-grants.ts";
import { ADDRESS, address } from "./helpers/schemas.ts";

const options = { sanitizeOps: false, sanitizeResources: false };
/** Exchanges live this long here, so a presentation past it is a short wait. */
const LIFETIME_MS = 20_000;
const kram = { ...SERVER_KRAM, multiKeyLagMs: LIFETIME_MS, exchangeLifetimeMs: LIFETIME_MS };

type Lane = ReturnType<typeof receiveCredential> extends Generator<unknown, infer L> ? L : never;

/** The holder's wallet over the credential `lane` received. */
function* holderWallet(lane: Lane) {
  const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
  const { hby, runtime } = lane.device.role;
  const wallet = new Wallet({ hby, registry: runtime.acdc!.store, exc: runtime.exc, db: walletDb });
  yield* call(() => wallet.recordAdmission(lane.grant, lane.admit, { consent: true }));
  return { wallet, walletDb };
}

/** Wait until the issuance's exchange lifetime, counted from now, has passed. */
const pastTheIssuanceLifetime = () => sleep(LIFETIME_MS + 2000);

Deno.test({
  ...options,
  name: "a holder presents a credential of its own tenant's issuer after the issuance expired",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ kram });
      const issuer = yield* enroll(world, "service");
      const lane = yield* receiveCredential(world, issuer);
      const { wallet, walletDb } = yield* holderWallet(lane);
      try {
        yield* pastTheIssuanceLifetime();
        const late = yield* present(world, issuer, lane.device, wallet, lane, "late");
        assert.equal(late.result.body.state, "verified", JSON.stringify(late.result.body));
      } finally {
        yield* walletDb.close(true);
        yield* lane.device.close();
        yield* issuer.device.close();
      }
    });
  },
});

/** Tenant `state` and its issuer, whom `default` lets find its holders. */
function* openState(world: World) {
  yield* call(() => world.sql`INSERT INTO tenants(name,title) VALUES('state','State')`);
  yield* writing(world.sql, (s) =>
    putSignupGrant(s, "state", "issuer@state.example", {
      lead: "service",
      capabilities: ["issue", "verify"],
      schemas: null,
      displayName: "State Issuer",
    }));
  yield* writing(world.sql, (s) => s.tenants.pin("state", "address", address));
  const issuer = yield* enroll(world, "service", "issuer@state.example", "state");
  yield* writing(world.sql, (s) => s.tenants.putRecipientGrant("default", issuer.group));
  return issuer;
}

Deno.test({
  ...options,
  name: "a holder presents a credential of another tenant's issuer after the issuance expired",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ kram });
      const issuer = yield* openState(world);
      const verifier = yield* enroll(world, "service", SERVICE_ACCOUNT);
      const lane = yield* receiveCredential(world, issuer, {
        tenant: "state",
        *issue() {
          const issued = yield* issuer.device.request("/v1/issuer/credentials", {
            schema: ADDRESS,
            recipient: { tenant: "default", email: HOLDER },
            attributes: ATTRIBUTES,
          });
          assert.equal(issued.status, 202, JSON.stringify(issued.body));
          return issued.body.operation_id as string;
        },
      });
      const { wallet, walletDb } = yield* holderWallet(lane);
      try {
        yield* pastTheIssuanceLifetime();
        // The holder's side completes; with no pin and no observer source here, the verifier
        // reads the registry `unavailable` (kernel_cross_tenant_test.ts covers the verified path).
        const late = yield* present(world, verifier, lane.device, wallet, lane, "late");
        assert.equal(late.result.body.result.credential_state, "unavailable");
      } finally {
        yield* walletDb.close(true);
        yield* lane.device.close();
        yield* issuer.device.close();
        yield* verifier.device.close();
      }
    });
  },
});
