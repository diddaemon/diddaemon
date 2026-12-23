/**
 * The credential operations as Agent flows (slice 5b), end to end. A flow runs top to bottom in
 * the account's ServiceAgent and waits in process; a restart or a transient throw reruns it from
 * the top, and each call finds what it made, so no second anchor, Grant or Apply is authored. A
 * flow ends at its deadline, read on the role's Clock. `verify` is a synchronous read on the
 * calling account's ServiceAgent, on a route of the agent role's listener that the gateway's
 * forwarded `/keri/agent/*` prefix does not reach.
 */
import { strict as assert } from "node:assert";
import type { SerderKERI } from "cesr";
import { call, type Operation, run, sleep } from "effection";
import {
  answerUnblind,
  type Habery,
  issuanceStatus,
  posterDelivery,
  proposeGroupNegotiation,
  proposeGroupPresentation,
  Receiptor,
} from "keri-ts/runtime";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import { CREDENTIAL_BUDGET_MS } from "../src/kernel/operations.ts";
import { signedFromGateway } from "./helpers/internal.ts";
import { ADDRESS, ADDRESS_ATTRIBUTES } from "./helpers/schemas.ts";
import {
  type Device,
  discovered,
  enroll,
  openWorld,
  pendingGrants,
  prepareHolder,
  receive,
  until,
  untilAsync,
  withAgent,
  type World,
} from "./helpers/kernel.ts";

// deno-lint-ignore no-explicit-any
type Reply = { status: number; body: any };

/** An operation's row as the agent role leaves it. */
interface Row {
  status: string;
  step: string | null;
  outcome: Record<string, unknown> | null;
  reason: string | null;
  last_error: string | null;
  deadline: Date;
}

function* rowOf(world: World, id: string): Operation<Row> {
  const [row] = yield* call(() =>
    world.sql<Row[]>`SELECT status, step, outcome, reason, last_error, deadline
      FROM operations WHERE id=${id}`
  );
  return row;
}

/** Read a signed route once a second until `done`. */
function* poll(
  read: () => Operation<Reply>,
  done: (value: Reply) => boolean,
  what: string,
  ms = 120_000,
): Operation<Reply> {
  for (const start = Date.now(); Date.now() - start < ms; yield* sleep(1000)) {
    const value = yield* read();
    assert.equal(value.status, 200, JSON.stringify(value.body));
    if (done(value)) return value;
  }
  throw new Error(`timed out waiting for ${what}: ${JSON.stringify((yield* read()).body)}`);
}

/** The root's KEL events, as the account's agent holds them, that anchor `registry`'s inception. */
function inceptionAnchors(hby: Habery, root: string, registry: string): SerderKERI[] {
  const seals = (event: SerderKERI) => (event.ked?.a ?? []) as { i?: string; d?: string }[];
  return [...hby.db.getEvtPreIter(root, 0)].filter((event) =>
    seals(event).some((seal) => seal.i === registry && seal.d === registry)
  );
}

/** The messages `sender` authored on `route` that `match` selects, accepted or escrowed. */
function authored(
  hby: Habery,
  sender: string,
  route: string,
  match: (sad: Record<string, unknown>) => boolean,
): string[] {
  const stored = [...hby.db.exns.getTopItemIter(), ...hby.db.epse.getTopItemIter()];
  return stored.map(([, body]) => body)
    .filter((body) => body.pre === sender && body.route === route && match(body.sad!))
    .map((body) => body.said!);
}

/**
 * The issuance's row once its agent reports that it waits on the holder's route, or once it ends.
 */
function* waitOnRoute(world: World, id: string): Operation<Row> {
  let row: Row | undefined;
  yield* untilAsync(
    async () => {
      row = await run(() => rowOf(world, id));
      return row.status !== "open" || /no route to the holder/.test(row.last_error ?? "");
    },
    "the issuance to wait on the holder's route",
    120_000,
  );
  return row!;
}

function* issue(device: Device) {
  return yield* device.request("/v1/issuer/credentials", {
    schema: ADDRESS,
    recipient: yield* discovered(device, "holder@example.test"),
    attributes: ADDRESS_ATTRIBUTES,
  });
}

Deno.test({
  name: "an issuance whose holder is unreachable after its anchor retries, survives an agent " +
    "restart, and completes with one anchor and one Grant",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      const group = holder.device.role.hby.habs.get(holder.group)!;
      try {
        yield* prepareHolder(world, holder.device, holder.group, issuer.group);
        // The holder's CustodyAgent serves its OOBI: with custody stopped the flow anchors its
        // registry, then its OOBI fails in transport, a transient throw it records and retries.
        yield* world.stopCustody();
        const issued = yield* issue(issuer.device);
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        const id: string = issued.body.operation_id;
        yield* untilAsync(
          async () => {
            const row = await run(() => rowOf(world, id));
            return !!row.outcome?.registry && row.last_error !== null;
          },
          "the anchor and a retried throw",
          120_000,
        );
        const waiting = yield* rowOf(world, id);
        assert.equal(waiting.status, "open");
        const registry = waiting.outcome?.registry as string;

        // Restart the agent role mid-flow, after the anchor; then the holder comes back.
        yield* world.restartAgent();
        yield* world.startCustody();
        yield* receive(holder.device, group);
        const done = yield* poll(
          () => issuer.device.request(issued.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to end",
        );
        assert.equal(done.body.state, "issued", JSON.stringify(done.body));
        // keri-ts's own phase: `shared` when the holder's Admit came before the agent's last look.
        assert.ok(["issued", "shared"].includes(done.body.step), done.body.step);
        const finished = yield* rowOf(world, id);
        assert.equal(finished.status, "done");
        yield* withAgent(world, issuer.account, function* (agent) {
          assert.equal(
            inceptionAnchors(agent.hby, issuer.group, registry).length,
            1,
            "the rerun authored a second registry anchor",
          );
          const credential = done.body.credential.said;
          const grants = authored(
            agent.hby,
            issuer.group,
            "/ipex/grant",
            (sad) => (sad.a as { o?: string[] }).o?.[0] === credential,
          );
          assert.equal(grants.length, 1, "the rerun authored a second Grant");
        });
      } finally {
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  name: "an issuance cut after its Grant by an agent restart completes, with no second Grant",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      const group = holder.device.role.hby.habs.get(holder.group)!;
      try {
        yield* prepareHolder(world, holder.device, holder.group, issuer.group);
        const issued = yield* issue(issuer.device);
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        let grant: string | undefined;
        yield* until(
          () => !!(grant = pendingGrants(holder.device.role, group)[0]?.grant),
          "the Grant at the holder",
          120_000,
        );
        // keri-ts keeps the issuer's half of the key exchange in its stores: the restart resumes it.
        yield* world.restartAgent();
        yield* receive(holder.device, group);
        const done = yield* poll(
          () => issuer.device.request(issued.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuer's operation to end",
          120_000,
        );
        assert.equal(done.body.state, "issued", JSON.stringify(done.body));
        yield* withAgent(world, issuer.account, function* (agent) {
          assert.equal(issuanceStatus(agent.runtime.operations!.issuance, grant!).state, "done");
          const grants = authored(agent.hby, issuer.group, "/ipex/grant", () => true);
          assert.deepEqual(grants, [grant], "the rerun authored a second Grant");
        });
      } finally {
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  name: "a request waiting on its holder survives an agent restart with no second Apply",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      const { hby, runtime } = holder.device.role;
      const group = hby.habs.get(holder.group)!;
      const ops = runtime.operations!;
      const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      try {
        yield* prepareHolder(world, holder.device, holder.group, issuer.group);
        const issued = yield* issue(issuer.device);
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        const grant = yield* receive(holder.device, group);
        yield* poll(
          () => issuer.device.request(issued.body.status_url),
          (r) => r.body.state === "issued",
          "issued",
        );
        const wallet = new Wallet({
          hby,
          registry: runtime.acdc!.store,
          exc: runtime.exc,
          db: walletDb,
        });
        const admitted = authored(hby, holder.group, "/ipex/admit", (sad) => sad.p === grant);
        yield* call(() => wallet.recordAdmission(grant, admitted[0], { consent: true }));

        const asked = yield* issuer.device.request("/v1/verifier/requests", {
          schema: ADDRESS,
          holder: holder.group,
          request_id: "across-restart",
        });
        assert.equal(asked.status, 202, JSON.stringify(asked.body));
        const exchanged = (route: string, match: (sad: Record<string, unknown>) => boolean) => {
          for (const [, exn] of hby.db.exns.getTopItemIter()) {
            if (exn.route === route && match(exn.sad!) && runtime.exc.complete(exn.said!)) {
              return exn.said!;
            }
          }
        };
        let apply: string | undefined;
        yield* until(
          () =>
            !!(apply = exchanged(
              "/ipex/apply",
              (sad) => (sad.a as { request?: string }).request === "across-restart",
            )),
          "the Apply at the holder",
          120_000,
        );
        // The holder may have the Apply before the agent's report of it reaches the gateway.
        yield* poll(
          () => issuer.device.request(asked.body.status_url),
          (r) => r.body.state === "awaiting_offer",
          "the request to wait on the holder's Offer",
        );

        // The verifier's agent restarts while its request waits on the holder's Offer.
        yield* world.restartAgent();
        const presenting = {
          hby,
          rgy: runtime.acdc!,
          exc: runtime.exc,
          receiptor: new Receiptor(hby, runtime.protocol, runtime.http, runtime.clock),
          reactor: runtime.reactor,
          protocol: runtime.protocol,
          delivery: posterDelivery(runtime.postman),
          clock: runtime.clock,
          views: wallet,
        };
        const selection = { fromGrant: grant, presenterAuthorized: true };
        const offer = yield* proposeGroupNegotiation(presenting, ops.groupIpex, {
          verb: "offer",
          hab: group,
          selection,
          options: { recipient: issuer.group, message: "", priorSaid: apply! },
        });
        let agree: string | undefined;
        yield* until(
          () => !!(agree = exchanged("/ipex/agree", (sad) => sad.p === offer.said)),
          "the verifier's Agree at the holder",
          120_000,
        );
        const presentation = yield* proposeGroupPresentation(presenting, ops.groupIpex, {
          hab: group,
          selection,
          options: { recipient: issuer.group, message: "", priorSaid: agree! },
        });
        yield* until(
          () => runtime.exc.retainedInput(presentation.said) !== null,
          "the presentation Grant at the holder",
        );
        answerUnblind(ops.unblinding, presentation.said, {
          states: ["issued", "revoked", ""],
          proposer: holder.lead,
        });
        const result = yield* poll(
          () => issuer.device.request(asked.body.status_url),
          (r) => r.body.result !== null || r.body.state === "failed",
          "the verifier's result",
        );
        assert.equal(result.body.state, "verified", JSON.stringify(result.body));
        assert.equal(result.body.result.credential_state, "issued");
        yield* withAgent(world, issuer.account, function* (agent) {
          const applies = authored(
            agent.hby,
            issuer.group,
            "/ipex/apply",
            (sad) => (sad.a as { request?: string }).request === "across-restart",
          );
          assert.deepEqual(applies, [apply], "the rerun authored a second Apply");
        });
      } finally {
        yield* walletDb.close(true);
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  name: "an issuance whose holder OOBI never resolves fails at its deadline on the role's Clock",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      try {
        yield* prepareHolder(world, holder.device, holder.group, issuer.group);
        yield* world.stopCustody();
        const issued = yield* issue(issuer.device);
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        const id: string = issued.body.operation_id;
        const opened = yield* rowOf(world, id);
        // Every operation has a deadline, from the Clock, when it is opened.
        const budget = opened.deadline.getTime() - world.deadlines.now().getTime();
        assert.ok(budget > 0 && budget <= CREDENTIAL_BUDGET_MS, `budget ${budget}`);
        yield* untilAsync(
          async () => (await run(() => rowOf(world, id))).last_error !== null,
          "the holder's OOBI to fail and be retried",
          120_000,
        );
        assert.equal((yield* rowOf(world, id)).status, "open", "a transient throw failed it");
        world.deadlines.advance(CREDENTIAL_BUDGET_MS);
        const failed = yield* poll(
          () => issuer.device.request(issued.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to fail at its deadline",
          30_000,
        );
        assert.equal(failed.body.state, "failed", JSON.stringify(failed.body));
        assert.match(failed.body.reason, /deadline/);
        assert.equal((yield* rowOf(world, id)).status, "failed");
      } finally {
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  name: "an issuance to a holder whose root has not yet named its mailbox waits, learns the " +
    "holder again, and completes once the root names it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      const group = holder.device.role.hby.habs.get(holder.group)!;
      try {
        // The account is ready before its browser names the CustodyAgent the root's mailbox: the
        // holder's OOBI resolves to the root's KEL with no route in it.
        const issued = yield* issue(issuer.device);
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        const id: string = issued.body.operation_id;
        const waiting = yield* waitOnRoute(world, id);
        assert.equal(waiting.status, "open", `a missing route failed it: ${waiting.reason}`);
        yield* prepareHolder(world, holder.device, holder.group, issuer.group);
        yield* receive(holder.device, group);
        const done = yield* poll(
          () => issuer.device.request(issued.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to end",
        );
        assert.equal(done.body.state, "issued", JSON.stringify(done.body));
      } finally {
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  name: "an issuance to a holder whose root never names a route fails at its deadline, saying so",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      try {
        const issued = yield* issue(issuer.device);
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        const id: string = issued.body.operation_id;
        const waiting = yield* waitOnRoute(world, id);
        assert.equal(waiting.status, "open", `a missing route failed it: ${waiting.reason}`);
        world.deadlines.advance(CREDENTIAL_BUDGET_MS);
        const failed = yield* poll(
          () => issuer.device.request(issued.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to fail at its deadline",
          30_000,
        );
        assert.equal(failed.body.state, "failed", JSON.stringify(failed.body));
        assert.match(failed.body.reason, /deadline .* passed: .*no route to the holder/);
      } finally {
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  name: "verify is a read on the caller's own ServiceAgent, outside the forwarded prefix",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      try {
        const junk = btoa("not a grant");
        // Through the gateway's signed route: the agent answers in the request.
        const checked = yield* issuer.device.request("/v1/verifier/verify", { presented: junk });
        assert.equal(checked.status, 200, JSON.stringify(checked.body));
        assert.equal(checked.body.status, "invalid");
        // Not an operation: no row is written, and the check is counted as the tenant's usage.
        const [{ n }] = yield* call(() =>
          world.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM operations
            WHERE account_id=${issuer.account} AND kind NOT IN ('enroll','rotate')`
        );
        assert.equal(n, 0);
        const [usage] = yield* call(() =>
          world.sql<{ count: string }[]>`SELECT count FROM tenant_usage
            WHERE tenant='default' AND metric='verify'`
        );
        assert.equal(Number(usage?.count), 1);

        // The agent role's own listener serves it, under a path outside `/keri/agent/`, to the
        // gateway's signature only.
        const path = `/internal/default/${issuer.account}/verify`;
        const direct = yield* call(() =>
          signedFromGateway(world, `${world.agentTenancy.url}${path}`, { presented: junk })
            .then((request) => fetch(request))
            .then(async (r) => ({ status: r.status, body: await r.json() }))
        );
        assert.equal(direct.status, 200);
        assert.equal(direct.body.status, "invalid");
        const unsigned = yield* call(() =>
          fetch(`${world.agentTenancy.url}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ presented: junk }),
          }).then(async (r) => (await r.body?.cancel(), r.status))
        );
        assert.equal(unsigned, 401);
        // The gateway forwards nothing to it: not under the forwarded prefix, nor at its own path.
        for (
          const url of [
            `${world.origin}/keri/agent${path}`,
            `${world.origin}/keri/agent/default${path}`,
            `${world.origin}${path}`,
          ]
        ) {
          const response = yield* call(() =>
            fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ presented: junk }),
            })
          );
          const body = yield* call(() => response.text());
          assert.notEqual(response.status, 200, `${url} answered ${body}`);
          assert.ok(!body.includes('"status":"invalid"'), `${url} reached the verify read`);
        }
        // An account with no ServiceAgent in the tenant is not found.
        const unknown = yield* call(() =>
          signedFromGateway(
            world,
            `${world.agentTenancy.url}/internal/default/${crypto.randomUUID()}/verify`,
            { presented: junk },
          ).then((request) => fetch(request)).then(async (r) => (await r.body?.cancel(), r.status))
        );
        assert.equal(unknown, 404);
      } finally {
        yield* issuer.device.close();
      }
    });
  },
});
