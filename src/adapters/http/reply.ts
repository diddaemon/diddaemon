/** A route's JSON answer; the app adds its headers. Refusals are thrown. */
export interface Reply {
  body: unknown;
  status?: number;
}

/** `value` as a JSON response with `headers`, which gain its content type. */
export function jsonReply(headers: Headers, value: unknown, status = 200): Response {
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(value), { status, headers });
}
