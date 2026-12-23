/** What an expired issuance says it waited for (src/keri/issuance-expiry.ts). */
import { strict as assert } from "node:assert";
import { expiredReason, expiredWait, waitOf } from "../src/keri/issuance-expiry.ts";

const PREFIX = "Issuance expired: the Grant's exchange deadline passed";

Deno.test("each phase keri-ts names is told in the API's terms", () => {
  assert.equal(expiredWait("declare", undefined), "holder_consent");
  assert.equal(expiredWait("agree", undefined), "holder_key_exchange");
  assert.equal(expiredWait("sign", undefined), "group_approval");
  assert.equal(expiredWait("commit", undefined), "registry_update");
  assert.equal(expiredWait("confirm", undefined), "group_approval");
});

Deno.test("an issuance that waited for its members' approval says so, though keri-ts names the exchange", () => {
  assert.equal(expiredWait("agree", waitOf("awaitingApproval")), "group_approval");
  assert.equal(expiredWait("agree", waitOf("exchangingKeys")), "holder_key_exchange");
});

Deno.test("the reason names the wait in plain words", () => {
  const reason = (wait: Parameters<typeof expiredReason>[0]) => expiredReason(wait);
  assert.equal(
    reason("holder_consent"),
    `${PREFIX} while it was waiting for the holder's consent`,
  );
  assert.equal(
    reason("holder_key_exchange"),
    `${PREFIX} while it was waiting for the holder's key exchange reply`,
  );
  assert.equal(
    reason("group_approval"),
    `${PREFIX} while it was waiting for the approval of the group's members`,
  );
  assert.equal(
    reason("registry_update"),
    `${PREFIX} while it was waiting for the issuer's registry update`,
  );
  assert.equal(reason(undefined), PREFIX);
});
