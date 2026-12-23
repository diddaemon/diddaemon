import { call, type Operation, resource, spawn } from "effection";
import { createProtocolHandler, type ProtocolHandler } from "@keri-ts/hosting";
import {
  type AgentRuntime,
  createAgentRuntime,
  endpointRoleAccepted,
  FetchHttpClient,
  type Hab,
  type Habery,
  resolveOobi,
  Roles,
  runAgentRuntime,
  settleRuntimeIngress,
  systemClock,
} from "keri-ts/runtime";
import { keystoreSecrets } from "../agency/keys.ts";
import { useHabery } from "../agency/keystore.ts";
import type { SigningIdentity } from "../core/app/internal.ts";
import type { PeerKeys } from "../core/ports/peer-keys.ts";

/** The identifier's name in its own keystore. */
const IDENTITY_ALIAS = "service";

/**
 * A process's own service identity: one transferable AID with a location and a
 * `controller` end role, in a keystore of its own. It signs the process's internal requests and
 * serves its controller OOBI; its runtime also resolves the OOBIs of the peers it verifies. It is
 * no account's agent and holds no account, custody or tenant key.
 */
export interface ServiceIdentity extends SigningIdentity, PeerKeys {
  /** Rotate the signing key. The next OOBI answer carries the rotation. */
  rotate(): void;
}

export interface ServiceIdentityOptions {
  /** `{dataDir}/{role}/identity`, or `{dataDir}/gateway/identity`. */
  directory: string;
  /** A key for this process alone (`roleKey`); the keystore's own key derives from it. */
  key: Uint8Array;
  /** Names the keystore's key; the process's slot, `agent`, `custody`, `registry` or `gateway`. */
  slot: string;
  /** Where this process answers, advertised as the identifier's location. */
  url: string;
}

/**
 * Open the identity in the caller's scope: its keystore, its runtime with the OOBI worker, and
 * its OOBI handler. A new keystore gets the identifier, with its location and end role, before
 * anything serves.
 */
export function useServiceIdentity(options: ServiceIdentityOptions): Operation<ServiceIdentity> {
  return resource<ServiceIdentity>(function* (provide) {
    yield* call(() => Deno.mkdir(options.directory, { recursive: true, mode: 0o700 }));
    const secrets = keystoreSecrets(options.key, "identity", options.slot);
    const hby = yield* useHabery(options.directory, secrets);
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
    try {
      yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      const hab = hby.habByName(IDENTITY_ALIAS) ?? hby.makeHab(IDENTITY_ALIAS, undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      if (!endpointRoleAccepted(hby, hab.pre, Roles.controller, hab.pre)) {
        yield* settleRuntimeIngress(runtime, [
          hab.makeLocScheme(options.url, hab.pre, new URL(options.url).protocol.slice(0, -1)),
          hab.makeEndRole(hab.pre, Roles.controller, true),
        ]);
      }
      const handler = createProtocolHandler(runtime, {
        serviceHab: hab,
        hostedPrefixes: [hab.pre],
      });
      try {
        yield* provide(identityOf(hby, runtime, hab, handler));
      } finally {
        yield* call(async () => await handler.close?.());
      }
    } finally {
      yield* runtime.close();
    }
  });
}

function identityOf(
  hby: Habery,
  runtime: AgentRuntime,
  hab: Hab,
  handler: ProtocolHandler,
): ServiceIdentity {
  const aid = hab.pre;
  const currentKey = (pre: string): string | undefined => {
    const verfers = hby.db.getKever(pre)?.verfers ?? [];
    return verfers.length === 1 ? verfers[0].qb64 : undefined;
  };
  return {
    aid,
    signer: {
      get verfer() {
        return { qb64: currentKey(aid)! };
      },
      sign: (serialized) => hab.sign(serialized, false)[0],
    },
    rotate() {
      hab.rotate();
    },
    current: currentKey,
    *resolve(peer, url) {
      yield* resolveFresh(hby, runtime, peer, url);
      return currentKey(peer);
    },
    *serve(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/identity") return Response.json({ aid });
      if (pathname !== `/oobi/${aid}/controller`) return undefined;
      return yield* call(() => handler(request));
    },
  };
}

/**
 * Resolve the OOBI at `url` anew. keri-ts keeps the terminal row of a URL it resolved, which would
 * answer a second resolution at once with the first one's result, so the row goes first: what the
 * peer's KEL holds now is fetched and ingested.
 */
function* resolveFresh(
  hby: Habery,
  runtime: AgentRuntime,
  peer: string,
  url: string,
): Operation<void> {
  if (!url.includes(`/oobi/${peer}/controller`)) {
    throw new Error("The OOBI does not name the peer");
  }
  hby.db.roobi.rem(url);
  hby.db.eoobi.rem(url);
  yield* resolveOobi(
    runtime.results,
    { oobiery: runtime.oobiery, db: hby.db },
    url,
  );
}
