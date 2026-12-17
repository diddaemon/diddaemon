/**
 * `threadsLacking` compares custody's presentation threads with the wallet's per message, and
 * `refillPlan` names what a refill pulls and pushes from the two sides' holdings, and
 * `pullRequests` splits what a refill pulls into the requests that carry it.
 */
import { strict as assert } from "node:assert";
import type { ApplyThread, GroupDisclosure } from "keri-ts/runtime";
import { type Holdings, pullRequests, refillPlan, threadsLacking } from "../src/keri/refill.ts";

/** A thread of the Apply `apply` whose messages are `saids`, the Apply first. */
function thread(apply: string, ...saids: string[]): ApplyThread {
  const exchanges = [apply, ...saids].map((said) => ({ said, route: "/ipex/x", sender: "A" }));
  return { apply, verifier: "V", exchanges };
}

Deno.test("a thread whose Apply the wallet holds and whose Offer it lacks is lacking", () => {
  const theirs = [thread("apply-1", "offer-1")];
  const mine = [thread("apply-1")];
  assert.deepEqual(threadsLacking(theirs, mine), ["apply-1"]);
});

Deno.test("an identical thread is not lacking", () => {
  const theirs = [thread("apply-1", "offer-1", "agree-1")];
  const mine = [thread("apply-1", "offer-1", "agree-1")];
  assert.deepEqual(threadsLacking(theirs, mine), []);
});

Deno.test("a longer thread at custody is lacking, and only that one", () => {
  const theirs = [thread("apply-1", "offer-1", "agree-1", "grant-1"), thread("apply-2", "offer-2")];
  const mine = [thread("apply-1", "offer-1", "agree-1"), thread("apply-2", "offer-2")];
  assert.deepEqual(threadsLacking(theirs, mine), ["apply-1"]);
});

Deno.test("a wallet that holds nothing lacks every thread, and custody holding nothing lacks none", () => {
  const theirs = [thread("apply-1", "offer-1"), thread("apply-2", "offer-2")];
  assert.deepEqual(threadsLacking(theirs, []), ["apply-1", "apply-2"]);
  assert.deepEqual(threadsLacking([], theirs), []);
});

/** Holdings of the disclosures of `grants`, `presentations` and `registries`. */
function holdings(
  grants: string[],
  presentations: ApplyThread[] = [],
  registries: string[] = [],
): Holdings {
  const disclosures = grants.map((grant) => ({ grant }) as GroupDisclosure);
  return { disclosures, presentations, registries };
}

Deno.test("an empty wallet pulls everything custody holds and pushes nothing", () => {
  const theirs = holdings(["grant-1", "grant-2"], [thread("apply-1", "offer-1")], ["registry-1"]);
  assert.deepEqual(refillPlan(holdings([]), theirs), {
    pull: { grants: ["grant-1", "grant-2"], presentations: ["apply-1"], roots: ["registry-1"] },
    push: { grants: [], presentations: [] },
  });
});

Deno.test("a wallet pushes what custody lacks, and never a registry root", () => {
  const mine = holdings(["grant-1"], [thread("apply-1", "offer-1")], ["registry-1"]);
  assert.deepEqual(refillPlan(mine, holdings([])), {
    pull: { grants: [], presentations: [], roots: [] },
    push: { grants: ["grant-1"], presentations: ["apply-1"] },
  });
});

Deno.test("two sides that hold the same plan nothing", () => {
  const both = holdings(["grant-1"], [thread("apply-1", "offer-1")], ["registry-1"]);
  assert.deepEqual(refillPlan(both, both), {
    pull: { grants: [], presentations: [], roots: [] },
    push: { grants: [], presentations: [] },
  });
});

Deno.test("a thread each side holds a different message of is pulled and pushed", () => {
  const mine = holdings(["grant-1"], [thread("apply-1", "offer-1")], []);
  const theirs = holdings(["grant-2"], [thread("apply-1", "agree-1")], ["registry-1"]);
  assert.deepEqual(refillPlan(mine, theirs), {
    pull: { grants: ["grant-2"], presentations: ["apply-1"], roots: ["registry-1"] },
    push: { grants: ["grant-1"], presentations: ["apply-1"] },
  });
});

/** `count` SAIDs named `{prefix}-{n}`. */
function saids(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, n) => `${prefix}-${n}`);
}

Deno.test("a pull of 250 Grants is three requests of at most 100, in order", () => {
  const grants = saids("grant", 250);
  const requests = pullRequests({ grants, presentations: [], roots: [] });
  assert.deepEqual(requests.map((request) => request.grants.length), [100, 100, 50]);
  assert.deepEqual(requests.flatMap((request) => request.grants), grants);
  for (const request of requests) {
    assert.deepEqual([request.presentations, request.roots], [[], []]);
  }
});

Deno.test("every list of a pull is split, and a pull of nothing is no request", () => {
  const lists = { grants: saids("g", 101), presentations: saids("a", 200), roots: saids("r", 1) };
  const requests = pullRequests(lists);
  const sizes = requests.map((r) => [r.grants.length, r.presentations.length, r.roots.length]);
  assert.deepEqual(sizes, [[100, 0, 0], [1, 0, 0], [0, 100, 0], [0, 100, 0], [0, 0, 1]]);
  assert.deepEqual(pullRequests({ grants: [], presentations: [], roots: [] }), []);
});
