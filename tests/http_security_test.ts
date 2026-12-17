import { strict as assert } from "node:assert";
import { securityHeaders } from "../src/adapters/http/security.ts";
import { ApiError } from "../web/src/api-error.ts";

/** Keep the inputs and observable outcomes together: the actions below establish the behavior named by this test, including its negative cases. */
Deno.test("signup retry shortens only an explicit waited-capacity response", () => {
  assert.equal(new ApiError(503, "busy", "1").retryAfterMs, 1000);
  for (const header of [undefined, null, "0", "-1", "999999", "1.0", "20", "tomorrow"]) {
    assert.equal(new ApiError(503, "busy", header).retryAfterMs, 20000);
  }
  assert.equal(new ApiError(429, "rate limited", "1").retryAfterMs, 20000);
});

/** Keep the inputs and observable outcomes together: the actions below establish the behavior named by this test, including its negative cases. */
/** Keep the inputs and observable outcomes together: the actions below establish the behavior named by this test, including its negative cases. */
Deno.test("security headers prevent token leakage and framing", () => {
  const headers = securityHeaders();
  assert.equal(headers.get("referrer-policy"), "no-referrer");
  assert.equal(headers.get("cache-control"), "no-store");
  const policy = headers.get("content-security-policy")!;
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /default-src 'self'/);
  assert.match(policy, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.doesNotMatch(policy, /(?:^| )'unsafe-eval'(?: |;|$)/);
});
