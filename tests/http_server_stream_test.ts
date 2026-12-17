import { strict as assert } from "node:assert";
import { run, suspend } from "effection";
import { publicUrls } from "../src/core/public-urls.ts";
import { EmailOutbox } from "../src/email/outbox.ts";
import { serveHttp } from "../src/adapters/http/server.ts";
import { MemoryDatabase } from "./support/memory/database.ts";
import { systemClock } from "../src/core/ports/clock.ts";
import { kramWindowsFromEnv } from "../src/runtime/settings.ts";

Deno.test("serveHttp shutdown ends a streamed KERI response a client holds open", async () => {
  // A role that streams forever, as a mailbox poll does until its own deadline.
  const role = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode("poll\n"));
            return new Promise((resolve) => setTimeout(resolve, 100));
          },
        }),
      ),
  );
  const roleUrl = `http://127.0.0.1:${role.addr.port}`;
  let url = "";
  let ready!: () => void;
  const up = new Promise<void>((resolve) => ready = resolve);
  const service = run(function* () {
    url = (yield* serveHttp({
      urls: publicUrls("http://127.0.0.1"),
      hostname: "127.0.0.1",
      port: 0,
      db: new MemoryDatabase(),
      clock: systemClock,
      emails: new EmailOutbox(new MemoryDatabase(), {
        key: new Uint8Array(32),
        origin: "http://127.0.0.1",
        clock: systemClock,
      }),
      roleUrls: { agent: roleUrl, custody: roleUrl },
      kram: kramWindowsFromEnv(),
    })).url;
    ready();
    yield* suspend();
  });
  const client = Deno.createHttpClient({});
  try {
    await up;
    const response = await fetch(`${url}/keri/agent/Eaid/poll`, { client });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await reader.read();
    // The client still holds the stream open; shutdown must not wait for it.
    const outcome = await Promise.race([
      service.halt().then(() => "stopped"),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 5000)),
    ]);
    assert.equal(outcome, "stopped");
    await reader.cancel().catch(() => {});
  } finally {
    client.close();
    await Promise.race([role.shutdown(), new Promise((r) => setTimeout(r, 1000))]);
  }
});
