import { publicUrls } from "../src/core/public-urls.ts";
import { EmailOutbox } from "../src/email/outbox.ts";
import { strict as assert } from "node:assert";
import { call, run, suspend } from "effection";
import { type AppOptions } from "../src/adapters/http/app.ts";
import { MAX_ACTIVE_REQUESTS, serveHttp } from "../src/adapters/http/server.ts";
import { MemoryDatabase } from "./support/memory/database.ts";
import { systemClock } from "../src/core/ports/clock.ts";

/** Deferred for the test scenario; keep the caller's assertions separate from this helper. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => resolve = accept);
  return { promise, resolve };
}

/** Bound an asynchronous fixture operation so a stalled test fails instead of hanging. */
async function bounded<T>(promise: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("HTTP lifecycle did not settle within 3s")),
          3000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Pending infrastructure only: these tests never simulate accepted business operations. */
function pendingInfrastructure() {
  const pending: Array<() => void> = [];
  const entered = new Map<number, ReturnType<typeof deferred<void>>>();
  let requests = 0;
  // Each readiness probe asks the roles, and the roles hold the answer until released.
  const roles = {
    serving() {
      requests++;
      entered.get(requests)?.resolve();
      return new Promise<boolean>((resolve) => pending.push(() => resolve(true)));
    },
  };
  const options: AppOptions & { hostname: string; port: number } = {
    urls: publicUrls("http://127.0.0.1"),
    hostname: "127.0.0.1",
    port: 0,
    db: new MemoryDatabase(),
    clock: systemClock,
    roles,
    emails: new EmailOutbox(new MemoryDatabase(), {
      key: new Uint8Array(32),
      origin: "http://127.0.0.1",
      clock: systemClock,
    }),
  };
  return {
    options,
    /** Request count test double: define this dependency's response or failure for the enclosing scenario. */
    requestCount: () => requests,
    /** Wait until the expected held requests have arrived before triggering cancellation. */
    untilRequests(count: number) {
      if (requests >= count) return Promise.resolve();
      const signal = deferred<void>();
      entered.set(count, signal);
      return signal.promise;
    },
    /** Release the deliberately held requests so cancellation can finish. */
    releaseRequests() {
      pending.splice(0).forEach((resolve) => resolve());
    },
  };
}

/** Exercise the account boundary with explicit inputs, then distinguish accepted work from rejected or stale authority. */
Deno.test("serveHttp bounds its active requests and releases admission after completion", async () => {
  const fixture = pendingInfrastructure();
  const ready = deferred<string>();
  const service = run(function* () {
    const listener = yield* serveHttp(fixture.options);
    ready.resolve(listener.url);
    yield* suspend();
  });
  const client = Deno.createHttpClient({});
  const responses: Promise<Response>[] = [];
  try {
    const url = await bounded(ready.promise);
    // In batches: a burst of a thousand connects overruns the listen backlog.
    while (responses.length < MAX_ACTIVE_REQUESTS) {
      for (let i = 0; i < 64; i++) responses.push(fetch(`${url}/readyz`, { client }));
      await bounded(fixture.untilRequests(responses.length));
    }
    const busy = await bounded(fetch(`${url}/readyz`, { client }));
    assert.equal(busy.status, 503);
    assert.match(busy.headers.get("content-type") ?? "", /application\/json/);
    assert.match((await busy.json()).message, /retry/i);
    assert.equal(fixture.requestCount(), MAX_ACTIVE_REQUESTS);
    fixture.releaseRequests();
    for (const response of await bounded(Promise.all(responses))) {
      assert.equal(response.status, 200);
      await response.text();
    }
    const subsequent = fetch(`${url}/readyz`, { client });
    responses.push(subsequent);
    await bounded(fixture.untilRequests(MAX_ACTIVE_REQUESTS + 1));
    fixture.releaseRequests();
    assert.equal((await bounded(subsequent)).status, 200);
    await (await subsequent).text();
  } finally {
    fixture.releaseRequests();
    client.close();
    await bounded(service.halt());
    await Promise.allSettled(responses);
  }
});

/** A stopped caller must not leave owned work running. The scenario exposes the lifetime boundary and checks the resulting state before dependencies are released. */
Deno.test("serveHttp shutdown joins pending request before closing the listener", async () => {
  const fixture = pendingInfrastructure();
  const ready = deferred<string>();
  const service = run(function* () {
    ready.resolve((yield* serveHttp(fixture.options)).url);
    yield* suspend();
  });
  const client = Deno.createHttpClient({});
  let response: Promise<Response> | undefined;
  let url = "";
  try {
    url = await bounded(ready.promise);
    response = fetch(`${url}/readyz`, { client });
    await bounded(fixture.untilRequests(1));
    // The provider has not resolved: service shutdown must cancel its owned work.
    await bounded(service.halt().then(() => {}));
    assert.equal((await bounded(response)).status, 503);
    await (await response).text();
    const probe = Deno.listen({ hostname: "127.0.0.1", port: Number(new URL(url).port) });
    probe.close();
  } finally {
    fixture.releaseRequests();
    client.close();
    await bounded(service.halt());
    if (response) await response.catch(() => {});
  }
});

/** Exercise the account boundary with explicit inputs, then distinguish accepted work from rejected or stale authority. */
Deno.test("serveHttp unwinds its listener when a following startup dependency fails", async () => {
  const fixture = pendingInfrastructure();
  let url = "";
  const startup = run(function* () {
    url = (yield* serveHttp(fixture.options)).url;
    yield* call(() => Promise.resolve());
    throw new Error("following startup dependency failed");
  });
  try {
    await assert.rejects(() => bounded(startup), /following startup dependency failed/);
    const probe = Deno.listen({ hostname: "127.0.0.1", port: Number(new URL(url).port) });
    probe.close();
  } finally {
    await bounded(startup.halt());
  }
});
