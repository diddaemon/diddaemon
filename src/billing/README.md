# Billing boundary

This is an opt-in integration, not a verified live paid checkout. The official Stripe SDK is pinned
in `deno.json`. Hosted Checkout and the billing portal keep card data outside diddaemon. An
edge-authorized browser redirect never grants access; durable reconciliation must retrieve current
subscription state and match the stored account, customer and configured price.

Webhook admission authenticates exact raw bytes, timestamp and test/live mode before projecting
references. Events are notifications to reconcile, not ordered subscription state. The PostgreSQL
ledger persists immutable event references before acknowledgement and serializes current-state
reconciliation with a per-customer advisory lease. It preserves the first observed payment failure
across duplicate notifications and restart. Minute refresh discovers missed changes; authorization
and its exported deadline expire after five minutes without successful reconciliation. Confirmed
identity/catalog mismatch invalidates cached authority immediately. Transport failures retain only
that bounded cache and back off for a minute.

Each provider mutation requires a persisted operation UUID for Stripe idempotency. Callers must own
that operation and establish `withOwnership` around their lease: provider promises register with its
pending-effect tracker, so lease cleanup waits for the SDK's bounded request to settle. SDK network
retries are disabled; durable flows own logical retry and ambiguous-result reconciliation. A local
cancellation does not prove Stripe declined a request. Do not retry an ambiguous mutation past
Stripe's idempotency retention window without reconciliation.

The policy permits seven days of payment-failure grace for ordinary operations, restricts expansion,
and never uses billing status alone to deny recovery or export. Configured HTTP admission applies
this policy to paid operations; protective recovery and export routes remain available. Prices,
Stripe credentials, the payment-management portal and real test-mode acceptance remain required. The
tested ledger uses a controlled provider-state fixture with real PostgreSQL; it does not establish
live Stripe behavior.

Sources: [subscription webhooks](https://docs.stripe.com/billing/subscriptions/webhooks),
[webhook verification](https://docs.stripe.com/webhooks?lang=node), and
[hosted subscriptions](https://docs.stripe.com/payments/checkout/build-subscriptions?locale=en-GB).

`CheckoutFlow` persists separate customer and checkout request UUIDs before contacting the provider.
Concurrent tabs share one active intent; accepted customer mapping survives a lost checkout
response, and the same checkout idempotency key survives restart. Intent older than23hours is held
for explicit reconciliation instead of risking a duplicate provider mutation. An existing
nonterminal subscription blocks another checkout. A ready hosted URL writes no subscription
entitlement. The account card polls durable checkout and links to the hosted URL. Provider behavior
is tested with a controlled fixture; no real payment was initiated.

Enable only with a complete protected runtime configuration: `STRIPE_SECRET_KEY`,
`STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID`, and `STRIPE_MODE` (`test` or `live`). Missing
configuration keeps the card hidden; partial configuration fails startup. Configure the signed
webhook endpoint at `/v1/billing/webhook` for subscription created/updated/deleted and subscription
Checkout completion. The endpoint authenticates exact raw bytes and acknowledges only after durable
persistence. Keep all keys in the protected CI environment; do not commit values. Price selection is
server-side.

Current acceptance proves disabled-billing account flows in a real browser, exact-byte webhook
verification, HTTP admission and real SQL orchestration. A provider-enabled browser checkout and
webhook reconciliation still require real test-mode credentials. Periodic reconciliation refreshes
known subscriptions; discovering a new subscription after every initial webhook is missed remains a
separate required reconciliation path. Payment method updates/cancellation via the portal are also
not yet exposed, so this is not the paid-v1 launch boundary.

Revoking an account's edge, by recovery or rotation, expires its queued and ready portals in the
same Unit of Work; a Stripe portal URL already handed out cannot be recalled and stays valid at
Stripe until it lapses.
