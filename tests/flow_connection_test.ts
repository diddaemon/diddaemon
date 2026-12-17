import { strict as assert } from "node:assert";
import { run, sleep, spawn } from "effection";
import { connection, type Outlet } from "../src/core/flow/connection.ts";

Deno.test("a connection delivers IPs in the order they were sent", async () => {
  await run(function* () {
    const { inlet, outlet } = connection<number>(4);
    for (const ip of [1, 2, 3]) yield* outlet.send(ip);
    const received = [yield* inlet.receive(), yield* inlet.receive(), yield* inlet.receive()];
    assert.deepEqual(received, [1, 2, 3]);
  });
});

Deno.test("a full connection suspends its sender until a receiver makes room", async () => {
  await run(function* () {
    const { inlet, outlet } = connection<number>(2);
    const sent: number[] = [];
    const sender = yield* spawn(function* () {
      for (const ip of [1, 2, 3, 4]) {
        yield* outlet.send(ip);
        sent.push(ip);
      }
    });
    // Let the sender run until it blocks: two fit, the third waits.
    yield* sleep(0);
    assert.deepEqual(sent, [1, 2]);
    assert.equal(yield* inlet.receive(), 1);
    yield* sleep(0);
    assert.deepEqual(sent, [1, 2, 3]);
    assert.deepEqual(
      [yield* inlet.receive(), yield* inlet.receive(), yield* inlet.receive()],
      [2, 3, 4],
    );
    yield* sender;
  });
});

Deno.test("suspended senders are admitted in the order they arrived", async () => {
  await run(function* () {
    const { inlet, outlet } = connection<string>(1);
    yield* outlet.send("first");
    for (const ip of ["a", "b", "c"]) yield* spawn(() => outlet.send(ip));
    yield* sleep(0);
    const received: string[] = [];
    for (let n = 0; n < 4; n++) received.push(yield* inlet.receive());
    assert.deepEqual(received, ["first", "a", "b", "c"]);
  });
});

Deno.test("a halted sender's IP is never delivered", async () => {
  await run(function* () {
    const { inlet, outlet } = connection<string>(1);
    yield* outlet.send("kept");
    const abandoned = yield* spawn(() => outlet.send("abandoned"));
    yield* sleep(0);
    yield* abandoned.halt();
    yield* spawn(() => outlet.send("later"));
    yield* sleep(0);
    assert.deepEqual([yield* inlet.receive(), yield* inlet.receive()], ["kept", "later"]);
  });
});

Deno.test("a halted receiver takes nothing off the connection", async () => {
  await run(function* () {
    const { inlet, outlet } = connection<string>(2);
    const gone = yield* spawn(() => inlet.receive());
    yield* sleep(0);
    yield* gone.halt();
    yield* outlet.send("for the next receiver");
    assert.equal(yield* inlet.receive(), "for the next receiver");
  });
});

Deno.test("a receiver waiting on an empty connection takes the next IP directly", async () => {
  await run(function* () {
    const { inlet, outlet } = connection<number>(1);
    const receiver = yield* spawn(() => inlet.receive());
    yield* sleep(0);
    yield* outlet.send(7);
    assert.equal(yield* receiver, 7);
    // The IP went to the receiver, not into the buffer: there is room for one more.
    yield* outlet.send(8);
    assert.equal(yield* inlet.receive(), 8);
  });
});

/** A request that carries the connection its answer rides on. */
interface Ask {
  n: number;
  reply: Outlet<number>;
}

Deno.test("a cycle of capacity-1 connections does not block when replies ride their own connection", async () => {
  await run(function* () {
    // Two components ask each other questions while answering the other's: with every capacity
    // set to 1 and the answer on the asker's own reply connection, neither waits on the other.
    const a = connection<Ask>(1), b = connection<Ask>(1);
    const answerer = (inbox: typeof a, ask: Outlet<Ask>, label: string) =>
      function* () {
        const answers: number[] = [];
        for (let n = 0; n < 5; n++) {
          const reply = connection<number>(1);
          yield* ask.send({ n, reply: reply.outlet });
          // Serve one incoming question before waiting on our own answer.
          const question = yield* inbox.inlet.receive();
          yield* question.reply.send(question.n * 10);
          answers.push(yield* reply.inlet.receive());
        }
        return `${label}:${answers.join(",")}`;
      };
    const first = yield* spawn(answerer(a, b.outlet, "a"));
    const second = yield* spawn(answerer(b, a.outlet, "b"));
    assert.deepEqual([yield* first, yield* second], ["a:0,10,20,30,40", "b:0,10,20,30,40"]);
  });
});

Deno.test("a connection needs room for at least one IP", () => {
  assert.throws(() => connection(0), /at least one/);
});
