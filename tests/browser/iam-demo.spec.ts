import { expect, test } from "@playwright/test";
import { parseBytes, Siger, Verfer } from "cesr-ts";
import { emailLink, signIn } from "./account-flow.ts";

test.use({ actionTimeout: 15000, navigationTimeout: 30000 });

interface Pairing {
  account: { status: string; lead: string; capabilities: string[] };
  group: { aid: string; kel: string | null } | null;
  members: { role: string; aid: string; url: string | null }[];
  agent: { aid: string; oobi: string } | null;
}

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** Every indexed signature in a frame's attachment groups, at any depth. */
function sigers(node: unknown): Siger[] {
  if (node instanceof Siger) return [node];
  if (Array.isArray(node)) return node.flatMap(sigers);
  if (node && typeof node === "object") return Object.values(node).flatMap(sigers);
  return [];
}

test("a browser wallet signs up, authors its account root as lead and signs in again", async ({ browser, page, request }) => {
  test.setTimeout(420000);
  const email = `iam-${crypto.randomUUID()}@example.test`;
  const password = `Demo-password-${crypto.randomUUID()}`;
  const api: { path: string; body: string | null; cookie?: string }[] = [];
  // KERI deliveries to the custodian, at its agent's path `/keri/custody/{tenant}/{agent AID}`.
  const custody: Uint8Array[] = [];
  const custodyPaths = new Set<string>();
  page.on("request", (outgoing) => {
    const target = new URL(outgoing.url());
    if (target.pathname.startsWith("/keri/custody") && outgoing.method() === "PUT") {
      expect(outgoing.headers()["content-type"]).toBe("application/cesr");
      custodyPaths.add(target.pathname);
      custody.push(new Uint8Array(outgoing.postDataBuffer()!));
    }
    if (target.pathname.startsWith("/v1/")) {
      api.push({
        path: target.pathname,
        body: outgoing.postData(),
        cookie: outgoing.headers().cookie,
      });
    }
  });
  // The pairing data the server hands the wallet: custody's view of the account root.
  let pairing: Pairing | undefined;
  page.on("response", async (response) => {
    if (/^\/v1\/edges\/[^/]+\/pairing$/.test(new URL(response.url()).pathname) && response.ok()) {
      // A read still in flight when the test ends is of no interest.
      pairing = await response.json().catch(() => pairing);
    }
  });
  page.on("console", (message) => {
    if (message.type() === "error") console.log(`browser: ${message.text()}`);
  });
  // The account seed's requests to custody, `POST /keri/custody/{tenant}/{agent AID}/seed`, and how long
  // each took to answer.
  const seedRequests: number[] = [];
  page.on("requestfinished", (finished) => {
    if (/\/keri\/custody\/[^/]+\/[^/]+\/seed$/.test(new URL(finished.url()).pathname)) {
      seedRequests.push(finished.timing().responseEnd);
    }
  });

  await page.goto("/signup");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible({
    timeout: 60000,
  });
  const signup = JSON.parse(api.find((outgoing) => outgoing.path === "/v1/auth/signup")!.body!);
  expect(Object.keys(signup).sort()).toEqual(["edge", "email", "operation_id"]);
  const inception = parseBytes(bytes(signup.edge))[0].body.ked as {
    i: string;
    k: string[];
    n: string[];
  };
  expect(inception.n).toEqual([]);

  await page.goto(await emailLink(request, email, "verification"));
  await page.getByLabel("Password", { exact: true }).fill(password);
  const confirmed = Date.now();
  await page.getByRole("button", { name: "Confirm email", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Setting up your account" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Your account is ready" })).toBeVisible({
    timeout: 180000,
  });
  console.log(`iam-demo: confirm to ready ${Date.now() - confirmed} ms`);

  const ready = pairing!;
  expect(ready.account).toMatchObject({ status: "ready", lead: "edge", capabilities: ["hold"] });
  await expect(page.getByTestId("root-aid")).toHaveText(ready.group!.aid);
  await expect(page.getByTestId("account-kind")).toHaveText("Personal account");
  await expect(page.getByTestId("wallet-health")).toHaveText("ok");
  const rows = page.getByTestId("member-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("This device (you)");
  await expect(rows.nth(0)).toContainText("Lead");
  await expect(rows.nth(0)).toContainText(inception.i);
  await expect(rows.nth(1)).toContainText("Recovery custodian");
  expect(ready.members.map((m) => m.role)).toEqual(["edge", "custodian"]);
  expect(ready.members[0].aid).toBe(inception.i);

  // The browser delivered to one path, the custodian's agent's, which names the tenant and the agent's AID.
  const custodian = ready.members.find((m) => m.role === "custodian")!;
  const agentPath = new URL(custodian.url!).pathname;
  expect(agentPath).toMatch(/^\/keri\/custody\/default\/[A-Za-z0-9_-]{44}$/);
  expect([...custodyPaths]).toEqual([agentPath]);
  // Custody's copy of the root inception carries the edge's signature at index 0 and no other:
  // custody did not sign it.
  const root = parseBytes(bytes(ready.group!.kel!)).find((frame) => frame.body.ked?.t === "icp")!;
  // The browser authored the root: one `/fwd` to the custodian's agent carries that event, as a
  // CESR bytes attachment (base64url, zero lead bytes to a multiple of three).
  const lead = (3 - root.body.raw.length % 3) % 3;
  const embedded = btoa(String.fromCharCode(...new Uint8Array(lead), ...root.body.raw))
    .replaceAll("+", "-").replaceAll("/", "_");
  const authored = custody.filter((body) => new TextDecoder().decode(body).includes(embedded));
  expect(authored).toHaveLength(1);
  expect(parseBytes(authored[0]).map((frame) => frame.body.ked)).toContainEqual(
    expect.objectContaining({ t: "exn", r: "/fwd", q: { pre: custodian.aid, topic: "replay" } }),
  );
  expect(root.body.ked?.i).toBe(ready.group!.aid);
  expect((root.body.ked as { k: string[] }).k[0]).toBe(inception.k[0]);
  const edgeKey = new Verfer({ qb64: inception.k[0] });
  const signatures = sigers(root.attachments);
  expect(signatures.map((siger) => siger.index)).toEqual([0]);
  expect(edgeKey.verify(signatures[0].raw, root.body.raw)).toBe(true);

  // What the library keeps: the edge secret and the account seed custody released to this edge.
  const origin = new URL(page.url()).origin;
  const kept = (on = page) =>
    on.evaluate(() =>
      Object.fromEntries(
        Object.keys(localStorage).filter((key) => key.startsWith("diddaemon/")).map((key) => [key, localStorage.getItem(key)]),
      )
    );
  const seedKey = `diddaemon/seed/${origin}/default/${inception.i}`;
  const stored = await kept();
  expect(Object.keys(stored).sort()).toEqual([`diddaemon/edge-secret/${origin}/default`, seedKey]);
  expect(JSON.parse(stored[`diddaemon/edge-secret/${origin}/default`]!)).toMatchObject({
    email,
    edge: inception.i,
  });
  expect(JSON.stringify(stored)).not.toContain(password);
  // The seed, the account root, which names the wallet's store, and the agent the wallet relays
  // through: the custodian's.
  const { seed, root: named, relay } = JSON.parse(stored[seedKey]!);
  expect(seed).toMatch(/^A[A-Za-z0-9_-]{43}$/);
  expect(named).toBe(ready.group!.aid);
  expect(relay).toEqual(ready.agent);
  expect(new URL(relay.oobi).pathname).toBe(`${agentPath}/oobi/${relay.aid}/controller`);
  expect(seedRequests).toHaveLength(1);
  console.log(`iam-demo: seed request at enrollment ${seedRequests[0].toFixed(0)} ms`);

  // A reload drops the in-memory session; the page signs in again from what the library keeps:
  // no password prompt and no call to custody.
  const reloading = Date.now();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Your account is ready" })).toBeVisible();
  console.log(`iam-demo: reload sign in to ready ${Date.now() - reloading} ms`);
  await expect(page.getByLabel("Password", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("root-aid")).toHaveText(ready.group!.aid);
  await expect(page.getByTestId("wallet-health")).toHaveText("ok");
  expect(seedRequests).toHaveLength(1);

  // Sign-out clears both stored values.
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  expect(await kept()).toEqual({});
  await page.reload();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  expect(await signIn(page, email, `${password}-wrong`)).toBe(false);
  await expect(page.getByRole("alert")).toHaveText("The email or password is incorrect.");
  // The server refused the wrong edge before anything was kept for it.
  expect(await kept()).toEqual({});
  // With the password, the same device asks custody again: its wallet opens with the same seed.
  const signingIn = Date.now();
  expect(await signIn(page, email, password)).toBe(true);
  console.log(`iam-demo: sign in with password, no stored seed, to ready ${Date.now() - signingIn} ms`);
  await expect(page.getByTestId("root-aid")).toHaveText(ready.group!.aid);
  await expect(page.getByTestId("wallet-health")).toHaveText("ok");
  expect(JSON.parse((await kept())[seedKey]!).seed).toBe(seed);
  expect(seedRequests).toHaveLength(2);

  // A fresh device (no browser storage) gets the same seed from custody and re-joins the root.
  const device = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const fresh = await device.newPage();
    fresh.on("console", (message) => {
      if (message.type() === "error") console.log(`fresh device: ${message.text()}`);
    });
    const freshSeeds: number[] = [];
    fresh.on("requestfinished", (finished) => {
      if (/\/keri\/custody\/[^/]+\/[^/]+\/seed$/.test(new URL(finished.url()).pathname)) {
        freshSeeds.push(finished.timing().responseEnd);
      }
    });
    const joining = Date.now();
    expect(await signIn(fresh, email, password)).toBe(true);
    console.log(`iam-demo: fresh-device sign in to ready ${Date.now() - joining} ms`);
    expect(freshSeeds).toHaveLength(1);
    console.log(`iam-demo: fresh-device seed request ${freshSeeds[0].toFixed(0)} ms`);
    expect(JSON.parse((await kept(fresh))[seedKey]!).seed).toBe(seed);
    await expect(fresh.getByTestId("root-aid")).toHaveText(ready.group!.aid);
    await expect(fresh.getByTestId("member-row")).toHaveCount(2);
    await expect(fresh.getByTestId("member-row").nth(0)).toContainText("This device (you)");
    await expect(fresh.getByTestId("wallet-health")).toHaveText("ok");
  } finally {
    await device.close();
  }

  expect(api.every((outgoing) => !outgoing.body?.includes(password))).toBeTruthy();
  expect(api.every((outgoing) => outgoing.cookie === undefined)).toBeTruthy();
});
