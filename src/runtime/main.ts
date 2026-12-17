import postgres from "postgres";
import { createBilling } from "../billing/stripe.ts";
import { call, main, scoped, sleep, spawn, suspend } from "effection";
import { ownProcess, type ProcessOwner } from "./process.ts";
import type { SignupGrant } from "../core/ports/tenants.ts";
import { putSignupGrant } from "../tenancy/signup-grants.ts";
import { PostgresDatabase } from "../adapters/postgres/gateway/database.ts";
import { PostgresBillingLeases } from "../adapters/postgres/gateway/billing.ts";
import { systemClock } from "../core/ports/clock.ts";
import { commit, unitOfWork } from "../core/ports/unit-of-work.ts";
import { CAPABILITIES, type Capability } from "../account-profile.ts";
import { validateAccountEmail } from "../client/email.ts";
import { validateControllerEvidence } from "../tenancy/evidence.ts";
import { OPERATOR_TENANT } from "../tenancy/name.ts";
import type { EmailMessage, Mailer } from "../core/ports/mailer.ts";
import { ResendMailer } from "../email/resend.ts";
import { serveHttp } from "../adapters/http/server.ts";
import { PostgresStore } from "../adapters/postgres/migrations.ts";
import { EmailOutbox } from "../email/outbox.ts";
import { loadSecrets, roleKey } from "./secrets.ts";
import { startPerfSampler } from "./perf.ts";
import { provisionRoleStores, roleLoginUrl } from "../adapters/postgres/role/provision.ts";
import { HttpPeerAnnouncements } from "../adapters/http/internal.ts";
import { InternalPeers, type PeerSpec } from "../core/app/peers.ts";
import { HttpRoleDispatch } from "../adapters/http/role-dispatch.ts";
import { pruneRateLimits } from "../core/app/admission.ts";
import { runDeliveries } from "../core/app/dispatch.ts";
import { DEADLINE_GRACE_MS, runDeadlines } from "../core/app/reports.ts";
import { useServiceIdentity } from "../roles/identity.ts";
import { keepPeersEstablished } from "../roles/peers.ts";
import { roleDatabaseUrlName, roleEnvironment, roleSchema } from "../roles/config.ts";
import { ROLE_NAMES } from "../core/public-urls.ts";
import { kramWindowsFromEnv, publicUrlsFromEnv, roleAid, rolePorts } from "./settings.ts";
import { GatewayPins } from "../core/app/gateway-pins.ts";

/**
 * DIDDAEMON_SIGNUP_GRANTS="email=lead:capability[,capability]:Display Name;...": the signup grants
 * of tenant `default`, e.g. `issuer@example.com=service:issue:Example Issuer`. Each entry names its
 * lead and a display name; whether the service can run the profile is the store's to check.
 */
export function signupGrantsSetting(value: string): SignupGrant[] {
  return value.split(";").map((e) => e.trim()).filter(Boolean).map((entry) => {
    const refused = () =>
      new Error(
        `DIDDAEMON_SIGNUP_GRANTS: ${entry} is not email=lead:capability[,capability]:Display Name`,
      );
    const at = entry.indexOf("=");
    const [lead, capabilities = "", ...name] = entry.slice(at + 1).split(":");
    const parsed = capabilities.split(",").map((c) => c.trim()).filter(Boolean);
    const displayName = name.join(":").trim();
    const hasEmail = at >= 1;
    const isLead = lead.trim() === "edge" || lead.trim() === "service";
    const namesCapabilities = parsed.length > 0 &&
      parsed.every((c) => (CAPABILITIES as readonly string[]).includes(c));
    if (!hasEmail || !isLead || !namesCapabilities || !displayName) throw refused();
    let email;
    try {
      email = validateAccountEmail(entry.slice(0, at));
    } catch {
      throw refused();
    }
    return {
      email,
      lead: lead.trim() as SignupGrant["lead"],
      capabilities: parsed as Capability[],
      schemas: null,
      displayName,
    };
  });
}

/**
 * The signup grants the environment names. Refuses the removed DIDDAEMON_DEMO_ROLES, which an
 * operator who kept it would otherwise see ignored: accounts that sign up as plain holders where
 * issuers and verifiers were expected.
 */
export function signupGrantsFromEnv(get: (key: string) => string | undefined): SignupGrant[] {
  if (get("DIDDAEMON_DEMO_ROLES")) {
    throw new Error(
      "DIDDAEMON_DEMO_ROLES was removed; use DIDDAEMON_SIGNUP_GRANTS=" +
        '"email=lead:capability[,capability]:Display Name;..." instead',
    );
  }
  return signupGrantsSetting(get("DIDDAEMON_SIGNUP_GRANTS") ?? "");
}

/** Real single-host development composition. Secret values never belong in SQL or logs. */
if (import.meta.main) {
  await main(function* () {
    const database = Deno.env.get("DATABASE_URL");
    const directory = Deno.env.get("DIDDAEMON_DATA_DIR");
    const secretPath = Deno.env.get("DIDDAEMON_SECRET_FILE");
    const origin = Deno.env.get("PUBLIC_ORIGIN");
    if (!database || !directory || !secretPath || !origin) {
      throw new Error(
        "DATABASE_URL, DIDDAEMON_DATA_DIR, DIDDAEMON_SECRET_FILE and PUBLIC_ORIGIN are required",
      );
    }
    const hostname = Deno.env.get("HOST") ?? "127.0.0.1";
    const port = Number(Deno.env.get("PORT") ?? "8000");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
    // The role processes' loopback ports, checked before anything starts: none may overlap.
    const ports = rolePorts();
    const urls = publicUrlsFromEnv(origin);
    const capture = Deno.env.get("DIDDAEMON_TEST_EMAIL_CAPTURE") === "1";
    if (
      capture &&
      (Deno.env.get("DIDDAEMON_ENV") !== "test" ||
        !["127.0.0.1", "localhost", "::1"].includes(hostname) ||
        !new URL(database).pathname.endsWith("_test"))
    ) {
      throw new Error(
        "Email capture requires explicit test mode, loopback binding, and a test database",
      );
    }
    yield* call(() => Deno.mkdir(directory, { recursive: true, mode: 0o700 }));
    const secrets = yield* call(() =>
      loadSecrets(secretPath, Deno.env.get("DIDDAEMON_INITIALIZE_SECRETS") === "1")
    );
    const sql = postgres(database, {
      max: 8,
      onnotice: () => {},
      connect_timeout: 10,
      idle_timeout: 20,
      connection: { statement_timeout: 5000, lock_timeout: 5000 },
    });
    let closeEmails = () => {};
    let closeBilling = () => {};
    let worker: ProcessOwner | undefined;
    const roles: ProcessOwner[] = [];
    try {
      yield* scoped(function* () {
        const store = new PostgresStore(sql);
        yield* call(() => store.migrateAll());
        const db = new PostgresDatabase(sql);
        // The operator, the manager of `default`: its AID's signed inception, public data.
        const operatorInception = Deno.env.get("DIDDAEMON_OPERATOR_INCEPTION");
        const operator = operatorInception
          ? validateControllerEvidence(operatorInception)
          : undefined;
        yield* scoped(function* () {
          const s = yield* unitOfWork(db);
          yield* call(() => s.tenants.ensureDefault(operator));
          yield* commit(s);
        });
        // The `default` tenant's signup grants, upserted at every start; a grant the setting no
        // longer names stays until its manager deletes it.
        for (const grant of signupGrantsFromEnv((key) => Deno.env.get(key))) {
          yield* scoped(function* () {
            const s = yield* unitOfWork(db);
            yield* call(() => putSignupGrant(s, OPERATOR_TENANT, grant.email, grant));
            yield* commit(s);
          });
        }
        const billing = createBilling(
          (key) => Deno.env.get(key),
          origin,
          { db, leases: new PostgresBillingLeases(sql), clock: systemClock },
          secrets.vaultKey,
        );
        closeBilling = () => billing?.close();
        const emails = new EmailOutbox(db, {
          key: secrets.vaultKey,
          origin,
          from: Deno.env.get("DIDDAEMON_EMAIL_FROM") || undefined,
          clock: systemClock,
        });
        closeEmails = () => emails.close();
        const messages: EmailMessage[] = [];
        const mailer: Mailer = capture
          ? {
            *send(message) {
              yield* call(() => {
                messages.push(message);
                if (messages.length > 1000) messages.shift();
              });
            },
          }
          : new ResendMailer(Deno.env.get("RESEND_API_KEY") ?? "");
        yield* spawn(function* () {
          while (true) {
            try {
              while (yield* emails.processOne(mailer)) { /* drain before sleeping */ }
            } catch { /* Durable lease survives interruption; no message contents are logged. */ }
            yield* sleep(1000);
          }
        });
        // The parent owns the billing worker's lifetime.
        yield* ownProcess(
          new Deno.Command(Deno.execPath(), {
            args: ["run", "-A", new URL("./worker.ts", import.meta.url).href],
            stdin: "piped",
            stdout: "inherit",
            stderr: "inherit",
          }),
          5000,
          (owner) => {
            worker = owner;
          },
        );
        // The KERI roles are separate processes: LMDB needs FFI, and a role fault must not take the
        // HTTP service's memory with it. Each is owned like the worker. The registry
        // role holds every tenant's registrar and observer.
        // Each role process has its own database login and private schema. A deployment that
        // sets a role's DIDDAEMON_<ROLE>_DATABASE_URL provisioned it itself; every other role gets
        // a login this start creates with a fresh random password, which only that child's
        // environment holds. A password derived from the secret file would outlive the start and
        // tie every login to one key; a generated one dies with the supervisor.
        // The roles reach the gateway's internal surface here, and pin the AID it serves.
        const gatewayUrl = new URL(
          Deno.env.get("DIDDAEMON_GATEWAY_INTERNAL_URL") ?? `http://127.0.0.1:${port}`,
        ).origin;
        const stores = ROLE_NAMES.map((name) => ({
          name,
          schema: roleSchema(name),
          setting: roleDatabaseUrlName(name),
        }));
        const unprovided = stores.filter((role) => !Deno.env.get(role.setting));
        const passwords = unprovided.length === 0
          ? new Map<string, string>()
          : yield* call(() => provisionRoleStores(sql, unprovided.map((role) => role.name)));
        for (const store of stores) {
          const password = passwords.get(store.schema);
          const env: Record<string, string> = {
            DIDDAEMON_GATEWAY_INTERNAL_URL: gatewayUrl,
            ...(password
              ? { [store.setting]: roleLoginUrl(database, store.schema, password) }
              : {}),
          };
          yield* ownProcess(
            new Deno.Command(Deno.execPath(), {
              args: [
                "run",
                "-A",
                "--unstable-ffi",
                // Load runs only (ops/perf): extra Deno flags for the role processes, e.g. an
                // inspector port.
                ...(Deno.env.get(`DIDDAEMON_PERF_${store.name.toUpperCase()}_DENO_FLAGS`) ?? "")
                  .split(
                    " ",
                  )
                  .filter(Boolean),
                new URL("../roles/process.ts", import.meta.url).href,
                store.name,
              ],
              // Only the role's own store: the child never gets the gateway's `DATABASE_URL`.
              clearEnv: true,
              env: roleEnvironment(store.name, Deno.env.toObject(), env),
              stdin: "piped",
              stdout: "inherit",
              stderr: "inherit",
            }),
            5000,
            (owner) => {
              roles.push(owner);
            },
          );
        }
        const roleUrls = {
          agent: `http://127.0.0.1:${ports.agent}`,
          custody: `http://127.0.0.1:${ports.custody}`,
          registry: `http://127.0.0.1:${ports.registry}`,
        };
        // The gateway's own service AID signs dispatch and nothing else. It pins each role's AID
        // as it resolves it, and /readyz waits for every one.
        const gatewayKey = roleKey(secrets.vaultKey, "gateway");
        const identity = yield* useServiceIdentity({
          directory: `${directory}/gateway/identity`,
          key: gatewayKey,
          slot: "gateway",
          url: gatewayUrl,
        });
        gatewayKey.fill(0);
        const specs: PeerSpec[] = [
          { slot: "agent", url: roleUrls.agent, aid: roleAid("agent") },
          { slot: "custody", url: roleUrls.custody, aid: roleAid("custody") },
          { slot: "registry", url: roleUrls.registry, aid: roleAid("registry") },
        ];
        const peers = new InternalPeers({
          specs,
          book: new GatewayPins(db),
          keys: identity,
          announcements: new HttpPeerAnnouncements(),
          clock: systemClock,
        });
        yield* spawn(() => keepPeersEstablished(peers, specs.map((spec) => spec.slot)));
        // The gateway's stages: the deliveries outbox, sent to the roles with no Unit of Work
        // open, and the deadline that ends a staged operation no role ended.
        const dispatch = new HttpRoleDispatch(roleUrls, identity, systemClock);
        yield* spawn(() => pruneRateLimits({ db, clock: systemClock }));
        yield* spawn(() => runDeliveries({ db, clock: systemClock, dispatch }));
        yield* spawn(() => runDeadlines({ db, clock: systemClock }, DEADLINE_GRACE_MS));
        yield* serveHttp({
          urls,
          internal: { identity, peers, origin: gatewayUrl },
          roleUrls,
          kram: kramWindowsFromEnv(),
          allowedOrigins: new Set(
            (Deno.env.get("DIDDAEMON_ALLOWED_ORIGINS") ?? "").split(",").map((value) =>
              value.trim()
            ).filter(Boolean),
          ),
          db,
          billing,
          emails,
          hostname,
          port,
          clock: systemClock,
          ...(capture ? { testCapture: messages } : {}),
          // Ready once storage answers, every KERI role process (agent, custody and
          // registry) has its service AID resolved and pinned, and each serves its loopback
          // health check: the roles start after the listener,
          // and /v1/config and the forwarded prefixes need them.
          roles: {
            serving: async () =>
              peers.ready() &&
              (await Promise.all(
                [roleUrls.agent, roleUrls.custody, roleUrls.registry].map(roleHealthy),
              )).every(Boolean),
          },
        });
        startPerfSampler("app");
        console.log(
          "diddaemon development service listening; independent custody and paid-production gates remain separate.",
        );
        yield* suspend();
      });
    } finally {
      // Start the ordered cleanup before yielding; nested scope cancellation cannot skip it.
      const cleanup = (async () => {
        try {
          await Promise.all([worker?.stop(), ...roles.map((role) => role.stop())]);
        } finally {
          closeEmails();
          try {
            await sql.end();
          } finally {
            closeBilling();
            secrets.vaultKey.fill(0);
          }
        }
      })();
      yield* call(() => cleanup);
    }
  });
}

/** Whether a KERI role answers its loopback health check within a second. */
async function roleHealthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}
