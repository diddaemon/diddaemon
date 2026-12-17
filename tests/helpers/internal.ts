import { type Operation, sleep, spawn } from "effection";
import { type RoleInternal, signInternal } from "../../src/core/app/internal.ts";
import { HttpPeerAnnouncements } from "../../src/adapters/http/internal.ts";
import { InternalPeers, type PeerSpec } from "../../src/core/app/peers.ts";
import { type Clock, systemClock } from "../../src/core/ports/clock.ts";
import type { RoleDatabase } from "../../src/core/ports/role-stores.ts";
import type { GatewayDatabase } from "../../src/core/ports/gateway-stores.ts";
import { type ServiceIdentity, useServiceIdentity } from "../../src/roles/identity.ts";
import { roleKey } from "../../src/runtime/secrets.ts";
import { MemoryRoleDatabase } from "../support/memory/database.ts";
import { GatewayPins } from "../../src/core/app/gateway-pins.ts";
import { RolePins } from "../../src/core/app/role-pins.ts";

/** The gateway's service identity, in `{dataDir}/gateway/identity`, answering at `url`. */
export function useGatewayIdentity(
  dataDir: string,
  vaultKey: Uint8Array,
  url: string,
): Operation<ServiceIdentity> {
  return useServiceIdentity({
    directory: `${dataDir}/gateway/identity`,
    key: roleKey(vaultKey, "gateway"),
    slot: "gateway",
    url,
  });
}

/**
 * A role's service identity in `{dataDir}/{directory}/identity`, answering at `url`, and the
 * gateway peer it pins at `gatewayUrl` on the first signed request it cannot attribute.
 */
export function* useRoleInternal(options: {
  dataDir: string;
  vaultKey: Uint8Array;
  role: string;
  /** The keystore directory under `dataDir`, and the slot's name. */
  directory: string;
  slot: string;
  url: string;
  gatewayUrl: string;
  gatewayAid?: string;
  clock?: Clock;
  db?: RoleDatabase;
}): Operation<RoleInternal & { identity: ServiceIdentity; peers: InternalPeers }> {
  const identity = yield* useServiceIdentity({
    directory: `${options.dataDir}/${options.directory}/identity`,
    key: roleKey(options.vaultKey, options.role),
    slot: options.slot,
    url: options.url,
  });
  const peers = new InternalPeers({
    specs: [{ slot: "gateway", url: options.gatewayUrl, aid: options.gatewayAid }],
    announcements: new HttpPeerAnnouncements(),
    book: new RolePins(options.db ?? new MemoryRoleDatabase()),
    keys: identity,
    clock: options.clock ?? systemClock,
  });
  // The gateway may not be serving yet: pin it as soon as it is.
  yield* spawn(function* () {
    while (!peers.ready()) {
      yield* peers.establish("gateway");
      if (!peers.ready()) yield* sleep(50);
    }
  });
  return { identity, peers };
}

/** The gateway's peers over `specs`, each established: resolved and pinned. */
export function* pinnedRoles(
  identity: ServiceIdentity,
  db: GatewayDatabase,
  specs: PeerSpec[],
  clock: Clock = systemClock,
): Operation<InternalPeers> {
  const peers = new InternalPeers({
    specs,
    book: new GatewayPins(db),
    keys: identity,
    announcements: new HttpPeerAnnouncements(),
    clock,
  });
  for (const { slot } of specs) {
    const state = yield* peers.establish(slot);
    if (state !== "pinned") throw new Error(`The ${slot} identity did not pin: ${state}`);
  }
  return peers;
}

/** A JSON POST to `url`, signed as the gateway's service AID for `tenant`. */
export function signedFromGateway(
  world: { gateway: ServiceIdentity },
  url: string,
  body: unknown,
  tenant = "default",
  clock: Clock = systemClock,
): Promise<Request> {
  return signInternal(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    world.gateway,
    tenant,
    clock,
  );
}
