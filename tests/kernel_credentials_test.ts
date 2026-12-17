/**
 * The credential lane end to end, on per-account service agents: a service-led account (issuer and
 * verifier) issues to a holder, asks for the credential back (apply, offer, agree, grant, admit)
 * and learns its state from the holder by Unblind, re-checks the presented bytes, revokes, and
 * asks again, its agent stopped by idle time between flows and kept running while an operation is
 * live. The holder's device Habery plays the browser wallet and does the holder's part
 * (tests/helpers/kernel.ts). Then: an issuance cut by an agent restart, and a service-led account
 * issuing to another service-led account on this host, each root reached by its agent, while the
 * issuer's administrator follows the root through a wallet that delivers only through the
 * issuer's agent, its mailbox.
 */
import { replaceGrant } from "../src/tenancy/profiles.ts";
import { openRotationOn, write, writing } from "./helpers/unit-of-work.ts";
import { viewIn } from "./ports/harness.ts";
import { authorizationFactSubject } from "../src/core/ports/gateway-reports.ts";
import { strict as assert } from "node:assert";
import type { SerderACDC } from "cesr";
import { call, type Operation, run, scoped, sleep } from "effection";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import {
  answerUnblind,
  approveGroupIssuanceExchange,
  groupIssuanceElection,
  type Habery,
  issuanceStatus,
  pendingGroupGrants,
  pinSchemaBytes,
  posterDelivery,
  proposeGroupAdmit,
  proposeGroupMailbox,
  proposeGroupNegotiation,
  proposeGroupPresentation,
  Receiptor,
  rejoinGroup,
  type Relay,
  relayOnboarding,
  resolveOobi,
  unblindingStatus,
  waitForGroupIpex,
  waitForUnblinding,
} from "keri-ts/runtime";
import { ADDRESS, membership } from "./helpers/schemas.ts";
import { base64ToBytes, bytesToBase64 } from "../src/keri/bytes.ts";
import { readCredentialState, rootOpenings } from "../src/keri/credential-state.ts";
import type { Capability } from "../src/account-profile.ts";
import { deriveEdge } from "../src/client/edge.ts";
import { authorizeAgent, openSession, signOut } from "../src/client/session.ts";
import { mapStorage } from "./helpers/storage.ts";
import { reconcileAuthorizedEdges } from "../src/roles/agent.ts";
import { systemClock } from "../src/core/ports/clock.ts";
import {
  adoptRoot,
  enroll,
  meetAgent,
  obtainSeed,
  openDevice,
  openIssuance,
  openWorld,
  prepareHolder,
  readPairing,
  SERVICE_ACCOUNT,
  SERVICE_ACCOUNT_B,
  until,
  untilAsync,
  withAgent,
  type World,
} from "./helpers/kernel.ts";

import { openSecondStore } from "./helpers/relay.ts";

// deno-lint-ignore no-explicit-any
type Reply = { status: number; body: any };

const ATTRIBUTES = {
  name: "Alex Holder",
  mailingAddress: {
    streetAddress: "123 Main St",
    addressLocality: "Springfield",
    addressRegion: "EX",
    postalCode: "00101",
  },
};

/** Let the idle time pass until no ServiceAgent is open. */
function* closeServiceAgents(world: World) {
  for (const start = Date.now(); world.agent.health().open > 0;) {
    if (Date.now() - start > 15_000) throw new Error("an ServiceAgent did not close");
    world.clock.advance(10 * 60_000);
    yield* sleep(100);
  }
}

/** The routes of the multisig wrappers a store holds from `sender`. */
const wrappersFrom = (hby: Habery, sender: string) =>
  [...hby.db.exns.getTopItemIter()].map(([, body]) => body)
    .filter((body) => body.pre === sender && body.route?.startsWith("/multisig/"))
    .map((body) => body.route!);

/** Read a signed route once a second (the app allows 120 requests a minute) until `done`. */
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
  throw new Error(`timed out waiting for ${what}`);
}

Deno.test({
  name: "a service-led account issues, requests, verifies and revokes a holder's credential",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const serviceAccount = yield* enroll(world, "service");
      const holderAccount = yield* enroll(world, "edge");
      const holder = holderAccount.device.role;
      const holderAccountHab = holder.hby.habs.get(holderAccount.group)!;
      const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      try {
        yield* prepareHolder(
          world,
          holderAccount.device,
          holderAccount.group,
          serviceAccount.group,
        );
        const ops = holder.runtime.operations!;
        // The service-led account's agent stops when idle; the issue operation starts it again. The
        // administrator's edge polls its agent, which keeps it open: stop polling, as a closed tab.
        yield* serviceAccount.device.restart(serviceAccount.device.edge, false);
        yield* closeServiceAgents(world);

        // Issue.
        const started = Date.now();
        const issued = yield* serviceAccount.device.request("/v1/issuer/credentials", {
          schema: ADDRESS,
          recipient: { email: "holder@example.test" },
          attributes: ATTRIBUTES,
        });
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        assert.equal(issued.body.credential.holder, holderAccount.group);
        const status = () => serviceAccount.device.request(issued.body.status_url);
        let grant: string | undefined;
        yield* until(
          () => {
            grant = pendingGroupGrants(ops.issuance, { group: holderAccountHab })[0]?.grant;
            return !!grant;
          },
          "the Grant at the holder",
          120_000,
        );
        const reached = Date.now() - started;
        // While the issuer waits on the holder its operation is live: idle time passes, the agent
        // stays open, and it is the same opening.
        const running = yield* withAgent(world, serviceAccount.account, function* (agent) {
          assert.equal(issuanceStatus(agent.runtime.operations!.issuance, grant!).state, "active");
          return agent.hby;
        });
        for (let i = 0; i < 5; i++) {
          world.clock.advance(10 * 60_000);
          yield* sleep(200);
        }
        assert.equal(world.agent.health().open, 1, "the issuer's agent closed mid-issuance");
        yield* withAgent(world, serviceAccount.account, function* (agent) {
          assert.equal(agent.hby, running, "the issuer's agent was reopened mid-issuance");
        });
        assert.equal(groupIssuanceElection(ops.issuance, holderAccount.group).lead, true);
        approveGroupIssuanceExchange(ops.issuance, grant!);
        yield* until(
          () => {
            const read = issuanceStatus(ops.issuance, grant!);
            return read.state === "active" && read.needs === "admit";
          },
          "the holder's turn to admit",
          120_000,
        );
        const admit = yield* proposeGroupAdmit(ops.groupIpex, {
          hab: holderAccountHab,
          grant: grant!,
          message: "",
        });
        assert.equal(
          (yield* waitForGroupIpex(ops.groupIpex, admit.said, { timeoutMs: 30_000 })).status.state,
          "done",
        );
        const operation = yield* poll(status, (r) => r.body.state !== "pending", "issued");
        const issuedMs = Date.now() - started;
        assert.equal(operation.body.state, "issued", JSON.stringify(operation.body));
        assert.equal(operation.body.credential.said.length, 44);
        const list = yield* serviceAccount.device.request("/v1/issuer/credentials");
        assert.deepEqual(list.body.credentials.map((c: { state: string }) => c.state), ["issued"]);
        // Nothing is left in flight once the issuance is done, so the agent can stop.
        yield* closeServiceAgents(world);

        // Request a presentation, present from the wallet, answer the verifier's Unblind as the
        // holder group's elected member, and read the verifier's record.
        const wallet = new Wallet({
          hby: holder.hby,
          registry: holder.runtime.acdc!.store,
          exc: holder.runtime.exc,
          db: walletDb,
        });
        yield* call(() => wallet.recordAdmission(grant!, admit.said, { consent: true }));
        const present = function* (request_id: string) {
          const asked = Date.now();
          const request = yield* serviceAccount.device.request("/v1/verifier/requests", {
            schema: ADDRESS,
            holder: holderAccount.group,
            request_id,
          });
          assert.equal(request.status, 202, JSON.stringify(request.body));
          let apply: string | undefined;
          yield* until(
            () => {
              for (const [, exn] of holder.hby.db.exns.getTopItemIter()) {
                if (
                  exn.route === "/ipex/apply" && exn.sad!.ri === holderAccount.group &&
                  (exn.sad!.a as { request?: string }).request === request_id
                ) apply = exn.said!;
              }
              return !!apply && holder.runtime.exc.complete(apply);
            },
            "the Apply at the holder",
            120_000,
          );
          // Offer the credential in answer to the Apply; the verifier agrees.
          const presenting = {
            hby: holder.hby,
            rgy: holder.runtime.acdc!,
            exc: holder.runtime.exc,
            receiptor: new Receiptor(
              holder.hby,
              holder.runtime.protocol,
              holder.runtime.http,
              holder.runtime.clock,
            ),
            reactor: holder.runtime.reactor,
            protocol: holder.runtime.protocol,
            delivery: posterDelivery(holder.runtime.postman),
            clock: holder.runtime.clock,
            views: wallet,
          };
          const selection = { fromGrant: grant!, presenterAuthorized: true };
          const offer = yield* proposeGroupNegotiation(presenting, ops.groupIpex, {
            verb: "offer",
            hab: holderAccountHab,
            selection,
            options: { recipient: serviceAccount.group, message: "", priorSaid: apply! },
          });
          let agree: string | undefined;
          yield* until(
            () => {
              for (const [, exn] of holder.hby.db.exns.getTopItemIter()) {
                if (exn.route === "/ipex/agree" && exn.sad!.p === offer.said) agree = exn.said!;
              }
              return !!agree && holder.runtime.exc.complete(agree);
            },
            "the verifier's Agree at the holder",
            120_000,
          );
          const presentation = yield* proposeGroupPresentation(
            presenting,
            ops.groupIpex,
            {
              hab: holderAccountHab,
              selection,
              options: { recipient: serviceAccount.group, message: "", priorSaid: agree! },
            },
          );
          yield* until(
            () => holder.runtime.exc.retainedInput(presentation.said) !== null,
            "the presentation Grant at the holder",
          );
          // The browser wallet's half (its `credentials.unblind`, as this device has no wallet
          // API): consent to answer, naming the member the group elects.
          answerUnblind(ops.unblinding, presentation.said, {
            states: ["issued", "revoked", ""],
            proposer: holderAccount.lead,
          });
          const result = yield* poll(
            () => serviceAccount.device.request(`/v1/verifier/requests/${request_id}`),
            (r) => r.body.result !== null,
            "the verifier's result",
          );
          const resultMs = Date.now() - asked;
          // The verifier consented to an Unblind for this Grant (a settled operation exists only
          // after `requestUnblind`), so the state did not come from the issuer's registry here.
          yield* withAgent(world, serviceAccount.account, function* (agent) {
            assert.deepEqual(
              unblindingStatus(agent.runtime.operations!.unblinding, presentation.said, {
                role: "requester",
              }),
              { role: "requester", state: "done" },
            );
          });
          return { presentation, result, resultMs };
        };

        const first = yield* present("address-1");
        const result = first.result;
        assert.equal(result.body.state, "verified", JSON.stringify(result.body));
        assert.equal(result.body.result.grant, first.presentation.said);
        assert.equal(result.body.result.credential, operation.body.credential.said);
        assert.equal(result.body.result.credential_state, "issued");
        assert.equal(result.body.result.schema, ADDRESS);
        assert.deepEqual(
          result.body.result.attributes.mailingAddress,
          ATTRIBUTES.mailingAddress,
        );
        assert.equal(result.body.result.admit_error, null);
        assert.ok(result.body.result.admit);
        // The holder's Grant carried the current issuance opening, so no query was needed and the
        // Admit closed the presentation the holder had consented to answer.
        const closed = yield* waitForUnblinding(ops.unblinding, first.presentation.said, {
          timeoutMs: 30_000,
          role: "responder",
        });
        assert.equal(closed.status.state, "unneeded", JSON.stringify(closed.status));
        const presented: string = result.body.result.presented;

        // Re-check the stored bytes, revoke, re-check, and tamper; each starts a stopped agent.
        const verify = (bytes: string) =>
          serviceAccount.device.request("/v1/verifier/verify", { presented: bytes });
        yield* closeServiceAgents(world);
        assert.deepEqual((yield* verify(presented)).body, { status: "valid" });
        // The issuer is found by structure, not by its grant: with `issue` removed through the
        // manager's account grant, the re-check still reads the credential's state from the
        // issuer's registry.
        const capabilities = (granted: Capability[]) =>
          write(world.sql, (s) =>
            replaceGrant(s, "default", SERVICE_ACCOUNT, {
              capabilities: granted,
              schemas: null,
              displayName: "Test Issuer",
            }));
        yield* call(() => capabilities(["verify"]));
        yield* closeServiceAgents(world);
        assert.deepEqual((yield* verify(presented)).body, { status: "valid" });
        yield* call(() => capabilities(["issue", "verify"]));
        yield* closeServiceAgents(world);
        const revoke = yield* serviceAccount.device.request(
          `/v1/issuer/credentials/${issued.body.operation_id}/revoke`,
          {},
        );
        assert.equal(revoke.status, 202, JSON.stringify(revoke.body));
        const revoked = yield* poll(
          () => serviceAccount.device.request(revoke.body.status_url),
          (r) => r.body.state !== "pending",
          "revoked",
        );
        assert.equal(revoked.body.state, "revoked");
        yield* closeServiceAgents(world);

        // Ask again: the holder opens the revocation, and the verifier records it without an Admit.
        const second = yield* present("address-2");
        // The Grant presented the issuance the holder knew; the verifier knows the revocation, so
        // it queried and the holder opened the revocation from the registry root it holds.
        assert.deepEqual(
          (yield* waitForUnblinding(ops.unblinding, second.presentation.said, {
            timeoutMs: 10_000,
            role: "responder",
          }))
            .status,
          { state: "done", role: "responder" },
        );
        const refused = second.result.body;
        assert.equal(refused.state, "failed", JSON.stringify(refused));
        assert.equal(refused.result.reason, "revoked");
        assert.equal(refused.result.credential_state, "revoked");
        assert.equal(refused.result.admit, null);
        assert.equal(refused.result.admit_error, null);
        yield* withAgent(world, serviceAccount.account, function* (agent) {
          for (const [, exn] of agent.hby.db.exns.getTopItemIter()) {
            assert.ok(
              !(exn.route === "/ipex/admit" && exn.sad!.p === second.presentation.said),
              "the verifier admitted a revoked credential",
            );
          }
        });
        assert.deepEqual((yield* verify(presented)).body, { status: "revoked" });
        // The root names its agent both `agent` and `mailbox`, so a sender holding both roles would
        // be posted to twice: no counterparty message sits under two ordinals in the root's topics.
        yield* withAgent(world, serviceAccount.account, function* (agent) {
          const seen = new Set<string>();
          let stored = 0;
          for (const [keys, , dig] of agent.runtime.mailboxer!.tpcs.getAllItemIter("")) {
            if (!keys[0]?.startsWith(serviceAccount.group)) continue;
            stored++;
            assert.ok(!seen.has(keys[0] + dig.qb64), `${dig.qb64} stored twice in ${keys[0]}`);
            seen.add(keys[0] + dig.qb64);
          }
          assert.ok(stored > 0, "the root's mailbox topics are empty");
        });
        const bytes = base64ToBytes(presented);
        // One digit of the Grant's own date: its SAID no longer verifies.
        const at = new TextDecoder().decode(bytes).indexOf('"dt":"') + 6;
        assert.ok(at > 6);
        bytes[at] ^= 0x01;
        assert.equal((yield* verify(bytesToBase64(bytes))).body.status, "invalid");
        console.log(
          `credential timings: Grant at holder ${reached} ms, issued ${issuedMs} ms, ` +
            `request to verified result ${first.resultMs} ms, request to revoked result ` +
            `${second.resultMs} ms`,
        );

        // The root now has interaction events past its inception (the registry, the issuance and
        // the revocation); a new administrator edge, as a password reset makes, still rotates it.
        const device = yield* openDevice(world);
        try {
          const id = yield* call(() =>
            openRotationOn(
              world.sql,
              serviceAccount.account,
              device.inception,
              new Date(Date.now() + 3_600_000),
            )
          );
          yield* untilAsync(async () => {
            const [row] = await world.sql`SELECT status, reason FROM operations WHERE id=${id}`;
            if (row.status === "failed") throw new Error(`the rotation failed: ${row.reason}`);
            return row.status === "done";
          }, "the service-led account's rotation");
          const [{ head }] = yield* call(() =>
            world.sql`SELECT head FROM accounts WHERE account_id=${serviceAccount.account}`
          );
          yield* withAgent(world, serviceAccount.account, function* (agent) {
            const root = agent.hby.db.getKever(serviceAccount.group)!;
            assert.equal(root.said, head, "the agent's copy is at the rotation");
            assert.ok(root.sn > 1, "the rotation follows the interaction events");
          });
          // The new edge joins as the browser's does, and the rotated service-led account asks again. Its
          // Apply is signed at the rotation, which the holder has not seen: it reaches the holder
          // only because it travels behind the service-led account's key state (keri-ts 2.2.10).
          const pairing = yield* readPairing(device);
          yield* obtainSeed(device, pairing);
          yield* adoptRoot(device, pairing);
          yield* meetAgent(world, device, pairing.agent!);
          const asked = yield* device.request("/v1/verifier/requests", {
            schema: ADDRESS,
            holder: holderAccount.group,
            request_id: "after-rotation",
          });
          assert.equal(asked.status, 202, JSON.stringify(asked.body));
          yield* until(
            () => {
              for (const [, exn] of holder.hby.db.exns.getTopItemIter()) {
                if (
                  exn.route === "/ipex/apply" &&
                  (exn.sad!.a as { request?: string }).request === "after-rotation"
                ) return holder.runtime.exc.complete(exn.said!);
              }
              return false;
            },
            "the rotated service-led account's Apply at the holder",
            120_000,
          );
          assert.equal(
            holder.hby.db.getKever(serviceAccount.group)!.said,
            head,
            "the holder learned the rotation",
          );
        } finally {
          yield* device.close();
        }
      } finally {
        yield* walletDb.close(true);
        yield* holderAccount.device.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});

Deno.test({
  name: "issuing to a recipient its custodian agent does not know ends failed, with a reason; " +
    "a holder of another tenant is not found",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const serviceAccount = yield* enroll(world, "service");
      try {
        // A holder the database calls ready but whose group nobody ever served an OOBI for.
        const ghost = crypto.randomUUID();
        const aid = "E" + "A".repeat(43);
        yield* call(async () => {
          await world.sql`INSERT INTO accounts(account_id, lead, capabilities, status, aid, tenant)
            VALUES(${ghost}, 'edge', '{hold}', 'ready', ${aid}, 'default')`;
          await world
            .sql`INSERT INTO profiles(account_id, tenant, email)
              VALUES(${ghost}, 'default', 'ghost@example.test')`;
          // Its CustodyAgent is one this host never made, so the holder OOBI names nothing.
          await world.sql`INSERT INTO role_agents(role, account_id, agent_aid)
            VALUES('custody', ${ghost}, ${"B" + "A".repeat(43)})`;
        });
        // A ready holder of another tenant is no recipient, by email or by root.
        const stranger = crypto.randomUUID(), strangerAid = "E" + "B".repeat(43);
        yield* call(async () => {
          await world.sql`INSERT INTO tenants(name,title) VALUES('other','Other')`;
          await world.sql`INSERT INTO accounts(account_id, lead, capabilities, status, aid, tenant)
            VALUES(${stranger}, 'edge', '{hold}', 'ready', ${strangerAid}, 'other')`;
          await world.sql`INSERT INTO profiles(account_id, email, tenant)
            VALUES(${stranger}, 'stranger@example.test', 'other')`;
        });
        // Not even naming its tenant, which granted this issuer nothing.
        for (
          const recipient of [
            { email: "stranger@example.test" },
            { aid: strangerAid },
            { tenant: "other", email: "stranger@example.test" },
          ]
        ) {
          const refused = yield* serviceAccount.device.request("/v1/issuer/credentials", {
            schema: ADDRESS,
            recipient,
            attributes: ATTRIBUTES,
          });
          assert.deepEqual([refused.status, refused.body.code], [404, "no_holder"]);
        }
        const issued = yield* serviceAccount.device.request("/v1/issuer/credentials", {
          schema: ADDRESS,
          recipient: { email: "ghost@example.test" },
          attributes: ATTRIBUTES,
        });
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        assert.equal(issued.body.state, "pending");
        const failed = yield* poll(
          () => serviceAccount.device.request(issued.body.status_url),
          (r) => r.body.state !== "pending",
          "the operation to fail",
          60_000,
        );
        assert.equal(failed.body.state, "failed", JSON.stringify(failed.body));
        assert.match(failed.body.reason, /^Unknown recipient/);
        assert.equal(failed.body.step, "pending", "the step is the holder OOBI's keri-ts state");
        const list = yield* serviceAccount.device.request("/v1/issuer/credentials");
        assert.equal(list.body.credentials[0].state, "failed");
        assert.equal(list.body.credentials[0].reason, failed.body.reason);
        // A failed credential cannot be revoked.
        const revoke = yield* serviceAccount.device.request(
          `/v1/issuer/credentials/${issued.body.operation_id}/revoke`,
          {},
        );
        assert.equal(revoke.status, 409);
      } finally {
        yield* serviceAccount.device.close();
      }
    });
  },
});

Deno.test({
  name:
    "a service-led account issues to another service-led account on this host, whose agent receives it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const a = yield* enroll(world, "service");
      const b = yield* enroll(world, "service", SERVICE_ACCOUNT_B);
      const urlOf = (aid: string) => `${world.origin}/keri/agent/default/${aid}`;
      // A's administrator opens its wallet on a device as enrollment leaves it: delivery through
      // A's agent, which is the edge's mailbox.
      const relay: Relay = { aid: a.agent!, oobi: `${urlOf(a.agent!)}/oobi/${a.agent}/controller` };
      const { device: admin } = yield* openSecondStore(world, a.device, relay);
      try {
        const directory = yield* call(() =>
          fetch(`${world.origin}/v1/tenants/default/directory`).then((r) => r.json())
        );
        const oobiOf = (group: string) =>
          directory.participants.find((p: { aid: string }) => p.aid === group).oobi as string;
        // The seed (the members' KELs come with the pairing read), then the root by its mailbox
        // OOBI, which gives the edge the root's mailbox row its relay needs: nothing is left to
        // onboard.
        const { hby: adminHby, runtime: adminRuntime } = admin.role;
        yield* obtainSeed(admin, yield* readPairing(admin));
        const rejoined = yield* rejoinGroup({
          hby: adminHby,
          oobiery: adminRuntime.oobiery,
          clock: adminRuntime.clock,
          mailboxPoller: adminRuntime.mailboxPoller,
          kelPublisher: adminRuntime.kelPublisher,
          rootReplicator: adminRuntime.rootReplicator,
        }, {
          oobi: `${urlOf(a.agent!)}/oobi/${a.group}/mailbox/${a.agent}`,
          group: a.group,
          member: admin.edge,
          alias: "account",
          timeoutMs: 30_000,
        });
        assert.equal(rejoined.outcome, "joined", JSON.stringify(rejoined));
        assert.deepEqual(relayOnboarding(adminHby, relay), []);
        // The issuer route takes holder recipients only, so the operation is written as the route
        // writes it, with the holder's root OOBI (served by its own agent) for a mailbox OOBI and
        // B's agent, which the issuer introduces itself to, for the holder's CustodyAgent.
        const id = yield* openIssuance(world, a, {
          holder: b.group,
          oobi: oobiOf(b.group),
          agent: { aid: b.agent!, oobi: `${urlOf(b.agent!)}/oobi/${b.agent}/controller` },
        }, ATTRIBUTES);
        const operationRow = () =>
          call(() =>
            world.sql`SELECT status, reason, outcome FROM operations WHERE id=${id}`.then((
              [row],
            ) => row)
          );
        // The holder side, which the kernel does not run for a service-led account: keri-ts calls on
        // B's agent as its root's lead, as the wallet's `credentials.receive` makes them.
        const started = Date.now();
        yield* withAgent(world, b.account, function* (agent) {
          const { hby, runtime } = agent;
          const ops = runtime.operations!;
          const root = hby.habs.get(b.group)!;
          const resolved = yield* resolveOobi(
            { oobiery: runtime.oobiery, db: hby.db },
            oobiOf(a.group),
          );
          assert.equal(resolved.status.state, "resolved", JSON.stringify(resolved.status));
          let grant: string | undefined;
          yield* until(
            () => {
              grant = pendingGroupGrants(ops.issuance, { group: root })[0]?.grant;
              return !!grant;
            },
            "the Grant at B's agent",
            120_000,
          );
          assert.equal(groupIssuanceElection(ops.issuance, b.group).lead, true);
          approveGroupIssuanceExchange(ops.issuance, grant!);
          yield* until(
            () => {
              const read = issuanceStatus(ops.issuance, grant!);
              if (read.state !== "active") throw new Error(`holder: ${JSON.stringify(read)}`);
              return read.needs === "admit";
            },
            "B's turn to admit",
            120_000,
          );
          const admit = yield* proposeGroupAdmit(ops.groupIpex, {
            hab: root,
            grant: grant!,
            message: "",
          });
          assert.equal(
            (yield* waitForGroupIpex(ops.groupIpex, admit.said, { timeoutMs: 30_000 })).status
              .state,
            "done",
          );
        });
        for (const start = Date.now(); (yield* operationRow()).status !== "done";) {
          const row = yield* operationRow();
          assert.notEqual(row.status, "failed", JSON.stringify(row));
          if (Date.now() - start > 120_000) throw new Error(`issuer: ${JSON.stringify(row)}`);
          yield* sleep(250);
        }
        console.log(
          `service-led account to service-led account: issued ${Date.now() - started} ms`,
        );
        // Each side holds its own half, in its own keystore, and reaches the other root by the
        // `agent` role its directory OOBI names: the other service-led account's agent.
        const { outcome: result } = yield* operationRow();
        const head = yield* withAgent(world, a.account, function* (agent) {
          assert.equal(agent.hby.habs.has(b.group), false);
          // The issuer reads the credential issued from its registry's content.
          const credential = agent.runtime.exc.retainedInput(result.grant)!.nests![0]
            .body as SerderACDC;
          assert.equal(credential.regid, result.registry);
          const hab = agent.hby.habs.get(a.group)!, store = agent.runtime.acdc!.store;
          assert.deepEqual(
            readCredentialState(hab, store, credential, rootOpenings(hab, store, credential)),
            { state: "issued" },
          );
          assert.deepEqual(agent.state.service.endsFor(b.group), {
            agent: { [b.agent!]: { http: urlOf(b.agent!) } },
          });
          return agent.hby.db.getKever(a.group)!.said;
        });
        yield* withAgent(world, b.account, function* (agent) {
          assert.equal(agent.hby.habs.has(a.group), false);
          assert.equal(
            issuanceStatus(agent.runtime.operations!.issuance, result.grant).state,
            "done",
          );
          assert.deepEqual(agent.state.service.endsFor(a.group), {
            agent: { [a.agent!]: { http: urlOf(a.agent!) } },
          });
        });

        // S's proposals reached the administrator's edge: the agent kept them in the edge's
        // mailbox, the edge polled them there and followed the root to the registry's anchor.
        yield* until(
          () => adminHby.db.getKever(a.group)?.said === head,
          "the administrator's edge to follow the root",
        );
        assert.ok(wrappersFrom(adminHby, a.lead).includes("/multisig/rip"));
        assert.ok(adminHby.db.tops.get([admin.edge.pre, a.agent!]), "the edge polled at A's agent");
        // The edge's own group message (what a wallet sends when `relayStatus()` lists the
        // root): a `/fwd` to A's agent, which S ingests and the agent re-sends to the custodian
        // at A's CustodyAgent.
        yield* proposeGroupMailbox(
          adminHby,
          adminRuntime.protocol,
          adminRuntime.postman,
          adminHby.habs.get(a.group)!,
          a.agent!,
        );
        yield* scoped(function* () {
          const custody = yield* world.custody.agentForTest(a.account);
          yield* until(
            () => wrappersFrom(custody.hby, admin.edge.pre).includes("/multisig/rpy"),
            "the edge's wrapper at the custodian",
          );
        });
        yield* withAgent(world, a.account, function* (agent) {
          assert.ok(wrappersFrom(agent.hby, admin.edge.pre).includes("/multisig/rpy"));
        });
        // Every request the edge's runtime made went to A's agent.
        assert.deepEqual(
          admin.sent.filter(({ url }) =>
            url !== urlOf(a.agent!) && !url.startsWith(`${urlOf(a.agent!)}/`)
          ),
          [],
        );
      } finally {
        yield* admin.close();
        yield* a.device.close();
        yield* b.device.close();
      }
    });
  },
});

Deno.test({
  name: "a schema pinned while the agents are open is issued and accepted; allowlists bound it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const serviceAccount = yield* enroll(world, "service");
      const holderAccount = yield* enroll(world, "edge");
      const holder = holderAccount.device.role;
      const holderAccountHab = holder.hby.habs.get(holderAccount.group)!;
      const attributes = { memberName: "Alex Holder", level: "gold" };
      const issue = (schema: string) =>
        serviceAccount.device.request("/v1/issuer/credentials", {
          schema,
          recipient: { email: "holder@example.test" },
          attributes,
        });
      try {
        yield* prepareHolder(
          world,
          holderAccount.device,
          holderAccount.group,
          serviceAccount.group,
        );
        // Not pinned yet: 400.
        const unpinned = yield* issue(membership.said!);
        assert.equal(unpinned.status, 400, JSON.stringify(unpinned.body));

        // Pinned while both the issuer's agent and the holder's custody agent are open.
        const custody = () => world.custody.agentForTest(holderAccount.account);
        yield* scoped(function* () {
          const issuer = yield* world.agent.agentForTest(serviceAccount.account);
          const custodian = yield* custody();
          yield* writing(world.sql, (s) => s.tenants.pin("default", "membership", membership));
          assert.ok(!issuer.hby.db.schema.get(membership.said!));
          assert.ok(!custodian.hby.db.schema.get(membership.said!));
        });
        assert.equal(world.agent.health().open, 1);

        // The account's own schema restriction without it: 403. Without one, every pinned schema.
        const restrict = (schemas: string[]) =>
          world
            .sql`UPDATE accounts SET schemas=${schemas} WHERE account_id=${serviceAccount.account}`;
        yield* call(() => restrict([ADDRESS]));
        const refused = yield* issue(membership.said!);
        assert.equal(refused.status, 403, JSON.stringify(refused.body));
        yield* call(() => restrict([ADDRESS, membership.said!]));

        // The wallet pins it from the tenant's data OOBI; the steps pin it in the open agents.
        const raw = yield* call(() =>
          fetch(`${world.origin}/v1/tenants/default/oobi/${membership.said}`).then((r) =>
            r.arrayBuffer()
          )
        );
        assert.equal(pinSchemaBytes(holder.hby, new Uint8Array(raw)), membership.said);
        const issued = yield* issue(membership.said!);
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        const ops = holder.runtime.operations!;
        let grant: string | undefined;
        yield* until(
          () => {
            grant = pendingGroupGrants(ops.issuance, { group: holderAccountHab })[0]?.grant;
            return !!grant;
          },
          "the Grant at the holder",
          120_000,
        );
        approveGroupIssuanceExchange(ops.issuance, grant!);
        yield* until(
          () => {
            const read = issuanceStatus(ops.issuance, grant!);
            return read.state === "active" && read.needs === "admit";
          },
          "the holder's turn to admit",
          120_000,
        );
        const admit = yield* proposeGroupAdmit(ops.groupIpex, {
          hab: holderAccountHab,
          grant: grant!,
          message: "",
        });
        assert.equal(
          (yield* waitForGroupIpex(ops.groupIpex, admit.said, { timeoutMs: 30_000 })).status.state,
          "done",
        );
        const operation = yield* poll(
          () => serviceAccount.device.request(issued.body.status_url),
          (r) => r.body.state !== "pending",
          "issued",
        );
        assert.equal(operation.body.state, "issued", JSON.stringify(operation.body));
      } finally {
        yield* holderAccount.device.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});

Deno.test({
  name: "a service-led account does credential work only once its edge has authorized its agent",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      // As a manager's enrollment leaves it: the account is ready, but its edge never named the
      // agent its mailbox, so the agent has no route to that member of the root.
      const password = "correct horse battery staple";
      const derived = yield* call(() =>
        deriveEdge({ tenant: "default", email: SERVICE_ACCOUNT, password })
      );
      const serviceAccount = yield* enroll(world, "service", SERVICE_ACCOUNT, "default", {
        signIn: false,
        key: derived.signer.raw,
      });
      const holderAccount = yield* enroll(world, "edge");
      const ops = holderAccount.device.role.runtime.operations!;
      const holderAccountHab = holderAccount.device.role.hby.habs.get(holderAccount.group)!;
      const edge = serviceAccount.device.edge.pre;
      const authorizedAt = function* () {
        const [row] = yield* call(() =>
          world.sql<{ at: Date | null }[]>`SELECT agent_authorized_at AS at
            FROM edge_associations WHERE edge_aid=${edge}`
        );
        return row.at;
      };
      /** The role's report of this edge's authorization: written once, with its `seq`. */
      const edgesFact = function* () {
        const row = yield* viewIn(
          world.agentStore,
          (q) => call(() => q.reports.get(authorizationFactSubject(serviceAccount.account))),
        );
        return row && { seq: row.seq, body: row.body };
      };
      const authorizedAtNow = async () => {
        const [row] = await world.sql<{ at: Date | null }[]>`SELECT agent_authorized_at AS at
          FROM edge_associations WHERE edge_aid=${edge}`;
        return row.at;
      };
      const mark = (at: "now" | null) =>
        call(() =>
          world.sql`UPDATE edge_associations
            SET agent_authorized_at=${at === "now" ? new Date() : null} WHERE edge_aid=${edge}`
        );
      try {
        yield* prepareHolder(
          world,
          holderAccount.device,
          holderAccount.group,
          serviceAccount.group,
        );
        const issue = () =>
          serviceAccount.device.request("/v1/issuer/credentials", {
            schema: ADDRESS,
            recipient: { email: "holder@example.test" },
            attributes: ATTRIBUTES,
          });
        assert.equal(yield* authorizedAt(), null);
        const refused = yield* issue();
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.equal(refused.body.code, "edge_not_authorized");
        const request = yield* serviceAccount.device.request("/v1/verifier/requests", {
          schema: ADDRESS,
          holder: "holder@example.test",
        });
        assert.equal(request.status, 409, JSON.stringify(request.body));

        // Were the record wrong, the agent's own check still refuses before it makes anything.
        yield* mark("now");
        const diverged = yield* issue();
        assert.equal(diverged.status, 202, JSON.stringify(diverged.body));
        const failed = yield* poll(
          () => serviceAccount.device.request(diverged.body.status_url),
          (r) => r.body.state !== "pending",
          "the agent's refusal",
        );
        assert.equal(failed.body.state, "failed", JSON.stringify(failed.body));
        assert.equal(failed.body.step, null, "it failed before keri-ts began anything");
        assert.equal(
          failed.body.reason,
          `The account's agent has no route to the root's edge member ${edge}: ` +
            "the edge has not authorized the agent as its mailbox",
        );
        assert.equal(failed.body.credential.registry, null, "a registry was made");
        yield* mark(null);

        // The edge authorizes its agent with no wallet and its own device storage, as a headless
        // caller does. The agent's role store fails once as the agent serves the authorization:
        // the keystore accepted it, and the role neither wrote nor reported it.
        assert.equal(derived.evidence.aid, edge);
        const storage = mapStorage(), before = localStorage.length;
        const session = yield* call(() =>
          openSession({
            apiBase: world.origin,
            tenant: "default",
            email: SERVICE_ACCOUNT,
            password,
            storage,
          })
        );
        try {
          world.agentStore.failNext(1);
          try {
            yield* call(() => authorizeAgent(session));
          } catch {
            // The agent answered the edge with a failure: it never reported the authorization.
          }
          assert.equal(yield* authorizedAt(), null, "nothing was reported");
          // As at the agent role's start, which opens each agent that has reported no edge: its
          // opening finds the authorization in the keystore and reports it.
          yield* closeServiceAgents(world);
          yield* reconcileAuthorizedEdges(world.agentTenancy, world.agentStore, systemClock);
          yield* untilAsync(
            async () => (await authorizedAtNow()) !== null,
            "the gateway to record the edge's authorization",
            15_000,
          );
          // The edge authorizes again, as a signed-in edge does: the agent serves it and has
          // nothing new to report.
          const reported = yield* edgesFact();
          yield* call(() => authorizeAgent(session));
          assert.deepEqual(
            yield* edgesFact(),
            reported,
            "a repeated authorization reports nothing",
          );
        } finally {
          yield* call(() => signOut(session));
        }
        assert.equal(localStorage.length, before, "the session wrote to localStorage");

        const issued = yield* issue();
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        yield* until(
          () => pendingGroupGrants(ops.issuance, { group: holderAccountHab }).length > 0,
          "the Grant at the holder",
          120_000,
        );
      } finally {
        yield* holderAccount.device.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});
