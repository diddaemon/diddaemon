# Stripe sandbox setup

Billing is enabled only when all four settings below are set; none of them leaves it off and a
partial set stops startup. Keep the credentials in a private file (`chmod 600`) outside Git. Do not
print them in logs.

```dotenv
STRIPE_MODE=test
STRIPE_SECRET_KEY=sk_test_REPLACE_ME
STRIPE_WEBHOOK_SECRET=whsec_REPLACE_ME
STRIPE_PRICE_ID=price_REPLACE_ME
```

Use one Stripe sandbox for all settings:

1. Open Developers → API keys and copy that sandbox's secret key.
2. Create product **diddaemon** with one flat monthly recurring price. USD 10 is a test fixture
   amount, not a production pricing decision. Copy its `price_` identifier.
3. In Workbench → Webhooks, create an event destination for **Your account** with snapshot events.
   Use `https://<your host>/v1/billing/webhook` (your `PUBLIC_ORIGIN`) and these events:
   `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`,
   `customer.subscription.deleted`.
4. Select `2026-08-26.dahlia` if offered; this matches the installed Stripe 22.6.1 SDK default
   inspected on 2026-09-05. Copy that endpoint's signing secret.
5. Configure the customer portal in the same sandbox: payment-method updates, invoices and
   cancellation at period end. Leave plan switching disabled for the initial single-price profile.

References: [API keys](https://docs.stripe.com/keys),
[prices](https://docs.stripe.com/products-prices/manage-prices),
[webhooks](https://docs.stripe.com/webhooks),
[customer portal](https://docs.stripe.com/customer-management/activate-no-code-customer-portal).

Validate the mode, price and portal configuration against Stripe, exercise actual test checkout and
webhook reconciliation, then add the settings to `app.env` and restart. Until configured, the
billing webhook is unavailable and the UI hides billing.

Test and live keys, price IDs and webhook secrets are separate. A passing sandbox transaction is not
evidence of a paid production launch. The paid boundary still requires the advertised kernel,
provisioning, operational and recovery gates.
