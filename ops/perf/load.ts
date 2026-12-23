/**
 * Load driver for a running diddaemon (ops/perf/run-server.sh): enrolls holders in a ramp and,
 * at each level, runs the credential lane for a sample of holders and a burst of repeated
 * issuance by one issuer. Every result is one JSON line in `--out`.
 *
 *   deno run -A --unstable-ffi ops/perf/load.ts --origin http://127.0.0.1:8700 \
 *     --levels 10,50,100 --concurrency 8 --out results.jsonl
 *
 * Each holder's browser is a device Habery as the kernel tests drive it (tests/helpers/kernel.ts):
 * the edge authors the root's inception, asks custody for the seed and adopts the root, then its
 * tab closes (the device closes). The issuer and the verifier (service-led accounts) stay signed in. The
 * driver waits `--idle-ms` at each level so ops/perf/sample.ts can read the idle processes.
 */
import { strict as assert } from "node:assert";
import { call, run, sleep, spawn } from "effection";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import {
  answerUnblind,
  approveGroupIssuanceExchange,
  issuanceStatus,
  pendingGroupGrants,
  posterDelivery,
  proposeGroupAdmit,
  proposeGroupNegotiation,
  proposeGroupPresentation,
  Receiptor,
  resolveOobi,
  settleRuntimeIngress,
  waitForGroupIpex,
} from "keri-ts/runtime";
import type { Siger } from "cesr";
import { startPerfSampler } from "../../src/runtime/perf.ts";
import { rootInception } from "../../src/keri/root.ts";
import { deliver } from "../../src/kernel/keri.ts";
import { messagize } from "keri-ts/runtime";
import { base64ToBytes } from "../../src/keri/bytes.ts";
import {
  adoptRoot,
  type Device,
  meetAgent,
  obtainSeed,
  openDevice,
  type Pairing,
  prepareHolder,
  readPairing,
  until,
  type World,
} from "../../tests/helpers/kernel.ts";
import { ADDRESS, ADDRESS_ATTRIBUTES } from "../../tests/helpers/schemas.ts";

const defaults: Record<string, string> = {
  origin: "http://127.0.0.1:8700",
  levels: "10,50,100,250,500,1000",
  concurrency: "8",
  out: "results.jsonl",
  "idle-ms": "90000",
  sample: "2",
  issuances: "5",
  prefix: `r${Date.now().toString(36)}`,
};
const args = { ...defaults };
for (let i = 0; i < Deno.args.length; i += 2) {
  const name = Deno.args[i].replace(/^--/, "");
  if (!(name in defaults)) throw new Error(`Unknown option --${name}`);
  args[name] = Deno.args[i + 1];
}
const origin = args.origin;
const world = { origin } as World;
const levels = args.levels.split(",").map(Number);
const concurrency = Number(args.concurrency);
const idleMs = Number(args["idle-ms"]);
const sampleSize = Number(args.sample);
const issuances = Number(args.issuances);
const out = await Deno.open(args.out, { create: true, append: true });
const STEP_MS = 600_000;
// The driver's own event-loop lag (DIDDAEMON_PERF_SAMPLE_MS): a slow driver inflates every timing.
startPerfSampler("driver");

// The address schema ops/perf/pin-schema.ts pins in the `default` tenant.
const ATTRIBUTES = ADDRESS_ATTRIBUTES;

function record(entry: Record<string, unknown>) {
  const line = JSON.stringify({ t: Date.now(), ...entry });
  out.writeSync(new TextEncoder().encode(line + "\n"));
  console.log(line);
}

function* untilAsync(condition: () => Promise<boolean>, what: string, ms = STEP_MS, every = 250) {
  for (const start = Date.now(); !(yield* call(condition));) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    yield* sleep(every);
  }
}

const json = (path: string) => fetch(`${origin}${path}`).then((r) => r.json());

/** Sign up and prove the email through capture mode; returns the operation id and email wait. */
function* signUp(device: Device, email: string) {
  const operationId = crypto.randomUUID();
  const signup = yield* device.request("/v1/auth/signup", {
    email,
    edge: device.inception,
    operation_id: operationId,
  });
  assert.equal(signup.status, 202, JSON.stringify(signup.body));
  const asked = Date.now();
  let url = "";
  yield* untilAsync(
    async () => {
      const { messages } = await json(`/__test/emails?email=${encodeURIComponent(email)}`);
      url = messages.filter((m: { kind: string }) => m.kind === "verification").at(-1)?.url ?? "";
      return !!url;
    },
    `the email to ${email}`,
    STEP_MS,
    200,
  );
  const emailMs = Date.now() - asked;
  const verified = yield* device.request("/v1/auth/verify-email", {
    token: new URL(url).searchParams.get("token"),
    edge: device.inception,
    operation_id: operationId,
  });
  assert.equal(verified.status, 202, JSON.stringify(verified.body));
  return { operationId, emailMs };
}

/** tests/helpers/kernel.ts `authorAsEdge`, with the driver's timeout. */
function* authorAsEdge(device: Device) {
  let pairing: Pairing | undefined;
  yield* untilAsync(async () => {
    pairing = await run(() => readPairing(device));
    return !!pairing.enrollment.expected;
  }, "custody to name the root");
  const { members, group, enrollment, agent } = pairing!;
  yield* meetAgent(device, agent!);
  yield* settleRuntimeIngress(
    device.role.runtime,
    members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
  );
  const custodian = members.find((m) => m.role === "custodian")!.aid;
  const keys = device.role.hby.db.getKever(custodian)!;
  const event = rootInception(
    device.signer.verfer.qb64,
    keys.verfers[0].qb64,
    keys.ndigers[0].qb64,
  );
  assert.equal(event.pre, group!.aid);
  assert.equal(event.said, enrollment.expected);
  const sigers = [device.signer.sign(event.raw, { index: 0, only: true }) as Siger];
  yield* deliver(device.role.runtime, device.edge.pre, custodian, [
    messagize(event, { sigers, pipelined: false }),
  ]);
}

interface Enrolled {
  device: Device;
  email: string;
  account: string;
  group: string;
  leadMember: string;
}

/** One account through enrollment, as the browser does it; times each phase. */
function* enroll(lead: "edge" | "service", email: string, keep: boolean) {
  const t0 = Date.now();
  const device = yield* openDevice(world);
  const phases: Record<string, number> = { open_ms: Date.now() - t0 };
  try {
    let at = Date.now();
    const { operationId, emailMs } = yield* signUp(device, email);
    phases.signup_ms = Date.now() - at;
    phases.email_ms = emailMs;
    at = Date.now();
    if (lead === "edge") {
      yield* authorAsEdge(device);
      phases.author_ms = Date.now() - at;
    }
    yield* untilAsync(
      async () => (await json(`/v1/operations/${operationId}`)).state === "account_ready",
      `${email} ready`,
    );
    phases.ready_ms = Date.now() - at;
    at = Date.now();
    const pairing = yield* readPairing(device);
    yield* obtainSeed(device, pairing);
    yield* adoptRoot(device, pairing);
    if (lead === "service") yield* meetAgent(device, pairing.agent!);
    phases.seed_adopt_ms = Date.now() - at;
    const total = Date.now() - t0;
    record({
      event: "enroll",
      lead,
      email,
      ok: true,
      total_ms: total,
      server_ms: total - phases.open_ms,
      ...phases,
      agent_oobi: pairing.agent!.oobi,
    });
    const enrolled: Enrolled = {
      device,
      email,
      account: pairing.account.id,
      group: pairing.group!.aid,
      leadMember: pairing.members[0].aid,
    };
    if (!keep) yield* device.close();
    return enrolled;
  } catch (error) {
    record({
      event: "enroll",
      lead,
      email,
      ok: false,
      total_ms: Date.now() - t0,
      ...phases,
      error: String((error as Error).message ?? error).slice(0, 300),
    });
    yield* device.close();
    return undefined;
  }
}

/** Enroll `count` holders, `concurrency` at a time. */
function* enrollMany(first: number, count: number, level: number) {
  let next = first;
  const end = first + count;
  let failed = 0;
  const started = Date.now();
  const workers = [];
  for (let w = 0; w < concurrency; w++) {
    workers.push(
      yield* spawn(function* () {
        while (next < end) {
          const i = next++;
          const done = yield* enroll("edge", `${args.prefix}-${i}@example.test`, false);
          if (!done) failed++;
        }
      }),
    );
  }
  for (const worker of workers) yield* worker;
  record({ event: "level-enrolled", level, count, failed, wall_ms: Date.now() - started });
}

/** Signed request, retried while the app answers it cannot serve yet. */
function* request(device: Device, path: string, body?: unknown) {
  return yield* device.request(path, body);
}

function* pollSigned(
  device: Device,
  path: string,
  done: (body: Record<string, unknown>) => boolean,
  what: string,
) {
  for (const start = Date.now(); Date.now() - start < STEP_MS; yield* sleep(500)) {
    const value = yield* request(device, path);
    assert.equal(value.status, 200, JSON.stringify(value.body));
    if (done(value.body)) return value.body;
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The holder side ready for the issuer and the verifier (the browser wallet's `learnDirectory`). */
function* prepare(holder: Enrolled, issuer: Enrolled, verifier: Enrolled) {
  yield* prepareHolder(world, holder.device, holder.group, issuer.group);
  const directory = yield* call(() => json(`/v1/tenants/default/directory`));
  const { oobi } = directory.participants.find((o: { aid: string }) => o.aid === verifier.group);
  const { runtime, hby } = holder.device.role;
  const resolved = yield* resolveOobi(
    runtime.results,
    { oobiery: runtime.oobiery, db: hby.db },
    oobi,
  );
  assert.equal(resolved.status.state, "resolved");
}

/** Issue one credential from `issuer` to `holder` and accept it; returns timings and the Grant. */
function* issueAndAccept(issuer: Enrolled, holder: Enrolled) {
  const side = holder.device.role;
  const ops = side.runtime.operations!;
  const holderHab = side.hby.habs.get(holder.group)!;
  const known = new Set(
    pendingGroupGrants(ops.issuance, { group: holderHab }).map((g) => g.grant),
  );
  const started = Date.now();
  const sent = holder.device.sent.length;
  const issued = yield* request(issuer.device, "/v1/issuer/credentials", {
    schema: ADDRESS,
    recipient: holder.email,
    attributes: ATTRIBUTES,
  });
  assert.equal(issued.status, 202, JSON.stringify(issued.body));
  let grant: string | undefined;
  yield* until(
    () => {
      grant = pendingGroupGrants(ops.issuance, { group: holderHab })
        .map((g) => g.grant).find((g) => !known.has(g));
      return !!grant;
    },
    "the Grant at the holder",
    STEP_MS,
  );
  const grantMs = Date.now() - started;
  approveGroupIssuanceExchange(ops.issuance, grant!);
  yield* until(
    () => {
      const read = issuanceStatus(ops.issuance, grant!);
      return read.state === "active" && read.needs === "admit";
    },
    "the holder's turn to admit",
    STEP_MS,
  );
  const admitAt = Date.now();
  const admit = yield* proposeGroupAdmit(ops.groupIpex, {
    hab: holderHab,
    grant: grant!,
    message: "",
  });
  const admitted = yield* waitForGroupIpex(side.runtime.results, ops.groupIpex, admit.said, {
    timeoutMs: STEP_MS,
  });
  assert.equal(admitted.status.state, "done");
  const operation = yield* pollSigned(
    issuer.device,
    issued.body.status_url,
    (b) => b.state !== "pending",
    "issued",
  );
  assert.equal(operation.state, "issued", JSON.stringify(operation));
  const issuerSn = side.hby.db.getKever(issuer.group)?.sn ?? -1;
  return {
    grant: grant!,
    admit: admit.said,
    grant_at_holder_ms: grantMs,
    admit_ms: Date.now() - admitAt,
    issued_ms: Date.now() - started,
    issuer_sn: issuerSn,
    /** Requests the holder's device made meanwhile: mailbox polls and deliveries. */
    holder_requests: holder.device.sent.length - sent,
  };
}

/** The verifier asks for the credential, the holder presents it, then a re-check of the bytes. */
function* presentAndVerify(verifier: Enrolled, holder: Enrolled, grant: string, admit: string) {
  const side = holder.device.role;
  const ops = side.runtime.operations!;
  const holderHab = side.hby.habs.get(holder.group)!;
  const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
  try {
    const wallet = new Wallet({
      hby: side.hby,
      registry: side.runtime.acdc!.store,
      exc: side.runtime.exc,
      db: walletDb,
    });
    yield* call(() => wallet.recordAdmission(grant, admit, { consent: true }));
    const requestId = `perf-${crypto.randomUUID()}`;
    const asked = Date.now();
    const asking = yield* request(verifier.device, "/v1/verifier/requests", {
      schema: ADDRESS,
      holder: holder.group,
      request_id: requestId,
    });
    assert.equal(asking.status, 202, JSON.stringify(asking.body));
    let apply: string | undefined;
    yield* until(
      () => {
        for (const [, exn] of side.hby.db.exns.getTopItemIter()) {
          if (
            exn.route === "/ipex/apply" && exn.sad!.ri === holder.group &&
            (exn.sad!.a as { request?: string }).request === requestId
          ) apply = exn.said!;
        }
        return !!apply && side.runtime.exc.complete(apply);
      },
      "the Apply at the holder",
      STEP_MS,
    );
    const applyMs = Date.now() - asked;
    const presenting = {
      hby: side.hby,
      rgy: side.runtime.acdc!,
      exc: side.runtime.exc,
      receiptor: new Receiptor(
        side.hby,
        side.runtime.protocol,
        side.runtime.http,
        side.runtime.clock,
      ),
      reactor: side.runtime.reactor,
      protocol: side.runtime.protocol,
      delivery: posterDelivery(side.runtime.postman),
      clock: side.runtime.clock,
      views: wallet,
    };
    const selection = { fromGrant: grant, presenterAuthorized: true };
    const offer = yield* proposeGroupNegotiation(presenting, ops.groupIpex, {
      verb: "offer",
      hab: holderHab,
      selection,
      options: { recipient: verifier.group, message: "", priorSaid: apply! },
    });
    let agree: string | undefined;
    yield* until(
      () => {
        for (const [, exn] of side.hby.db.exns.getTopItemIter()) {
          if (exn.route === "/ipex/agree" && exn.sad!.p === offer.said) agree = exn.said!;
        }
        return !!agree && side.runtime.exc.complete(agree);
      },
      "the verifier's Agree at the holder",
      STEP_MS,
    );
    const agreeMs = Date.now() - asked;
    const presentation = yield* proposeGroupPresentation(presenting, ops.groupIpex, {
      hab: holderHab,
      selection,
      options: { recipient: verifier.group, message: "", priorSaid: agree! },
    });
    yield* until(
      () => side.runtime.exc.retainedInput(presentation.said) !== null,
      "the presentation Grant at the holder",
      STEP_MS,
    );
    answerUnblind(ops.unblinding, presentation.said, {
      states: ["issued", "revoked", ""],
      proposer: holder.leadMember,
    });
    const result = yield* pollSigned(
      verifier.device,
      `/v1/verifier/requests/${requestId}`,
      (b) => b.result !== null,
      "the verifier's result",
    );
    const resultMs = Date.now() - asked;
    assert.equal(result.state, "verified", JSON.stringify(result));
    const presented = (result.result as { presented: string }).presented;
    const checkAt = Date.now();
    const verified = yield* request(verifier.device, "/v1/verifier/verify", { presented });
    // The verifier read the issuer's registry from the tenant's observer and holds the holder's
    // disclosure: while the registry's head stays where it verified it, the re-check holds.
    assert.equal(verified.body.status, "valid", JSON.stringify(verified.body));
    return {
      apply_at_holder_ms: applyMs,
      agree_at_holder_ms: agreeMs,
      verified_result_ms: resultMs,
      recheck_ms: Date.now() - checkAt,
    };
  } finally {
    yield* walletDb.close(true);
  }
}

/** The credential lane for `count` new holders at this level, one after another. */
function* credentialSample(level: number, issuer: Enrolled, verifier: Enrolled, first: number) {
  for (let i = 0; i < sampleSize; i++) {
    const holder = yield* enroll("edge", `${args.prefix}-c${first + i}@example.test`, true);
    if (!holder) continue;
    try {
      const at = Date.now();
      yield* prepare(holder, issuer, verifier);
      const prepareMs = Date.now() - at;
      const issued = yield* issueAndAccept(issuer, holder);
      const presented = yield* presentAndVerify(verifier, holder, issued.grant, issued.admit);
      record({
        event: "credential",
        level,
        ok: true,
        prepare_ms: prepareMs,
        ...issued,
        ...presented,
      });
      // Repeated issuance by the one issuer to this holder: the issuer's KEL grows each time.
      if (i === 0) {
        for (let k = 0; k < issuances; k++) {
          const again = yield* issueAndAccept(issuer, holder);
          record({ event: "reissue", level, k, ...again, grant: undefined, admit: undefined });
        }
      }
    } catch (error) {
      record({
        event: "credential",
        level,
        ok: false,
        error: String((error as Error).message ?? error).slice(0, 300),
      });
    } finally {
      yield* holder.device.close();
    }
  }
}

await run(function* () {
  const config = yield* call(() => json("/v1/config"));
  record({ event: "start", origin, levels, concurrency, kram: config.kram });
  const issuer = (yield* enroll("service", "issuer@example.test", true))!;
  const verifier = (yield* enroll("service", "verifier@example.test", true))!;
  assert.ok(issuer && verifier, "the issuer and the verifier did not enroll");
  // The issuer's and the verifier's tabs close: their devices stop polling their agents.
  yield* issuer.device.restart(issuer.device.edge, false);
  yield* verifier.device.restart(verifier.device.edge, false);
  let enrolled = 0;
  let sampled = 0;
  for (const level of levels) {
    record({ event: "level-start", level });
    yield* enrollMany(enrolled, level - enrolled, level);
    enrolled = level;
    record({ event: "idle-start", level, ms: idleMs });
    yield* sleep(idleMs);
    record({ event: "idle-end", level });
    yield* credentialSample(level, issuer, verifier, sampled);
    sampled += sampleSize;
    record({ event: "level-end", level });
  }
  yield* issuer.device.close();
  yield* verifier.device.close();
});
out.close();
