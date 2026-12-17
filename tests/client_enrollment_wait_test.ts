/**
 * `completeEnrollment` (src/client/session.ts) names the account's agent from the pairing read
 * before it uses it: the agent's fact reaches the gateway after the root is named, so the client
 * keeps reading until the agent is there, within its own deadline.
 */
import { strict as assert } from "node:assert";
import { completeEnrollment, openSession, signOut } from "../src/client/session.ts";
import { mapStorage } from "./helpers/storage.ts";

Deno.test("the client waits for the pairing read to name the agent, and times out without one", async () => {
  let reads = 0;
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
    if (!new URL(request.url).pathname.endsWith("/pairing")) {
      return new Response("Not Found", { status: 404 });
    }
    reads++;
    // Custody has named the root, and no agent is named yet.
    return Response.json({
      account: { id: crypto.randomUUID(), lead: "service", capabilities: [], status: "pending" },
      group: null,
      members: [],
      agent: null,
      enrollment: { state: "enrolling", expected: "E" + "x".repeat(43), reason: null },
      rotation: null,
    });
  });
  try {
    const { port } = server.addr as Deno.NetAddr;
    const session = await openSession({
      apiBase: `http://127.0.0.1:${port}`,
      tenant: "default",
      email: "waits@example.test",
      password: "correct horse battery staple",
      storage: mapStorage(),
    });
    try {
      await assert.rejects(
        completeEnrollment(session, { timeoutMs: 1_800 }),
        /Timed out waiting for custody to name the account root and the account's agent/,
      );
      assert.ok(reads >= 2, `it kept reading the pairing (${reads} reads)`);
    } finally {
      await signOut(session);
    }
  } finally {
    await server.shutdown();
  }
});
