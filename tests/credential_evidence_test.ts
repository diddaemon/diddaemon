/**
 * A verifier decides a credential's state from the registry evidence in its own store and the
 * openings it holds, over keri-ts runtimes alone: an issuer authors a credential
 * registry from its registry root, as the kernel does, and the verifier takes the issuer's KEL and
 * the registry's TEL into its own store, framed as the tenant's observer answers a `tels` read.
 *
 * - Only the issuer's KEL and the registry's own events of an answer enter the store, and an answer
 *   without the inception, with a broken update chain, or not ending at the head it names is
 *   refused.
 * - An update the observer answers with that competes with one the verifier holds, both anchored
 *   in the issuer's KEL, is duplicity: a hard failure, never a state.
 * - The openings a verifier retains (`retainOpenings`) open the registry up to the head it verified
 *   and no further: an update past it reads `unknown` until a fresh disclosure opens it.
 */
import { strict as assert } from "node:assert";
import { concatBytes, Counter, makeBlindState, type SerderACDC, Vrsn_2_0 } from "cesr";
import { type Operation, run } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import {
  type AgentRuntime,
  blindate,
  createAgentRuntime,
  FetchHttpClient,
  type Hab,
  type Habery,
  MemoryDerivedUpdateStore,
  messagize,
  RegistryAuthor,
  RegistryCustody,
  type RegistryDisclosure,
  systemClock,
} from "keri-ts/runtime";
import {
  duplicitous,
  heldOpenings,
  readCredentialState,
  retainOpenings,
} from "../src/keri/credential-state.ts";
import { observedAnswer } from "../src/keri/observation.ts";

interface Party {
  hby: Habery;
  hab: Hab;
  runtime: AgentRuntime;
}

/** A runtime over a fresh temporary keystore. */
function* party(name: string): Operation<Party> {
  const hby = yield* createHabery({
    name: `${name}-${crypto.randomUUID()}`,
    temp: true,
    skipConfig: true,
    bran: "0123456789abcdefghijk",
  });
  const hab = hby.makeHab(name);
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {});
  return { hby, hab, runtime };
}

/** No witnesses: nothing to receipt. */
function noWitnesses(hby: Habery) {
  return { hby, *receipt(): Operation<void> {} } as unknown as ConstructorParameters<
    typeof RegistryAuthor
  >[1];
}

/** The issuer's credential registry, authored from its registry root as the kernel does. */
function* issuerRegistry(issuer: Party) {
  const { hby, hab, runtime } = issuer;
  const acdc = runtime.acdc!;
  const custody = new RegistryCustody({
    hby,
    hab,
    registry: acdc.store,
    store: new MemoryDerivedUpdateStore(),
  });
  const author = new RegistryAuthor(acdc, noWitnesses(hby), custody);
  const rip = yield* author.incept("credential", hab.pre);
  custody.createCustody(rip.said!);
  const reg = author.registry("credential", hab.pre);
  const credential = author.create(reg, { issuee: hab.pre, attribute: { name: "credential" } });
  /** Stage and anchor one state; the holder's disclosure of it. */
  function* state(label: "issued" | "revoked"): Operation<RegistryDisclosure> {
    const { event, opening } = author.stage(reg, credential, label);
    yield* author.anchor(reg, event);
    return opening;
  }
  return { regid: rip.said!, credential, state };
}

/**
 * What the observer answers a `tels` read with: the issuer's KEL, then the registry's TEL, or
 * `events` in its place; `extra` frames before them.
 */
function observerAnswer(
  issuer: Party,
  regid: string,
  { events, extra = [] }: { events?: SerderACDC[]; extra?: Uint8Array[] } = {},
): Uint8Array {
  const tel = events
    ? events.map((event) => messagize(event, new Uint8Array(), { gvrsn: Vrsn_2_0 }))
    : [issuer.runtime.acdc!.store.cloneTel(regid)];
  return concatBytes(
    Counter.makeGVC(Vrsn_2_0),
    ...extra,
    ...issuer.hby.db.clonePreIter(issuer.hab.pre, 0, Vrsn_2_0),
    ...tel,
  );
}

/**
 * Take an observer's answer naming `head` into the verifier's own store as the kernel does: only
 * the issuer's KEL and the registry's events (`observedAnswer`). The updates it answered with.
 */
function* observe(verifier: Party, issuer: Party, answer: Uint8Array, regid: string, head: string) {
  const checked = observedAnswer(answer, issuer.hab.pre, regid, head);
  assert.equal(checked.kind, "answer", JSON.stringify(checked));
  if (checked.kind !== "answer") throw new Error("unreachable");
  yield* verifier.runtime.reactor.processBytes(checked.stream);
  return checked.updates;
}

function* close(...parties: Party[]) {
  for (const { runtime, hby } of parties) {
    yield* runtime.close();
    yield* hby.close(true);
  }
}

const options = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  ...options,
  name: "an observed update competing with one the verifier holds is duplicity, never a state",
  fn: async () => {
    await run(function* () {
      const issuer = yield* party("issuer");
      const verifier = yield* party("verifier");
      const stranger = yield* party("stranger");
      try {
        const registry = yield* issuerRegistry(issuer);
        const issued = yield* registry.state("issued");
        const { regid, credential } = registry;
        const store = verifier.runtime.acdc!.store;
        const head = issuer.runtime.acdc!.store.head(regid)!.qb64;
        // Another identifier's KEL in the answer is dropped: only the issuer's enters the store.
        const strangerKel = [...stranger.hby.db.clonePreIter(stranger.hab.pre, 0, Vrsn_2_0)];
        const answer = observerAnswer(issuer, regid, { extra: strangerKel });
        const first = yield* observe(verifier, issuer, answer, regid, head);
        assert.equal(first.length, 1);
        assert.equal(verifier.hby.db.getKever(stranger.hab.pre), null);
        assert.equal(store.head(regid)!.qb64, head);
        assert.deepEqual(readCredentialState(verifier.hab, store, credential, [issued]), {
          state: "issued",
        });

        // The issuer anchors a second, different update at the same ordinal.
        const rip = store.seqEvent(regid, 0)!;
        const blinder = makeBlindState({
          salt: issuer.hby.mgr.getRegistryRoot(issuer.hab.pre, regid)!.qb64,
          sn: 1,
          tier: "low",
          acdc: credential.said!,
          state: "revoked",
        });
        const rogue = blindate(regid, rip.said!, blinder.d.nonce, { sn: 1 });
        issuer.hab.interact({ data: [{ i: regid, s: rogue.sad!.n, d: rogue.said }] });
        assert.equal(duplicitous(verifier.hab, store, regid, [rogue]), false, "anchor not held");

        // The observer answers with the competing chain.
        const competing = observerAnswer(issuer, regid, { events: [rip, rogue] });
        const answered = yield* observe(verifier, issuer, competing, regid, rogue.said!);
        assert.deepEqual(answered.map((update) => update.said), [rogue.said]);
        // The verifier's store keeps the update it accepted first; the competing one is refused.
        assert.equal(store.head(regid)!.qb64, first[0].said);
        assert.equal(duplicitous(verifier.hab, store, regid, answered), true);
        assert.equal(duplicitous(verifier.hab, store, regid, first), false);
      } finally {
        yield* close(issuer, verifier, stranger);
      }
    });
  },
});

Deno.test({
  ...options,
  name: "an observer answer without the inception, with a broken chain or off its head is refused",
  fn: async () => {
    await run(function* () {
      const issuer = yield* party("issuer");
      try {
        const registry = yield* issuerRegistry(issuer);
        yield* registry.state("issued");
        yield* registry.state("revoked");
        const { regid } = registry;
        const store = issuer.runtime.acdc!.store;
        const [rip, issued, revoked] = [0, 1, 2].map((sn) => store.seqEvent(regid, sn)!);
        const refused = (events: SerderACDC[], head: string) =>
          observedAnswer(observerAnswer(issuer, regid, { events }), issuer.hab.pre, regid, head)
            .kind;
        assert.equal(refused([], revoked.said!), "refused", "empty");
        assert.equal(refused([issued, revoked], revoked.said!), "refused", "no inception");
        assert.equal(refused([rip, revoked], revoked.said!), "refused", "a gap");
        assert.equal(refused([rip, issued], revoked.said!), "refused", "behind its head");
        assert.equal(refused([rip, issued, revoked], revoked.said!), "answer");
        assert.equal(
          observedAnswer(new TextEncoder().encode("not cesr"), issuer.hab.pre, regid, regid).kind,
          "refused",
        );
      } finally {
        yield* close(issuer);
      }
    });
  },
});

Deno.test({
  ...options,
  name: "retained openings hold until the head moves past them; a fresh disclosure decides",
  fn: async () => {
    await run(function* () {
      const issuer = yield* party("issuer");
      const verifier = yield* party("verifier");
      try {
        const registry = yield* issuerRegistry(issuer);
        const issued = yield* registry.state("issued");
        const { regid, credential } = registry;
        const store = verifier.runtime.acdc!.store;
        const read = (openings: RegistryDisclosure[]) =>
          readCredentialState(verifier.hab, store, credential, openings);
        const head = () => issuer.runtime.acdc!.store.head(regid)!.qb64;

        yield* observe(verifier, issuer, observerAnswer(issuer, regid), regid, head());
        assert.deepEqual(read(heldOpenings(store, regid)), { state: "unknown" });
        retainOpenings(store, regid, [issued]);
        assert.deepEqual(read(heldOpenings(store, regid)), { state: "issued" });

        // Revoked: the head moved past what was disclosed.
        const revoked = yield* registry.state("revoked");
        yield* observe(verifier, issuer, observerAnswer(issuer, regid), regid, head());
        assert.deepEqual(read(heldOpenings(store, regid)), { state: "unknown" });

        // A fresh disclosure decides, and once retained it holds.
        assert.deepEqual(read([...heldOpenings(store, regid), revoked]), { state: "revoked" });
        retainOpenings(store, regid, [revoked]);
        assert.deepEqual(read(heldOpenings(store, regid)), { state: "revoked" });
      } finally {
        yield* close(issuer, verifier);
      }
    });
  },
});
