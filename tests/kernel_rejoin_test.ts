/**
 * A holder's second wallet store: the same edge signs in on a fresh store (a second browser
 * profile, or storage cleared on sign-out), re-joins its account root with `rejoinGroup` by the
 * root's mailbox OOBI at its agent, and accepts a credential a service-led account issues after the
 * re-join.
 */
import { strict as assert } from "node:assert";
import { type Operation, run, sleep } from "effection";
import {
  approveGroupIssuanceExchange,
  issuanceStatus,
  pendingGroupGrants,
  pinSchemaBytes,
  proposeGroupAdmit,
  resolveOobi,
  waitForGroupIpex,
} from "keri-ts/runtime";
import { ADDRESS } from "./helpers/schemas.ts";
import type { KernelRole } from "../src/kernel/keri.ts";
import { listOffers } from "../src/client/credentials.ts";
import type { Session } from "../src/client/session.ts";
import {
  type Device,
  discovered,
  enroll,
  openWorld,
  pendingGrants,
  prepareHolder,
  rejoin,
  until,
  untilAsync,
  type World,
} from "./helpers/kernel.ts";

const ATTRIBUTES = {
  name: "Alex Holder",
  mailingAddress: {
    streetAddress: "123 Main St",
    addressLocality: "Springfield",
    addressRegion: "EX",
    postalCode: "00101",
  },
};

type ServiceAccount = { device: Device; group: string; lead: string };

/** Issue an address credential to the holder; returns the issuer's status reader. */
function* issue(serviceAccount: ServiceAccount) {
  const issued = yield* serviceAccount.device.request("/v1/issuer/credentials", {
    schema: ADDRESS,
    recipient: yield* discovered(serviceAccount.device, "holder@example.test"),
    attributes: ATTRIBUTES,
  });
  assert.equal(issued.status, 202, JSON.stringify(issued.body));
  return () => serviceAccount.device.request(issued.body.status_url);
}

/**
 * What the wallet's `credentials.receive` does for a group (keri-ts wallet group-api.ts:758): approve
 * the DH exchange, wait for the holder's turn to admit, and admit as the group.
 */
function* accept(holder: KernelRole, group: string, skip: Set<string>, label: string) {
  const ops = holder.runtime.operations!;
  const hab = holder.hby.habs.get(group)!;
  let grant: string | undefined;
  yield* until(
    () => {
      grant = pendingGrants(holder, hab).map((p) => p.grant)
        .find((g) => !skip.has(g));
      return !!grant;
    },
    `${label}: the Grant at the holder`,
    120_000,
  );
  const started = Date.now();
  approveGroupIssuanceExchange(ops.issuance, grant!);
  try {
    yield* until(
      () => {
        const read = issuanceStatus(ops.issuance, grant!);
        if (read.state !== "active") throw new Error(`issuance ${JSON.stringify(read)}`);
        return read.needs === "admit";
      },
      `${label}: the holder's turn to admit`,
      120_000,
    );
  } catch (error) {
    // A holder with no route to the issuer stays in exchangingKeys; its outbox failure says why.
    const status = JSON.stringify(issuanceStatus(ops.issuance, grant!));
    throw new Error(`${(error as Error).message}: ${status}`);
  }
  const admit = yield* proposeGroupAdmit(ops.groupIpex, { hab, grant: grant!, message: "" });
  assert.equal(
    (yield* waitForGroupIpex(holder.runtime.results, ops.groupIpex, admit.said, {
      timeoutMs: 30_000,
    })).status.state,
    "done",
  );
  console.log(`${label}: accepted in ${Date.now() - started} ms`);
  return grant!;
}

function* issued(read: () => Operation<{ status: number; body: { state: string } }>) {
  for (const start = Date.now(); Date.now() - start < 60_000; yield* sleep(1000)) {
    const value = yield* read();
    if (value.body.state !== "pending") return value.body;
  }
  throw new Error("timed out waiting for the issuer");
}

/**
 * The client's view of a device store, enough for `listOffers` (src/client/credentials.ts): the
 * real directory learning and offer listing run against the device's Habery and runtime.
 */
function clientSession(world: World, device: Device): Session {
  const { hby, runtime } = device.role;
  const wallet = {
    hby,
    runtime,
    oobis: {
      resolve: (url: string) =>
        run(function* () {
          const { status } = yield* resolveOobi(runtime.results, {
            oobiery: runtime.oobiery,
            db: hby.db,
          }, url);
          return { outcome: status.state };
        }),
    },
    credentials: {
      pending: (pre: string) =>
        pendingGroupGrants(runtime.operations!.issuance, { group: hby.habs.get(pre)! }),
      pinSchema: (raw: Uint8Array) => pinSchemaBytes(hby, raw),
    },
  };
  return {
    apiBase: world.origin,
    tenant: "default",
    edge: { aid: device.edge.pre },
    wallet,
  } as unknown as Session;
}

Deno.test({
  name: "a re-joined store accepts a new credential after the first store accepted one",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const serviceAccount = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      let a: Device | null = holder.device;
      let b: Device | null = null;
      try {
        // Store A accepts a first credential, then closes (sign-out wiped it).
        yield* prepareHolder(world, a, holder.group, serviceAccount.group);
        const first = yield* issue(serviceAccount);
        const taken = yield* accept(a.role, holder.group, new Set(), "A");
        assert.equal((yield* issued(first)).state, "issued");
        yield* a.close();
        a = null;

        // Store B re-joins and learns the directory.
        b = (yield* rejoin(world, holder.device)).device;
        yield* prepareHolder(world, b, holder.group, serviceAccount.group);
        const session = clientSession(world, b);

        // A new credential: B answers the DH exchange and admits it.
        const second = yield* issue(serviceAccount);
        let grant: string | undefined;
        yield* untilAsync(async () => {
          grant = (await listOffers(session)).find((o) => o.grant !== taken)?.grant;
          return !!grant;
        }, "the new offer in B");
        assert.equal(yield* accept(b.role, holder.group, new Set([taken]), "B"), grant);
        const done = yield* issued(second);
        assert.equal(done.state, "issued", JSON.stringify(done));
      } finally {
        if (b) yield* b.close();
        if (a) yield* a.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});
