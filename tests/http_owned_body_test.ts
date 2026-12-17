import { strict as assert } from "node:assert";
import { run } from "effection";
import { boundedJsonOperation, boundedTextOperation } from "../src/runtime/owned-body.ts";

/** A stopped caller must not leave owned work running. The scenario exposes the lifetime boundary and checks the resulting state before dependencies are released. */
Deno.test("owned body cancellation starts and joins stream cancellation before releasing reader", async () => {
  const entered = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false, finished = false, advanced = false;
  const stream = new ReadableStream<Uint8Array>({
    /** Stream start callback: expose the selected bytes or cancellation observation to the surrounding transport scenario. */
    start(value) {
      controller = value;
    },
    /** Stream pull callback: expose the selected bytes or cancellation observation to the surrounding transport scenario. */
    pull() {
      entered.resolve();
    },
    /** Stream cancel callback: expose the selected bytes or cancellation observation to the surrounding transport scenario. */
    async cancel() {
      cancelled = true;
      await released.promise;
    },
  });
  const request = new Request("http://localhost/", { method: "POST", body: stream });
  const task = run(function* () {
    yield* boundedJsonOperation(request, 256);
    advanced = true;
  });
  try {
    await entered.promise;
    assert.equal(stream.locked, true);
    const halted = task.halt().then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(cancelled, true, "halt must cancel the real stalled upload");
    assert.equal(finished, false, "halt must join the underlying cancellation");
    assert.equal(stream.locked, true, "reader stays owned until cancellation settles");
    released.resolve();
    await halted;
    assert.equal(stream.locked, false);
    assert.equal(advanced, false, "cancelled body must not resume caller mutation");
  } finally {
    released.resolve();
    try {
      controller.close();
    } catch { /* cancelled stream */ }
    await task.halt();
  }
});

/** Keep the inputs and observable outcomes together: the actions below establish the behavior named by this test, including its negative cases. */
Deno.test("owned body preserves UTF8, object and actual byte bounds without trusting length", async () => {
  /** Perform one request with the scenario inputs and return the response for assertions. */
  const request = (body: BodyInit) =>
    new Request("http://localhost/", {
      method: "POST",
      body,
      headers: { "content-length": "1" },
    });
  assert.equal(await run(() => boundedTextOperation(request("é"), 2)), "é");
  await assert.rejects(run(() => boundedTextOperation(request("é"), 1)), /too large/);
  assert.deepEqual(await run(() => boundedJsonOperation(request('{"ok":true}'), 11)), { ok: true });
  for (const body of ["null", "[]", "1", '"text"', "{"]) {
    await assert.rejects(run(() => boundedJsonOperation(request(body), 64)));
  }
  await assert.rejects(run(() => boundedTextOperation(request(new Uint8Array([0xc3, 0x28])), 2)));
  await assert.rejects(run(() => boundedJsonOperation(new Request("http://localhost/"))));
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    /** Stream start callback: expose the selected bytes or cancellation observation to the surrounding transport scenario. */
    start(controller) {
      controller.enqueue(new Uint8Array(17));
    },
    /** Stream cancel callback: expose the selected bytes or cancellation observation to the surrounding transport scenario. */
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(run(() => boundedJsonOperation(request(stream), 16)), /too large/);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

/** A stopped caller must not leave owned work running. The scenario exposes the lifetime boundary and checks the resulting state before dependencies are released. */
Deno.test("owned body releases its reader even when source cancellation rejects", async () => {
  const stream = new ReadableStream<Uint8Array>({
    /** Stream start callback: expose the selected bytes or cancellation observation to the surrounding transport scenario. */
    start(controller) {
      controller.enqueue(new Uint8Array(2));
    },
    /** Inject the cancel failure when this callback is reached; the scenario specifies the expected rejection. */
    cancel() {
      throw new Error("source cancellation failed");
    },
  });
  await assert.rejects(
    run(() =>
      boundedTextOperation(
        new Request("http://localhost/", {
          method: "POST",
          body: stream,
        }),
        1,
      )
    ),
    /source cancellation failed/,
  );
  assert.equal(stream.locked, false);
});
