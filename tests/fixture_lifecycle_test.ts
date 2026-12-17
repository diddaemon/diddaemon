import { strict as assert } from "node:assert";
import { call, resource, spawn, suspend } from "effection";
import { openFixture } from "./fixtures/lifecycle.ts";

/** Keep both resources alive across a scenario operation, then close twice and check reverse-order cleanup. */
Deno.test("fixture retains resources through the body and joins reverse-order cleanup", async () => {
  const events: string[] = [];
  const fixture = await openFixture(function* () {
    for (const name of ["database", "server"]) {
      yield* resource(function* (provide) {
        events.push("open " + name);
        try {
          yield* provide(undefined);
        } finally {
          yield* call(() => Promise.resolve());
          events.push("close " + name);
        }
      });
    }
    return 42;
  });
  try {
    assert.deepEqual(events, ["open database", "open server"]);
    assert.equal(
      await fixture.run(function* (value) {
        yield* call(() => Promise.resolve());
        return value;
      }),
      42,
    );
    assert.deepEqual(events, ["open database", "open server"]);
  } finally {
    await fixture.close();
  }
  await fixture.close();
  assert.deepEqual(events, ["open database", "open server", "close server", "close database"]);
});

/** Fail setup after acquiring a resource; openFixture must reject only after releasing that resource. */
Deno.test("failed fixture setup closes resources already acquired", async () => {
  let closed = false;
  await assert.rejects(
    openFixture(function* () {
      yield* resource(function* (provide) {
        try {
          yield* provide(undefined);
        } finally {
          closed = true;
        }
      });
      throw new Error("setup failed");
    }),
    /setup failed/,
  );
  assert.ok(closed);
});

/** Propagate a scenario assertion failure while keeping its environment available for afterEach cleanup. */
Deno.test("scenario rejection remains observable and afterEach can close its fixture", async () => {
  let closed = false;
  const fixture = await openFixture(function* () {
    yield* resource(function* (provide) {
      try {
        yield* provide(undefined);
      } finally {
        closed = true;
      }
    });
  });
  try {
    await assert.rejects(
      fixture.run(function* () {
        yield* call(() => Promise.resolve());
        assert.fail("scenario assertion");
      }),
      /scenario assertion/,
    );
    assert.equal(closed, false);
  } finally {
    await fixture.close();
  }
  assert.ok(closed);
});

/** Close while a scenario is suspended; the close promise must join its asynchronous finalizer. */
Deno.test("fixture cancellation joins an active body's asynchronous cleanup", async () => {
  const entered = Promise.withResolvers<void>();
  let closed = false;
  const fixture = await openFixture(function* () {});
  const body = fixture.run(function* () {
    try {
      entered.resolve();
      yield* suspend();
    } finally {
      yield* call(() => Promise.resolve());
      closed = true;
    }
  });
  const observed = body.catch(() => {});
  await entered.promise;
  await fixture.close();
  await observed;
  assert.ok(closed);
});

/** Fail a child after setup has returned; closing the fixture must report that background failure. */
Deno.test("background fixture failure is reported even after setup returned", async () => {
  const fail = Promise.withResolvers<void>();
  let closed = false;
  const fixture = await openFixture(function* () {
    yield* resource(function* (provide) {
      try {
        yield* provide(undefined);
      } finally {
        closed = true;
      }
    });
    yield* spawn(function* () {
      yield* call(() => fail.promise);
      throw new Error("background failed");
    });
  });
  fail.resolve();
  // Let the owned task observe the failure before explicitly closing it.
  await Promise.resolve();
  await assert.rejects(fixture.close(), /background failed/);
  assert.ok(closed);
});

/** Reject an inner finalizer and verify that outer resources still close before close() rejects. */
Deno.test("one cleanup failure does not prevent the remaining fixture resources closing", async () => {
  let outerClosed = false;
  const fixture = await openFixture(function* () {
    yield* resource(function* (provide) {
      try {
        yield* provide(undefined);
      } finally {
        outerClosed = true;
      }
    });
    yield* resource(function* (provide) {
      try {
        yield* provide(undefined);
      } finally {
        yield* call(() => Promise.reject(new Error("cleanup failed")));
      }
    });
  });
  await assert.rejects(fixture.close(), /cleanup failed/);
  assert.ok(outerClosed);
});
