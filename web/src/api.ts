import { call, type Operation, race, sleep } from "effection";
import { ApiError } from "./api-error.ts";
export { ApiError } from "./api-error.ts";

let authorizer: ((outgoing: Request) => Promise<Request>) | null = null;

/**
 * Sign every request through `authorize` (the open session's edge), or none when null. Injected by
 * the entrypoint, so this module carries no key material or KERI code.
 */
export function setRequestAuthorizer(
  authorize: ((outgoing: Request) => Promise<Request>) | null,
): void {
  authorizer = authorize;
}

export class RequestWaitExpired extends Error {
  constructor() {
    super(
      "Request timed out. Its outcome may be unknown. Retry the same request when ready.",
    );
  }
}
/** One owner covers HTTP signing, fetch and response-body consumption. The 45s transport budget
 * leaves headroom above the server's 30s wait; shorter caller-owned waits remain. */
export function* request<T>(
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Operation<T> {
  const abort = new AbortController();
  let pending: Promise<unknown> | undefined;
  function* owned<V>(start: () => Promise<V>): Operation<V> {
    const operation = start();
    pending = operation;
    return yield* call(() => operation);
  }
  function* perform(): Operation<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    }
    let outgoing = new Request(new URL(path, globalThis.location.href), {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: abort.signal,
    });
    if (authorizer) outgoing = yield* owned(() => authorizer!(outgoing));
    const response = yield* owned(() => fetch(outgoing, { signal: abort.signal }));
    const result = response.status === 204 ? {} : yield* owned(() => response.json());
    if (!response.ok) {
      throw new ApiError(
        response.status,
        result.error?.message ?? result.message ??
          "We could not complete that request. Please try again.",
        response.headers.get("retry-after"),
      );
    }
    return result as T;
  }
  try {
    return yield* race([
      perform(),
      (function* (): Operation<never> {
        yield* sleep(45000);
        throw new RequestWaitExpired();
      })(),
    ]);
  } finally {
    // Initiate abort in this caller frame, including synchronous pagehide, then
    // join the actual fetch/body read before exposing idle or a replacement task.
    abort.abort();
    if (pending) yield* call(() => pending!.then(() => {}, () => {}));
  }
}
