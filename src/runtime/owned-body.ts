import { call, type Operation } from "effection";

/** Caller-owned streamed body. Cancel the source before joining its outstanding read.
 * Limits are trusted route configuration; Content-Length never substitutes for counting bytes.
 * Request-signal/deadline cancellation belongs to the enclosing request task. */
export function* boundedBytesOperation(request: Request, limit = 16384): Operation<Uint8Array> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("invalid body limit");
  if (!request.body) throw new Error("request body required");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  let size = 0;
  try {
    while (true) {
      pending = reader.read();
      const result = yield* call(() => pending!);
      pending = undefined;
      if (result.done) break;
      if (result.value.length > limit - size) throw new Error("request body too large");
      if (result.value.length) {
        size += result.value.length;
        // Copy only admitted bytes; do not retain arbitrary source backing buffers.
        chunks.push(result.value.slice());
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  } finally {
    try {
      const cancelling = reader.cancel();
      yield* call(async () => {
        const [cancel] = await Promise.allSettled([cancelling, pending]);
        if (cancel.status === "rejected") throw cancel.reason;
      });
    } finally {
      reader.releaseLock();
    }
  }
}

/** {@link boundedBytesOperation}, decoded as strict UTF-8. */
export function* boundedTextOperation(request: Request, limit = 16384): Operation<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(
    yield* boundedBytesOperation(request, limit),
  );
}

export function* boundedJsonOperation(
  request: Request,
  limit = 16384,
): Operation<Record<string, unknown>> {
  const value = JSON.parse(yield* boundedTextOperation(request, limit));
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new Error("JSON object required");
  }
  return value;
}
